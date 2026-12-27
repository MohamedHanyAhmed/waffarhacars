import { describe, expect, it } from "vitest";
import {
  COMPLETION_CODE_LENGTH,
  COMPLETION_CODE_TTL_MINUTES,
  MAX_COMPLETION_ATTEMPTS,
  fingerprintCompletionCode,
  generateCompletionCode,
  hashCompletionCode,
} from "@/lib/reservation/completion-pin";
import { digestsMatch } from "@/lib/reservation/pass";
import { commissionBasisAmountMinor, commissionMinor } from "@/lib/money";

const RESERVATION = "55555555-5555-4555-8555-555555555555";
const OTHER = "66666666-6666-4666-8666-666666666666";
const SECRET = "unit-test-pin-secret-at-least-32-characters-long";

describe("Completion confirmation codes", () => {
  it("generates six digits, keeping leading zeros", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateCompletionCode();
      expect(code).toMatch(/^\d{6}$/);
      expect(code).toHaveLength(COMPLETION_CODE_LENGTH);
    }
  });

  it("can produce codes across the whole range, low values included", () => {
    // A generator that formatted a number without padding would never emit 000123, and the
    // space would be smaller than it looks. 4000 draws make a sub-100000 value near-certain.
    const codes = new Set<string>();
    for (let i = 0; i < 4000; i += 1) codes.add(generateCompletionCode());
    expect(codes.size).toBeGreaterThan(3000);
    expect([...codes].some((code) => code.startsWith("0"))).toBe(true);
  });

  it("binds the digest to the reservation, so a code overheard elsewhere is useless", () => {
    const here = hashCompletionCode({ code: "123456", reservationId: RESERVATION, secret: SECRET });
    const there = hashCompletionCode({ code: "123456", reservationId: OTHER, secret: SECRET });
    expect(here).not.toBe(there);
    expect(digestsMatch(here, here)).toBe(true);
  });

  it("separates key versions so a secret can be rotated", () => {
    expect(
      hashCompletionCode({
        code: "123456",
        reservationId: RESERVATION,
        keyVersion: 1,
        secret: SECRET,
      })
    ).not.toBe(
      hashCompletionCode({
        code: "123456",
        reservationId: RESERVATION,
        keyVersion: 2,
        secret: SECRET,
      })
    );
  });

  it("cannot be reproduced without the secret", () => {
    expect(
      hashCompletionCode({ code: "123456", reservationId: RESERVATION, secret: SECRET })
    ).not.toBe(
      hashCompletionCode({
        code: "123456",
        reservationId: RESERVATION,
        secret: "another-secret-of-at-least-32-characters-long",
      })
    );
  });

  it("keeps the attempt limit and window at the values the design relies on", () => {
    // A million codes is only safe because of these two. If either grows, the credential
    // stops being safe and this test is where that conversation starts.
    expect(MAX_COMPLETION_ATTEMPTS).toBe(3);
    expect(COMPLETION_CODE_TTL_MINUTES).toBe(15);
  });
});

describe("Completion attempt fingerprints", () => {
  it("distinguishes two wrong codes, so neither replays the other", () => {
    expect(
      fingerprintCompletionCode({ reservationId: RESERVATION, code: "111111", secret: SECRET })
    ).not.toBe(
      fingerprintCompletionCode({ reservationId: RESERVATION, code: "222222", secret: SECRET })
    );
  });

  it("is stable for the same code, so an identical retry replays", () => {
    const args = { reservationId: RESERVATION, code: "111111", secret: SECRET } as const;
    expect(fingerprintCompletionCode(args)).toBe(fingerprintCompletionCode(args));
  });

  it("is keyed, so a stored fingerprint does not give the code away", () => {
    // Six digits is a million guesses: an unkeyed digest in a readable table would be
    // reversed instantly.
    expect(
      fingerprintCompletionCode({ reservationId: RESERVATION, code: "111111", secret: SECRET })
    ).not.toBe(
      fingerprintCompletionCode({
        reservationId: RESERVATION,
        code: "111111",
        secret: "another-secret-of-at-least-32-characters-long",
      })
    );
  });

  it("is not the authentication digest", () => {
    expect(
      fingerprintCompletionCode({ reservationId: RESERVATION, code: "111111", secret: SECRET })
    ).not.toBe(hashCompletionCode({ code: "111111", reservationId: RESERVATION, secret: SECRET }));
  });
});

describe("Commission accrued on the frozen terms", () => {
  const terms = { normalPriceMinor: 120000n, customerPriceMinor: 96000n };

  it("accrues on the discounted customer price, not the list price", () => {
    const basis = commissionBasisAmountMinor("DISCOUNTED_CUSTOMER_PRICE", terms);
    expect(basis).toBe(96000n);
    expect(commissionMinor(basis, 1000)).toBe(9600n);
  });

  it("rounds half up on the exact value, deciding real money the same way every time", () => {
    // 9 605 at 10% is 960.5 and must become 961, not 960.
    expect(commissionMinor(9605n, 1000)).toBe(961n);
    expect(commissionMinor(9604n, 1000)).toBe(960n);
    expect(commissionMinor(1n, 5000)).toBe(1n);
    expect(commissionMinor(0n, 1000)).toBe(0n);
  });

  it("never exceeds the basis, which the database also enforces", () => {
    for (const bps of [0, 1, 250, 1000, 9999, 10000]) {
      const amount = commissionMinor(96000n, bps);
      expect(amount).toBeLessThanOrEqual(96000n);
      expect(amount).toBeGreaterThanOrEqual(0n);
    }
  });

  it("stays exact at amounts where floating point would not", () => {
    // 1 000 000 000 001 piastres is ten billion pounds and one piastre; a double cannot
    // hold the product at all, which is why every figure here is a BigInt.
    expect(commissionMinor(1000000000001n, 1000)).toBe(100000000000n);
  });
});
