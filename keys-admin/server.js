// Keys screen for the reps (calls) system: lets an admin replace the OpenAI / Anthropic / ElevenLabs keys
// from the phone, without the key ever passing through chat. Kill Gong (46.101.212.74) keeps its own keys and
// is never touched from here: the two products are billed separately.
//
// Rules:
//  - Admins only: Clerk session from app.calls.org.il (x-clerk-token) + wa_caller.is_admin, like the trainer.
//  - A new key is tested against the provider (incl. that the account has credit) before anything is written.
//  - Keys are written atomically to the root-only files every service already reads; the full key is never
//    returned, logged or kept. A replaced key's hash is remembered so it can't be put back by mistake.
//  - Who reads what (so we know what must be restarted):
//      OpenAI     /var/calls-dialer/.openai-key   analyzers run as a fresh process per call -> no restart;
//                                                 trainer re-reads the file on change -> no restart.
//      Anthropic  functions/.env ANTHROPIC_API_KEY  digim-functions (deno --env-file) -> restart (~2s);
//                                                 trainer re-reads, learn.py reads at each run.
//      ElevenLabs /var/calls-trainer/.elevenlabs-key  trainer re-reads. If the key is of another ElevenLabs
//                                                 account, the training agent is recreated there first.
// Listens on 127.0.0.1 only (nginx proxies /keys/).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = Number(process.env.KEYS_PORT || 3040);
const DIR = __dirname;
const FN_ENV = '/var/digim-selfhost/functions/.env';
const TRAINER = '/var/calls-trainer';
const META = path.join(DIR, 'meta.json');
const LOG = '/var/log/calls-keys.log';
const POSTGREST = 'http://127.0.0.1:3010';
const CLERK_ISSUER = 'https://fit-hawk-96.clerk.accounts.dev';
const ALLOWED_AZP = [/^https:\/\/app\.calls\.org\.il$/, /^http:\/\/localhost(:\d+)?$/];

const readFile = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };
const envLine = (file, name) => (readFile(file).split('\n').find((l) => l.startsWith(name + '=')) || '').slice(name.length + 1).trim();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const last4 = (k) => (k ? '…' + k.slice(-4) : '');
const nowIso = () => new Date().toISOString();

function writeAtomic(file, content, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}
function setEnvLine(file, name, value) {
  const lines = readFile(file).split('\n');
  const i = lines.findIndex((l) => l.startsWith(name + '='));
  if (i >= 0) lines[i] = `${name}=${value}`; else lines.push(`${name}=${value}`);
  writeAtomic(file, lines.join('\n') + '\n');
}
const meta = () => { try { return JSON.parse(readFile(META)); } catch { return {}; } };
const saveMeta = (m) => writeAtomic(META, JSON.stringify(m, null, 2));
const audit = (line) => fs.appendFileSync(LOG, `${nowIso()} ${line}\n`, { mode: 0o600 });

const pm2Restart = (names) => Promise.all(names.map((n) => new Promise((ok) =>
  execFile('pm2', ['restart', n], { timeout: 30000 }, (e) => ok({ name: n, ok: !e, error: e ? String(e.message).slice(0, 200) : undefined })))));

// ---------- provider checks (each returns { ok, error? }) ----------
const errText = async (r) => { try { const j = await r.json(); return j?.error?.message || j?.detail?.message || j?.detail || JSON.stringify(j).slice(0, 200); } catch { return ''; } };

