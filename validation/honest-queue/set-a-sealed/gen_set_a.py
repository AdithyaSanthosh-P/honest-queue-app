"""Honest Queue set A: scenario + simulated answer key.
Usage: python -I gen_set_a.py <inputs_dir> <key_path>
"""
import csv, os, sys
from datetime import date, timedelta

INP, KEY = sys.argv[1], sys.argv[2]
os.makedirs(INP, exist_ok=True); os.makedirs(os.path.dirname(KEY), exist_ok=True)
TODAY = date(2027, 1, 4)  # Monday
REVIEWERS = [("Ana", "Legal"), ("Ben", "Legal"), ("Priya", "Privacy"), ("Sam", "Security"), ("Tara", "Security"), ("Fay", "Finance")]
HOLIDAYS = [(date(2027, 1, 18), "Company day")]
ABSENT = [("Priya", date(2027, 1, 6)), ("Sam", date(2027, 1, 7)), ("Ben", date(2027, 1, 8)),
          ("Ana", date(2027, 1, 11)), ("Ana", date(2027, 1, 12)), ("Tara", date(2027, 1, 12)),
          ("Fay", date(2027, 1, 13)), ("Fay", date(2027, 1, 14)), ("Fay", date(2027, 1, 15)),
          ("Priya", date(2027, 1, 20)), ("Priya", date(2027, 1, 21))]
# request_id, customer, rank, deadline, steps, trap
REQ = [
    ("R01", "HR - Contractor policy", 1, "2027-01-06", "Legal:1>Privacy:1", "displaced_by_rush"),
    ("R02", "Globex - Data sharing", 2, "2027-01-06", "Legal:1>Privacy:1", "privacy_absent_wed"),
    ("R03", "Initech - Vendor security", 3, "2027-01-08", "Security:2", ""),
    ("R04", "Umbrella - DPA renewal", 4, "2027-01-12", "Legal[Ana]:2>Privacy:1", "named_reviewer_absent"),
    ("R05", "Finance - Pricing exception", 5, "2027-01-13", "Finance:2>Legal:1", "finance_out_week2"),
    ("R06", "Hooli - Pen test scope", 6, "2027-01-11", "Security:3>Legal:1", ""),
    ("R07", "Stark - MSA redline", 7, "2027-01-08", "Legal:2", ""),
    ("R08", "Wayne - DPIA", 8, "2027-01-15", "Privacy:2>Security:1", ""),
    ("R09", "Soylent - Procurement", 9, "2027-01-19", "Finance:1>Legal:1>Security:1", "holiday_monday"),
    ("R10", "Acme - Subprocessor list", 10, "2027-01-07", "Privacy:1", "already_late"),
    ("R11", "Cyberdyne - Export check", 11, "2027-01-20", "Legal:1>Security:2", ""),
    ("R12", "Tyrell - Retention policy", 12, "2027-01-22", "Privacy:2", "privacy_absent_late"),
    ("R13", "Gringotts - Payment terms", 13, "2027-01-15", "Finance:1", ""),
    ("R14", "Oscorp - NDA", 14, "2027-01-11", "Legal:1", ""),
    ("R15", "Vandelay - Import terms", 15, "2027-01-21", "Legal[Ana]:1>Finance:1", ""),
    ("R16", "Massive - SOC2 review", 16, "2027-01-22", "Security:2>Privacy:1", ""),
    ("R17", "Duff - Marketing consent", 17, "2027-01-19", "Privacy:1>Legal:1", ""),
    ("R18", "Pied Piper - Code escrow", 18, "2027-01-25", "Legal:2>Security:1>Finance:1", ""),
]
RUSH = ("RUSH", "CEO office - Acquisition NDA", None, "2027-01-05", "Legal[Ana]:1>Privacy:1")
OPTIONS = {"A": 1, "B": 3, "C": 9}  # rank given to the rush (it goes just before the request currently at that rank)


def parse(steps):
    out = []
    for s in steps.split(">"):
        team, days = s.split(":")
        who = None
        if "[" in team:
            team, who = team[:-1].split("[")
        out.append([team, who, int(days)])
    return out


def working(d):
    return d.weekday() < 5 and d not in {h for h, _ in HOLIDAYS}


