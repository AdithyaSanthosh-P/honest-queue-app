"""Random desks, answered by the reference schedulers the test sets were keyed with.

Writes app/eval/fixtures/reference-cases.json. The TypeScript scheduler must give the same
finish date for every request in every case (app/test/scheduler/reference.test.ts).

  any-reviewer rules   -> validation/honest-queue/kernel/schedule.py        (sets A and C)
  owner-keeps-it rules -> validation/honest-queue/set-b-sealed/simulate.py  (set B: alphabetical order)
  owner-keeps-it rules, listed order (what the product ships) -> the same set B code, with each
      reviewer renamed so that alphabetical order is the desk's listed order (review L2-8)

Usage, from the repository root:  python -I app/eval/reference/make_cases.py [cases] [seed]
The same seed always writes the same file.
"""
import csv
import importlib.util
import json
import random
import runpy
import sys
import tempfile
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
KERNEL = ROOT / "validation" / "honest-queue" / "kernel" / "schedule.py"
SET_B = ROOT / "validation" / "honest-queue" / "set-b-sealed" / "simulate.py"
OUT = ROOT / "app" / "eval" / "fixtures" / "reference-cases.json"

CASES = int(sys.argv[1]) if len(sys.argv) > 1 else 150
SEED = int(sys.argv[2]) if len(sys.argv) > 2 else 20261211

TEAMS = ["Legal", "Privacy", "Security", "Finance"]
NAMES = ["Ana", "Ben", "Cy", "Dee", "Eli", "Fay", "Gus", "Hana", "Ivo", "Jo", "Kit", "Lea"]


def steps_text(steps):
    return ">".join(f"{s['team']}[{s['reviewer']}]:{s['days']}" if "reviewer" in s else f"{s['team']}:{s['days']}"
                    for s in steps)


def make_desk(rng):
    today = date(2027, 3, 1) + timedelta(days=rng.randrange(14))  # weekends included on purpose
    teams = rng.sample(TEAMS, rng.randint(2, 4))
    names = rng.sample(NAMES, len(NAMES))
    reviewers = []
    for team in teams:
        for _ in range(rng.randint(1, 3)):
            reviewers.append({"id": names.pop(), "team": team})
    rng.shuffle(reviewers)  # so listed order and alphabetical order differ
    on_team = {t: [r["id"] for r in reviewers if r["team"] == t] for t in teams}

    holidays = sorted({(today + timedelta(days=rng.randrange(15))).isoformat() for _ in range(rng.randint(0, 2))})
    absences = set()
    for r in reviewers:
        for _ in range(rng.randint(0, 4)):
            absences.add(((today + timedelta(days=rng.randrange(20))).isoformat(), r["id"]))

    requests = []
    for n in range(rng.randint(3, 12)):
        steps = []
        for _ in range(rng.randint(1, 3)):
            team = rng.choice(teams)
            step = {"team": team, "days": rng.randint(1, 3)}
            if rng.random() < 0.25:
                step["reviewer"] = rng.choice(on_team[team])
            steps.append(step)
        requests.append({"id": f"Q{n + 1:02d}",
                         "deadline": (today + timedelta(days=rng.randrange(21))).isoformat(),
                         "steps": steps})
    return {"today": today.isoformat(), "reviewers": reviewers,
            "absences": [{"reviewer": who, "date": day} for day, who in sorted(absences)],
            "holidays": holidays, "requests": requests}


