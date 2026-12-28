"""Trainer data per institution, kept up to date. Runs on the calls server (46.101.204.111), no pip deps.

  python3 learn.py fill            fill call_transcripts.institution_name where empty (from the Airtable lead's
                                   "telemarketing clients"); read-only on Airtable
  python3 learn.py build <id|all>  (re)build data/<institution_id>.json
  python3 learn.py auto            nightly: fill, then rebuild whatever is due (cron)

Modes (per institution):
  real   : >= MIN_REAL long calls of the institution. Donor seeds come from its own calls (Claude codes each call
           once, cached), facts + principles from its modeling playbook (the 4 modeled institutions) or generated
           from its calls + script.
  script : fewer calls but an admin pasted the call script in the trainer. Facts + principles generated from the
           script + the cross-institution rules of thumb; donor seeds pooled from all real institutions (generic
           objections only, no institution names).
Rebuilt nightly when there are >= REBUILD_EVERY new calls since the last build. No donor names/phones are stored."""
import json, os, random, re, subprocess, sys, time, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # /var/calls-trainer
DATA = os.path.join(ROOT, 'data')
CACHE = os.path.join(ROOT, 'learn')
MODEL_DIR = '/root/dimona-model/data'
ENV = '/var/digim-selfhost/functions/.env'
MIN_REAL = 100
REBUILD_EVERY = 30
MAX_EXTRACT_PER_RUN = 250  # (half for the 4 modeled institutions)  # per institution per run; a backlog is worked through over a few nights
LEGACY = {  # institutions with a full modeling run (playbook) -> its data dir; their calls before the cut are coded there
    'ישיבת דימונה': MODEL_DIR, 'עטרת ירושלים': f'{MODEL_DIR}/atara', 'מוסדות עצם': f'{MODEL_DIR}/etzem', 'נווה': f'{MODEL_DIR}/neve'}
LEGACY_CUT = '2026-11-01'
SKIP = {'ניהול'}


def env(name):
    return next((l.split('=', 1)[1].strip() for l in open(ENV) if l.startswith(name + '=')), '')


SERVICE, ANTHROPIC, AIRTABLE = env('SUPABASE_SERVICE_ROLE_KEY'), env('ANTHROPIC_API_KEY'), env('AIRTABLE_API_KEY')
usage = {'in': 0, 'out': 0, 'calls': 0}


def log(*a):
    print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'), *a, flush=True)


def http(method, url, body=None, headers=None, timeout=120):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={'Content-Type': 'application/json', **(headers or {})})
    for a in range(5):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                t = r.read().decode()
                return json.loads(t) if t else None
        except urllib.error.HTTPError as e:
            msg = e.read().decode()[:300]
            if e.code in (429, 500, 502, 503, 529) and a < 4:
                time.sleep(3 + 5 * a)
                continue
            raise RuntimeError(f'{method} {url[:80]} -> {e.code} {msg}')
        except (urllib.error.URLError, TimeoutError):
            if a == 4:
                raise
            time.sleep(3 + 5 * a)


def pg(method, path, body=None, prefer='return=representation'):
    return http(method, 'http://127.0.0.1:3010' + path, body, {'Authorization': f'Bearer {SERVICE}', 'Prefer': prefer})


def pg_all(path):
    out, off = [], 0
    while True:
        sep = '&' if '?' in path else '?'
        rows = pg('GET', f'{path}{sep}limit=1000&offset={off}') or []
        out += rows
        if len(rows) < 1000:
            return out
        off += 1000


def claude(model, system, user, schema, max_tokens=4000):
    j = http('POST', 'https://api.anthropic.com/v1/messages', {
        'model': model, 'max_tokens': max_tokens,
        'system': [{'type': 'text', 'text': system, 'cache_control': {'type': 'ephemeral'}}],
        'output_config': {'format': {'type': 'json_schema', 'schema': schema}},
        'messages': [{'role': 'user', 'content': user}]},
        {'x-api-key': ANTHROPIC, 'anthropic-version': '2023-06-01'}, timeout=300)
    u = j.get('usage') or {}
    usage['in'] += (u.get('input_tokens') or 0) + (u.get('cache_read_input_tokens') or 0) * 0.1 + (u.get('cache_creation_input_tokens') or 0) * 1.25
    usage['out'] += u.get('output_tokens') or 0
    usage['calls'] += 1
    if j.get('stop_reason') in ('refusal', 'max_tokens'):
        raise RuntimeError(j.get('stop_reason'))
    return json.loads(next(c['text'] for c in j['content'] if c['type'] == 'text'))


