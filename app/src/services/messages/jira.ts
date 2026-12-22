/**
 * The two Jira calls the customer message makes (wave 2, feature B). Both use scopes the app
 * already has: `read:servicedesk-request` and `write:servicedesk-request`.
 *
 *  - `findSentComment`: the public comment that carries this message's reference line, written by
 *    a desk lead (or whoever last tried to send it). A customer quoting the reference in their own
 *    reply doesn't count, so it can't stop the real message from being sent.
 *  - `postPublicComment`: `POST /rest/servicedeskapi/request/{key}/comment` with `public: true`,
 *    as the signed-in lead, so the customer sees it from the lead.
 */
import { path, type JiraClient, type JiraResult } from '../../jira/client';
import { referenceLine } from './words';

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null);

/** Comments read per page, and the most pages read, when looking for the sent message. */
export const COMMENT_PAGE_SIZE = 100;
export const COMMENT_PAGES = 20;

/** A sent message found in Jira: its ID, the words Jira holds, and who wrote it. */
export interface FoundComment {
  commentId: string;
  body: string;
  authorId: string;
}

/**
 * The public comment holding `reference` written by one of `authors`; `null` when every comment was
 * read and none holds it; `'incomplete'` when the app stopped reading before the end of the list
 * (more than `COMMENT_PAGES` pages), so it can't say the message isn't there (Astra's third review,
 * 8.3). Read as the app.
 */
export async function findSentComment(
  client: JiraClient,
  issueId: string,
  reference: string,
  authors: ReadonlySet<string>,
): Promise<JiraResult<FoundComment | null | 'incomplete'>> {
  const line = referenceLine(reference);
  let status = 200;
  for (let start = 0, page = 0; page < COMMENT_PAGES; page += 1) {
    const params = new URLSearchParams({ public: 'true', internal: 'false', start: String(start), limit: String(COMMENT_PAGE_SIZE) });
    const result = await client.call<unknown>('app', 'GET', path`/rest/servicedeskapi/request/${issueId}/comment?${params}`);
    if (!result.ok) return result;
    status = result.status;
    const data = result.data;
    if (!isObject(data) || !Array.isArray(data.values)) return { ok: false, error: { kind: 'failed', status: result.status, detail: "Jira's list of comments wasn't in the expected shape." } };
    for (const comment of data.values) {
      if (!isObject(comment) || comment.public !== true) continue;
      const author = isObject(comment.author) ? text(comment.author.accountId) : null;
      const body = text(comment.body) ?? '';
      const id = text(comment.id);
      if (id !== null && author !== null && authors.has(author) && body.includes(line)) return { ok: true, status, data: { commentId: id, body, authorId: author } };
    }
    start += data.values.length;
    if (data.values.length === 0 || data.isLastPage === true) return { ok: true, status, data: null };
  }
  return { ok: true, status, data: 'incomplete' };
}

/** Posts `body` as a public comment on the customer request (by its issue ID), as the signed-in user. */
export async function postPublicComment(client: JiraClient, issueId: string, body: string): Promise<JiraResult<{ commentId: string }>> {
  const result = await client.call<unknown>('user', 'POST', path`/rest/servicedeskapi/request/${issueId}/comment`, { body, public: true });
  if (!result.ok) return result;
  const id = isObject(result.data) ? text(result.data.id) : null;
  return id === null ? { ok: false, error: { kind: 'failed', status: result.status, detail: "Jira's reply for the new comment had no ID." } } : { ok: true, status: result.status, data: { commentId: id } };
}
