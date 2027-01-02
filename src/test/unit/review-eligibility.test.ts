import { describe, expect, it } from "vitest";
import {
  REVIEWABLE_STATUSES,
  REVIEW_WINDOW_DAYS,
  isReviewableStatus,
  isWithinReviewWindow,
  reviewDeadline,
  reviewRefusal,
  secondsLeftToReview,
} from "@/lib/review/eligibility";
import { RESERVATION_FLOW } from "@/lib/reservation/transitions";
import type { ReservationStatus } from "@/generated/prisma/client";

const COMPLETED_AT = new Date("2026-06-01T10:00:00Z");
const CUSTOMER = "11111111-1111-4111-8111-111111111111";
const STRANGER = "22222222-2222-4222-8222-222222222222";

function visit(overrides: Record<string, unknown> = {}) {
  return {
    status: "COMPLETED" as ReservationStatus,
    customerUserId: CUSTOMER,
    completedAt: COMPLETED_AT,
    worksAtProvider: false,
    ...overrides,
  };
}

describe("Which visits can be reviewed", () => {
  it("derives the reviewable states from the flow rather than restating them", () => {
    // The list must stay true to the state machine, not to what was true when it was written.
    // A visit is reviewable exactly when it ended in work having been done: a terminal state
    // reached through CHECKED_IN, which is the only path on which a car was ever worked on.
    const terminal = (Object.keys(RESERVATION_FLOW) as ReservationStatus[]).filter(
      (status) => RESERVATION_FLOW[status].length === 0
    );
    const reachedFromCheckedIn = new Set<ReservationStatus>(RESERVATION_FLOW.CHECKED_IN);
    const viaDispute = new Set<ReservationStatus>(RESERVATION_FLOW.DISPUTED);

    const workWasDone = terminal.filter(
      (status) =>
        (reachedFromCheckedIn.has(status) || viaDispute.has(status)) &&
        // A visit the customer cancelled, or that a dispute undid, is not a visit to review.
        !status.includes("CANCELLED")
    );

    expect([...REVIEWABLE_STATUSES].sort()).toEqual(workWasDone.sort());
  });

  it("includes a dispute resolved in the workshop's favour", () => {
    // Excluding it would silence exactly the customers with most to say.
    expect(isReviewableStatus("RESOLVED_COMPLETED")).toBe(true);
  });

  it("excludes visits that never happened", () => {
    expect(isReviewableStatus("NO_SHOW")).toBe(false);
    expect(isReviewableStatus("CANCELLED")).toBe(false);
    expect(isReviewableStatus("RESOLVED_CANCELLED")).toBe(false);
    expect(isReviewableStatus("CONFIRMED")).toBe(false);
    // Still in the workshop: the work is not finished, so there is nothing to judge.
    expect(isReviewableStatus("CHECKED_IN")).toBe(false);
    expect(isReviewableStatus("DISPUTED")).toBe(false);
  });
});

describe("The review window", () => {
  it("runs thirty days from completion", () => {
    expect(REVIEW_WINDOW_DAYS).toBe(30);
    expect(reviewDeadline(COMPLETED_AT).toISOString()).toBe("2026-07-01T10:00:00.000Z");
  });

  it("is inclusive at the boundary, favouring the customer", () => {
    const deadline = reviewDeadline(COMPLETED_AT);
    expect(isWithinReviewWindow(COMPLETED_AT, deadline)).toBe(true);
    expect(isWithinReviewWindow(COMPLETED_AT, new Date(deadline.getTime() + 1))).toBe(false);
  });

  it("counts down and then stops at zero", () => {
    expect(secondsLeftToReview(COMPLETED_AT, COMPLETED_AT)).toBe(REVIEW_WINDOW_DAYS * 86_400);
    expect(secondsLeftToReview(COMPLETED_AT, reviewDeadline(COMPLETED_AT))).toBe(0);
    // Never negative: a screen showing "-4 days left" would be worse than showing nothing.
    expect(
      secondsLeftToReview(
        COMPLETED_AT,
        new Date(reviewDeadline(COMPLETED_AT).getTime() + 86_400_000)
      )
    ).toBe(0);
  });
});

describe("Refusing a review", () => {
  const now = new Date("2026-06-10T10:00:00Z");

  it("lets the customer who booked it review a completed visit", () => {
    expect(reviewRefusal(visit(), CUSTOMER, now)).toBeNull();
  });

  it("checks ownership before anything else", () => {
    // A stranger must not learn from the error whether the visit is complete, or exists.
    expect(reviewRefusal(visit({ status: "CHECKED_IN" }), STRANGER, now)).toBe(
      "NOT_YOUR_RESERVATION"
    );
    expect(reviewRefusal(visit({ completedAt: null }), STRANGER, now)).toBe("NOT_YOUR_RESERVATION");
  });

  it("refuses someone who works at the workshop, without telling a stranger so", () => {
    expect(reviewRefusal(visit({ worksAtProvider: true }), CUSTOMER, now)).toBe(
      "WORKS_AT_PROVIDER"
    );
    expect(reviewRefusal(visit({ worksAtProvider: true }), STRANGER, now)).toBe(
      "NOT_YOUR_RESERVATION"
    );
  });

  it("refuses a visit that is not finished", () => {
    expect(reviewRefusal(visit({ status: "CHECKED_IN" }), CUSTOMER, now)).toBe(
      "RESERVATION_NOT_REVIEWABLE"
    );
    expect(reviewRefusal(visit({ status: "NO_SHOW" }), CUSTOMER, now)).toBe(
      "RESERVATION_NOT_REVIEWABLE"
    );
  });

  it("refuses a reviewable status with no completion time rather than assuming now", () => {
    // Nothing can produce this, and guessing the clock would hand out a fresh window to a visit
    // whose real one may be long closed.
    expect(reviewRefusal(visit({ completedAt: null }), CUSTOMER, now)).toBe(
      "RESERVATION_NOT_REVIEWABLE"
    );
  });

  it("refuses once the window has closed", () => {
    const late = new Date(reviewDeadline(COMPLETED_AT).getTime() + 1);
    expect(reviewRefusal(visit(), CUSTOMER, late)).toBe("REVIEW_WINDOW_CLOSED");
  });
});
