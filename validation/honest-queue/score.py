"""Score an Honest Queue answer. Usage: python -I score.py <key.csv> <answer.csv>
Counts (option, request) rows with the right finish date and the right late flag,
and checks whether the answer names the same newly-late requests per option.
"""
import csv, sys

load = lambda p: {(r["option"].strip(), r["request_id"].strip()): r for r in csv.DictReader(open(p, encoding="utf-8-sig"))}
key, ans = load(sys.argv[1]), load(sys.argv[2])
date_ok = late_ok = 0
wrong = []
for k, r in key.items():
    a = ans.get(k)
    if a and a["finish_date"].strip() == r["finish_date"]:
        date_ok += 1
    if a and a["late"].strip().lower() == r["late"]:
        late_ok += 1
    if not a or a["finish_date"].strip() != r["finish_date"] or a["late"].strip().lower() != r["late"]:
        wrong.append((k, f"key {r['finish_date']} {r['late']}", f"answer {a['finish_date'] if a else '-'} {a['late'] if a else '-'}", r.get("trap", "")))
print(f"finish dates right: {date_ok}/{len(key)}   late flags right: {late_ok}/{len(key)}")


def newly_late(src, opt):
    base = {rid for (o, rid), r in src.items() if o == "baseline" and r["late"].strip().lower() == "yes"}
    return sorted(rid for (o, rid), r in src.items() if o == opt and r["late"].strip().lower() == "yes" and rid not in base and rid != "RUSH")


for opt in sorted({o for o, _ in key if o != "baseline"}):
    k, a = newly_late(key, opt), newly_late(ans, opt)
    print(f"option {opt}: newly late key={k} answer={a} {'OK' if k == a else 'DIFFERENT'}")
for w in wrong[:40]:
    print("  ", *w)
