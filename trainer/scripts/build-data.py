# Builds trainer/data/<inst>.json from the call-modeling output on the server
# (/root/dimona-model/data[/<slug>]). Run on the calls server:
#   python3 build-data.py dimona /root/dimona-model/data /var/calls-trainer/data/dimona.json
# Keeps only what the trainer needs: institution facts + principles (from the playbook)
# and short real donor objection quotes (no names / phones).
import json, random, re, sys

slug, src, out = sys.argv[1], sys.argv[2], sys.argv[3]
pb = open(f'{src}/playbook_clean.md', encoding='utf-8').read()


def section(n):
    m = re.search(rf'^## {n}\..*?$(.*?)(?=^## \d|\Z)', pb, re.S | re.M)
    return m.group(1).strip() if m else ''


facts = section(1)
principles = section(3)
objection_bank = section(6)

ext = json.load(open(f'{src}/extract.json', encoding='utf-8'))
by_type, rep_lines = {}, []
for v in ext.values():
    if v.get('call_kind') != 'solicitation':
        continue
    for o in v.get('objections') or []:
        q = (o.get('donor_quote') or '').strip()
        if 8 < len(q) < 140:
            by_type.setdefault(o['type'], []).append(q)
    if v.get('verbal_outcome') == 'agreed_to_donate':
        rep_lines += [l for l in v.get('best_rep_lines') or [] if 15 < len(l) < 160]

random.seed(7)
objections = {t: random.sample(qs, min(8, len(qs))) for t, qs in by_type.items()}

# Donor seeds: one per real solicitation call (anonymised: no names, phones or ids), joined with
# what actually happened (donated? how much? past donor?). The trainer builds a random persona on
# top of a random seed, so every practice donor behaves like a real donor did.
units = {u['id']: u for u in json.load(open(f'{src}/units.json', encoding='utf-8'))}
seeds = []
for rid, v in ext.items():
    if v.get('call_kind') != 'solicitation':
        continue
    u = units.get(rid, {})
    objs = [{'type': o['type'], 'quote': (o.get('donor_quote') or '').strip()[:160],
             'rep_response': o.get('rep_response_type'), 'resolved': bool(o.get('resolved'))}
            for o in v.get('objections') or [] if len((o.get('donor_quote') or '').strip()) >= (20 if o.get('type') == 'other' else 6)]
    donated = str(u.get('donated')) == 'True'
    if not objs and not donated:
        continue  # nothing to learn from: no objection and no donation
    seeds.append({
        'past_donor': str(u.get('past_donor')) == 'True' or v.get('personal_connection') == 'past_donor_mentioned',
        'old_donation': float(u.get('old_donation') or 0),
        'connection': v.get('personal_connection'),
        'engagement': v.get('donor_engagement'),
        'verbal_outcome': v.get('verbal_outcome'),
        'donated': donated,
        'amount': float(u.get('amount') or 0),
        'monthly': str(u.get('monthly')) not in ('0', '', 'False', 'None'),
        'close_method': v.get('close_method'),
        'objections': objs[:4],
        'turning_point': (v.get('turning_point_quote') or '')[:200] if donated else '',
    })
json.dump({
    'slug': slug,
    'facts': facts,
    'principles': principles,
    'objection_bank': objection_bank,
    'objections': objections,
    'rep_lines': random.sample(rep_lines, min(30, len(rep_lines))),
    'seeds': seeds,
}, open(out, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('ok', out, {k: len(v) for k, v in objections.items()}, len(rep_lines),
      'seeds', len(seeds), 'donated', sum(s['donated'] for s in seeds))
