import { describe, expect, it } from "vitest";
import {
  MoneyError,
  commissionBasisAmountMinor,
  commissionMinor,
  discountMinor,
} from "@/lib/money";

describe("discountMinor", () => {
  it("returns the gap between the normal and the agreed price", () => {
    expect(discountMinor(120000n, 96000n)).toBe(24000n);
    expect(discountMinor(96000n, 96000n)).toBe(0n);
  });

  it("refuses a customer price above the normal price instead of inventing a negative discount", () => {
    expect(() => discountMinor(96000n, 120000n)).toThrow(MoneyError);
  });

  it("refuses negative inputs", () => {
    expect(() => discountMinor(-1n, 0n)).toThrow(MoneyError);
    expect(() => discountMinor(100n, -1n)).toThrow(MoneyError);
  });
});

describe("commissionMinor", () => {
  it("computes the documented worked example exactly", () => {
    // EGP 96.00 at 10% is EGP 9.60.
    expect(commissionMinor(9600n, 1000)).toBe(960n);
  });

  it("rounds a half-piastre residue up, and anything below it down", () => {
    expect(commissionMinor(9605n, 1000)).toBe(961n); // 960.5 -> 961
    expect(commissionMinor(9604n, 1000)).toBe(960n); // 960.4 -> 960
    expect(commissionMinor(9606n, 1000)).toBe(961n); // 960.6 -> 961
  });

  it("rounds an exact half up at the smallest scale", () => {
    expect(commissionMinor(1n, 5000)).toBe(1n); // 0.5 -> 1
    expect(commissionMinor(3n, 5000)).toBe(2n); // 1.5 -> 2
    expect(commissionMinor(1n, 2500)).toBe(0n); // 0.25 -> 0
    expect(commissionMinor(3n, 2500)).toBe(1n); // 0.75 -> 1
  });

  it("handles the rate boundaries", () => {
    expect(commissionMinor(12345n, 0)).toBe(0n);
    expect(commissionMinor(12345n, 10000)).toBe(12345n);
    expect(commissionMinor(0n, 10000)).toBe(0n);
  });

  it("stays exact beyond the range a double can represent", () => {
    // 2^53 + 1 is the first integer a JS number cannot hold; the result must be identical.
    const beyondDouble = 9007199254740993n;
    expect(commissionMinor(beyondDouble, 10000)).toBe(beyondDouble);
    expect(commissionMinor(beyondDouble, 1000)).toBe(900719925474099n);
  });

  it("refuses a rate that is not an integer count of basis points", () => {
    expect(() => commissionMinor(100n, 10.5)).toThrow(MoneyError);
  });

  it("refuses a rate outside 0 to 10000 basis points", () => {
    expect(() => commissionMinor(100n, -1)).toThrow(MoneyError);
    expect(() => commissionMinor(100n, 10001)).toThrow(MoneyError);
  });

  it("refuses a negative basis amount", () => {
    expect(() => commissionMinor(-1n, 1000)).toThrow(MoneyError);
  });
});

describe("commissionBasisAmountMinor", () => {
  it("charges commission on the discounted price the customer actually pays", () => {
    expect(
      commissionBasisAmountMinor("DISCOUNTED_CUSTOMER_PRICE", {
        normalPriceMinor: 120000n,
        customerPriceMinor: 96000n,
      })
    ).toBe(96000n);
  });
});
