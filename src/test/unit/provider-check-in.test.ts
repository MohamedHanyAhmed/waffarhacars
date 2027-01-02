import { describe, expect, it } from "vitest";
import { coversReservation } from "@/lib/provider/actor";
import {
  fingerprintCredential,
  hashFallbackCode,
  digestsMatch,
  MAX_FALLBACK_ATTEMPTS,
  parsePassPayload,
  passPayload,
} from "@/lib/reservation/pass";
import {
  IMPLEMENTED_STATUSES,
  canTransition,
  canTransitionNow,
} from "@/lib/reservation/transitions";

const PROVIDER_A = "11111111-1111-4111-8111-111111111111";
const PROVIDER_B = "22222222-2222-4222-8222-222222222222";
const BRANCH_1 = "33333333-3333-4333-8333-333333333333";
const BRANCH_2 = "44444444-4444-4444-8444-444444444444";
const RESERVATION = "55555555-5555-4555-8555-555555555555";
const SECRET = "unit-test-pass-secret-at-least-32-characters-long";

describe("Workshop staff branch scoping", () => {
  const actor = { providerOrganizationId: PROVIDER_A, branchIds: [BRANCH_1] };

  it("admits a reservation at an assigned branch of the employing provider", () => {
    expect(
      coversReservation(actor, { providerOrganizationId: PROVIDER_A, branchId: BRANCH_1 })
    ).toBe(true);
  });

  it("refuses a sister branch of the same provider the employee is not assigned to", () => {
    // The organization check alone would wave this through, which is the point of checking
    // the branch as well: an attendant in Nasr City cannot check a car in at Heliopolis.
    expect(
      coversReservation(actor, { providerOrganizationId: PROVIDER_A, branchId: BRANCH_2 })
    ).toBe(false);
  });

  it("refuses another provider even when the branch id happens to be assigned", () => {
    // Guards the converse: a branch id alone must never cross companies.
    expect(
      coversReservation(actor, { providerOrganizationId: PROVIDER_B, branchId: BRANCH_1 })
    ).toBe(false);
  });

  it("refuses an employee with no branch assignments at all", () => {
    expect(
      coversReservation(
        { providerOrganizationId: PROVIDER_A, branchIds: [] },
        { providerOrganizationId: PROVIDER_A, branchId: BRANCH_1 }
      )
    ).toBe(false);
  });

  it("admits any one of several assigned branches", () => {
    expect(
      coversReservation(
        { providerOrganizationId: PROVIDER_A, branchIds: [BRANCH_1, BRANCH_2] },
        { providerOrganizationId: PROVIDER_A, branchId: BRANCH_2 }
      )
    ).toBe(true);
  });
});

