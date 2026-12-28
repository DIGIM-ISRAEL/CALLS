// AI donor trainer — prototype. A rep practises a solicitation call against an AI donor built
// from the institution's playbook and real call transcripts, then gets a score.
//
// Two engines, to compare quality / latency / cost:
//   chain    : browser records a turn -> OpenAI transcribe (he) -> Claude Haiku (donor) -> TTS
//              (OpenAI gpt-4o-mini-tts, or ElevenLabs v3 when /var/calls-trainer/.elevenlabs-key exists)
//   realtime : browser <-> OpenAI Realtime over WebRTC (speech-to-speech); server only mints a short-lived key
// Scoring (both): Claude Sonnet reads the transcript against the playbook principles.
//
// Listens on 127.0.0.1 only (reach it through an SSH tunnel). Keys are read from root-only files, never logged.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PERSONAS, personaPrompt } = require('./personas');

const PORT = Number(process.env.TRAINER_PORT || 3030);
const DIR = __dirname;
const readFile = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };
const envLine = (file, name) => (readFile(file).split('\n').find((l) => l.startsWith(name + '=')) || '').slice(name.length + 1).trim();

const OPENAI_KEY = process.env.OPENAI_API_KEY || readFile('/var/calls-dialer/.openai-key');
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || envLine('/var/digim-selfhost/functions/.env', 'ANTHROPIC_API_KEY');
let ELEVEN_KEY = readFile(path.join(DIR, '.elevenlabs-key'));
const ELEVEN_VOICES = (() => { try { return JSON.parse(readFile(path.join(DIR, 'elevenlabs-voices.json'))); } catch { return {}; } })();
// Azure Speech: native Israeli neural voices (he-IL). Key file + region file, both root-only.
const ELEVEN_AGENT = (() => { try { return JSON.parse(readFile(path.join(DIR, 'elevenlabs-agent.json'))).agent_id; } catch { return ''; } })();
const ELEVEN_AGENT_VOICES = { m: 'CwhRBWXzGAHq8TQ4Fs17', f: 'XrExE9yKIg1WjnnlVkGX' }; // premade (free plan); Hebrew via eleven_v4_turbo
const AZURE_KEY = readFile(path.join(DIR, '.azure-speech-key'));
const AZURE_REGION = readFile(path.join(DIR, '.azure-speech-region')) || 'westeurope';
const AZURE_VOICES = { m: 'he-IL-AvriNeural', f: 'he-IL-HilaNeural' };

const MODELS = {
  stt: 'gpt-4o-transcribe',
  donor: 'claude-haiku-5-5',
  score: 'claude-sonnet-5-6',
  tts: 'gpt-4o-mini-tts',
  realtime: process.env.REALTIME_MODEL || 'gpt-realtime-2',
};
const DATA = {};
for (const inst of Object.keys(PERSONAS)) DATA[inst] = JSON.parse(readFile(path.join(DIR, 'data', `${inst}.json`)) || '{}');

const sessions = new Map(); // id -> { inst, persona, engine, tts, history:[{role,text}], usage, started }