async function checkOpenAI(key) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  });
  if (r.ok) return { ok: true };
  const t = await errText(r);
  if (r.status === 401) return { ok: false, error: 'OpenAI דחו את המפתח (לא תקין או בוטל)' };
  if (r.status === 429 && /quota|billing/i.test(t)) return { ok: false, error: 'המפתח תקין אבל אין יתרה בחשבון OpenAI. צריך להוסיף אמצעי תשלום / קרדיט' };
  return { ok: false, error: `OpenAI ${r.status}: ${t}` };
}
async function checkAnthropic(key) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  });
  if (r.ok) return { ok: true };
  const t = await errText(r);
  if (r.status === 401) return { ok: false, error: 'Anthropic דחו את המפתח (לא תקין או בוטל)' };
  if (/credit balance/i.test(t)) return { ok: false, error: 'המפתח תקין אבל אין קרדיט בחשבון Anthropic. צריך לטעון קרדיט' };
  return { ok: false, error: `Anthropic ${r.status}: ${t}` };
}
const agentId = () => { try { return JSON.parse(readFile(path.join(TRAINER, 'elevenlabs-agent.json'))).agent_id; } catch { return ''; } };
async function elevenToken(key, agent) {
  const r = await fetch(`https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=${encodeURIComponent(agent)}`, { headers: { 'xi-api-key': key } });
  return { r, t: r.ok ? '' : await errText(r) };
}
// The saved snapshot of the training agent (taken from ElevenLabs), used to recreate it in another account.
function agentBody() {
  const snap = JSON.parse(readFile(path.join(TRAINER, 'elevenlabs-agent-config.json')));
  const ps = snap.platform_settings || {};
  return { name: snap.name || 'Donor trainer', conversation_config: snap.conversation_config,
    platform_settings: { overrides: ps.overrides, auth: ps.auth, call_limits: ps.call_limits, privacy: ps.privacy } };
}
async function checkEleven(key, { create = true } = {}) {
  const agent = agentId();
  if (agent) {
    const { r, t } = await elevenToken(key, agent);
    if (r.ok) return { ok: true };
    if (!create) return { ok: false, error: `ElevenLabs ${r.status}: ${t}` };
  }
  // Key of another account (the agent isn't there): recreate the training agent in that account.
  // A bad key fails here too (401), with ElevenLabs' own reason.
  const c = await fetch('https://api.elevenlabs.io/v1/convai/agents/create', {
    method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(agentBody()),
  });
  if (!c.ok) return { ok: false, error: `לא הצלחתי ליצור את סוכן האימון בחשבון החדש (${c.status}): ${await errText(c)}. צריך מפתח עם הרשאת Agents (Write)` };
  const newAgent = (await c.json()).agent_id;
  const { r, t } = await elevenToken(key, newAgent);
  if (!r.ok) return { ok: false, error: `הסוכן נוצר אבל המפתח לא מקבל ממנו טוקן (${r.status}): ${t}` };
  return { ok: true, newAgent, note: 'סוכן האימון נוצר מחדש בחשבון ElevenLabs החדש' };
}

// The key must belong to the app's Clerk instance (fit-hawk-96): its JWKS must match the one
// the app's sessions are signed with.
async function checkClerk(key) {
  const r = await fetch('https://api.clerk.com/v1/jwks', { headers: { Authorization: `Bearer ${key}` } });
  if (r.status === 401 || r.status === 403) return { ok: false, error: 'Clerk דחו את המפתח (לא תקין או בוטל)' };
  if (!r.ok) return { ok: false, error: `Clerk ${r.status}: ${await errText(r)}` };
  const mine = new Set(((await r.json()).keys || []).map((k) => k.kid));
  const app = await fetch('https://fit-hawk-96.clerk.accounts.dev/.well-known/jwks.json').then((x) => x.json()).catch(() => ({}));
  if (!(app.keys || []).some((k) => mine.has(k.kid))) return { ok: false, error: 'המפתח תקין אבל שייך לאפליקציית Clerk אחרת. צריך את ה-Secret key של fit-hawk-96' };
  return { ok: true };
}

