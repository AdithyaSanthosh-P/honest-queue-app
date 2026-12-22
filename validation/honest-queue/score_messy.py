"""Score every run on the messy set and report how much the runs agree.

Usage: python -I score_messy.py <key.csv> <hazards.json> <results_dir> <prefix>
Each run is <results_dir>/<prefix>-NN/answer.csv.
"""
import csv, glob, json, os, re, sys
from collections import Counter

key_p, haz_p, res, prefix = sys.argv[1:5]
key = {(r["option"], r["request_id"]): r for r in csv.DictReader(open(key_p, encoding="utf-8"))}
haz = json.load(open(haz_p))
ISO = re.compile(r"^\d{4}-\d{2}-\d{2}$")
sigs, perfect = [], 0
for d in sorted(glob.glob(os.path.join(res, prefix + "-*"))):
    p = os.path.join(d, "answer.csv")
    if not os.path.exists(p):
        print(f"{os.path.basename(d)}: no answer.csv")
        continue
    ans = {}
    for r in csv.DictReader(open(p, encoding="utf-8-sig")):
        r = {(k or "").strip(): (v or "").strip() for k, v in r.items()}
        ans[(r.get("option", ""), r.get("request_id", ""))] = r
    dates = sum(1 for k, r in key.items() if ans.get(k, {}).get("finish_date") == r["finish_date"])
    lates = sum(1 for k, r in key.items() if ans.get(k, {}).get("late", "").lower() == r["late"])
    wrong = sorted({k[1] for k, r in key.items() if ans.get(k, {}).get("finish_date") != r["finish_date"] or ans.get(k, {}).get("late", "").lower() != r["late"]})
    excluded_in = sorted({rid for (o, rid), r in ans.items() if rid in haz["excluded"] and ISO.match(r.get("finish_date", ""))})
    tbd_dated = sorted({rid for (o, rid), r in ans.items() if rid in haz["no_estimate"] and ISO.match(r.get("finish_date", ""))})
    ok = dates == len(key) and lates == len(key) and not excluded_in and not tbd_dated
    perfect += ok
    sigs.append(tuple(sorted((k, ans.get(k, {}).get("finish_date"), ans.get(k, {}).get("late", "").lower()) for k in key)))
    print(f"{os.path.basename(d)}: dates {dates}/{len(key)}, late flags {lates}/{len(key)}"
          + (f", scheduled tickets it should have dropped: {excluded_in}" if excluded_in else "")
          + (f", gave a date for the unsized ticket: {tbd_dated}" if tbd_dated else "")
          + (f", wrong on: {wrong}" if wrong else "")
          + ("  PERFECT" if ok else ""))
n = len(sigs)
c = Counter(sigs)
print(f"\n{prefix}: {perfect}/{n} runs fully right; {len(c)} different answers across {n} runs; largest group that agree: {max(c.values()) if c else 0}")
