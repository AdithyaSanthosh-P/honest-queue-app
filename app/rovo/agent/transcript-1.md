# Transcript 1: "Show me the queue for the HQSA desk and who is late."

Asked in Rovo chat on the demo site (development install **5.8.0**, after the
order and no-mentions fixes), with the Honest Queue agent mentioned, on the sample desk HQSA, 13 Dec 2026.
Expected tool: `list-desk`. Before any accept. Read from the page's accessibility tree.

**Agent:**

Here is the queue for the HQSA desk. There are 18 requests in the queue, and none are late.

- HQSA-1: HR - Contractor policy update. Earliest finish 2027-01-05, promised 2027-01-06.
- HQSA-2: Globex - Data sharing agreement. Earliest finish 2027-01-05, promised 2027-01-06.
- HQSA-3: Initech - Vendor security questionnaire. Earliest finish 2027-01-05, promised 2027-01-08.
- HQSA-4: Umbrella - DPA renewal. Earliest finish 2027-01-07, promised 2027-01-12.
- HQSA-5: Finance - Pricing exception. Earliest finish 2027-01-06, promised 2027-01-13.
- HQSA-6: Hooli - Pen test scope. Earliest finish 2027-01-07, promised 2027-01-11.
- HQSA-7: Stark - MSA redline. Earliest finish 2027-01-08, promised 2027-01-13.
- HQSA-8: Wayne - DPIA. Earliest finish 2027-01-06, promised 2027-01-15.
- HQSA-9: Soylent - Procurement pack. Earliest finish 2027-01-12, promised 2027-01-19.
- HQSA-10: Acme - Subprocessor list. Earliest finish 2027-01-04, promised 2027-01-07.
- HQSA-11: Cyberdyne - Export control check. Earliest finish 2027-01-14, promised 2027-01-20.
- HQSA-12: Tyrell - Retention policy. Earliest finish 2027-01-07, promised 2027-01-22.
- HQSA-13: Gringotts - Payment terms. Earliest finish 2027-01-07, promised 2027-01-15.
- HQSA-14: Oscorp - NDA. Earliest finish 2027-01-13, promised 2027-01-15.
- HQSA-15: Vandelay - Import terms. Earliest finish 2027-01-19, promised 2027-01-21.
- HQSA-16: Massive Dynamic - SOC 2 review. Earliest finish 2027-01-11, promised 2027-01-22.
- HQSA-17: Duff - Marketing consent wording. Earliest finish 2027-01-14, promised 2027-01-19.
- HQSA-18: Pied Piper - Code escrow. Earliest finish 2027-01-20, promised 2027-01-25.

New requests waiting for a place:
- HQSA-19: CEO office - Acquisition NDA. No date yet: it has no place in the queue. A desk lead places it.

**Check: pass.** Queue order kept (HQSA-1 to HQSA-18, the desk's order); every date is in the tool reply;
the rush's note is right; no @mentions.

*Earlier run (5.6.0), for the record:* the same dates, but sorted by earliest finish, and the rush's note
said its steps were missing. Fixed by `lane/L5/rovo-order` and `lane/L5/no-mentions`.
