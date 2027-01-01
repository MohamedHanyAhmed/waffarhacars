import { describe, expect, it } from "vitest";
import { allocateCredits, statementTotalsAgree } from "@/lib/settlement/carry";

function credit(id: string, amountMinor: unknown) {
  return { id, amountMinor };
}

describe("Carrying credits onto a statement", () => {
  it("gives back every credit that fits, oldest first", () => {
    const result = allocateCredits({
      grossAmountMinor: 10_000n,
      lineAdjustmentMinor: 0n,
      pending: [credit("a", 3_000n), credit("b", 4_000n)],
    });
    expect(result.appliedIds).toEqual(["a", "b"]);
    expect(result.appliedMinor).toBe(7_000n);
    expect(result.remainingMinor).toBe(0n);
  });

  it("never lets a statement go negative", () => {
    // settlement_batches_amounts_check forbids it, so this must hold before the insert rather
    // than being discovered as a constraint violation.
    const result = allocateCredits({
      grossAmountMinor: 5_000n,
      lineAdjustmentMinor: 0n,
      pending: [credit("a", 9_000n)],
    });
    expect(result.appliedIds).toEqual([]);
    expect(result.appliedMinor).toBe(0n);
    // Not lost: still owed, and the caller is expected to show it.
    expect(result.remainingMinor).toBe(9_000n);
  });

  it("counts this statement's own reversals against the room available", () => {
    // A month that charges 10,000 and reverses 8,000 of its own jobs can only give back 2,000.
    const result = allocateCredits({
      grossAmountMinor: 10_000n,
      lineAdjustmentMinor: 8_000n,
      pending: [credit("a", 2_000n), credit("b", 1n)],
    });
    expect(result.appliedIds).toEqual(["a"]);
    expect(result.remainingMinor).toBe(1n);
  });

  it("applies a credit whole or not at all", () => {
    // Splitting one row across two statements would leave it partly accounted for, which the
    // single batch pointer cannot express.
    const result = allocateCredits({
      grossAmountMinor: 5_000n,
      lineAdjustmentMinor: 0n,
      pending: [credit("a", 6_000n)],
    });
    expect(result.appliedMinor).toBe(0n);
    expect(result.remainingMinor).toBe(6_000n);
  });

  it("stops at the first credit that will not fit instead of stepping over it", () => {
    // Applying "c" here would hand back a later credit before an earlier one, and a workshop
    // reading two statements would rightly ask why.
    const result = allocateCredits({
      grossAmountMinor: 5_000n,
      lineAdjustmentMinor: 0n,
      pending: [credit("a", 1_000n), credit("b", 9_000n), credit("c", 500n)],
    });
    expect(result.appliedIds).toEqual(["a"]);
    expect(result.appliedMinor).toBe(1_000n);
    expect(result.remainingMinor).toBe(9_500n);
  });

  it("accounts for every pending credit exactly once, whatever the outcome", () => {
    // The invariant the whole slice rests on: applied plus remaining is the total owed. A
    // credit can wait, but it can never evaporate.
    const pending = [credit("a", 1_000n), credit("b", 9_000n), credit("c", 500n), credit("d", 7n)];
    const total = 1_000n + 9_000n + 500n + 7n;
    for (const gross of [0n, 1n, 999n, 1_000n, 1_001n, 10_507n, 99_999n]) {
      const result = allocateCredits({
        grossAmountMinor: gross,
        lineAdjustmentMinor: 0n,
        pending,
      });
      expect(result.appliedMinor + result.remainingMinor).toBe(total);
      expect(result.appliedMinor).toBeLessThanOrEqual(gross);
    }
  });

  it("handles a statement with nothing pending, and nothing to charge", () => {
    expect(
      allocateCredits({ grossAmountMinor: 10_000n, lineAdjustmentMinor: 0n, pending: [] })
    ).toEqual({ appliedIds: [], appliedMinor: 0n, remainingMinor: 0n });
    const broke = allocateCredits({
      grossAmountMinor: 0n,
      lineAdjustmentMinor: 0n,
      pending: [credit("a", 1n)],
    });
    expect(broke.appliedIds).toEqual([]);
    expect(broke.remainingMinor).toBe(1n);
  });

  it("reads an amount in whatever shape the driver returns it", () => {
    const result = allocateCredits({
      grossAmountMinor: 10_000n,
      lineAdjustmentMinor: 0n,
      pending: [credit("a", "3000"), credit("b", 4000), credit("c", { toString: () => "1000" })],
    });
    expect(result.appliedMinor).toBe(8_000n);
  });

  it("refuses a negative pending credit rather than treating it as a credit", () => {
    expect(() =>
      allocateCredits({
        grossAmountMinor: 10_000n,
        lineAdjustmentMinor: 0n,
        pending: [credit("a", -500n)],
      })
    ).toThrow(/NEGATIVE_PENDING_CREDIT/);
  });
});

describe("Reconciling a statement against its own lines", () => {
  /** A month that charges 9,600 on one line and carries a credit from an earlier period. */
  function totals(overrides: Record<string, bigint> = {}) {
    return {
      lineGrossMinor: 9_600n,
      lineAdjustmentMinor: 0n,
      lineNetMinor: 9_600n,
      carriedCreditMinor: 2_500n,
      batchGrossMinor: 9_600n,
      batchAdjustmentMinor: 2_500n,
      batchNetMinor: 7_100n,
      ...overrides,
    };
  }

  it("accepts a statement whose carried credit is accounted for on both sides", () => {
    expect(statementTotalsAgree(totals())).toBe(true);
  });

  it("accepts an ordinary statement with nothing carried", () => {
    expect(
      statementTotalsAgree({
        lineGrossMinor: 9_600n,
        lineAdjustmentMinor: 500n,
        lineNetMinor: 9_100n,
        carriedCreditMinor: 0n,
        batchGrossMinor: 9_600n,
        batchAdjustmentMinor: 500n,
        batchNetMinor: 9_100n,
      })
    ).toBe(true);
  });

  it("accepts a statement a carried credit zeroes out", () => {
    // The case that failed in CI: the lines net to the full charge while the statement nets to
    // nothing, and both are right.
    expect(
      statementTotalsAgree({
        lineGrossMinor: 9_600n,
        lineAdjustmentMinor: 0n,
        lineNetMinor: 9_600n,
        carriedCreditMinor: 9_600n,
        batchGrossMinor: 9_600n,
        batchAdjustmentMinor: 9_600n,
        batchNetMinor: 0n,
      })
    ).toBe(true);
  });

  it("rejects a net that ignores the carried credit", () => {
    // Exactly the omission that refused a correct statement: the adjustment side was taught
    // about carrying and the net side was not.
    expect(statementTotalsAgree(totals({ batchNetMinor: 9_600n }))).toBe(false);
  });

  it("rejects an adjustment that ignores the carried credit", () => {
    expect(statementTotalsAgree(totals({ batchAdjustmentMinor: 0n }))).toBe(false);
  });

  it("rejects a statement whose gross disagrees with its lines", () => {
    // The error a workshop would certainly find, and the reason this guard exists at all.
    expect(statementTotalsAgree(totals({ batchGrossMinor: 9_601n }))).toBe(false);
    expect(statementTotalsAgree(totals({ lineGrossMinor: 1n }))).toBe(false);
  });
});
