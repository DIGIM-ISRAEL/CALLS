// AI donor trainer. A rep presses "start training" and practises solicitation calls against random
// AI donors built on REAL donors of the institution (see personas.js), until they have done at least
// MIN_CALLS calls and the average of the last MIN_CALLS scores reaches PASS_SCORE.
//
// Engines:
//   eleven : ElevenLabs Agent over WebRTC (Scribe v3.5 Live -> turn_v4 -> Claude Haiku -> v4 Turbo voice).
//            The persona is sent as a per-session override; the server only mints a conversation token.
//   chain  : fallback. Browser records a turn -> OpenAI transcribe -> Claude Haiku -> OpenAI voice.
// Scoring: Claude Sonnet reads the transcript against the playbook principles (structured JSON output).
//
// Auth: the rep's Clerk session from the reps app (same site, app.calls.org.il). Every API call carries
// x-clerk-token; we verify it against Clerk's JWKS and look the rep up (wa_caller), like the functions do.
// Results go to Postgres (trainer_runs / trainer_calls) through the local PostgREST with the service role.
// Listens on 127.0.0.1 only (nginx proxies /trainer/). Keys come from root-only files and are never logged.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { randomPersona, personaPrompt, personaCard } = require('./personas');

const PORT = Number(process.env.TRAINER_PORT || 3030);
const DIR = __dirname;
const MIN_CALLS = 3;
const PASS_SCORE = 70;
const readFile = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };
const FN_ENV = '/var/digim-selfhost/functions/.env';
const envLine = (file, name) => (readFile(file).split('\n').find((l) => l.startsWith(name + '=')) || '').slice(name.length + 1).trim();

const OPENAI_KEY = process.env.OPENAI_API_KEY || readFile('/var/calls-dialer/.openai-key');
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || envLine(FN_ENV, 'ANTHROPIC_API_KEY');
const SERVICE_KEY = envLine(FN_ENV, 'SUPABASE_SERVICE_ROLE_KEY');
const POSTGREST = 'http://127.0.0.1:3010';
let ELEVEN_KEY = readFile(path.join(DIR, '.elevenlabs-key'));
const ELEVEN_AGENT = (() => { try { return JSON.parse(readFile(path.join(DIR, 'elevenlabs-agent.json'))).agent_id; } catch { return ''; } })();

// Demo link for management (no app login): nginx /trainer-demo/ is behind basic auth and adds this
// secret header; /trainer/ clears it. The demo user's results are saved under DEMO_EMAIL.
const DEMO_SECRET = readFile(path.join(DIR, '.demo-secret'));
const DEMO_EMAIL = 'demo@trainer';
const CLERK_ISSUER = 'https://fit-hawk-96.clerk.accounts.dev';
const ALLOWED_AZP = [/^https:\/\/app\.calls\.org\.il$/, /^http:\/\/localhost(:\d+)?$/];

const MODELS = { stt: 'gpt-4o-transcribe', donor: 'claude-haiku-5-5', score: 'claude-sonnet-5-6', tts: 'gpt-4o-mini-tts' };
// Institutions come from the DB; each one's training data is data/<institution id>.json, built and kept up to date
// by scripts/learn.py (nightly cron): real calls once it has >= 100, before that from the script an admin pasted here.
const DATA_CACHE = new Map(); // id -> { mtime, data }
function instData(id) {
  if (!/^[0-9a-f-]{36}$/.test(String(id || ''))) return null;
  const f = path.join(DIR, 'data', `${id}.json`);
  let st; try { st = fs.statSync(f); } catch { return null; }
  const hit = DATA_CACHE.get(id);
  if (hit && hit.mtime === st.mtimeMs) return hit.data;
  const data = JSON.parse(fs.readFileSync(f, 'utf8'));
  DATA_CACHE.set(id, { mtime: st.mtimeMs, data });
  return data;
}
const MODE_HE = { real: 'שיחות אמיתיות', script: 'לפי התסריט (עד שיצטברו 100 שיחות)' };
async function institutionsFor(staff) {
  const all = await pg('GET', '/institutions?select=id,name&enabled=eq.true&order=name');
  let allowed = all.filter((i) => i.name !== 'ניהול');
  if (!staff.isAdmin && !staff.demo) {
    const mine = new Set(((await pg('GET', `/institution_reps?select=institution_id&user_email=ilike.${encodeURIComponent(staff.email)}`)) || []).map((r) => r.institution_id));
    allowed = allowed.filter((i) => mine.has(i.id));
  }
  return allowed.map((i) => { const d = instData(i.id); return d?.seeds?.length ? { id: i.id, name: i.name, mode: d.meta?.mode, mode_he: MODE_HE[d.meta?.mode] || '' } : null; }).filter(Boolean);
}

