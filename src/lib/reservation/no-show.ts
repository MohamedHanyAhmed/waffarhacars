/**
 * When a customer who never arrived may be recorded as a no-show.
 *
 * Deliberately pure and free of imports so it can be reasoned about and tested without a
 * database or a request: the whole point of this slice is that the decision is governed by
 * the clock and by who is asking, not by whoever presses a button first.
 */

/**
 * Section 5 of docs/13: the scheduled window plus a mandatory grace period. Sixty minutes is
 * the spec's figure and is not a tuning knob — it is the promise made to a customer stuck in
 * Cairo traffic, so changing it is a product decision rather than a configuration one.
 */
export const NO_SHOW_GRACE_MINUTES = 60;

/** The earliest moment operations may finalise a no-show for a given booking. */
export function noShowEligibleAt(scheduledEndAt: Date): Date {
  return new Date(scheduledEndAt.getTime() + NO_SHOW_GRACE_MINUTES * 60_000);
}

/** Whether the grace period has elapsed. Exclusive: at the boundary the customer still has it. */
export function isNoShowEligible(scheduledEndAt: Date, now: Date): boolean {
  return now.getTime() > noShowEligibleAt(scheduledEndAt).getTime();
}

/**
 * Whether the workshop may yet log that a customer has not turned up.
 *
 * Only once the window has begun. Before that there is nothing to report — a customer who is
 * not there ten minutes early is not late — and allowing it would turn the report into a way
 * of cancelling a booking the workshop no longer wants.
 */
export function canReportArrivalFailure(scheduledStartAt: Date, now: Date): boolean {
  return now.getTime() >= scheduledStartAt.getTime();
}

/** Seconds until operations may finalise, or zero once they may. For an ops queue to show. */
export function secondsUntilEligible(scheduledEndAt: Date, now: Date): number {
  return Math.max(
    0,
    Math.ceil((noShowEligibleAt(scheduledEndAt).getTime() - now.getTime()) / 1000)
  );
}