const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
const readBody = (req, limit = 15e6) => new Promise((ok, bad) => {
  const chunks = []; let n = 0;
  req.on('data', (c) => { n += c.length; if (n > limit) { bad(new Error('too big')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => ok(Buffer.concat(chunks))); req.on('error', bad);
});
const findPersona = (inst, id) => (PERSONAS[inst] || []).find((p) => p.id === id);

async function transcribe(buf, mime) {
  const fd = new FormData();
  const type = (mime || 'audio/webm').split(';')[0].trim();
  const ext = { 'audio/mpeg': 'mp3', 'audio/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm' }[type] || 'webm';
  fd.append('file', new Blob([buf], { type }), `turn.${ext}`);
  fd.append('model', MODELS.stt);
  fd.append('language', 'he');
  fd.append('prompt', 'שיחת התרמה בטלפון. ישיבה, דימונה, הרב טורג\'מן, הוראת קבע, שעת לימוד, אברכים, קישור, וואטסאפ, ביט.');
  const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${OPENAI_KEY}` }, body: fd });
  if (!r.ok) throw new Error(`stt ${r.status} ${(await r.text()).slice(0, 200)}`);
  return ((await r.json()).text || '').trim();
}

async function claude(model, system, messages, maxTokens) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: maxTokens, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages }),
  });
  if (!r.ok) throw new Error(`claude ${r.status} ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return { text: j.content.filter((c) => c.type === 'text').map((c) => c.text).join('').trim(), usage: j.usage || {} };
}

async function tts(text, persona, provider) {
  if (provider === 'azure') {
    if (!AZURE_KEY) throw new Error('no azure key');
    const x = (s) => s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
    const ssml = `<speak version="1.0" xml:lang="he-IL"><voice name="${AZURE_VOICES[persona.gender] || AZURE_VOICES.m}"><prosody rate="+5%">${x(text)}</prosody></voice></speak>`;
    const r = await fetch(`https://${AZURE_REGION}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: { 'Ocp-Apim-Subscription-Key': AZURE_KEY, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'digim-trainer' },
      body: ssml,
    });
    if (!r.ok) throw new Error(`azure ${r.status} ${(await r.text()).slice(0, 200)}`);
    return Buffer.from(await r.arrayBuffer());
  }
  if (provider === 'elevenlabs') {
    if (!ELEVEN_KEY) throw new Error('no elevenlabs key');
    const voice = ELEVEN_VOICES[persona.gender] || ELEVEN_VOICES.default;
    if (!voice) throw new Error('no elevenlabs voice configured');
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_64`, {
      method: 'POST', headers: { 'xi-api-key': ELEVEN_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ text, model_id: 'eleven_v3', language_code: 'he' }),
    });
    if (!r.ok) throw new Error(`eleven ${r.status} ${(await r.text()).slice(0, 200)}`);
    return Buffer.from(await r.arrayBuffer());
  }
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', headers: { Authorization: `Bearer ${OPENAI_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODELS.tts, voice: persona.voice, input: text, response_format: 'mp3',
      instructions: 'דבר בעברית ישראלית טבעית ושוטפת, במבטא ישראלי, כמו אדם רגיל בשיחת טלפון. בלי מבטא זר.',
    }),
  });
  if (!r.ok) throw new Error(`tts ${r.status} ${(await r.text()).slice(0, 200)}`);
  return Buffer.from(await r.arrayBuffer());
}

function donorMessages(s) {
  // Claude needs the first message to be the user's. The donor "answers the phone" first.
  const msgs = [{ role: 'user', content: '[הטלפון מצלצל ואתה עונה]' }];
  for (const h of s.history) msgs.push({ role: h.role === 'rep' ? 'user' : 'assistant', content: h.text || '...' });
  return msgs;
}

