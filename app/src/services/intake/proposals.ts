/** Reading saved proposals (plan T-207), shared by the intake service and the desk's screens. */
import type { Proposal, ProposalSource, TextSpan } from '../../../shared/intake';
import { readIssueText } from '../../jira/adapters';
import type { JiraClient } from '../../jira/client';
import type { Row } from '../../../shared/schema';
import type { Tables } from '../../store/tables';

/** A saved proposal as the screens read it. */
export function proposalOf(row: Row<'proposals'>): Proposal {
  return {
    id: row.proposal_id,
    request: row.issue_id,
    source: row.source as ProposalSource,
    status: row.status as Proposal['status'],
    steps: row.steps_json,
    confidence: row.confidence_pct === null ? null : row.confidence_pct / 100,
    unread: row.unread_json,
    createdBy: row.created_by,
    createdAt: row.created_at,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
  };
}

/** The newest pending proposal for each request on a desk. */
export async function pendingProposals(tables: Pick<Tables, 'proposals'>, deskId: string): Promise<Map<string, Row<'proposals'>>> {
  const pending = (await tables.proposals.find({ desk_id: deskId, status: 'pending' })).sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
  return new Map(pending.map((row) => [row.issue_id, row]));
}


const fromComment = (span: TextSpan) => span.source.kind === 'comment';

/** The comments of a request Jira shows the signed-in user; none when Jira can't be asked (fail closed). */
async function commentsShownTo(jira: JiraClient, issueId: string): Promise<Set<string>> {
  const text = await readIssueText(jira, issueId);
  return new Set(text.ok ? text.data.comments.map((comment) => comment.id) : []);
}

/**
 * A request's confirmed steps as the person looking may see them (second final review, 5.1 #3):
 * a quote from a comment stays only if Jira shows that comment to them, as for a proposal. The step
 * itself always stays. For a request the caller can open; one they can't is masked whole.
 */
export async function withCommentQuotesShown<R extends { requestId: string; steps: ReadonlyArray<{ citations: TextSpan[] }> }>(jira: JiraClient, row: R): Promise<R> {
  if (!row.steps.some((step) => step.citations.some(fromComment))) return row;
  const visible = await commentsShownTo(jira, row.requestId);
  const shown = (span: TextSpan) => span.source.kind !== 'comment' || visible.has(span.source.commentId);
  return { ...row, steps: row.steps.map((step) => ({ ...step, citations: step.citations.filter(shown) })) };
}

/**
 * The proposal as the person looking may see it (review of T-207, 2). A step read from a comment is
 * shown only if Jira shows that comment to them: a restricted comment's quote never reaches someone
 * outside its group. If Jira can't be asked, every comment-based quote is left out (fail closed).
 */
export async function visibleToViewer(jira: JiraClient, proposal: Proposal): Promise<Proposal> {
  const usesComments = proposal.steps.some((step) => step.citations.some(fromComment)) || proposal.unread.some((item) => fromComment(item.span));
  if (!usesComments) return proposal;
  const visible = await commentsShownTo(jira, proposal.request);
  const shown = (span: TextSpan) => span.source.kind !== 'comment' || visible.has(span.source.commentId);
  return {
    ...proposal,
    steps: proposal.steps.map((step) => ({ ...step, citations: step.citations.filter(shown) })).filter((step) => step.citations.length > 0),
    unread: proposal.unread.filter((item) => shown(item.span)),
  };
}