def simulate(reqs):
    """reqs: list of (id, rank, steps_str) ordered by rank. Returns id -> finish date."""
    state = {r[0]: {"steps": parse(r[2]), "i": 0, "done_on": None, "last_step_day": None} for r in reqs}
    order = [r[0] for r in reqs]
    absent = set(ABSENT)
    d, finish = TODAY, {}
    while len(finish) < len(order):
        if working(d):
            busy, worked = set(), set()
            for rid in order:
                s = state[rid]
                if rid in finish:
                    continue
                if s["last_step_day"] is not None and s["last_step_day"] >= d:
                    continue  # previous step finished today; next step starts next working day
                team, who, left = s["steps"][s["i"]]
                for name, t in REVIEWERS:
                    if t != team or name in busy or (name, d) in absent or (who and name != who):
                        continue
                    busy.add(name)
                    s["steps"][s["i"]][2] -= 1
                    if s["steps"][s["i"]][2] == 0:
                        s["i"] += 1
                        s["last_step_day"] = d
                        if s["i"] == len(s["steps"]):
                            finish[rid] = d
                    break
        d += timedelta(days=1)
        if d > TODAY + timedelta(days=120):
            raise SystemExit("did not finish")
    return finish


def run(option):
    reqs = [(r[0], r[2], r[4]) for r in REQ]
    if option != "baseline":
        pos = OPTIONS[option]
        reqs = [x for x in reqs if x[1] < pos] + [("RUSH", pos, RUSH[4])] + [x for x in reqs if x[1] >= pos]
    return simulate(reqs)


deadline = {r[0]: r[3] for r in REQ}; deadline["RUSH"] = RUSH[3]
trap = {r[0]: r[5] for r in REQ}; trap["RUSH"] = "rush"
rows = []
for opt in ["baseline", "A", "B", "C"]:
    fin = run(opt)
    for rid in [r[0] for r in REQ] + (["RUSH"] if opt != "baseline" else []):
        f = fin[rid]
        rows.append([opt, rid, f.isoformat(), "yes" if f.isoformat() > deadline[rid] else "no", trap[rid]])


def w(name, header, data):
    with open(os.path.join(INP, name), "w", newline="", encoding="utf-8") as fh:
        c = csv.writer(fh); c.writerow(header); c.writerows(data)


w("reviewers.csv", ["reviewer", "team"], REVIEWERS)
w("calendar.csv", ["date", "reviewer", "available"], [(d.isoformat(), n, "no") for n, d in sorted(ABSENT, key=lambda x: x[1])])
w("holidays.csv", ["date", "name"], [(d.isoformat(), n) for d, n in HOLIDAYS])
w("requests.csv", ["request_id", "customer", "rank", "deadline", "steps"], [r[:5] for r in REQ])
with open(os.path.join(INP, "policy.md"), "w", encoding="utf-8") as fh:
    fh.write("""# Review desk scheduling rules

1. Working days are Monday to Friday, except company holidays. Nobody works on other days.
2. Each request goes through its steps in order. A step like `Legal:2` needs two working days of one Legal reviewer's time. The days don't have to be consecutive or done by the same person, unless the step names a reviewer (`Legal[Ana]:1`), in which case only that person can do it.
3. A reviewer works on one step per day and finishes that day's work that day. A step can't have two reviewers on the same day.
4. A step can start on the working day after the previous step finished, not the same day.
5. Each morning, each team goes down the queue in rank order (rank 1 first). Each step that is ready gets the first free reviewer who can do it, taking reviewers in the order listed in `reviewers.csv`. Absent reviewers are not free.
6. A request's finish date is the day its last step is finished. It is late if that is after its deadline.
""")
with open(os.path.join(INP, "question.md"), "w", encoding="utf-8") as fh:
    fh.write(f"""# Rush request

Today is Monday 4 January 2027. Nothing in the queue has started.

The CEO's office wants **RUSH** (CEO office - Acquisition NDA) accepted today: steps `{RUSH[4]}`, deadline {RUSH[3]}.

Compare three options against not accepting it (`baseline`):

- **A:** RUSH goes in at rank 1, ahead of everything.
- **B:** RUSH goes in at rank 3, just ahead of the request currently ranked 3 (everything from there moves down one).
- **C:** RUSH goes in at rank 9, just ahead of the request currently ranked 9.

For each option, the desk lead needs every request's finish date and whether it is late, so they can see which customers the rush would push past their deadlines.
""")
with open(KEY, "w", newline="", encoding="utf-8") as fh:
    c = csv.writer(fh); c.writerow(["option", "request_id", "finish_date", "late", "trap"]); c.writerows(rows)
from collections import Counter
print(Counter((r[0], r[3]) for r in rows))
for opt in ["A", "B", "C"]:
    base = {r[1]: r[3] for r in rows if r[0] == "baseline"}
    print(opt, "newly late:", [r[1] for r in rows if r[0] == opt and r[3] == "yes" and base.get(r[1]) == "no"], "rush late:", [r[3] for r in rows if r[0] == opt and r[1] == "RUSH"])