const PROVIDERS = {
  openai: {
    label: 'OpenAI', re: /^sk-[A-Za-z0-9_-]{20,300}$/,
    uses: ['תמלול השיחות', 'ניתוח תרומות מהשיחות', 'המאמן (מנוע גיבוי)'],
    read: () => readFile('/var/calls-dialer/.openai-key'),
    write: (k) => writeAtomic('/var/calls-dialer/.openai-key', k),
    check: checkOpenAI, restart: [],
  },
  anthropic: {
    label: 'Anthropic (Claude)', re: /^sk-ant-[A-Za-z0-9_-]{20,300}$/,
    uses: ['אימון שעתי לטלפנים', 'המאמן: התורם והציון', 'הלמידה הלילית מהשיחות'],
    read: () => envLine(FN_ENV, 'ANTHROPIC_API_KEY'),
    write: (k) => setEnvLine(FN_ENV, 'ANTHROPIC_API_KEY', k),
    check: checkAnthropic, restart: ['digim-functions'],
  },
  eleven: {
    label: 'ElevenLabs', re: /^[A-Za-z0-9_]{20,200}$/,
    uses: ['הקול והשיחה במאמן'],
    read: () => readFile(path.join(TRAINER, '.elevenlabs-key')),
    write: (k) => writeAtomic(path.join(TRAINER, '.elevenlabs-key'), k),
    check: checkEleven, restart: [],
  },
  // Clerk is the app's sign-in (shared with Kill Gong - same instance). The secret key lets the
  // functions link a new rep's Clerk account to their user_roles row (sync-identity) and send magic links.
  clerk: {
    label: 'Clerk (התחברות לאפליקציה)', re: /^sk_(test|live)_[A-Za-z0-9]{20,200}$/,
    uses: ['חיבור טלפן חדש להרשאות שלו בכניסה הראשונה', 'קישורי כניסה (magic link)'],
    read: () => { const v = envLine(FN_ENV, 'CLERK_SECRET_KEY'); return v === 'REPLACE_ME' ? '' : v; },
    write: (k) => setEnvLine(FN_ENV, 'CLERK_SECRET_KEY', k),
    check: checkClerk, restart: ['digim-functions'],
  },
};