def answer_any_reviewer(desk):
    """Run the kernel script on the desk written out in the test sets' CSV layout."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)

        def write(name, header, rows):
            with (tmp / name).open("w", newline="", encoding="utf-8") as f:
                w = csv.writer(f)
                w.writerow(header)
                w.writerows(rows)

        write("reviewers.csv", ["reviewer", "team"], [[r["id"], r["team"]] for r in desk["reviewers"]])
        write("calendar.csv", ["date", "reviewer", "available"],
              [[a["date"], a["reviewer"], "no"] for a in desk["absences"]])
        write("holidays.csv", ["date", "name"], [[d, "Holiday"] for d in desk["holidays"]])
        write("requests.csv", ["request_id", "customer", "rank", "deadline", "steps"],
              [[q["id"], "", i + 1, q["deadline"], steps_text(q["steps"])] for i, q in enumerate(desk["requests"])])
        (tmp / "options.json").write_text(json.dumps({
            "today": desk["today"],
            "rush": {"request_id": "UNUSED", "deadline": desk["today"], "steps": "Legal:1"},
            "options": {}}), encoding="utf-8")
        argv, stdout = sys.argv, sys.stdout
        sys.argv = [str(KERNEL), str(tmp), str(tmp / "options.json"), str(tmp / "answer.csv")]
        sys.stdout = open(tmp / "log.txt", "w", encoding="utf-8")
        try:
            runpy.run_path(str(KERNEL), run_name="__main__")
        finally:
            sys.stdout.close()
            sys.argv, sys.stdout = argv, stdout
        with (tmp / "answer.csv").open(encoding="utf-8") as f:
            return {r["request_id"]: r["finish_date"] for r in csv.DictReader(f)}


def answer_owner_keeps(module, desk):
    """Call set B's simulate() directly, with its opening day and roster end moved to fit the desk."""
    module.OPENING = date.fromisoformat(desk["today"])
    module.END = module.OPENING + timedelta(days=365)
    records = [{"request_id": q["id"], "deadline": q["deadline"], "steps": steps_text(q["steps"])}
               for q in desk["requests"]]
    roster = {r["id"]: r["team"] for r in desk["reviewers"]}
    holidays = {date.fromisoformat(d) for d in desk["holidays"]}
    absences = {(date.fromisoformat(a["date"]), a["reviewer"]) for a in desk["absences"]}
    return {req.code: req.finish.isoformat() for req in module.simulate(records, roster, holidays, absences)}


def answer_owner_keeps_listed(module, desk):
    """Set B's code picks the alphabetically first free reviewer. Prefixing each name with its
    place in the listed order makes that the first listed one, without touching the sealed code."""
    # Set B's code accepts letters only in names, so the prefix is two capitals: AA, AB, AC, ...
    renamed = {r["id"]: chr(65 + index // 26) + chr(65 + index % 26) + r["id"] for index, r in enumerate(desk["reviewers"])}
    listed = {
        "today": desk["today"],
        "reviewers": [{"id": renamed[r["id"]], "team": r["team"]} for r in desk["reviewers"]],
        "absences": [{"reviewer": renamed[a["reviewer"]], "date": a["date"]} for a in desk["absences"]],
        "holidays": desk["holidays"],
        "requests": [{**q, "steps": [{**s, "reviewer": renamed[s["reviewer"]]} if "reviewer" in s else s
                                     for s in q["steps"]]} for q in desk["requests"]],
    }
    return answer_owner_keeps(module, listed)


def main():
    spec = importlib.util.spec_from_file_location("set_b_simulate", SET_B)
    set_b = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = set_b  # dataclasses looks the module up by name
    spec.loader.exec_module(set_b)

    rng = random.Random(SEED)
    cases = []
    for _ in range(CASES):
        desk = make_desk(rng)
        cases.append({"desk": desk,
                      "anyReviewer": answer_any_reviewer(desk),
                      "ownerKeeps": answer_owner_keeps(set_b, desk),
                      "ownerKeepsListed": answer_owner_keeps_listed(set_b, desk)})
    differ = sum(c["anyReviewer"] != c["ownerKeeps"] for c in cases)
    listed_differ = sum(c["ownerKeepsListed"] != c["ownerKeeps"] for c in cases)
    OUT.write_text(json.dumps({"seed": SEED, "cases": cases}, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"{len(cases)} desks, {sum(len(c['desk']['requests']) for c in cases)} requests each way; "
          f"any-reviewer and owner-keeps disagree on {differ} desks; listed and alphabetical order "
          f"disagree on {listed_differ}; wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
