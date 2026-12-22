# The sample desk

`desk.json` is the desk a judge gets from "Create sample desk", and the one the video is recorded on. It is its own data, not test set A: set A has Globex late before the rush even arrives, which is not the story.

It runs on a frozen Monday, **4 January 2027**, under the product's rules (whoever starts a step keeps it; work is offered in the listed reviewer order).

## The story, and the test that pins each line

`npm test -- demo-desk` checks every date below.

| # | What happens | Result |
|---|---|---|
| | Before the rush | All 18 requests finish on or before their promised date |
| 1 | Globex (Legal 1 day, then Privacy 1 day, **Maya only**) is promised Wednesday | Finishes **Tuesday** |
| 2 | The rush goes in at the top | The rush finishes Tuesday. Globex's Legal day slips to Tuesday (Ana is on the rush, Ben is on the HR request). Its Privacy day would be Wednesday, but Maya is out Wednesday, so Globex finishes **Thursday** and misses its date. Nobody else becomes late. |
| 3 | Maya's day off moves from Wednesday to Friday (same week, same number of days off) | Globex is back to **Wednesday**, on time |
| 4 | The rush goes in after Globex instead | **Nobody becomes late**, the rush included: it finishes Wednesday, the day it is wanted. |
| 5 | The fairest place | **3rd, just after Globex**, with no promise missed; the top misses one (Globex, Thursday). |

Also checked: "after Globex" is the highest place that makes nobody late (either place above it makes Globex late); three other requests move at the top and still meet their dates (Umbrella, Stark, Pied Piper); and moving Maya's day off changes nothing when there is no rush.

## What is in the file

| Field | Contents |
|---|---|
| `today`, `policy` | The frozen Monday and the rules |
| `reviewers` | Seven named placeholders in four teams, in listed order. They are not tied to real users. |
| `absences` | One full day each, with a short note |
| `holidays` | One company day, Monday 18 January |
| `requests` | 18 requests in queue order: `id`, `summary`, `deadline` (the promised date), `steps`, and a `note` where a step names one reviewer |
| `rush` | The rush request: Legal 1 day (Ana only), then Privacy 1 day, wanted by Wednesday (the same day as Globex, so the place just after Globex keeps every promise; changed from Tuesday on 14 Dec) |
| `story` | The request the story follows, and the one calendar edit |

The `id`s are names for this file only. The seed gives each request a real key on the site and keeps the mapping.

Change any date or step here and the tests will say which line of the story broke.
