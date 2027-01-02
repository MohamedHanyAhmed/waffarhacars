/**
 * Turning review rows into the figures a shopper sees.
 *
 * Pure, and separate from the query that feeds it, because PR 6B taught this the hard way: the
 * arithmetic that mattered lived inside a server-only module where no local test could reach it,
 * and CI was the first thing to find the bug. The rounding and the threshold are testable here
 * without a database.
 */

/**
 * How many reviews before an average is published.
 *
 * Below this the count is shown without a mean. One bad visit should not define a workshop's
 * page, and an "average" of a single number tells a shopper nothing he could act on.
 */
export const MIN_REVIEWS_FOR_AVERAGE = 3;

export type ReviewSummary = {
  reviewCount: number;
  /** One decimal place as a string, or null below the threshold. Never a float through JSON. */
  averageRating: string | null;
  priceHonoredCount: number;
  scopeHonoredCount: number;
};

/** Accepts whatever a driver returns for a count or a numeric average. */
export function toCount(value: unknown): number {
  if (typeof value === "number") return Math.trunc(value);
  if (typeof value === "bigint") return Number(value);
  if (value === null || value === undefined) return 0;
  const text = String(typeof value === "object" ? (value as object).toString() : value).trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`NON_INTEGER_COUNT: ${text}`);
  return Number(text);
}

/**
 * Rounds a rating to one decimal, half up, as a string.
 *
 * Half up rather than JavaScript's default, so 4.25 reads as 4.3 and not 4.2: the same rule this
 * codebase already applies to money, and for the same reason -- a figure shown to someone whose
 * livelihood it describes should not round against them by accident of floating point.
 */
export function formatRating(sum: number, count: number): string {
  const tenths = Math.floor((sum * 10) / count + 0.5);
  return (tenths / 10).toFixed(1);
}

/**
 * The published summary.
 *
 * `ratingSum` and `count` come from the rows that are visible; a hidden review is excluded by
 * the query, not corrected for here, so this function cannot disagree with what it was given.
 */
export function summarize(input: {
  ratingSum: unknown;
  reviewCount: unknown;
  priceHonoredCount: unknown;
  scopeHonoredCount: unknown;
}): ReviewSummary {
  const reviewCount = toCount(input.reviewCount);
  const ratingSum = toCount(input.ratingSum);
  return {
    reviewCount,
    averageRating:
      reviewCount >= MIN_REVIEWS_FOR_AVERAGE ? formatRating(ratingSum, reviewCount) : null,
    priceHonoredCount: toCount(input.priceHonoredCount),
    scopeHonoredCount: toCount(input.scopeHonoredCount),
  };
}
