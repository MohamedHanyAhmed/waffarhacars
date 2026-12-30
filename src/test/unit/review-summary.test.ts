import { describe, expect, it } from "vitest";
import { MIN_REVIEWS_FOR_AVERAGE, formatRating, summarize, toCount } from "@/lib/review/summary";

describe("Counting reviews from whatever the driver returns", () => {
  it("accepts every shape a count or sum can arrive as", () => {
    // COUNT() and SUM() over integers come back as bigint, numeric-as-string or Decimal
    // depending on the cast. PR 6B's 500 came from assuming one of them.
    expect(toCount(14)).toBe(14);
    expect(toCount(14n)).toBe(14);
    expect(toCount("14")).toBe(14);
    expect(toCount({ toString: () => "14" })).toBe(14);
    expect(toCount(null)).toBe(0);
    expect(toCount(undefined)).toBe(0);
  });

  it("refuses a non-integer count rather than truncating it quietly", () => {
    expect(() => toCount("4.5")).toThrow(/NON_INTEGER_COUNT/);
    expect(() => toCount("many")).toThrow(/NON_INTEGER_COUNT/);
  });
});

describe("Rounding a published rating", () => {
  it("rounds half up, so a rating never drifts down by accident", () => {
    // 17 / 4 = 4.25. Naive rounding gives 4.2; half up gives 4.3. The figure describes
    // somebody's livelihood, so it should not round against them through floating point.
    expect(formatRating(17, 4)).toBe("4.3");
    expect(formatRating(14, 3)).toBe("4.7");
    expect(formatRating(15, 3)).toBe("5.0");
    expect(formatRating(3, 3)).toBe("1.0");
  });

  it("always shows one decimal place, so ratings line up in a column", () => {
    expect(formatRating(20, 4)).toBe("5.0");
    expect(formatRating(12, 3)).toBe("4.0");
  });
});

describe("The published summary", () => {
  it("publishes an average only once three reviews exist", () => {
    expect(MIN_REVIEWS_FOR_AVERAGE).toBe(3);

    const two = summarize({
      ratingSum: 9,
      reviewCount: 2,
      priceHonoredCount: 2,
      scopeHonoredCount: 1,
    });
    expect(two.reviewCount).toBe(2);
    // One bad visit should not define a workshop's page, and a mean of two numbers is thin.
    expect(two.averageRating).toBeNull();
    // The facts that need no averaging are published from the first review.
    expect(two.priceHonoredCount).toBe(2);
    expect(two.scopeHonoredCount).toBe(1);

    const three = summarize({
      ratingSum: 14,
      reviewCount: 3,
      priceHonoredCount: 3,
      scopeHonoredCount: 3,
    });
    expect(three.averageRating).toBe("4.7");
  });

  it("gives no average for no reviews, rather than dividing by zero", () => {
    const none = summarize({
      ratingSum: null,
      reviewCount: 0,
      priceHonoredCount: null,
      scopeHonoredCount: null,
    });
    expect(none).toEqual({
      reviewCount: 0,
      averageRating: null,
      priceHonoredCount: 0,
      scopeHonoredCount: 0,
    });
  });

  it("reads a sum and count that arrive as strings", () => {
    const summary = summarize({
      ratingSum: "19",
      reviewCount: "4",
      priceHonoredCount: "4",
      scopeHonoredCount: "3",
    });
    expect(summary.averageRating).toBe("4.8");
    expect(summary.reviewCount).toBe(4);
  });
});
