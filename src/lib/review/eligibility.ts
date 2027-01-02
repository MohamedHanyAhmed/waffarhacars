import type { ReservationStatus } from "@/generated/prisma/client";

/**
 * Who may review a visit, and until when.
 *
 * Pure and free of database imports so the rule can be reasoned about and tested on its own:
 * what makes a review *verified* is that it is governed by what actually happened, not by who
 * reached the form.
 */

/**
 * The states a visit can be reviewed from.
 *
 * `RESOLVED_COMPLETED` belongs here with `COMPLETED`: a dispute decided in the workshop's favour
 * is still a visit that happened, and excluding it would silence exactly the customers with most
 * to say. `RESOLVED_CANCELLED` and `NO_SHOW` do not -- there is nothing to review in a visit that
 * never took place. A test derives this list from RESERVATION_FLOW rather than trusting it.
 */
export const REVIEWABLE_STATUSES: readonly ReservationStatus[] = [
  "COMPLETED",
  "RESOLVED_COMPLETED",
];

/**
 * How long after a visit a review may still be left.
 *
 * Long enough to learn whether the repair held, short enough that the review still describes the
 * visit rather than the year since. A product decision, not a tuning knob.
 */
export const REVIEW_WINDOW_DAYS = 30;

export function reviewDeadline(completedAt: Date): Date {
  return new Date(completedAt.getTime() + REVIEW_WINDOW_DAYS * 86_400_000);
}

/**
 * Whether the window is still open. Inclusive at the boundary: on the last millisecond the
 * customer still has it, the same way the no-show grace period favours the customer.
 */
export function isWithinReviewWindow(completedAt: Date, now: Date): boolean {
  return now.getTime() <= reviewDeadline(completedAt).getTime();
}

export function isReviewableStatus(status: ReservationStatus): boolean {
  return REVIEWABLE_STATUSES.includes(status);
}

export type ReviewableVisit = {
  status: ReservationStatus;
  customerUserId: string;
  completedAt: Date | null;
  /** Whether the customer holds, or has held, a staff account at the workshop visited. */
  worksAtProvider: boolean;
};

export type ReviewRefusal =
  | "NOT_YOUR_RESERVATION"
  | "WORKS_AT_PROVIDER"
  | "RESERVATION_NOT_REVIEWABLE"
  | "REVIEW_WINDOW_CLOSED";

/**
 * Why this person may not review this visit, or null if they may.
 *
 * Ownership is checked first and deliberately: a stranger must not learn from the error whether
 * the visit is complete, or even whether it exists.
 */
export function reviewRefusal(
  visit: ReviewableVisit,
  actorUserId: string,
  now: Date
): ReviewRefusal | null {
  if (visit.customerUserId !== actorUserId) return "NOT_YOUR_RESERVATION";
  // Staff can book and close their own visit, so completion alone does not make theirs a
  // customer's opinion.
  if (visit.worksAtProvider) return "WORKS_AT_PROVIDER";
  if (!isReviewableStatus(visit.status)) return "RESERVATION_NOT_REVIEWABLE";
  // A reviewable status with no completion record would mean the visit closed without one,
  // which nothing can produce; treated as not reviewable rather than assumed to be now.
  if (!visit.completedAt) return "RESERVATION_NOT_REVIEWABLE";
  if (!isWithinReviewWindow(visit.completedAt, now)) return "REVIEW_WINDOW_CLOSED";
  return null;
}

/** Seconds left to review, or zero once the window has closed. For a screen to show. */
export function secondsLeftToReview(completedAt: Date, now: Date): number {
  return Math.max(0, Math.floor((reviewDeadline(completedAt).getTime() - now.getTime()) / 1000));
}
