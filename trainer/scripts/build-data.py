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
json.dump({
    'slug': slug,
    'facts': facts,
    'principles': principles,
    'objection_bank': objection_bank,
    'objections': objections,
    'rep_lines': random.sample(rep_lines, min(30, len(rep_lines))),
}, open(out, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('ok', out, {k: len(v) for k, v in objections.items()}, len(rep_lines))
