import { describe, expect, it } from "vitest";
import type { ReservationStatus } from "@/generated/prisma/client";
import {
  COMPLAINABLE_STATUSES,
  canComplainAbout,
  isPartyToReservation,
} from "@/lib/dispute/eligibility";
import { RESERVATION_FLOW } from "@/lib/reservation/transitions";

const RESERVATION = {
  customerUserId: "11111111-1111-4111-8111-111111111111",
  providerOrganizationId: "22222222-2222-4222-8222-222222222222",
  branchId: "33333333-3333-4333-8333-333333333333",
};

describe("Which visits can be complained about", () => {
  it("accepts only states a dispute can actually be opened from", () => {
    // The real invariant, derived rather than restated: a complaint on a reservation that can
    // never reach DISPUTED is a form that goes nowhere. Someone widening the lifecycle has to
    // decide here too, rather than leaving complaints that no case can ever be opened from.
    const canReachDisputed = (Object.keys(RESERVATION_FLOW) as ReservationStatus[]).filter(
      (status) => RESERVATION_FLOW[status].includes("DISPUTED")
    );
    expect([...COMPLAINABLE_STATUSES].sort()).toEqual([...canReachDisputed].sort());
  });

  it("accepts a visit in progress", () => {
    expect(canComplainAbout("CHECKED_IN")).toBe(true);
  });

  it("refuses a booking nobody has arrived at yet", () => {
    expect(canComplainAbout("CONFIRMED")).toBe(false);
    expect(canComplainAbout("DRAFT")).toBe(false);
  });

  it("refuses a visit already finished or written off", () => {
    // Including COMPLETED. This is the gap recorded in docs/13: the customer who drives away
    // and finds the fault the next morning has no path, because COMPLETED is terminal.
    // Pinned so that closing the gap is a deliberate change here, not a side effect elsewhere.
    for (const status of [
      "COMPLETED",
      "CANCELLED",
      "NO_SHOW",
      "EXPIRED",
      "RESOLVED_COMPLETED",
      "RESOLVED_CANCELLED",
    ] as const) {
      expect(canComplainAbout(status)).toBe(false);
    }
  });

  it("refuses a dispute already under way", () => {
    // The case exists; another complaint belongs in it, not as a second trigger for it.
    expect(canComplainAbout("DISPUTED")).toBe(false);
  });
});

describe("Who is party to a visit", () => {
  it("recognises the customer who booked it", () => {
    expect(
      isPartyToReservation(RESERVATION, {
        kind: "CUSTOMER",
        userId: RESERVATION.customerUserId,
      })
    ).toBe(true);
  });

  it("refuses another customer, however well-formed their request", () => {
    expect(
      isPartyToReservation(RESERVATION, {
        kind: "CUSTOMER",
        userId: "99999999-9999-4999-8999-999999999999",
      })
    ).toBe(false);
  });

  it("recognises staff assigned to the branch that did the work", () => {
    expect(
      isPartyToReservation(RESERVATION, {
        kind: "PROVIDER_STAFF",
        providerOrganizationId: RESERVATION.providerOrganizationId,
        branchIds: ["44444444-4444-4444-8444-444444444444", RESERVATION.branchId],
      })
    ).toBe(true);
  });

  it("refuses staff of the same company at a different branch", () => {
    // A colleague across town was not there and has nothing to attest to.
    expect(
      isPartyToReservation(RESERVATION, {
        kind: "PROVIDER_STAFF",
        providerOrganizationId: RESERVATION.providerOrganizationId,
        branchIds: ["44444444-4444-4444-8444-444444444444"],
      })
    ).toBe(false);
  });

  it("refuses staff of another company holding the same branch id", () => {
    // Both halves are checked, so a branch id guessed or reused across tenants is not enough.
    expect(
      isPartyToReservation(RESERVATION, {
        kind: "PROVIDER_STAFF",
        providerOrganizationId: "88888888-8888-4888-8888-888888888888",
        branchIds: [RESERVATION.branchId],
      })
    ).toBe(false);
  });

  it("refuses staff with no branches at all", () => {
    expect(
      isPartyToReservation(RESERVATION, {
        kind: "PROVIDER_STAFF",
        providerOrganizationId: RESERVATION.providerOrganizationId,
        branchIds: [],
      })
    ).toBe(false);
  });
});
