import { describe, expect, it } from "vitest";
import type { ReservationStatus } from "@/generated/prisma/client";
import {
  IMPLEMENTED_STATUSES,
  RESERVATION_FLOW,
  RESERVATION_REVISION,
  canTransition,
  canTransitionNow,
  isTerminal,
} from "@/lib/reservation/transitions";

const ALL_STATUSES: ReservationStatus[] = [
  "DRAFT",
  "CONFIRMED",
  "CHECKED_IN",
  "COMPLETED",
  "CANCELLED",
  "EXPIRED",
  "NO_SHOW",
  "DISPUTED",
  "RESOLVED_COMPLETED",
  "RESOLVED_CANCELLED",
];

describe("Reservation flow table", () => {
  it("covers every declared status", () => {
    for (const status of ALL_STATUSES) {
      expect(RESERVATION_FLOW[status]).toBeDefined();
      expect(RESERVATION_REVISION[status]).toBeGreaterThan(0);
    }
    expect(Object.keys(RESERVATION_FLOW).sort()).toEqual([...ALL_STATUSES].sort());
  });

  it("only ever points at declared statuses", () => {
    for (const targets of Object.values(RESERVATION_FLOW)) {
      for (const target of targets) expect(ALL_STATUSES).toContain(target);
    }
  });

  it("marks the documented terminal states as terminal", () => {
    for (const status of [
      "COMPLETED",
      "CANCELLED",
      "EXPIRED",
      "NO_SHOW",
      "RESOLVED_COMPLETED",
      "RESOLVED_CANCELLED",
    ] as ReservationStatus[]) {
      expect(isTerminal(status)).toBe(true);
    }
    for (const status of ["DRAFT", "CONFIRMED", "CHECKED_IN", "DISPUTED"] as ReservationStatus[]) {
      expect(isTerminal(status)).toBe(false);
    }
  });

  it("allows the documented moves", () => {
    expect(canTransition("CONFIRMED", "CHECKED_IN")).toBe(true);
    expect(canTransition("CONFIRMED", "CANCELLED")).toBe(true);
    expect(canTransition("CHECKED_IN", "COMPLETED")).toBe(true);
    expect(canTransition("DISPUTED", "RESOLVED_COMPLETED")).toBe(true);
  });

  it("refuses moves the lifecycle does not describe", () => {
    // Completion without an arrival would mint a commission for a visit that never happened.
    expect(canTransition("CONFIRMED", "COMPLETED")).toBe(false);
    expect(canTransition("CANCELLED", "CONFIRMED")).toBe(false);
    expect(canTransition("COMPLETED", "CANCELLED")).toBe(false);
    expect(canTransition("CONFIRMED", "DISPUTED")).toBe(false);
  });

  it("refuses to leave any terminal state", () => {
    for (const status of ALL_STATUSES.filter(isTerminal)) {
      for (const target of ALL_STATUSES) {
        expect(canTransition(status, target)).toBe(false);
      }
    }
  });
});

describe("Statuses this slice may write", () => {
  it("covers every state a transaction writes, and only those", () => {
    // Pinned on purpose: widening it is how a slice declares it can honour a state's
    // consequences, so adding one must be a deliberate edit here. Check-in joined in PR 5A,
    // completion in PR 5B alongside the accrual that must exist whenever it is written,
    // no-show in PR 5E with the two-step flow that keeps the decision away from the workshop,
    // and the three dispute states in PR 6A with the case and ledger entry they imply.
    expect([...IMPLEMENTED_STATUSES].sort()).toEqual([
      "CANCELLED",
      "CHECKED_IN",
      "COMPLETED",
      "CONFIRMED",
      "DISPUTED",
      "NO_SHOW",
      "RESOLVED_CANCELLED",
      "RESOLVED_COMPLETED",
    ]);
  });

  it("leaves out the two states nothing can write", () => {
    // DRAFT and EXPIRED are declared in the lifecycle but unreachable: no transaction creates
    // a draft, because the slot-hold step was never built and a reservation is born CONFIRMED.
    // Listing them would claim a capability that does not exist, and a DRAFT nobody can expire
    // is a slot held for ever.
    expect(IMPLEMENTED_STATUSES).not.toContain("DRAFT");
    expect(IMPLEMENTED_STATUSES).not.toContain("EXPIRED");
    expect(canTransition("DRAFT", "EXPIRED")).toBe(true);
    expect(canTransitionNow("DRAFT", "EXPIRED")).toBe(false);
  });

  it("permits every legal move into a state a transaction writes", () => {
    expect(canTransitionNow("DRAFT", "CONFIRMED")).toBe(true);
    expect(canTransitionNow("CONFIRMED", "CANCELLED")).toBe(true);
    expect(canTransitionNow("CONFIRMED", "CHECKED_IN")).toBe(true);
    expect(canTransitionNow("CHECKED_IN", "COMPLETED")).toBe(true);
    expect(canTransitionNow("CONFIRMED", "NO_SHOW")).toBe(true);
    expect(canTransitionNow("CHECKED_IN", "DISPUTED")).toBe(true);
    expect(canTransitionNow("CHECKED_IN", "CANCELLED")).toBe(true);
    expect(canTransitionNow("DISPUTED", "RESOLVED_COMPLETED")).toBe(true);
    expect(canTransitionNow("DISPUTED", "RESOLVED_CANCELLED")).toBe(true);
  });
});

describe("Business revision numbering", () => {
  it("matches the revisions docs/13 section 5 assigns", () => {
    expect(RESERVATION_REVISION.CONFIRMED).toBe(1);
    expect(RESERVATION_REVISION.CHECKED_IN).toBe(2);
    expect(RESERVATION_REVISION.DISPUTED).toBe(3);
    expect(RESERVATION_REVISION.COMPLETED).toBe(4);
  });
});