# ---------------------------------------------------------------- fill institution_name
def fill():
    empty = pg_all('/call_transcripts?select=airtable_record_id&or=(institution_name.is.null,institution_name.eq.)')
    ids = sorted({r['airtable_record_id'] for r in empty})
    log('fill: transcripts without institution', len(empty), 'leads', len(ids))
    by_client = {}
    for i in range(0, len(ids), 40):
        chunk = ids[i:i + 40]
        q = urllib.parse.urlencode({'filterByFormula': 'OR(' + ','.join(f"RECORD_ID()='{x}'" for x in chunk) + ')',
                                    'fields[]': 'telemarketing clients', 'cellFormat': 'string',
                                    'timeZone': 'Asia/Jerusalem', 'userLocale': 'he', 'pageSize': 100})
        d = http('GET', f'https://api.airtable.com/v0/app5pnaEc4UK3RUcP/tblcNkAMMCJQ3EVMl?{q}', headers={'Authorization': f'Bearer {AIRTABLE}'})
        for r in d.get('records', []):
            name = (r.get('fields', {}).get('telemarketing clients') or '').split(',')[0].strip()
            if name:
                by_client.setdefault(name, []).append(r['id'])
        time.sleep(0.25)
    n = 0
    for name, recs in by_client.items():
        for i in range(0, len(recs), 150):
            chunk = recs[i:i + 150]
            rows = pg('PATCH', '/call_transcripts?or=(institution_name.is.null,institution_name.eq.)&airtable_record_id=in.(' + ','.join(chunk) + ')',
                      {'institution_name': name}, prefer='return=minimal,count=exact')
            n += len(chunk)
    log('fill: leads resolved', n, {k: len(v) for k, v in by_client.items()})


# ---------------------------------------------------------------- coding calls
OBJ_TYPES = ['money', 'timing', 'already_donates_elsewhere', 'already_donated_here', 'distrust', 'send_details', 'needs_spouse', 'not_interested', 'other']
RESP_TYPES = ['lower_amount', 'offer_small_standing_order', 'story_or_reason', 'schedule_callback', 'accept_and_close', 'send_link', 'repeat_ask', 'other']
S, B = {'type': 'string'}, {'type': 'boolean'}
E = lambda *v: {'type': 'string', 'enum': list(v)}
CODE_SCHEMA = {'type': 'object', 'additionalProperties': False, 'properties': {
    'call_kind': E('solicitation', 'follow_up_payment', 'callback_scheduling', 'no_real_conversation', 'other'),
    'personal_connection': E('alumnus', 'parent_of_student', 'past_donor_mentioned', 'local_resident', 'family_or_friend', 'none', 'other'),
    'objections': {'type': 'array', 'items': {'type': 'object', 'additionalProperties': False, 'properties': {
        'type': E(*OBJ_TYPES), 'donor_quote': S, 'rep_response_type': E(*RESP_TYPES), 'resolved': B},
        'required': ['type', 'donor_quote', 'rep_response_type', 'resolved']}},
    'close_method': E('paid_during_call', 'link_to_pay_later', 'promised_to_pay_later', 'callback_scheduled', 'declined', 'none'),
    'donor_engagement': E('warm', 'neutral', 'cold', 'hostile'),
    'verbal_outcome': E('agreed_to_donate', 'maybe_think', 'declined', 'unclear'),
    'turning_point_quote': S,
    'best_rep_lines': {'type': 'array', 'items': S},
    'institution_facts': {'type': 'array', 'items': S},
}}
CODE_SCHEMA['required'] = list(CODE_SCHEMA['properties'])
CODE_SYSTEM = """You code telephone fundraising calls. Each call is a Hebrew transcript (no speaker labels: infer who speaks)
of a fundraiser calling a potential donor for an Israeli nonprofit ({inst}). Code only what is in the transcript.
- call_kind: solicitation = the fundraiser asks for / discusses a donation; follow_up_payment = donor agreed earlier, call is
  about paying; callback_scheduling = only arranging another time; no_real_conversation = voicemail, wrong person, cut off.
- objections: every objection the donor raised: the closest verbatim donor quote (Hebrew, short), how the fundraiser
  responded, and whether the call moved forward after it.
- close_method, donor_engagement, verbal_outcome (what the donor said by the end of this call).
- turning_point_quote: the verbatim moment the call turned ("" if none). best_rep_lines: up to 3 verbatim fundraiser lines
  that moved the call forward. institution_facts: concrete facts about the institution the fundraiser stated, short.
Never include names, phone numbers, ID or card numbers in any quote: replace them with "..."."""


