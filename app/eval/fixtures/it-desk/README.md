# The IT change desk (second sample desk)

`desk.json` is the second desk "Create sample desk" can build, picked on Get started as **IT change desk**. It shows that Honest Queue is not only for legal teams: the same promise problem, on a change desk. The legal and privacy desk (`../demo-desk/`) stays the default and the one the video is recorded on.

It runs on the same frozen Monday, **4 January 2027**, under the product's rules (whoever starts a step keeps it; work is offered in the listed reviewer order). Teams: Security, Ops, Network and Change Advisory. The requests are what a change desk sees: firewall changes, access requests, network and ops work, and a production deploy window.

## The story, and the test that pins each line

`npm test -- it-desk` checks every date below.

| # | What happens | Result |
|---|---|---|
| | Before the patch | All 18 requests finish on or before their promised date |
| 1 | The orders database migration (Security 1 day, then Ops 1 day, **Mei only**: she wrote the runbook) is promised for its Wednesday window | Finishes **Tuesday** |
| 2 | The urgent VPN gateway patch (Security 1 day, Elena only, then Ops 1 day, wanted Tuesday) goes in at the top | The patch finishes Tuesday. The migration's Security day slips to Tuesday (Elena is on the patch, Ravi on the payments firewall rule). Its Ops day would be Wednesday, but Mei is out Wednesday, so the migration finishes **Thursday** and misses its window. Nobody else becomes late. |
| 3 | Mei's day off moves from Wednesday to Friday (same week, same number of days off) | The migration is back to **Wednesday**, on time |
| 4 | The patch goes in after the migration instead | **Nobody becomes late.** The patch lands Wednesday, a day later than wanted. |

Also checked: "after the migration" is the highest place that makes nobody late; three other requests move at the top and still meet their dates (the analytics read access, single sign-on for the HR system, the billing release window); and moving Mei's day off changes nothing when there is no patch.

## How it was made

Each request has the same steps, sizes and dates as one request of the legal desk, under an IT team and title, so the story's dates are known to hold; the test then checks them on this file as it stands. No name, title or note is shared with the legal desk (also checked).

The `id`s are names for this file only. The seed gives each request a real key on the site and keeps the mapping. Change any date or step and the tests say which line of the story broke.
