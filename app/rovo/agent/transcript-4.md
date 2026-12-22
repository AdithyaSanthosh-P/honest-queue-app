# Transcript 4: "Why did Globex's date move?"

Asked in Rovo chat on the demo site (development install 5.6.0), with the Honest Queue
agent mentioned, on the sample desk HQSA, 13 Dec 2026. Expected tool: `get-decision`. After a lead accepted the top offer.
Read from the page's accessibility tree; links and @-mentions shown as plain text. The approver's name and
account ID are left out.

**Agent:**

Globex's date moved because the rush request HQSA-19 (CEO office - Acquisition NDA) was taken at the top of
the queue.

- Approved by: *(the desk lead)* on Dec 13, 2026.
- Reason: CEO deadline for the acquisition; Globex agreed to Thursday.
- Impact: Globex's earliest finish moved from Jan 5 to Jan 7 (2 working days later), making it newly late.
  Starting […] *(cut short in the accessibility tree)*

**Check: pass.** It answers from the saved decision: who, when, the reason as typed, and the move.

**Re-run on 5.8.0:** same answer, same dates; no @mentions of reviewers (only the approving lead, who is a real user, is linked).
