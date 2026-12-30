import "server-only";
import { getPrisma } from "@/lib/db";
import { summarize, type ReviewSummary } from "@/lib/review/summary";

/**
 * The published review figures for a branch.
 *
 * Hidden reviews are excluded here, in the query, rather than corrected for afterwards: the
 * summary cannot then disagree with the rows it was computed from.
 *
 * Counts are cast to bigint and the sum likewise, but every value still goes through
 * `summarize`, which coerces whatever the driver returns. PR 6B's statement generation threw a
 * 500 on exactly this -- a Postgres SUM over integers is `numeric`, not `int8` -- and the cast
 * alone is not what makes it safe.
 */
export async function branchReviewSummary(branchId: string): Promise<ReviewSummary> {
  const prisma = getPrisma();
  const rows = await prisma.$queryRaw<
    Array<{
      ratingSum: unknown;
      reviewCount: unknown;
      priceHonoredCount: unknown;
      scopeHonoredCount: unknown;
    }>
  >`
    SELECT
      COALESCE(SUM("rating"), 0)::bigint AS "ratingSum",
      COUNT(*)::bigint AS "reviewCount",
      COUNT(*) FILTER (WHERE "priceHonored")::bigint AS "priceHonoredCount",
      COUNT(*) FILTER (WHERE "scopeHonored")::bigint AS "scopeHonoredCount"
    FROM verified_reviews
    WHERE "branchId" = ${branchId}::uuid
      AND "hiddenAt" IS NULL
  `;

  return summarize(
    rows[0] ?? { ratingSum: 0, reviewCount: 0, priceHonoredCount: 0, scopeHonoredCount: 0 }
  );
}
