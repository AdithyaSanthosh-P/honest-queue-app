/**
 * "Pick a date that keeps everyone's promise" (wave 2, E): the requester of a request on a desk
 * picks one of a few dates the plan can keep without anyone else newly missing a promise, and a
 * desk lead confirms it. The customer never moves the queue; the lead does, on Confirm.
 *
 * Only the request's reporter (the customer who raised it, or for whom it was raised) gets offers
 * or may pick; anyone else gets the same NOT_VISIBLE as for a request they can't see. Replies hold
 * the customer's own dates and opaque tokens: never a place in the queue, another request, a
 * reviewer or a reason. Threat model: `docs/security/portal-slots.md`.
 */
import type { IsoDate, IsoDateTime } from './dates';

/** One date the customer may pick. `token` is opaque, single-use and expires (`SlotOffers.expiresAt`). */
export interface SlotOffer {
  token: string;
  date: IsoDate;
}

/** Why no dates are offered, in words the portal shows (`SLOT_WORDS`). */
export type NoSlotsReason = 'not-on-desk' | 'no-steps' | 'done' | 'none-safe';

export type SlotOffers =
  | { state: 'offers'; offers: SlotOffer[]; expiresAt: IsoDateTime }
  | { state: 'none'; reason: NoSlotsReason }
  /** The customer already picked: waiting for the desk, or confirmed. */
  | { state: 'picked'; date: IsoDate; status: 'pending' | 'confirmed' };

export interface SlotPicked {
  state: 'pending';
  date: IsoDate;
}

/** What a desk lead sees on the request panel. */
export type SlotPickView =
  | { state: 'none' }
  | {
      state: 'pending' | 'confirmed' | 'declined';
      date: IsoDate;
      pickedAt: IsoDateTime;
      /** For a pending pick: whether the date can still be kept with nobody else newly late, checked now. */
      stillSafe: boolean | null;
      /** For a pending pick: whether confirming moves the request up the queue (otherwise only its promise is set). */
      moves: boolean | null;
      /** The desk's revision this view was worked out on: sent back with Confirm, so the lead confirms what they saw. */
      deskRevision: number;
      /**
       * Which pick this is: sent back with Confirm or Decline, so a tab left open never acts on a
       * different pick the customer made after a decline (second final review, 5.3).
       */
      pickId: string;
    };

export type SlotDecision = 'confirm' | 'decline';

/** At most this many dates are offered at once. */
export const MAX_SLOT_OFFERS = 4;
/** How long offered dates may be picked. */
export const SLOT_OFFER_MINUTES = 15;
/** At most this many offer lists per request in `SLOT_RATE_WINDOW_MINUTES`; after that, the last list is shown again. */
export const SLOT_LISTS_PER_WINDOW = 5;
export const SLOT_RATE_WINDOW_MINUTES = 10;

/** The portal's words. Plain, about the customer's own request only. */
export const SLOT_WORDS = {
  heading: "Pick a date that keeps everyone's promise",
  intro: "These dates work without making anyone else's request late. Pick one and the desk will confirm it.",
  expires: 'These dates hold for 15 minutes.',
  picked: (date: string) => `You picked ${date}. The desk will confirm it.`,
  confirmed: (date: string) => `The desk confirmed ${date}.`,
  stale: "That date isn't free any more. Here are the dates that work now.",
  none: {
    'not-on-desk': '',
    'no-steps': "Dates can be offered once the desk has planned this request's review.",
    done: '',
    'none-safe': "No date can be offered right now without making someone else's request late. The desk will keep you posted.",
  } satisfies Record<NoSlotsReason, string>,
  wait: 'Too many tries. Please wait a few minutes and look again.',
} as const;
