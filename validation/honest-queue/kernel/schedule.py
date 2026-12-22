"""Fixed-rules scheduler ("kernel") for the Honest Queue tests.

Reads tidy inputs in the SCHEMA.md format and applies set A's policy.md exactly.
No AI in here: same inputs always give the same answer.

Usage: python -I schedule.py <inputs_dir> <options.json> <answer.csv>

options.json:
{"today": "2027-01-04",
 "rush": {"request_id": "RUSH", "deadline": "2027-01-05", "steps": "Legal[Ana]:1>Privacy:1"},
 "options": {"A": {"before": "FIRST"}, "B": {"before": "<request_id>"}}}
"""
import csv, json, sys
from datetime import date, timedelta

INP, OPT, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
opt = json.load(open(OPT, encoding="utf-8"))
TODAY = date.fromisoformat(opt["today"])


def rd(name):
    with open(f"{INP}/{name}", encoding="utf-8-sig") as f:
        return [{k.strip(): (v or "").strip() for k, v in r.items()} for r in csv.DictReader(f)]


REVIEWERS = [(r["reviewer"], r["team"]) for r in rd("reviewers.csv")]
ABSENT = {(r["reviewer"], date.fromisoformat(r["date"])) for r in rd("calendar.csv") if r.get("available", "no").lower() == "no"}
HOLIDAYS = {date.fromisoformat(r["date"]) for r in rd("holidays.csv")}
REQ = sorted(rd("requests.csv"), key=lambda r: float(r["rank"]))
DEADLINE = {r["request_id"]: r["deadline"] for r in REQ}
DEADLINE[opt["rush"]["request_id"]] = opt["rush"]["deadline"]


def parse(steps):
    out = []
    for s in steps.split(">"):
        team, days = s.strip().rsplit(":", 1)
        who = None
        if "[" in team:
            team, who = team.rstrip("]").split("[")
        out.append([team.strip(), who.strip() if who else None, int(days)])
    return out


def working(d):
    return d.weekday() < 5 and d not in HOLIDAYS


def simulate(queue):
    state = {rid: {"steps": parse(steps), "i": 0, "last": None} for rid, steps in queue}
    finish, d = {}, TODAY
    while len(finish) < len(queue):
        if working(d):
            busy = set()
            for rid, _ in queue:
                s = state[rid]
                if rid in finish or (s["last"] is not None and s["last"] >= d):
                    continue
                team, who, _left = s["steps"][s["i"]]
                for name, t in REVIEWERS:
                    if t != team or name in busy or (name, d) in ABSENT or (who and name != who):
                        continue
                    busy.add(name)
                    s["steps"][s["i"]][2] -= 1
                    if s["steps"][s["i"]][2] == 0:
                        s["i"] += 1
                        s["last"] = d
                        if s["i"] == len(s["steps"]):
                            finish[rid] = d
                    break
        d += timedelta(days=1)
        if d > TODAY + timedelta(days=365):
            raise SystemExit("schedule did not finish within a year: check the inputs")
    return finish


base = [(r["request_id"], r["steps"]) for r in REQ]
rows = []
runs = {"baseline": base}
rush = (opt["rush"]["request_id"], opt["rush"]["steps"])
for label, o in opt["options"].items():
    if o["before"] == "FIRST":
        runs[label] = [rush] + base
    else:
        ids = [r[0] for r in base]
        if o["before"] not in ids:
            raise SystemExit(f"option {label}: request {o['before']} is not in requests.csv")
        i = ids.index(o["before"])
        runs[label] = base[:i] + [rush] + base[i:]
for label, queue in runs.items():
    fin = simulate(queue)
    for rid, _ in queue:
        rows.append([label, rid, fin[rid].isoformat(), "yes" if fin[rid].isoformat() > DEADLINE[rid] else "no"])
with open(OUT, "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f)
    w.writerow(["option", "request_id", "finish_date", "late"])
    w.writerows(rows)
print(f"{len(rows)} rows written")
