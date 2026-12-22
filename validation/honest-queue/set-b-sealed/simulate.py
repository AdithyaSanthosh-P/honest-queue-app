"""Rebuild the October desk answer key from the adjacent set-b inputs."""
import csv
import re
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
INPUT = HERE.parent / "set-b" / "inputs"
OPENING = date(2026, 10, 5)
END = date(2026, 10, 30)
COVER = (date(2026, 10, 6), "Mina")


def read_csv(name):
    with (INPUT / name).open(encoding="utf-8", newline="") as stream:
        return list(csv.DictReader(stream))


@dataclass(frozen=True)
class Step:
    team: str
    owner: str | None
    days: int


@dataclass
class Request:
    code: str
    due: date
    steps: list[Step]
    index: int = 0
    owner: str | None = None
    remaining: int = 0
    finish: date | None = None
    marks: set[str] = field(default_factory=set)

    @classmethod
    def from_row(cls, row):
        steps = []
        for part in row["steps"].split(">"):
            m = re.fullmatch(r"([A-Za-z]+)(?:\[([A-Za-z]+)\])?:(\d+)", part)
            if not m or int(m[3]) < 1:
                raise ValueError(part)
            steps.append(Step(m[1], m[2], int(m[3])))
        return cls(row["request_id"], date.fromisoformat(row["deadline"]), steps)


def table_rows(question):
    for line in question.splitlines():
        if line.startswith("|"):
            yield [c.strip() for c in line.strip("|").split("|")]


def simulate(records, roster, holidays, absences):
    queue = [Request.from_row(row) for row in records]
    day = OPENING
    while day <= END:
        if day.weekday() < 5 and day not in holidays:
            held = {req.owner for req in queue if req.owner}
            present = {r for r in roster if (day, r) not in absences}
            free = present - held
            for req in queue:
                if req.owner or req.finish:
                    continue
                step = req.steps[req.index]
                if step.owner:
                    if roster[step.owner] != step.team:
                        raise ValueError(step)
                    if step.owner not in free:
                        if any(roster[r] == step.team for r in free):
                            req.marks.add("named reviewer unavailable")
                        continue
                    owner = step.owner
                else:
                    owner = min((r for r in free if roster[r] == step.team), default=None)
                    if owner is None:
                        continue
                free.remove(owner)
                req.owner = owner
                req.remaining = step.days

            for req in queue:
                if req.owner is None:
                    continue
                if req.owner not in present:
                    req.marks.add("owner absent mid-step")
                    continue
                req.remaining -= 1
                if req.remaining:
                    continue
                req.owner = None
                req.index += 1
                if req.index == len(req.steps):
                    req.finish = day
                elif req.steps[req.index].team == req.steps[req.index - 1].team:
                    req.marks.add("consecutive same-team steps")
        day += timedelta(days=1)
    if any(req.finish is None for req in queue):
        raise ValueError("Roster ends before all work finishes")
    return queue


def main():
    roster = {r["reviewer"]: r["team"] for r in read_csv("reviewers.csv")}
    holidays = {date.fromisoformat(r["date"]) for r in read_csv("holidays.csv")}
    absences = {(date.fromisoformat(r["date"]), r["reviewer"]) for r in read_csv("calendar.csv")}
    original = sorted(read_csv("requests.csv"), key=lambda r: int(r["rank"]))
    tables = list(table_rows((INPUT / "question.md").read_text(encoding="utf-8")))
    rush = next(dict(zip(("request_id", "customer", "deadline", "steps"), cells))
                for cells in tables if cells[0].startswith("RD-"))
    plans = [cells for cells in tables if len(cells) == 3 and
             (cells[1] == "declined" or cells[1].isdigit())]
    baseline_late = set()
    output = []
    for label, rank, calendar in plans:
        records = original.copy()
        if rank != "declined":
            records.insert(int(rank) - 1, rush)
        if calendar not in {"listed", "with Mina on 6 October"}:
            raise ValueError(calendar)
        days_off = absences if calendar == "listed" else absences - {COVER}
        for req in simulate(records, roster, holidays, days_off):
            late = req.finish > req.due
            if label == "baseline" and late:
                baseline_late.add(req.code)
            if req.code in baseline_late and late:
                req.marks.add("already late in baseline")
            output.append([label, req.code, req.finish.isoformat(), "yes" if late else "no",
                           " | ".join(sorted(req.marks))])
    with (HERE / "answer-key.csv").open("w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(["option", "request_id", "finish_date", "late", "trap"])
        writer.writerows(output)


if __name__ == "__main__":
    main()
