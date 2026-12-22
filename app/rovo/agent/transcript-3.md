# Transcript 3: "Why does Globex finish on Thursday?"

Asked in Rovo chat on the demo site (development install 5.6.0), with the Honest Queue
agent mentioned, on the sample desk HQSA, 13 Dec 2026. Expected tool: `explain-date`. After a lead accepted the top offer.
Read from the page's accessibility tree; links and @-mentions shown as plain text. The approver's name and
account ID are left out.

**Agent:**

HQSA-2 (Globex - Data sharing agreement) is expected to finish on Thursday, January 7, 2027. Here is the
step-by-step breakdown:

- Legal (1 day):
  - Monday, Jan 4: Waits because Ben is busy with HQSA-1 and Ana is busy with HQSA-19.
  - Tuesday, Jan 5: Ana works on it and finishes this step.
- Privacy (1 day):
  - Wednesday, Jan 6: Waits because Maya is out.
  - Thursday, Jan 7: Maya works on it and finishes the request.

The request was promised for Wednesday, Jan 6, so it is currently late.

**Check: pass.** It names Maya's day off, and every date is in the tool reply.

**Re-run on 5.8.0 (after the no-mentions fix):** same dates and steps, now worded "reviewer Ben", "reviewer
Ana", "reviewer Maya (the only one who can do this step) is out": no @mentions. On 5.6.0 Rovo had shown the
placeholder names as Jira user mentions (@Ben, @Ana, @Maya).