const sessions = new Map(); // call id -> { run, inst, persona, engine, history, usage, started, rep }
const runs = new Map();     // run id -> { id, rep, inst, used:Set, scores:[] }

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
const readBody = (req, limit = 15e6) => new Promise((ok, bad) => {
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > limit) { bad(new Error('too big')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => ok(Buffer.concat(chunks))); req.on('error', bad);
});
const bodyJson = async (req) => JSON.parse((await readBody(req)).toString() || '{}');

// ---------- auth (same rules as functions/_shared/clerkAuth.ts) ----------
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
    let key = (await loadJwks()).get(header.kid) || (await loadJwks(true)).get(header.kid);
    if (!key || !crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, b64(sig))) return null;
    const c = JSON.parse(b64(p)); const now = Date.now() / 1000;
    if (c.iss !== CLERK_ISSUER || typeof c.exp !== 'number' || c.exp < now - 10) return null;
    if (typeof c.nbf === 'number' && c.nbf > now + 10) return null;
    if (c.azp && !ALLOWED_AZP.some((re) => re.test(String(c.azp)))) return null;
    return typeof c.sub === 'string' && c.sub ? c.sub : null;
  } catch { return null; }
}
const staffCache = new Map();
async function requireStaff(req) {
  const demo = req.headers['x-trainer-demo'];
  if (DEMO_SECRET && demo && crypto.timingSafeEqual(Buffer.from(String(demo).padEnd(64).slice(0, 64)), Buffer.from(DEMO_SECRET.padEnd(64).slice(0, 64)))) {
    return { userId: 'demo', email: DEMO_EMAIL, isAdmin: false, demo: true };
  }
  const sub = await verifyClerk(req.headers['x-clerk-token']);
  if (!sub) return null;
  const hit = staffCache.get(sub);
  if (hit && Date.now() - hit.at < 5 * 60e3) return hit.staff;
  const rows = await pg('POST', '/rpc/wa_caller', { _user_id: sub });
  const row = (rows || [])[0];
  const staff = row?.email ? { userId: sub, email: row.email, isAdmin: !!row.is_admin } : null;
  staffCache.set(sub, { at: Date.now(), staff });
  return staff;
}

