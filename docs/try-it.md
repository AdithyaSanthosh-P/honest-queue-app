# Try it in 15 minutes

No accounts, keys or outside services are needed. The app works out every date below itself, and the sample desk's clock is frozen on **Mon 4 Jan 2027**, so your screen should match this page exactly, whatever day you read it.

**You need** a Jira Cloud site with Jira Service Management, and one account that is site admin (to install), Jira admin (to create the sample) and a Jira Service Management agent. The usual owner of a test site has all three. Rovo is optional.

## 1. Install

Open the [installation link](../README.md#try-it), choose your site and approve the permissions.

## 2. Create the sample desk

In Jira: **Settings (gear) → Marketplace apps → Honest Queue** in the left menu. If the left menu is hidden, open it with the button at the top left. Right after install the page may say "Honest Queue is setting up"; it tries again by itself.

Keep "Legal & privacy review desk" and choose **Create sample desk**. In about two minutes you have a service space of its own (key HQSA, or the next free one) with 18 requests in the queue, seven reviewers, their days off, and one rush request waiting.

## 3. Open the queue

Choose **Open the queue**. You see 18 in the queue, none late, 1 waiting for a place. Globex is promised Wed 6 Jan and finishes Tue 5 Jan. In "Reviewers by day", Maya is away on Wed 6 Jan. Remember her.

## 4. Compare

Open **CEO office - Acquisition NDA** and its Honest Queue panel, then **Compare offers**.

| Place | NDA finishes | Globex finishes | Existing promises missed |
|---|---|---|---|
| Put first | Tue 5 Jan | **Thu 7 Jan, late** | 1 |
| Put third | Wed 6 Jan | Tue 5 Jan, on time | 0 |

Both move four other requests. Click **Why Thu 7 Jan?** to see the handoff to Maya and her day off.

![The day-by-day reason Globex finishes on Thursday](images/why.png)

## 5. Try a change

**Try a calendar change → Maya, Wed 6 Jan → Fri 8 Jan → Preview this change.** Now the NDA can go first and Globex still finishes on time, Wed 6 Jan. Nothing was saved, and a preview can't be accepted. Choose **Use recorded calendar** to go back.

![A preview with Maya's day off moved to Friday](images/preview.png)

## 6. Decide

On the place 3 card (badge: Fairest) choose **Choose this offer**, pick "A deal or contract deadline", type any reason, and **Accept**. You get the record: who approved it, why, and the four requests that moved, all still on time.

## 7. Tell the customer

Open **Umbrella - DPA renewal** and its Honest Queue panel. It shows the same decision (Thu 7 Jan to Fri 8 Jan, still on time) and a draft message built only from Umbrella's own dates. Add a date the plan never gave, like "Fri 15 Jan", and press **Save draft**: the app says what must change. Remove it, then **Send to the customer → Send now**. Within about a minute, each moved request also has an internal note.

## 8. Ask from outside Jira, over Atlassian MCP

Outside access is off until an admin turns it on: **Atlassian Administration → Apps → Sites → your site → Connected apps → Honest Queue → View app details → Tools → Enable tools**.

Then connect any MCP client. In Claude Code:

```
claude mcp add --transport http honest-queue https://mcp.atlassian.com/forge/fd1487dd-d25e-4426-9c83-0f8f9d0b618a
```

Sign in and approve Atlassian's consent screen, then ask for:

| Tool | Give it | When |
|---|---|---|
| `list-desk` | the space key, `HQSA` | any time |
| `compare-offers` | the NDA's key, `HQSA-19` | before step 6, so it matches the panel |
| `explain-date` | any request's key | any time |
| `get-decision` | Umbrella's key, `HQSA-4` | after step 6 |
| `promise-stats` | the space key, `HQSA` | any time |

To teach your agent the procedure too, give it [`skills-open/honest-queue/skill.md`](../skills-open/honest-queue/skill.md).

## 9. Ask Rovo (optional)

In Rovo chat choose the **Honest Queue** agent and ask, before accepting: "What happens if we put the CEO NDA first?" Then: "Accept the top offer for me." It is built to refuse, because only a desk lead can approve.

## 10. Clean up

**Settings → Marketplace apps → Honest Queue → Remove sample data.** It deletes only the requests the sample made, and never deletes a space. Create the sample again to start over.