def code_calls(inst, rows):
    path = os.path.join(CACHE, inst['id'], 'coded.json')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    done = json.load(open(path)) if os.path.exists(path) else {}
    cap = MAX_EXTRACT_PER_RUN // 2 if inst['name'] in LEGACY else MAX_EXTRACT_PER_RUN  # modeled ones already have plenty of seeds
    todo = [r for r in rows if str(r['id']) not in done][:cap]
    system = CODE_SYSTEM.format(inst=inst['name'])

    if todo:
        for k, v in code_batch(system, todo).items():
            done[k] = v
    json.dump(done, open(path, 'w'), ensure_ascii=False)
    log(inst['name'], 'coded', len(todo), 'total cached', len(done), 'left', max(0, len([r for r in rows if str(r['id']) not in done])))
    return done


def code_batch(system, todo):
    """Message Batches API: same model, prompt and schema as a direct call, half the price. Results usually come
    back within minutes (up to 24h); the nightly job just waits. Calls that fail are retried on the next night."""
    H = {'x-api-key': ANTHROPIC, 'anthropic-version': '2023-06-01'}
    reqs = [{'custom_id': str(r['id']), 'params': {
        'model': 'claude-sonnet-5-6', 'max_tokens': 4000,
        'system': [{'type': 'text', 'text': system, 'cache_control': {'type': 'ephemeral'}}],
        'output_config': {'format': {'type': 'json_schema', 'schema': CODE_SCHEMA}},
        'messages': [{'role': 'user', 'content': f"<transcript>\n{r['transcript'][:24000]}\n</transcript>"}]}} for r in todo]
    b = http('POST', 'https://api.anthropic.com/v1/messages/batches', {'requests': reqs}, H, timeout=300)
    log('batch', b['id'], 'submitted', len(reqs))
    t0 = time.time()
    while b.get('processing_status') != 'ended':
        if time.time() - t0 > 6 * 3600:
            log('batch', b['id'], 'still running after 6h, cancelled; will retry next run')
            http('POST', f"https://api.anthropic.com/v1/messages/batches/{b['id']}/cancel", {}, H)
            return {}
        time.sleep(30)
        b = http('GET', f"https://api.anthropic.com/v1/messages/batches/{b['id']}", headers=H)
    req = urllib.request.Request(b['results_url'], headers=H)
    out, failed = {}, 0
    with urllib.request.urlopen(req, timeout=300) as resp:
        for line in resp.read().decode().splitlines():
            if not line.strip():
                continue
            r = json.loads(line)
            m = r.get('result', {}).get('message') if r.get('result', {}).get('type') == 'succeeded' else None
            if not m or m.get('stop_reason') in ('refusal', 'max_tokens'):
                failed += 1
                continue
            u = m.get('usage') or {}
            usage['in'] += ((u.get('input_tokens') or 0) + (u.get('cache_read_input_tokens') or 0) * 0.1 + (u.get('cache_creation_input_tokens') or 0) * 1.25) * 0.5
            usage['out'] += (u.get('output_tokens') or 0) * 0.5
            usage['calls'] += 1
            try:
                out[r['custom_id']] = json.loads(next(c['text'] for c in m['content'] if c['type'] == 'text'))
            except Exception:
                failed += 1
    log('batch', b['id'], 'done', len(out), 'failed', failed, f'{int(time.time() - t0)}s')
    return out


# ---------------------------------------------------------------- building
PII = re.compile(r'\d{6,}|\b05\d[- ]?\d{3}[- ]?\d{4}')