// ---------- Postgres via PostgREST (service role) ----------
async function pg(method, p, body, prefer = 'return=representation') {
  const r = await fetch(POSTGREST + p, {
    method, headers: { Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json', Prefer: prefer },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`db ${r.status} ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : null;
}
async function loadRun(id, rep) {
  if (runs.has(id)) return runs.get(id);
  const [row] = await pg('GET', `/trainer_runs?id=eq.${encodeURIComponent(id)}&select=*`) || [];
  if (!row || row.rep_email !== rep) return null;
  const calls = await pg('GET', `/trainer_calls?run_id=eq.${id}&select=score,persona->seedIdx&order=call_no`) || [];
  const run = { id, rep, inst: row.institution, used: new Set(calls.map((c) => c.seedIdx)), scores: calls.map((c) => c.score) };
  runs.set(id, run);
  return run;
}
const progress = (run) => {
  const last = run.scores.slice(-MIN_CALLS);
  const avg = last.length ? Math.round(last.reduce((a, b) => a + b, 0) / last.length) : null;
  return { calls: run.scores.length, scores: run.scores, avg_last3: avg, passed: run.scores.length >= MIN_CALLS && avg >= PASS_SCORE, min_calls: MIN_CALLS, pass_score: PASS_SCORE };
};

// Rebuild one institution's data in the background (after an admin saves its script).
const building = new Set();
function rebuild(id) {
  if (building.has(id)) return;
  building.add(id);
  const { spawn } = require('child_process');
  const p = spawn('python3', [path.join(DIR, 'scripts', 'learn.py'), 'build', id], { cwd: DIR, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => process.stdout.write('[learn] ' + d));
  p.stderr.on('data', (d) => process.stdout.write('[learn] ' + d));
  p.on('close', () => building.delete(id));
}

// ---------- chain engine pieces ----------
async function transcribe(buf, mime, instName) {
  const fd = new FormData();
  const type = (mime || 'audio/webm').split(';')[0].trim();
  const ext = { 'audio/mpeg': 'mp3', 'audio/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm' }[type] || 'webm';
  fd.append('file', new Blob([buf], { type }), `turn.${ext}`);
  fd.append('model', MODELS.stt); fd.append('language', 'he');
  fd.append('prompt', `שיחת התרמה בטלפון עבור ${instName || 'מוסד'}. הוראת קבע, קישור, וואטסאפ, ביט, תרומה.`);
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${OPENAI_KEY}` }, body: fd });
  if (!r.ok) throw new Error(`stt ${r.status} ${(await r.text()).slice(0, 200)}`);
  return ((await r.json()).text || '').trim();
}
async function claude(model, system, messages, maxTokens, extra = {}) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers: { 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages, ...extra }),
  });
  if (!r.ok) throw new Error(`claude ${r.status} ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return { text: (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim(), usage: j.usage || {} };
}
async function tts(text, p) {
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', headers: { Authorization: `Bearer ${OPENAI_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODELS.tts, voice: p.openaiVoice, input: text, response_format: 'mp3',
      instructions: 'דבר בעברית ישראלית טבעית ושוטפת, במבטא ישראלי, כמו אדם רגיל בשיחת טלפון.' }),
  });
  if (!r.ok) throw new Error(`tts ${r.status} ${(await r.text()).slice(0, 200)}`);
  return Buffer.from(await r.arrayBuffer());
}
async function donorReply(s) {
  const t0 = Date.now();
  const msgs = [{ role: 'user', content: '[הטלפון מצלצל ואתה עונה]' }, ...s.history.map((h) => ({ role: h.role === 'rep' ? 'user' : 'assistant', content: h.text || '...' }))];
  const system = [{ type: 'text', text: personaPrompt(s.inst, instData(s.inst), s.persona), cache_control: { type: 'ephemeral' } }];
  const { text, usage } = await claude(MODELS.donor, system, msgs, 300);
  s.usage.llm_in += (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  s.usage.llm_out += usage.output_tokens || 0;
  const ended = text.includes('<<END>>') && s.history.length > 0;
  let clean = text.replace(/<<END>>/g, '').trim();
  if (!clean && s.history.length === 0) clean = s.persona.firstMessage;
  s.history.push({ role: 'donor', text: clean });
  const llmMs = Date.now() - t0, t1 = Date.now();
  const audio = clean ? await tts(clean, s.persona) : Buffer.alloc(0);
  s.usage.tts_chars += clean.length;
  return { reply: clean, ended, audio: audio.toString('base64'), ms: { llm: llmMs, tts: Date.now() - t1 } };
}

// ---------- scoring ----------
const SCORE_SYSTEM = (data) => `אתה מאמן נציגי התרמה. תקבל תמלול של שיחת אימון בין נציג לבין תורם מדומה, ואת עקרונות הפלייבוק של המוסד (מבוססים על ניתוח אלפי שיחות אמיתיות).
תן ציון ומשוב בעברית, ענייני וקצר, כמו מאמן טוב: קודם מה עבד, אחר כך מה לשפר, ותמיד עם משפט חלופי קונקרטי.
הציון בודק את איכות העבודה של הנציג לפי העקרונות, לא רק אם התורם תרם: תורם קשה שסירב למרות עבודה טובה יכול לקבל ציון גבוה.

## עקרונות הפלייבוק
${data.principles}

## דוגמאות למשפטים של נציגים שהביאו תרומה
${(data.rep_lines || []).slice(0, 15).map((l) => '- ' + l).join('\n')}

הנציג יכול להיות גבר או אישה: פנה אליו לפי מה שעולה מהשיחה (איך הציג את עצמו), ואם לא ברור, בלשון ניטרלית.
החזר JSON לפי הסכמה. תן 6 עד 8 עקרונות לפי הפלייבוק, ו-2 עד 3 שיפורים.`;
const REPORT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['score', 'outcome', 'amount', 'summary', 'principles', 'strengths', 'improvements'],
  properties: {
    score: { type: 'integer', description: '0 עד 100' },
    outcome: { type: 'string', enum: ['תרם', 'קבע חזרה', 'לא תרם'] },
    amount: { type: 'string', description: 'סכום ואמצעי אם תרם, אחרת ריק' },
    summary: { type: 'string' },
    principles: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'status', 'note'], properties: {
      name: { type: 'string' }, status: { type: 'string', enum: ['ok', 'partial', 'missed', 'na'] }, note: { type: 'string' } } } },
    strengths: { type: 'array', items: { type: 'string' } },
    improvements: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['what', 'try_saying'], properties: {
      what: { type: 'string' }, try_saying: { type: 'string' } } } },
  },
};
async function score(s) {
  const transcript = s.history.map((h) => `${h.role === 'rep' ? 'נציג' : 'תורם'}: ${h.text}`).join('\n');
  const { text, usage } = await claude(MODELS.score, SCORE_SYSTEM(instData(s.inst)), [{ role: 'user', content: `התמלול:\n${transcript}` }], 3000,
    { output_config: { format: { type: 'json_schema', schema: REPORT_SCHEMA } } });
  s.usage.score_in = usage.input_tokens; s.usage.score_out = usage.output_tokens;
  const r = JSON.parse(text);
  r.score = Math.max(0, Math.min(100, Math.round(r.score)));
  return r;
}
// Rough per-call cost in USD from public price lists (Dec 2026).
function costEstimate(s) {
  const u = s.usage;
  const c = {
    elevenlabs_agent: s.engine === 'eleven' ? (u.rt_sec / 60) * 0.08 : 0,
    stt: (u.stt_sec / 60) * 0.006,
    donor_llm: (u.llm_in * 0.10 + u.llm_out * 0.50) / 1e6,
    tts: (u.tts_chars / 1000) * 0.02,
    score: ((u.score_in || 0) * 3 + (u.score_out || 0) * 15) / 1e6,
  };
  c.total = Object.values(c).reduce((a, b) => a + b, 0);
  for (const k of Object.keys(c)) c[k] = Math.round(c[k] * 10000) / 10000;
  return c;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(DIR, 'public', 'index.html')));
    }
    if (!url.pathname.startsWith('/api/')) return json(res, 404, { error: 'not found' });

    const staff = await requireStaff(req);
    if (!staff) return json(res, 401, { error: 'צריך להתחבר לאפליקציה' });

    if (req.method === 'GET' && url.pathname === '/api/me') {
      const recent = await pg('GET', `/trainer_runs?rep_email=eq.${encodeURIComponent(staff.email)}&select=started_at,calls,avg_last3,passed&order=started_at.desc&limit=5`);
      return json(res, 200, { email: staff.email, isAdmin: staff.isAdmin, demo: !!staff.demo, institutions: await institutionsFor(staff), engine: ELEVEN_KEY && ELEVEN_AGENT ? 'eleven' : 'chain',
        rules: { min_calls: MIN_CALLS, pass_score: PASS_SCORE }, recent });
    }
    if (req.method === 'POST' && url.pathname === '/api/setup-key') {
      if (!staff.isAdmin) return json(res, 403, { error: 'למנהלים בלבד' });
      if (ELEVEN_KEY) return json(res, 409, { error: 'כבר מוגדר מפתח' });
      const { key } = await bodyJson(req);
      if (!key || key.length < 20 || /\s/.test(key)) return json(res, 400, { error: 'המפתח לא נראה תקין' });
      const r = await fetch('https://api.elevenlabs.io/v1/user', { headers: { 'xi-api-key': key } });
      if (!r.ok) return json(res, 400, { error: `ElevenLabs דחו את המפתח (${r.status})` });
      fs.writeFileSync(path.join(DIR, '.elevenlabs-key'), key, { mode: 0o600 });
      ELEVEN_KEY = key;
      return json(res, 200, { ok: true });
    }
    if (url.pathname.startsWith('/api/admin/') && !staff.isAdmin) return json(res, 403, { error: 'למנהלים בלבד' });
    if (req.method === 'GET' && url.pathname === '/api/admin/institutions') {
      const all = (await pg('GET', '/institutions?select=id,name&enabled=eq.true&order=name')).filter((i) => i.name !== 'ניהול');
      const st = Object.fromEntries(((await pg('GET', '/trainer_institutions?select=institution_id,mode,calls_at_build,seeds,built_at,last_error,script')) || []).map((r) => [r.institution_id, r]));
      return json(res, 200, all.map((i) => { const s = st[i.id] || {}; const d = instData(i.id);
        return { id: i.id, name: i.name, mode: d?.meta?.mode || s.mode || 'none', calls: s.calls_at_build ?? d?.meta?.calls ?? 0, seeds: d?.meta?.seeds || 0,
          built_at: d?.meta?.built_at || s.built_at, error: s.last_error, has_script: !!s.script, building: building.has(i.id) }; }));
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/script') {
      const id = url.searchParams.get('inst');
      const [r] = (await pg('GET', `/trainer_institutions?select=script&institution_id=eq.${encodeURIComponent(id)}`)) || [];
      return json(res, 200, { script: r?.script || '' });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/script') {
      const { inst, script } = await bodyJson(req);
      if (!/^[0-9a-f-]{36}$/.test(String(inst || ''))) return json(res, 400, { error: 'מוסד לא תקין' });
      const text = String(script || '').trim().slice(0, 30000);
      await pg('POST', '/trainer_institutions?on_conflict=institution_id', { institution_id: inst, script: text || null, updated_at: new Date().toISOString() }, 'resolution=merge-duplicates,return=minimal');
      rebuild(inst);
      return json(res, 200, { ok: true, building: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/run/start') {
      const { inst } = await bodyJson(req);
      if (!(await institutionsFor(staff)).some((i) => i.id === inst)) return json(res, 400, { error: 'אין נתוני אימון למוסד הזה' });
      const [row] = await pg('POST', '/trainer_runs', { rep_email: staff.email, rep_user_id: staff.userId, institution: inst });
      runs.set(row.id, { id: row.id, rep: staff.email, inst, used: new Set(), scores: [] });
      return json(res, 200, { run_id: row.id, ...progress(runs.get(row.id)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/start') {
      const b = await bodyJson(req);
      const run = await loadRun(b.run_id, staff.email);
      if (!run) return json(res, 404, { error: 'אימון לא נמצא' });
      const persona = randomPersona(instData(run.inst), run.used);
      run.used.add(persona.seedIdx);
      const engine = b.engine === 'chain' || !(ELEVEN_KEY && ELEVEN_AGENT) ? 'chain' : 'eleven';
      const id = crypto.randomUUID();
      const s = { run: run.id, inst: run.inst, persona, engine, rep: staff.email, history: [],
        usage: { stt_sec: 0, llm_in: 0, llm_out: 0, tts_chars: 0, rt_sec: 0 }, started: new Date().toISOString() };
      sessions.set(id, s);
      const who = { name: persona.name, call_no: run.scores.length + 1 };
      if (engine === 'eleven') {
        const r = await fetch(`https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=${ELEVEN_AGENT}`, { headers: { 'xi-api-key': ELEVEN_KEY } });
        const j = await r.json();
        if (!r.ok) return json(res, 502, { error: `elevenlabs ${r.status}: ${JSON.stringify(j).slice(0, 200)}` });
        const prompt = personaPrompt(run.inst, instData(run.inst), persona).replace(/כשהשיחה נגמרת[^\n]*/, 'כשהשיחה נגמרת, פשוט תיפרד בקצרה.')
          + '\n\nאם שמעת רק רעש, מילה בודדת לא ברורה או שקט, אל תענה: חכה שהנציג ידבר. לעולם אל תדבר פעמיים ברצף בלי שהוא ענה.';
        return json(res, 200, { id, engine, persona: who, token: j.token,
          overrides: { agent: { prompt: { prompt }, firstMessage: persona.firstMessage, language: 'he' }, tts: { voiceId: persona.voice } } });
      }
      const first = await donorReply(s);
      return json(res, 200, { id, engine, persona: who, ...first });
    }
    if (req.method === 'POST' && url.pathname === '/api/turn') {
      const s = sessions.get(url.searchParams.get('id'));
      if (!s || s.rep !== staff.email) return json(res, 404, { error: 'no session' });
      const buf = await readBody(req);
      s.usage.stt_sec += Number(url.searchParams.get('sec') || 0);
      const t0 = Date.now();
      const text = await transcribe(buf, req.headers['content-type'], instData(s.inst)?.meta?.name);
      const sttMs = Date.now() - t0;
      s.history.push({ role: 'rep', text: text || '[לא נשמע]' });
      const out = await donorReply(s);
      return json(res, 200, { heard: text, ...out, ms: { stt: sttMs, ...out.ms } });
    }
    if (req.method === 'POST' && url.pathname === '/api/score') {
      const b = await bodyJson(req);
      const s = sessions.get(b.id);
      if (!s || s.rep !== staff.email) return json(res, 404, { error: 'no session' });
      if (Array.isArray(b.transcript)) s.history = b.transcript.filter((h) => h && h.text).map(({ role, text }) => ({ role, text }));
      if (b.rt_sec) s.usage.rt_sec = Number(b.rt_sec);
      if (!s.history.some((h) => h.role === 'rep')) return json(res, 400, { error: 'אין מה לבדוק: לא נאמר כלום בשיחה' });
      const run = await loadRun(s.run, staff.email);
      const callNo = run.scores.length + 1;
      let result = null, err = null;
      try { result = await score(s); } catch (e) { err = e.message; }
      const cost = costEstimate(s);
      await pg('POST', '/trainer_calls', { run_id: run.id, rep_email: staff.email, call_no: callNo, engine: s.engine,
        persona: { ...s.persona, seed: s.persona.seed }, transcript: s.history, score: result ? result.score : null,
        result: result || { error: err }, cost, duration_sec: s.usage.rt_sec || null });
      if (!result) throw new Error(err);
      run.scores.push(result.score);
      const pr = progress(run);
      await pg('PATCH', `/trainer_runs?id=eq.${run.id}`, { calls: pr.calls, avg_last3: pr.avg_last3, passed: pr.passed, ...(pr.passed ? { finished_at: new Date().toISOString() } : {}) });
      sessions.delete(b.id);
      return json(res, 200, { result, cost, card: personaCard(s.persona), run: pr });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(new Date().toISOString(), url.pathname, e.message);
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`trainer on 127.0.0.1:${PORT} keys: openai=${!!OPENAI_KEY} anthropic=${!!ANTHROPIC_KEY} eleven=${!!ELEVEN_KEY} db=${!!SERVICE_KEY}`));
