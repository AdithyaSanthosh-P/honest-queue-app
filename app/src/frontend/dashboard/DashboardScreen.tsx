/**
 * The Dashboard tab on the queue page (wave 2, D): how well the desk keeps its promises (against the
 * date first promised), the week-by-week trend, each reviewer's load for the next four weeks, and the
 * requests at risk now. Every figure comes from the `getDashboard` resolver.
 */
import React from 'react';
import { Box, DynamicTable, Heading, Inline, LineChart, Lozenge, ProgressBar, Stack, Text, xcss } from '@forge/react';
import { formatDay, type DeskId, type PromiseDashboard } from '../../../shared';
import { ResultView, useResolver } from '../shared';
import { busiest, loadAppearance, recordHeadline, recordLine, riskAppearance, riskLabel, riskSummary, trendData, trendGapWords } from './words';

const cardStyle = xcss({
  borderRadius: 'border.radius.200',
  boxShadow: 'elevation.shadow.raised',
});

/** One figure in a card: a title, the figure large, and a line of words under it. */
const Card = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <Box backgroundColor="elevation.surface.raised" padding="space.200" xcss={cardStyle}>
    <Stack space="space.100">
      <Text size="small" weight="semibold" color="color.text.subtle">
        {title}
      </Text>
      {children}
    </Stack>
  </Box>
);

/** The dashboard. `compact` (the Jira dashboard gadget) keeps the figures and the trend and leaves the two tables to the desk. */
export const DashboardView = ({ board, compact = false }: { board: PromiseDashboard; compact?: boolean }) => {
  const record = board.record;
  const points = trendData(board.trend);
  const top = busiest(board);
  const gaps = trendGapWords(board.trend);
  const loadHead = {
    cells: [
      { key: 'reviewer', content: 'Reviewer' },
      { key: 'team', content: 'Team' },
      ...board.load.weeks.map((week) => ({ key: week.from, content: week.label })),
    ],
  };
  const loadRows = board.load.rows.map((row) => ({
    key: row.reviewer,
    cells: [
      { key: 'reviewer', content: <Text weight="medium">{board.names.reviewers[row.reviewer] ?? 'A reviewer'}</Text> },
      { key: 'team', content: <Text color="color.text.subtle">{board.names.teams[row.team] ?? ''}</Text> },
      ...row.cells.map((cell, index) => ({
        key: board.load.weeks[index]?.from ?? String(index),
        content: <Lozenge appearance={loadAppearance(cell.level)}>{cell.label}</Lozenge>,
      })),
    ],
  }));
  const riskHead = {
    cells: [
      { key: 'request', content: 'Request' },
      { key: 'why', content: 'Why' },
      { key: 'promised', content: 'Promised' },
      { key: 'plan', content: 'In the plan' },
    ],
  };
  const riskRows = board.atRisk.map((risk) => ({
    key: risk.requestId,
    cells: [
      {
        key: 'request',
        content: (
          <Text>
            {risk.key !== '' && <Text weight="semibold">{risk.key}</Text>}
            {risk.key !== '' ? ` ${risk.title}` : risk.title}
          </Text>
        ),
      },
      { key: 'why', content: <Lozenge appearance={riskAppearance(risk.reason)}>{riskLabel(risk.reason)}</Lozenge> },
      { key: 'promised', content: <Text>{formatDay(risk.promisedDate)}</Text> },
      { key: 'plan', content: <Text>{risk.words}</Text> },
    ],
  }));

  return (
    <Stack space="space.300">
      <Inline spread="space-between" alignBlock="center">
        <Heading as="h2" size="medium">How this desk keeps its promises</Heading>
        {board.isSample && <Lozenge appearance="discovery">Sample history</Lozenge>}
      </Inline>

      <Inline space="space.200" shouldWrap alignBlock="stretch">
        <Card title="Promises kept">
          <Heading as="span" size={record.state === 'ready' ? 'xxlarge' : 'small'}>{recordHeadline(record)}</Heading>
          {record.state === 'ready' && <ProgressBar value={record.percent / 100} appearance="success" ariaLabel={`${record.percent} percent of promises kept`} />}
          <Text size="small">{recordLine(record)}</Text>
        </Card>
        <Card title="At risk now">
          <Heading as="span" size="xxlarge">{String(board.atRisk.length)}</Heading>
          <Text size="small">{riskSummary(board.atRisk)}</Text>
        </Card>
        <Card title="Busiest in the next four weeks">
          <Heading as="span" size="large">{top?.name ?? 'Nobody booked yet'}</Heading>
          <Text size="small">{top?.line ?? 'No reviewer has planned work in the next four weeks.'}</Text>
        </Card>
      </Inline>

      {points.length >= 2 ? (
        <Stack space="space.050">
          <LineChart
            data={points}
            xAccessor="week"
            yAccessor="percent"
            colorAccessor="series"
            height={compact ? 200 : 280}
            title="Promises kept, week by week"
            subtitle="Share of the requests resolved each week that met the date first promised"
          />
          {gaps !== null && (
            <Text size="small" color="color.text.subtle">
              {gaps}
            </Text>
          )}
        </Stack>
      ) : (
        <Text color="color.text.subtle">
          {points.length === 1
            ? 'The week-by-week line needs at least two weeks with resolved requests.'
            : 'The week-by-week trend appears once requests on this desk are resolved.'}
        </Text>
      )}

      {compact ? (
        <Text color="color.text.subtle">Open the desk for the reviewer load and every request at risk.</Text>
      ) : (
        <Stack space="space.300">
          <Stack space="space.100">
            <Heading as="h3" size="small">Reviewer load, next four weeks</Heading>
            <Text size="small" color="color.text.subtle">
              Days of planned work out of the days each reviewer is in. Green has room, yellow is busy, red is fully booked.
            </Text>
            <DynamicTable label="Reviewer load for the next four weeks" head={loadHead} rows={loadRows} emptyView={<Text>No reviewers on this desk yet.</Text>} />
          </Stack>

          <Stack space="space.100">
            <Heading as="h3" size="small">At risk now</Heading>
            {riskRows.length === 0 ? (
              <Text>Nothing at risk: every promised request is planned to finish by its date.</Text>
            ) : (
              <DynamicTable label="Requests at risk" head={riskHead} rows={riskRows} rowsPerPage={10} />
            )}
          </Stack>
        </Stack>
      )}

      <Text size="small" color="color.text.subtlest">
        Kept means resolved on or before the date first promised: moving a due date later doesn't turn a miss into a keep. Load and risk come from today's plan.
      </Text>
    </Stack>
  );
};

/** The tab: asks for the dashboard of one desk. */
export const DashboardScreen = ({ deskId }: { deskId: DeskId }) => {
  const { state, reload } = useResolver('getDashboard', { deskId });
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(board) => <DashboardView board={board} />}
    </ResultView>
  );
};
