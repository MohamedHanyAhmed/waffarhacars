import { describe, expect, it } from "vitest";
import { netLine, toMinorUnits } from "@/lib/settlement/netting";

describe("Coercing whatever the driver returns for an integer column", () => {
  it("accepts every shape a sum can arrive as", () => {
    // This is the whole point of the module. `SUM("amountMinor")` over a BigInt column returns
    // Postgres numeric, which comes back as a Decimal or a string depending on the driver and
    // the cast. Each of these was a 500 before, because comparing one against a BigInt throws.
    expect(toMinorUnits(9600n)).toBe(9600n);
    expect(toMinorUnits(9600)).toBe(9600n);
    expect(toMinorUnits("9600")).toBe(9600n);
    expect(toMinorUnits({ toString: () => "9600" })).toBe(9600n);
    expect(toMinorUnits(null)).toBe(0n);
    expect(toMinorUnits(undefined)).toBe(0n);
  });

  it("refuses a fractional amount rather than rounding it", () => {
    // Money reaching here with a fraction means it passed through a float somewhere upstream.
    // Rounding would hide that; the statement should fail loudly instead.
    expect(() => toMinorUnits(96.5)).toThrow(/NON_INTEGER_MINOR_UNITS/);
    expect(() => toMinorUnits("96.50")).toThrow(/NON_INTEGER_MINOR_UNITS/);
    expect(() => toMinorUnits("nine thousand")).toThrow(/NON_INTEGER_MINOR_UNITS/);
  });

  it("handles amounts past what a JSON number holds safely", () => {
    const huge = "9007199254740993"; // Number.MAX_SAFE_INTEGER + 2
    expect(toMinorUnits(huge)).toBe(9007199254740993n);
    expect(toMinorUnits(huge).toString()).toBe(huge);
  });
});

describe("Netting one statement line", () => {
  it("nets a credit against the charge", () => {
    expect(netLine(9600n, 1600n)).toEqual({
      grossAmountMinor: 9600n,
      adjustmentAmountMinor: 1600n,
      netAmountMinor: 8000n,
    });
  });

  it("nets a fully reversed job to zero without dropping it", () => {
    // Shown charged and credited. A statement that omits a job the workshop remembers doing is
    // a statement it will not trust.
    expect(netLine(9600n, 9600n)).toEqual({
      grossAmountMinor: 9600n,
      adjustmentAmountMinor: 9600n,
      netAmountMinor: 0n,
    });
  });

  it("charges in full when nothing was credited", () => {
    expect(netLine(9600n, 0n).netAmountMinor).toBe(9600n);
    expect(netLine(9600n, null).netAmountMinor).toBe(9600n);
  });

  it("clamps a credit larger than the charge instead of going negative", () => {
    // One bad adjustment row must not write a negative line that the CHECK then refuses,
    // failing an entire statement over a single job.
    const line = netLine(9600n, 20000n);
    expect(line.adjustmentAmountMinor).toBe(9600n);
    expect(line.netAmountMinor).toBe(0n);
  });

  it("treats a negative credit as none at all", () => {
    expect(netLine(9600n, -500n).adjustmentAmountMinor).toBe(0n);
    expect(netLine(9600n, -500n).netAmountMinor).toBe(9600n);
  });

  it("nets a numeric sum that arrives as a string or a Decimal", () => {
    // The exact case CI caught: both operands must end up BigInt before any arithmetic.
    expect(netLine(9600n, "1600").netAmountMinor).toBe(8000n);
    expect(netLine(9600n, { toString: () => "1600" }).netAmountMinor).toBe(8000n);
    expect(netLine("9600", "9600").netAmountMinor).toBe(0n);
  });

  it("keeps net equal to gross less the credit, which is what the CHECK enforces", () => {
    for (const [gross, adjustment] of [
      [0n, 0n],
      [1n, 0n],
      [9600n, 1n],
      [9600n, 9599n],
      [123456789n, 456n],
    ] as const) {
      const line = netLine(gross, adjustment);
      expect(line.netAmountMinor).toBe(line.grossAmountMinor - line.adjustmentAmountMinor);
      expect(line.netAmountMinor >= 0n).toBe(true);
    }
  });
});