def seed_from(v, donated, amount, monthly, past_donor, old_donation):
    objs = [{'type': o['type'], 'quote': PII.sub('...', (o.get('donor_quote') or '').strip())[:160],
             'rep_response': o.get('rep_response_type'), 'resolved': bool(o.get('resolved'))}
            for o in v.get('objections') or [] if len((o.get('donor_quote') or '').strip()) >= (20 if o.get('type') == 'other' else 6)]
    if not objs and not donated:
        return None
    return {'past_donor': past_donor or v.get('personal_connection') == 'past_donor_mentioned', 'old_donation': old_donation,
            'connection': v.get('personal_connection'), 'engagement': v.get('donor_engagement'), 'verbal_outcome': v.get('verbal_outcome'),
            'donated': donated, 'amount': amount, 'monthly': monthly, 'close_method': v.get('close_method'), 'objections': objs[:4],
            'turning_point': PII.sub('...', (v.get('turning_point_quote') or ''))[:200] if donated else ''}


def legacy_parts(src):
    """Seeds / objections / rep lines from a full modeling run (extract.json + units.json)."""
    ext = json.load(open(f'{src}/extract.json', encoding='utf-8'))
    units = {u['id']: u for u in json.load(open(f'{src}/units.json', encoding='utf-8'))}
    seeds, coded = [], []
    for rid, v in ext.items():
        if v.get('call_kind') != 'solicitation':
            continue
        u = units.get(rid, {})
        donated = str(u.get('donated')) == 'True'
        coded.append((v, donated))
        s = seed_from(v, donated, float(u.get('amount') or 0), str(u.get('monthly')) not in ('0', '', 'False', 'None'),
                      str(u.get('past_donor')) == 'True', float(u.get('old_donation') or 0))
        if s:
            seeds.append(s)
    return seeds, coded


def playbook_sections(src):
    pb = open(f'{src}/playbook_clean.md', encoding='utf-8').read()
    sec = lambda n: (re.search(rf'^## {n}\..*?$(.*?)(?=^## \d|\Z)', pb, re.S | re.M) or [None, ''])[1].strip()
    return sec(1), sec(3)


def ledger_outcomes(record_ids):
    out = {}
    ids = sorted(set(record_ids))
    for i in range(0, len(ids), 150):
        for r in pg('GET', '/donations_ledger?select=airtable_record_id,amount,monthly_amount,donation_type,donation_date&airtable_record_id=in.(' + ','.join(ids[i:i + 150]) + ')') or []:
            out.setdefault(r['airtable_record_id'], []).append(r)
    return out


def donated_after(call_at, ledger_rows):
    t = datetime.fromisoformat(call_at.replace('Z', '+00:00'))
    for r in ledger_rows or []:
        try:
            d = datetime.fromisoformat(str(r['donation_date'])[:10]).replace(tzinfo=timezone.utc)
        except Exception:
            continue
        if t - timedelta(days=1) <= d <= t + timedelta(days=10):
            monthly = 'קבע' in (r.get('donation_type') or '') or 'חודשי' in (r.get('donation_type') or '')
            amt = float(r.get('monthly_amount') or 0) if monthly and r.get('monthly_amount') else float(r.get('amount') or 0)
            return True, amt, monthly
    return False, 0.0, False


RULES = """כללי אצבע שנמצאו בניתוח 3,398 שיחות אמיתיות ב-4 מוסדות (תקפים בכולם):
- טון חם ובטוח: +12 נקודות אחוז בסיכוי לתרומה.
- חלוקת דיבור מאוזנת (הנציג מדבר 40%-60%): +8.
- בקשה מפורשת כבר ברבע הראשון של השיחה: +6.5.
- נקיבה בסכום מסוים: +4.4, והתרומה גדולה פי 1.8 בממוצע.
- מידע מעשי (לאן הכסף הולך, איך משלמים): +13.
- להימנע מנתוני היקף ("60 בחורים"): -4. תודה על תרומה קודמת במשפט אחד, לא יותר: -4 כשמאריכים.
- "כן" בטלפון הוא לא תשלום: לסגור בזמן השיחה (להישאר על הקו עד שהקישור מגיע / אשראי בטלפון).
- ברכה, שם הרב, עוגן זמן, "בקשה קטנה קודם": בלי השפעה מוכחת."""
GEN_SCHEMA = {'type': 'object', 'additionalProperties': False, 'required': ['facts', 'principles'], 'properties': {
    'facts': {'type': 'string', 'description': 'מה שתורם יכול לשמוע על המוסד: מי, מה, למה תורמים, אפשרויות תרומה וסכומים'},
    'principles': {'type': 'string', 'description': '6-9 עקרונות ממוספרים לשיחה טובה למוסד הזה, כל אחד עם משפט לדוגמה'}}}


