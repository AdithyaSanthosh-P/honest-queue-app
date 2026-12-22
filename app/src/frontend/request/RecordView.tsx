/**
 * One decision record (plan T-306): who approved what, why, what moved (before and after), why
 * this place rather than the others on the table, and whether the record has reached each affected Jira request. The same
 * view for the rush request and for every request it moved; read-only for everyone.
 */
import React from 'react';
import { Inline, Lozenge, Stack, Text } from '@forge/react';
import { formatDay, type DecisionRecord } from '../../../shared';
import { requestShort } from '../shared';
import { decisionHeadline, mirrorWords, reasonCategoryWords, recordImpactWords, recordWhyWords, samplePlanWords } from './words';

/** A date the record kept as one that could still change. */
const unsure = (status: string | undefined): boolean => status !== undefined && status !== 'firm';

/**
 * Records from before 22 Dec 2026 carry no status: whether a date was sure is unknown, never taken
 * as sure (Astra's third review, 5.3 #3).
 */
const OLD_RECORD_WORDS = "This record is from before Honest Queue kept whether each date could still change, so it doesn't call any date sure.";
const keptNoStatus = (record: DecisionRecord): boolean =>
  (record.rush !== null && record.rush.earliestFinish !== null && record.rush.status === undefined) || record.impacts.some((impact) => impact.statusAfter === undefined);

export const RecordView = ({ record }: { record: DecisionRecord }) => {
  const category = reasonCategoryWords(record.reasonCategory);
  // Why this place, from the saved record only: what the other places would have broken (final review, 6, A3).
  const why = recordWhyWords(record);
  return (
    <Stack space="space.100">
      <Text weight="semibold">{decisionHeadline(record)}</Text>
      {/* The headline has the real approval day; a sample desk's plan is from its frozen day (Astra's second review, 3.2). */}
      {samplePlanWords(record) !== null && (
        <Text size="small" color="color.text.subtle">
          {samplePlanWords(record)}
        </Text>
      )}
      {record.reason !== '' && <Text>{category === null ? `Reason: ${record.reason}` : `Reason (${category}): ${record.reason}`}</Text>}
      {record.rush !== null && record.rush.earliestFinish !== null && (
        <Text>
          {record.rush.status === undefined
            ? `${requestShort(record.rush)} was planned to finish ${formatDay(record.rush.earliestFinish)}.`
            : `${requestShort(record.rush)} finishes ${formatDay(record.rush.earliestFinish)}${unsure(record.rush.status) ? ', a date that could still change' : record.rush.late ? ', late' : ''}.`}
        </Text>
      )}
      {why !== null && (
        <Stack space="space.050">
          <Text weight="semibold">{why.title}</Text>
          {why.lines.map((line, index) => (
            <Text key={`why-${index}`}>{line}</Text>
          ))}
        </Stack>
      )}
      {record.impacts.length === 0 ? (
        <Text>Nothing else moved.</Text>
      ) : (
        <Stack space="space.050">
          <Text>{record.impacts.length === 1 ? 'What moved:' : `What moved (${record.impacts.length}):`}</Text>
          {record.impacts.map((impact) => (
            <Inline key={impact.requestId} space="space.100" alignBlock="center">
              {impact.newlyLate ? (
                <Lozenge appearance="removed">Newly late</Lozenge>
              ) : impact.promisedDate !== null && impact.lateAfter === false && unsure(impact.statusAfter) ? (
                <Lozenge appearance="default">Could change</Lozenge>
              ) : impact.promisedDate !== null && impact.lateAfter === false && impact.statusAfter === undefined ? (
                <Lozenge appearance="default">Planned on time</Lozenge>
              ) : impact.promisedDate !== null && impact.lateAfter === false ? (
                <Lozenge appearance="success">Still on time</Lozenge>
              ) : null}
              <Text>{recordImpactWords(impact)}</Text>
            </Inline>
          ))}
        </Stack>
      )}
      {record.mirror.map((status) => {
        const { text, appearance } = mirrorWords(status, record.names);
        return (
          <Inline key={status.requestId} space="space.100" alignBlock="center">
            <Lozenge appearance={appearance}>{appearance === 'success' ? 'Recorded' : appearance === 'inprogress' ? 'Copying' : 'Not copied yet'}</Lozenge>
            <Text size="small">{text}</Text>
          </Inline>
        );
      })}
      {keptNoStatus(record) && (
        <Text size="small" color="color.text.subtle">
          {OLD_RECORD_WORDS}
        </Text>
      )}
      <Text size="small" color="color.text.subtle">
        {record.basis}
      </Text>
    </Stack>
  );
};
