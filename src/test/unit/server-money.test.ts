import { describe, expect, it } from "vitest";
import {
  MoneyError,
  commissionBasisAmountMinor,
  commissionMinor,
  discountMinor,
  formatMinorUnits,
  parseMajorToMinor,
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

describe("Money a person reads and types", () => {
  it("renders piastres as pounds, keeping both decimal places", () => {
    expect(formatMinorUnits("96000", "EGP", "en")).toBe("960.00 EGP");
    expect(formatMinorUnits("9605", "EGP", "en")).toBe("96.05 EGP");
    expect(formatMinorUnits("5", "EGP", "en")).toBe("0.05 EGP");
    expect(formatMinorUnits("0", "EGP", "en")).toBe("0.00 EGP");
  });

  it("groups thousands, so a large bill is legible at a counter", () => {
    expect(formatMinorUnits("123456789", "EGP", "en")).toBe("1,234,567.89 EGP");
  });

  it("uses Arabic separators when the screen is Arabic", () => {
    expect(formatMinorUnits("123456789", "EGP", "ar")).toBe("1٬234٬567٫89 EGP");
  });

  it("stays exact where a float would not", () => {
    // Ten billion pounds and one piastre. A Number cannot hold this, so the formatter must
    // never route the value through one.
    expect(formatMinorUnits("1000000000001", "EGP", "en")).toBe("10,000,000,000.01 EGP");
  });

  it("refuses minor units that are not an integer string", () => {
    for (const bad of ["96.00", "", "abc", "1e3", " 100"]) {
      expect(() => formatMinorUnits(bad, "EGP", "en")).toThrow(MoneyError);
    }
  });

  it("parses a typed amount to integer piastres", () => {
    expect(parseMajorToMinor("960.00")).toBe("96000");
    expect(parseMajorToMinor("960")).toBe("96000");
    expect(parseMajorToMinor("960.5")).toBe("96050");
    expect(parseMajorToMinor("0.05")).toBe("5");
    expect(parseMajorToMinor("0")).toBe("0");
    expect(parseMajorToMinor(" 960.00 ")).toBe("96000");
  });

  it("refuses anything that is not a plain positive amount", () => {
    // Each would otherwise become a wrong figure in a receivable rather than a visible error.
    for (const bad of ["-5", "960.001", "1,000", "abc", "", ".5", "9.", "1e3", "٩٦٠"]) {
      expect(parseMajorToMinor(bad)).toBeNull();
    }
  });

  it("round-trips what it formats", () => {
    for (const minor of ["0", "5", "96000", "123456789"]) {
      const shown = formatMinorUnits(minor, "EGP", "en").replace(/[, ]|EGP/g, "");
      expect(parseMajorToMinor(shown)).toBe(minor);
    }
  });
});