// ---------- auth (same as the trainer / functions) ----------
let jwks = { at: 0, keys: new Map() };
async function loadJwks(force) {
  if (!force && Date.now() - jwks.at < 3600e3 && jwks.keys.size) return jwks.keys;
  const r = await fetch(`${CLERK_ISSUER}/.well-known/jwks.json`);
  if (!r.ok) throw new Error(`jwks ${r.status}`);
  const keys = new Map();
  for (const k of (await r.json()).keys || []) if (k.kid && k.kty === 'RSA') keys.set(k.kid, crypto.createPublicKey({ key: k, format: 'jwk' }));
  jwks = { at: Date.now(), keys };
  return keys;
}
const b64 = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
async function verifyClerk(token) {
  try {
    const [h, p, sig] = (token || '').split('.');
    if (!h || !p || !sig) return null;
    const header = JSON.parse(b64(h));
    if (header.alg !== 'RS256' || !header.kid) return null;
    const key = (await loadJwks()).get(header.kid) || (await loadJwks(true)).get(header.kid);
    if (!key || !crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, b64(sig))) return null;
    const c = JSON.parse(b64(p)); const now = Date.now() / 1000;
    if (c.iss !== CLERK_ISSUER || typeof c.exp !== 'number' || c.exp < now - 10) return null;
    if (typeof c.nbf === 'number' && c.nbf > now + 10) return null;
    if (c.azp && !ALLOWED_AZP.some((re) => re.test(String(c.azp)))) return null;
    return typeof c.sub === 'string' && c.sub ? c.sub : null;
  } catch { return null; }
}
async function requireAdmin(req) {
  const sub = await verifyClerk(req.headers['x-clerk-token']);
  if (!sub) return { code: 401 };
  const r = await fetch(POSTGREST + '/rpc/wa_caller', {
    method: 'POST', headers: { Authorization: `Bearer ${envLine(FN_ENV, 'SUPABASE_SERVICE_ROLE_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ _user_id: sub }),
  });
  const row = r.ok ? (await r.json())[0] : null;
  if (!row?.email) return { code: 401 };
  if (!row.is_admin) return { code: 403 };
  return { email: row.email };
}

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const bodyJson = (req) => new Promise((ok, bad) => {
  let s = ''; req.on('data', (c) => { s += c; if (s.length > 4000) { bad(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { bad(e); } }); req.on('error', bad);
});
const busy = new Set();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
      return res.end(fs.readFileSync(path.join(DIR, 'public', 'index.html')));
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });
    const who = await requireAdmin(req);
    if (who.code === 401) return json(res, 401, { error: 'צריך להתחבר לאפליקציה' });
    if (who.code === 403) return json(res, 403, { error: 'למנהלים בלבד' });

    if (req.method === 'GET' && url.pathname === '/api/status') {
      const m = meta();
      return json(res, 200, { email: who.email, providers: Object.entries(PROVIDERS).map(([id, p]) => ({
        id, label: p.label, uses: p.uses, set: !!p.read(), last4: last4(p.read()), updated_at: m[id]?.updated_at || null, updated_by: m[id]?.updated_by || null,
      })) });
    }
    if (req.method === 'POST' && url.pathname === '/api/check') {
      const { provider } = await bodyJson(req);
      const p = PROVIDERS[provider];
      if (!p) return json(res, 400, { error: 'ספק לא מוכר' });
      const k = p.read();
      if (!k) return json(res, 200, { ok: false, error: 'אין מפתח' });
      const c = await p.check(k, { create: false });
      return json(res, 200, { ok: c.ok, error: c.error });
    }
    if (req.method === 'POST' && url.pathname === '/api/set') {
      const b = await bodyJson(req);
      const p = PROVIDERS[b.provider];
      if (!p) return json(res, 400, { error: 'ספק לא מוכר' });
      const key = String(b.key || '').trim();
      if (!p.re.test(key)) return json(res, 400, { error: `זה לא נראה כמו מפתח ${p.label}` });
      const m = meta();
      const old = p.read();
      if (key === old) return json(res, 400, { error: 'זה המפתח שכבר מוגדר' });
      if ((m[b.provider]?.retired || []).includes(sha(key))) return json(res, 400, { error: 'זה מפתח ישן שהוחלף (למשל המפתח של קיל גונג). צריך מפתח חדש מהחשבון של מערכת הטלפנים' });
      if (busy.has(b.provider)) return json(res, 409, { error: 'החלפה כבר רצה, נסה שוב בעוד רגע' });
      busy.add(b.provider);
      try {
        const c = await p.check(key);
        if (!c.ok) { audit(`REJECT ${b.provider} ${last4(key)} by ${who.email}: ${c.error}`); return json(res, 400, { error: c.error }); }
        if (c.newAgent) {
          const af = path.join(TRAINER, 'elevenlabs-agent.json');
          m.eleven_old_agent = agentId();
          writeAtomic(af, JSON.stringify({ agent_id: c.newAgent }));
        }
        p.write(key);
        m[b.provider] = { updated_at: nowIso(), updated_by: who.email, last4: last4(key),
          retired: [...new Set([...(m[b.provider]?.retired || []), ...(old ? [sha(old)] : [])])] };
        saveMeta(m);
        const restarted = p.restart.length ? await pm2Restart(p.restart) : [];
        audit(`SET ${b.provider} ${last4(old)} -> ${last4(key)} by ${who.email}${c.newAgent ? ' (agent recreated)' : ''} restart=${JSON.stringify(restarted)}`);
        return json(res, 200, { ok: true, last4: last4(key), note: c.note, restarted });
      } finally { busy.delete(b.provider); }
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(nowIso(), url.pathname, e.message);
    json(res, 500, { error: 'שגיאה בשרת' });
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`keys-admin on 127.0.0.1:${PORT}`));