async function donorReply(s) {
  const p = findPersona(s.inst, s.persona);
  const t0 = Date.now();
  const { text, usage } = await claude(MODELS.donor, personaPrompt(s.inst, DATA[s.inst], p), donorMessages(s), 300);
  s.usage.llm_in += (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  s.usage.llm_out += usage.output_tokens || 0;
  const ended = text.includes('<<END>>') && s.history.length > 0;
  let clean = text.replace(/<<END>>/g, '').trim();
  if (!clean && s.history.length === 0) clean = p.id === 'yossi' ? 'כן, מי זה?' : 'הלו?';
  s.history.push({ role: 'donor', text: clean });
  const llmMs = Date.now() - t0;
  const t1 = Date.now();
  const audio = clean ? await tts(clean, p, s.tts) : Buffer.alloc(0);
  s.usage.tts_chars += clean.length;
  return { reply: clean, ended, audio: audio.toString('base64'), ms: { llm: llmMs, tts: Date.now() - t1 } };
}

const SCORE_SYSTEM = (data) => `אתה מאמן טלפניות התרמה. תקבל תמלול של שיחת אימון בין טלפנית לבין תורם מדומה, ואת עקרונות הפלייבוק של המוסד (מבוססים על ניתוח אלפי שיחות אמיתיות).
תן ציון ומשוב בעברית, ענייני וקצר, כמו מאמן טוב: קודם מה עבד, אחר כך מה לשפר, ותמיד עם משפט חלופי קונקרטי.

## עקרונות הפלייבוק
${data.principles}

## דוגמאות למשפטים של טלפניות שהביאו תרומה
${(data.rep_lines || []).slice(0, 15).map((l) => '- ' + l).join('\n')}

הנציג יכול להיות גבר או אישה: פנה אליו לפי מה שעולה מהשיחה (איך הציג את עצמו), ואם לא ברור, בלשון ניטרלית.
החזר JSON לפי הסכמה. תן 6 עד 8 עקרונות לפי הפלייבוק, ו-2 עד 3 שיפורים.`;

// Structured output (output_config.format): the API guarantees JSON that matches this schema,
// so Hebrew quotes inside the feedback can't break parsing.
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

async function score(s, transcriptOverride) {
  const lines = transcriptOverride || s.history;
  const transcript = lines.map((h) => `${h.role === 'rep' ? 'טלפנית' : 'תורם'}: ${h.text}`).join('\n');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODELS.score, max_tokens: 3000, system: SCORE_SYSTEM(DATA[s.inst]),
      output_config: { format: { type: 'json_schema', schema: REPORT_SCHEMA } },
      messages: [{ role: 'user', content: `התמלול:\n${transcript}` }] }),
  });
  if (!r.ok) throw new Error(`claude ${r.status} ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  s.usage.score_in = j.usage?.input_tokens; s.usage.score_out = j.usage?.output_tokens;
  const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  return JSON.parse(text);
}

// Rough per-session cost in USD, from public price lists (Dec 2026); prototype estimate only.
function costEstimate(s) {
  const u = s.usage;
  const c = {
    stt: (u.stt_sec / 60) * 0.006,
    donor_llm: (u.llm_in * 0.10 + u.llm_out * 0.50) / 1e6,
    tts: (u.tts_chars / 1000) * ({ elevenlabs: 0.10, azure: 0.016 }[s.tts] || 0.02),
    score: ((u.score_in || 0) * 3 + (u.score_out || 0) * 15) / 1e6,
    realtime: s.engine === 'realtime' ? (u.rt_sec / 60) * 0.10 : 0,
    elevenlabs_agent: s.engine === 'eleven' ? (u.rt_sec / 60) * 0.08 : 0,
  };
  c.total = Object.values(c).reduce((a, b) => a + b, 0);
  for (const k of Object.keys(c)) c[k] = Math.round(c[k] * 10000) / 10000;
  return c;
}

function saveSession(id, s, result) {
  try {
    fs.mkdirSync(path.join(DIR, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(DIR, 'sessions', `${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}_${id.slice(0, 6)}.json`),
      JSON.stringify({ ...s, result, cost: costEstimate(s) }, null, 1));
  } catch (e) { console.error('save failed', e.message); }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(DIR, 'public', 'index.html')));
    }
    // Key setup from the phone: the user pastes their own ElevenLabs key; it is checked against
    // ElevenLabs, saved root-only on the server and never echoed back or logged. Only allowed while no key is set.
    if (req.method === 'GET' && url.pathname === '/setup') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>חיבור ElevenLabs</title>
<style>body{font-family:system-ui,Arial;max-width:520px;margin:40px auto;padding:0 16px;color:#1d2330}input,button{font:inherit;width:100%;padding:12px;border-radius:10px;border:1px solid #d1d5db;margin-top:10px;box-sizing:border-box}button{background:#2563eb;color:#fff;border:0}#m{margin-top:14px}</style></head><body>
<h2>חיבור ElevenLabs למאמן</h2><p id="st">${ELEVEN_KEY ? 'כבר מחובר ✓' : 'הדביקו כאן את מפתח ה-API מ-ElevenLabs (Settings → API Keys). המפתח נשמר בשרת בלבד ולא מוצג שוב.'}</p>
${ELEVEN_KEY ? '' : '<input id="k" type="password" autocomplete="off" placeholder="המפתח"><button id="b">שמירה</button>'}<div id="m"></div>
<script>const b=document.getElementById('b');if(b)b.onclick=async()=>{b.disabled=true;const r=await fetch('api/setup-key',{method:'POST',body:JSON.stringify({key:document.getElementById('k').value.trim()})});const j=await r.json();document.getElementById('k').value='';document.getElementById('m').textContent=r.ok?'נשמר ✓ '+(j.note||''):'שגיאה: '+j.error;b.disabled=r.ok;};</script></body></html>`);
    }
    if (req.method === 'POST' && url.pathname === '/api/setup-key') {
      if (ELEVEN_KEY) return json(res, 409, { error: 'כבר מוגדר מפתח' });
      const { key } = JSON.parse((await readBody(req, 4096)).toString() || '{}');
      if (!key || key.length < 20 || /\s/.test(key)) return json(res, 400, { error: 'המפתח לא נראה תקין' });
      const r = await fetch('https://api.elevenlabs.io/v1/user', { headers: { 'xi-api-key': key } });
      if (!r.ok) return json(res, 400, { error: `ElevenLabs דחו את המפתח (${r.status})` });
      fs.writeFileSync(path.join(DIR, '.elevenlabs-key'), key, { mode: 0o600 });
      ELEVEN_KEY = key;
      const u = await r.json().catch(() => ({}));
      console.log(new Date().toISOString(), 'elevenlabs key saved via /setup');
      return json(res, 200, { ok: true, note: u?.subscription?.tier ? `חבילה: ${u.subscription.tier}` : '' });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      return json(res, 200, {
        institutions: Object.fromEntries(Object.entries(PERSONAS).map(([k, ps]) => [k, ps.map(({ id, level, name, summary }) => ({ id, level, name, summary }))])),
        engines: { chain_openai: true, chain_elevenlabs: !!(ELEVEN_KEY && (ELEVEN_VOICES.default || ELEVEN_VOICES.m)), chain_azure: !!AZURE_KEY, eleven: !!(ELEVEN_KEY && ELEVEN_AGENT), realtime: !!OPENAI_KEY },
        models: MODELS,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/start') {
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      const p = findPersona(b.inst, b.persona);
      if (!p) return json(res, 400, { error: 'unknown persona' });
      const id = crypto.randomUUID();
      const s = { inst: b.inst, persona: p.id, engine: b.engine || 'chain', tts: ['elevenlabs', 'azure'].includes(b.tts) ? b.tts : 'openai',
        history: [], usage: { stt_sec: 0, llm_in: 0, llm_out: 0, tts_chars: 0, rt_sec: 0 }, started: new Date().toISOString() };
      sessions.set(id, s);
      if (s.engine === 'eleven') {
        // ElevenLabs Agent (Scribe v3.5 + turn_v4 + Claude Haiku + v4 Turbo); the persona is sent as a per-session override.
        const r = await fetch(`https://api.elevenlabs.io/v1/convai/conversation/token?agent_id=${ELEVEN_AGENT}`, { headers: { 'xi-api-key': ELEVEN_KEY } });
        const j = await r.json();
        if (!r.ok) return json(res, 502, { error: `elevenlabs ${r.status}: ${JSON.stringify(j).slice(0, 300)}` });
        const prompt = personaPrompt(s.inst, DATA[s.inst], p).replace(/כשהשיחה נגמרת[^\n]*/, 'כשהשיחה נגמרת, פשוט תיפרד בקצרה.')
          + '\n\nאם שמעת רק רעש, מילה בודדת לא ברורה או שקט, אל תענה: חכה שהטלפנית תדבר. לעולם אל תדבר פעמיים ברצף בלי שהיא ענתה.';
        return json(res, 200, { id, persona: { name: p.name, level: p.level }, token: j.token,
          overrides: { agent: { prompt: { prompt }, firstMessage: p.id === 'yossi' ? 'כן, מי זה?' : 'הלו?', language: 'he' }, tts: { voiceId: ELEVEN_AGENT_VOICES[p.gender] } } });
      }
      if (s.engine === 'realtime') {
        const r = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
          method: 'POST', headers: { Authorization: `Bearer ${OPENAI_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({ expires_after: { anchor: 'created_at', seconds: 600 }, session: {
            type: 'realtime', model: MODELS.realtime,
            instructions: personaPrompt(s.inst, DATA[s.inst], p).replace(/כשהשיחה נגמרת[^\n]*/, 'כשהשיחה נגמרת, פשוט תיפרד.')
              + '\n\nאם שמעת רק רעש, מילה בודדת לא ברורה או שקט, אל תענה: חכה שהטלפנית תדבר. לעולם אל תדבר פעמיים ברצף בלי שהיא ענתה.\nדבר בעברית ישראלית טבעית במבטא ישראלי. כשהשיחה מתחילה, ענה לטלפון במילה אחת או שתיים (למשל "הלו?" או "כן?").',
            audio: { input: { transcription: { model: MODELS.stt, language: 'he' }, noise_reduction: { type: 'near_field' }, turn_detection: { type: 'semantic_vad', eagerness: 'low' } },
              output: { voice: p.gender === 'f' ? 'marin' : 'cedar' } },
          } }),
        });
        const j = await r.json();
        if (!r.ok) return json(res, 502, { error: `realtime ${r.status}: ${JSON.stringify(j).slice(0, 300)}` });
        return json(res, 200, { id, persona: { name: p.name, level: p.level }, ephemeral: j.value, model: MODELS.realtime });
      }
      const first = await donorReply(s);
      return json(res, 200, { id, persona: { name: p.name, level: p.level }, ...first });
    }
    if (req.method === 'POST' && url.pathname === '/api/turn') {
      const s = sessions.get(url.searchParams.get('id'));
      if (!s) return json(res, 404, { error: 'no session' });
      const buf = await readBody(req);
      s.usage.stt_sec += Number(url.searchParams.get('sec') || 0);
      const t0 = Date.now();
      const text = await transcribe(buf, req.headers['content-type']);
      const sttMs = Date.now() - t0;
      s.history.push({ role: 'rep', text: text || '[לא נשמע]' });
      const out = await donorReply(s);
      return json(res, 200, { heard: text, ...out, ms: { stt: sttMs, ...out.ms } });
    }
    if (req.method === 'POST' && url.pathname === '/api/score') {
      const b = JSON.parse((await readBody(req)).toString() || '{}');
      const s = sessions.get(b.id);
      if (!s) return json(res, 404, { error: 'no session' });
      if (Array.isArray(b.transcript)) s.history = b.transcript.filter((h) => h && h.text);
      if (b.rt_sec) s.usage.rt_sec = Number(b.rt_sec);
      if (s.history.filter((h) => h.role === 'rep').length === 0) return json(res, 400, { error: 'אין מה לבדוק: לא נאמר כלום בשיחה' });
      let result;
      try { result = await score(s); } catch (e) { saveSession(b.id, s, { error: e.message }); throw e; }
      const cost = costEstimate(s);
      saveSession(b.id, s, result);
      return json(res, 200, { result, cost, usage: s.usage });
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(new Date().toISOString(), url.pathname, e.message);
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`trainer on 127.0.0.1:${PORT} keys: openai=${!!OPENAI_KEY} anthropic=${!!ANTHROPIC_KEY} eleven=${!!ELEVEN_KEY}`));