def generate_playbook(inst, script, coded):
    facts = [f for v, _ in coded for f in v.get('institution_facts') or []][:150]
    good = [l for v, d in coded if d for l in v.get('best_rep_lines') or []][:40]
    user = f"""מוסד: {inst['name']}

## התסריט של המוסד (מה שהנציגים אמורים להגיד)
{script or '(אין תסריט)'}

## עובדות שנציגים אמרו בשיחות אמיתיות
{chr(10).join('- ' + f for f in facts) or '(אין עדיין שיחות)'}

## משפטים של נציגים בשיחות שהסתיימו בתרומה
{chr(10).join('- ' + l for l in good) or '(אין עדיין)'}

{RULES}"""
    return claude('claude-sonnet-5-6', 'אתה בונה חומר אימון לנציגי התרמה טלפונית. כתוב בעברית, קצר ומעשי. אל תמציא עובדות על המוסד: רק מה שמופיע בתסריט או בשיחות.', user, GEN_SCHEMA)


GENERIC_BAN = re.compile(r'ישיב|דימונה|עטרת|עצם|נווה|הרב |טורג|אמגר|עריס|ג.יאמי|בת ים')


def pooled_generic_seeds():
    seeds = []
    for f in os.listdir(DATA):
        if not f.endswith('.json'):
            continue
        d = json.load(open(os.path.join(DATA, f), encoding='utf-8'))
        if (d.get('meta') or {}).get('mode') != 'real':
            continue
        for s in d.get('seeds') or []:
            if any(GENERIC_BAN.search(o['quote']) for o in s['objections']):
                continue
            seeds.append({**s, 'turning_point': ''})
    random.shuffle(seeds)
    return seeds[:1500]


def build(inst, state, script, n_calls):
    name, client = inst['name'], inst.get('airtable_client_name') or inst['name']
    names = ','.join('"' + n.replace('"', '') + '"' for n in {name, client})
    rows = pg_all(f'/call_transcripts?select=id,airtable_record_id,call_at,transcript&institution_name=in.({urllib.parse.quote(names)})&order=call_at.desc')
    rows = [r for r in rows if len(r['transcript'] or '') >= 400]
    legacy = LEGACY.get(name)
    seeds, coded = ([], [])
    if legacy:
        seeds, coded = legacy_parts(legacy)
        rows = [r for r in rows if r['call_at'][:10] >= LEGACY_CUT]
    mode = 'real' if n_calls >= MIN_REAL else ('script' if script else 'none')
    if mode == 'none':
        log(name, 'skip: only', n_calls, 'calls and no script')
        return {'mode': 'none', 'calls': n_calls}
    if mode == 'real' and rows:
        done = code_calls(inst, rows)
        led = ledger_outcomes([r['airtable_record_id'] for r in rows])
        for r in rows:
            v = done.get(str(r['id']))
            if not v or v.get('call_kind') != 'solicitation':
                continue
            donated, amount, monthly = donated_after(r['call_at'], led.get(r['airtable_record_id']))
            coded.append((v, donated))
            s = seed_from(v, donated, amount, monthly, False, 0.0)
            if s:
                seeds.append(s)
    if mode == 'script':
        seeds = pooled_generic_seeds()
    if legacy:
        facts, principles = playbook_sections(legacy)
        if script:
            facts = f'{facts}\n\n## מהתסריט\n{script[:3000]}'
    else:
        g = generate_playbook(inst, script, coded)
        facts, principles = g['facts'], g['principles']
    by_type, rep_lines = {}, []
    for v, d in coded:
        for o in v.get('objections') or []:
            q = PII.sub('...', (o.get('donor_quote') or '').strip())
            if 8 < len(q) < 140:
                by_type.setdefault(o['type'], []).append(q)
        if d:
            rep_lines += [PII.sub('...', l) for l in v.get('best_rep_lines') or [] if 15 < len(l) < 160]
    if mode == 'script':
        for s in seeds[:400]:
            for o in s['objections']:
                by_type.setdefault(o['type'], []).append(o['quote'])
    random.seed(7)
    out = {'meta': {'id': inst['id'], 'name': name, 'mode': mode, 'calls': n_calls, 'built_at': datetime.now(timezone.utc).isoformat(),
                    'seeds': len(seeds), 'donated_seeds': sum(s['donated'] for s in seeds)},
           'facts': facts, 'principles': principles,
           'objections': {t: random.sample(q, min(8, len(q))) for t, q in by_type.items()},
           'rep_lines': random.sample(rep_lines, min(30, len(rep_lines))), 'seeds': seeds}
    tmp = os.path.join(DATA, f"{inst['id']}.json.tmp")
    json.dump(out, open(tmp, 'w', encoding='utf-8'), ensure_ascii=False)
    os.replace(tmp, os.path.join(DATA, f"{inst['id']}.json"))
    log(name, 'built', mode, out['meta'])
    return out['meta']


