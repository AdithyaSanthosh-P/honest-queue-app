/**
 * Every state the kit can show, on one page (plan T-301's "storybook-style page"). It needs no
 * back end: each state is built from fixed data. The Get started page shows it in the
 * development environment only; the tests render it to check every state is there.
 */
import React from 'react';
import { Heading, Stack, Text } from '@forge/react';
import { ERROR_CODES, type AppError, type Clock } from '../../../shared';
import {
  AskRovoButton,
  ClockBanner,
  DateBasis,
  EMPTY_WORDS,
  EmptyMessage,
  ErrorState,
  FinishDate,
  Loading,
  type DateFacts,
  type Surface,
} from '../shared';

const SURFACES: Surface[] = ['start', 'desk', 'request', 'portal'];

/** One example of each date a request can have. */
export const SAMPLE_DATES: Readonly<Record<string, DateFacts>> = {
  'on time': { status: 'firm', finish: '2027-01-05', promisedDate: '2027-01-06', late: false },
  late: { status: 'firm', finish: '2027-01-07', promisedDate: '2027-01-06', late: true },
  'could change': { status: 'uncertain', finish: '2027-01-08', promisedDate: '2027-01-12', late: false },
  'no date': { status: 'none', finish: null, promisedDate: null, late: null, missing: [{ request: 'R', step: 1, what: 'size' }] },
  'past the horizon': { status: 'past-horizon', finish: null, promisedDate: '2027-01-29', late: null, lastDay: '2028-01-04' },
  done: { status: 'done', finish: null, promisedDate: '2027-01-06', late: null },
};

const FROZEN: Clock = { mode: 'frozen', today: '2027-01-04' };

function sampleError(code: AppError['code']): AppError {
  return { code, message: '' };
}

/** Each section has a heading and what it shows; nothing in here is empty. */
export const KitGallery = ({ onAction = () => undefined }: { onAction?: () => void }) => (
  <Stack space="space.300">
    <Heading as="h2" size="medium">
      Honest Queue: every state
    </Heading>

    <Heading as="h3" size="small">
      The frozen clock
    </Heading>
    <ClockBanner clock={FROZEN} />

    <Heading as="h3" size="small">
      Dates
    </Heading>
    {Object.entries(SAMPLE_DATES).map(([name, facts]) => (
      <Stack key={name} space="space.050">
        <Text size="small" color="color.text.subtlest">
          {name}
        </Text>
        <FinishDate facts={facts} />
      </Stack>
    ))}
    <DateBasis />

    <Heading as="h3" size="small">
      Loading
    </Heading>
    {SURFACES.map((surface) => (
      <Loading key={surface} surface={surface} />
    ))}

    <Heading as="h3" size="small">
      Empty
    </Heading>
    {SURFACES.map((surface) => (
      <EmptyMessage key={surface} header={EMPTY_WORDS[surface]} />
    ))}

    {SURFACES.map((surface) => (
      <Stack key={surface} space="space.150">
        <Heading as="h3" size="small">
          {`Errors on the ${surface} screen`}
        </Heading>
        {ERROR_CODES.map((code) => (
          <ErrorState key={code} error={sampleError(code)} surface={surface} onRetry={onAction} onSetUp={onAction} />
        ))}
      </Stack>
    ))}

    <Heading as="h3" size="small">
      Rovo on (the button) and off (nothing)
    </Heading>
    <AskRovoButton enabled open={onAction} />
    <AskRovoButton enabled={false} open={onAction} />
  </Stack>
);