describe("Check-in attempt fingerprints", () => {
  it("distinguishes two different wrong codes for the same reservation", () => {
    // Two distinct guesses must be two attempts, not one replay of the first, or the attempt
    // limit could be dodged by varying the code under a single command id.
    const a = fingerprintCredential({
      reservationId: RESERVATION,
      credential: "ABC234",
      secret: SECRET,
    });
    const b = fingerprintCredential({
      reservationId: RESERVATION,
      credential: "ABC235",
      secret: SECRET,
    });
    expect(a).not.toBe(b);
  });

  it("is stable for the same code, so an identical retry replays instead of re-counting", () => {
    const args = { reservationId: RESERVATION, credential: "ABC234", secret: SECRET } as const;
    expect(fingerprintCredential(args)).toBe(fingerprintCredential(args));
  });

  it("is case-insensitive, matching how the codes are read aloud and typed", () => {
    expect(
      fingerprintCredential({ reservationId: RESERVATION, credential: "abc234", secret: SECRET })
    ).toBe(
      fingerprintCredential({ reservationId: RESERVATION, credential: "ABC234", secret: SECRET })
    );
  });

  it("separates the same code across reservations", () => {
    expect(
      fingerprintCredential({ reservationId: RESERVATION, credential: "ABC234", secret: SECRET })
    ).not.toBe(
      fingerprintCredential({ reservationId: PROVIDER_A, credential: "ABC234", secret: SECRET })
    );
  });

  it("cannot be recomputed without the secret, so a stored fingerprint is not invertible", () => {
    // The whole reason the fingerprint is keyed: six characters over a 32-symbol alphabet is
    // about 10^9 possibilities, trivially searchable offline against an unkeyed digest.
    expect(
      fingerprintCredential({ reservationId: RESERVATION, credential: "ABC234", secret: SECRET })
    ).not.toBe(
      fingerprintCredential({
        reservationId: RESERVATION,
        credential: "ABC234",
        secret: "a-different-secret-of-at-least-32-characters",
      })
    );
  });

  it("is not the authentication digest, which stays bound to the branch", () => {
    // Binding matters for verification and would be wrong for identifying an attempt, since
    // the branch is not known until the pass is loaded.
    const authA = hashFallbackCode({
      code: "ABC234",
      reservationId: RESERVATION,
      branchId: BRANCH_1,
      secret: SECRET,
    });
    const authB = hashFallbackCode({
      code: "ABC234",
      reservationId: RESERVATION,
      branchId: BRANCH_2,
      secret: SECRET,
    });
    expect(authA).not.toBe(authB);
    expect(authA).not.toBe(
      fingerprintCredential({ reservationId: RESERVATION, credential: "ABC234", secret: SECRET })
    );
  });

  it("compares digests in constant time and rejects a length mismatch", () => {
    const digest = hashFallbackCode({
      code: "ABC234",
      reservationId: RESERVATION,
      branchId: BRANCH_1,
      secret: SECRET,
    });
    expect(digestsMatch(digest, digest)).toBe(true);
    expect(digestsMatch(digest, digest.slice(0, -1))).toBe(false);
  });
});

describe("Scanned pass payloads", () => {
  it("round-trips a versioned envelope", () => {
    expect(parsePassPayload(passPayload("opaque-token"))).toBe("opaque-token");
  });

  it("refuses anything that is not a wcpass envelope, including a URL", () => {
    // docs/13 section 6 forbids URL-borne tokens precisely so they cannot reach access logs.
    expect(parsePassPayload("https://waffarhacars.com/p/opaque-token")).toBeNull();
    expect(parsePassPayload("opaque-token")).toBeNull();
    expect(parsePassPayload("wcpass:v2:opaque-token")).toBeNull();
  });
});

describe("Reservation states this slice may write", () => {
  it("now admits CHECKED_IN", () => {
    expect(IMPLEMENTED_STATUSES).toContain("CHECKED_IN");
    expect(canTransitionNow("CONFIRMED", "CHECKED_IN")).toBe(true);
  });

  it("admits COMPLETED, which PR 5B added with its accrual", () => {
    expect(canTransition("CHECKED_IN", "COMPLETED")).toBe(true);
    expect(canTransitionNow("CHECKED_IN", "COMPLETED")).toBe(true);
  });

  it("no longer refuses any state the lifecycle can reach", () => {
    // This assertion inverted in PR 6A. NO_SHOW left the refused list in 5E and the three
    // dispute states in 6A, each arriving with the transaction that honours it, so nothing
    // reachable is refused any more. Only DRAFT and EXPIRED remain unwritten, and no
    // transaction targets them.
    for (const [from, target] of [
      ["CHECKED_IN", "DISPUTED"],
      ["DISPUTED", "RESOLVED_COMPLETED"],
      ["DISPUTED", "RESOLVED_CANCELLED"],
    ] as const) {
      expect(canTransitionNow(from, target)).toBe(true);
    }
  });

  it("keeps three failed attempts as the lockout threshold", () => {
    expect(MAX_FALLBACK_ATTEMPTS).toBe(3);
  });
});