def institutions():
    return [i for i in pg('GET', '/institutions?select=id,name,airtable_client_name,enabled&enabled=eq.true&order=name') if i['name'] not in SKIP]


def states():
    return {s['institution_id']: s for s in pg('GET', '/trainer_institutions?select=*') or []}


def save_state(inst_id, meta, error=None):
    pg('POST', '/trainer_institutions?on_conflict=institution_id', {
        'institution_id': inst_id, 'mode': meta.get('mode'), 'calls_at_build': meta.get('calls'), 'seeds': meta.get('seeds'),
        'built_at': meta.get('built_at'), 'last_error': error, 'updated_at': datetime.now(timezone.utc).isoformat()},
        prefer='resolution=merge-duplicates,return=minimal')


_legacy_n = {}


def count_calls(inst, counts):
    """Long (>= 400 chars) calls of the institution; the same number decides the mode and when to rebuild."""
    names = {inst['name'], inst.get('airtable_client_name') or inst['name']}
    legacy = LEGACY.get(inst['name'])
    n = sum(c['n_since' if legacy else 'n_all'] for c in counts if c['institution_name'] in names)
    if legacy:
        if legacy not in _legacy_n:
            _legacy_n[legacy] = sum(1 for v in json.load(open(f'{legacy}/extract.json', encoding='utf-8')).values() if v.get('call_kind') == 'solicitation')
        n += _legacy_n[legacy]
    return n


def call_counts():
    return pg('POST', '/rpc/trainer_call_counts', {'_cut': LEGACY_CUT}) or []


def run_build(target):
    st, counts = states(), call_counts()
    for inst in institutions():
        if target not in ('all', inst['id']):
            continue
        try:
            meta = build(inst, st.get(inst['id']), (st.get(inst['id']) or {}).get('script'), count_calls(inst, counts))
            save_state(inst['id'], meta)
        except Exception as e:
            log(inst['name'], 'build failed', str(e)[:300])
            save_state(inst['id'], {'mode': (st.get(inst['id']) or {}).get('mode')}, str(e)[:300])


def auto():
    try:
        fill()
    except Exception as e:
        log('fill failed', str(e)[:300])
    st, counts = states(), call_counts()
    for inst in institutions():
        s = st.get(inst['id']) or {}
        n = count_calls(inst, counts)
        has_file = os.path.exists(os.path.join(DATA, f"{inst['id']}.json"))
        due = (not has_file and (n >= MIN_REAL or s.get('script'))) or (s.get('mode') != 'real' and n >= MIN_REAL) \
            or (s.get('mode') == 'real' and n - (s.get('calls_at_build') or 0) >= REBUILD_EVERY)
        if due:
            run_build(inst['id'])
    log('usage', usage, 'est $', round((usage['in'] * 3 + usage['out'] * 15) / 1e6, 2))


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'auto'
    if cmd == 'fill':
        fill()
    elif cmd == 'build':
        run_build(sys.argv[2] if len(sys.argv) > 2 else 'all')
        log('usage', usage, 'est $', round((usage['in'] * 3 + usage['out'] * 15) / 1e6, 2))
    else:
        auto()
