import type { ReservationStatus } from "@/generated/prisma/client";

/**
 * The reservation lifecycle from docs/13 section 5, as data.
 *
 * `ReservationStatus` declares every documented state so that later slices need no enum
 * migration, but most of them are not yet reachable. This table is the single authority on
 * which moves are legal: a transition absent here is refused, so an unimplemented state can
 * never be entered by accident.
 */
export const RESERVATION_FLOW: Readonly<Record<ReservationStatus, readonly ReservationStatus[]>> = {
  // Reserved for the slot-hold step the customer UI will introduce; unreachable today.
  DRAFT: ["CONFIRMED", "EXPIRED"],
  CONFIRMED: ["CHECKED_IN", "CANCELLED", "NO_SHOW"],
  CHECKED_IN: ["COMPLETED", "DISPUTED", "CANCELLED"],
  DISPUTED: ["RESOLVED_COMPLETED", "RESOLVED_CANCELLED"],
  // Terminal states.
  COMPLETED: [],
  CANCELLED: [],
  EXPIRED: [],
  NO_SHOW: [],
  RESOLVED_COMPLETED: [],
  RESOLVED_CANCELLED: [],
} as const;

/**
 * States the implemented transactions can actually produce. Disputes arrive with PR 6; until
 * that transaction exists, nothing may write those states.
 *
 * CHECKED_IN joined with the workshop check-in transaction in PR 5A, COMPLETED with the
 * completion transaction in PR 5B, and NO_SHOW with the two-step arrival-failure flow in
 * PR 5E. Widening this list is deliberate: it is the guard that
 * stops a slice writing a state whose consequences nothing yet handles. COMPLETED earned its
 * place by arriving with the commission accrual that must exist whenever it is written.
 */
export const IMPLEMENTED_STATUSES: readonly ReservationStatus[] = [
  "CONFIRMED",
  "CANCELLED",
  "CHECKED_IN",
  "COMPLETED",
  "NO_SHOW",
];

export function isTerminal(status: ReservationStatus): boolean {
  return RESERVATION_FLOW[status].length === 0;
}

export function canTransition(from: ReservationStatus, to: ReservationStatus): boolean {
  return RESERVATION_FLOW[from].includes(to);
}

/** A legal transition whose target this slice is able to write. */
export function canTransitionNow(from: ReservationStatus, to: ReservationStatus): boolean {
  return canTransition(from, to) && IMPLEMENTED_STATUSES.includes(to);
}

/**
 * Business revision per docs/13 section 5: confirmed is Rev 1, check-in Rev 2, a dispute
 * raised during the visit Rev 3, and settlement Rev 4. Cancellation advances the revision
 * from whatever state it interrupts.
 */
export const RESERVATION_REVISION: Readonly<Record<ReservationStatus, number>> = {
  DRAFT: 1,
  CONFIRMED: 1,
  CHECKED_IN: 2,
  CANCELLED: 2,
  NO_SHOW: 2,
  EXPIRED: 2,
  DISPUTED: 3,
  COMPLETED: 4,
  RESOLVED_COMPLETED: 4,
  RESOLVED_CANCELLED: 4,
} as const;
