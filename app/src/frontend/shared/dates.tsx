import React from 'react';
import { Inline, Lozenge, SectionMessage, Stack, Text } from '@forge/react';
import { EARLIEST_FINISH_HELP, type Clock } from '../../../shared';
import { dateBadges, finishWords, formatDayWithYear, noDateReason, promisedWords, type DateFacts } from './words';

/** The badges for a date: "Late", "Could change", "No date", "Done". Nothing for an on-time firm date. */
export const DateBadges = ({ facts }: { facts: DateFacts }) => dateBadgeElements(facts);

/**
 * The same badges as UI Kit elements only, for a table cell or any other prop slot, where UI Kit
 * can't render our own components (docs/spikes/T-006.md).
 */
export function dateBadgeElements(facts: DateFacts) {
  const badges = dateBadges(facts);
  if (badges.length === 0) return null;
  return (
    <Inline space="space.050">
      {badges.map((badge) => (
        <Lozenge key={badge.text} appearance={badge.appearance}>
          {badge.text}
        </Lozenge>
      ))}
    </Inline>
  );
}

/**
 * One request's earliest finish, its badges, its promise and, when there is no date, why not.
 * "Wed 6 Jan  [Late]  Promised Tue 5 Jan".
 */
export const FinishDate = ({ facts, showReason = true }: { facts: DateFacts; showReason?: boolean }) => {
  const reason = showReason ? noDateReason(facts) : '';
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center">
        <Text weight="semibold">{finishWords(facts)}</Text>
        <DateBadges facts={facts} />
        <Text color="color.text.subtle">{promisedWords(facts.promisedDate)}</Text>
      </Inline>
      {reason !== '' && <Text size="small" color="color.text.subtle">{reason}</Text>}
    </Stack>
  );
};

/** The note under a column of dates, so nobody takes them for promises. */
export const DateBasis = () => (
  <Text size="small" color="color.text.subtle">
    {EARLIEST_FINISH_HELP}
  </Text>
);

/** Words for the frozen-clock banner. Exported for the gallery and tests. */
export function clockBannerWords(clock: Clock): string {
  return `This is the sample desk. Its dates are worked out as if today were ${formatDayWithYear(clock.today)}, so they match the guide and the video on any day.`;
}

/** Shown on every screen of a sample desk, whose clock is frozen. Nothing on a real desk. */
export const ClockBanner = ({ clock }: { clock: Clock }) => {
  if (clock.mode !== 'frozen') return null;
  return (
    <SectionMessage appearance="discovery" title="Sample desk">
      {clockBannerWords(clock)}
    </SectionMessage>
  );
};
