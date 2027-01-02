import "server-only";
import { z } from "zod";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";

export const HideReviewSchema = z
  .object({
    // Required, and the database agrees: a review hidden for no recorded reason is a decision
    // nobody can examine later.
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type HideReviewInput = z.infer<typeof HideReviewSchema>;

export type HideReviewResult =
  | { outcome: "HIDDEN"; verifiedReviewId: string }
  | { outcome: "REFUSED"; reason: "REVIEW_NOT_FOUND" | "ALREADY_HIDDEN" };

export function hideResponse(result: HideReviewResult): Response {
  if (result.outcome === "HIDDEN") {
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }
  return Response.json(
    {
      error: result.reason,
      message:
        result.reason === "REVIEW_NOT_FOUND"
          ? "Review not found."
          : "This review is already hidden.",
    },
    {
      status: result.reason === "REVIEW_NOT_FOUND" ? 404 : 409,
      headers: { "Cache-Control": "no-store" },
    }
  );
}

/**
 * Hides an abusive review from the published summary.
 *
 * Hiding, never editing and never deleting. The row survives with what was said, because a
 * moderator who could rewrite a customer's words would make the whole record worthless -- and
 * because the author must still be able to see their own review.
 */
export async function hideReview(
  actor: { userId: string },
  verifiedReviewId: string,
  input: HideReviewInput,
  now: Date = new Date(),
  ipFingerprint?: string
): Promise<HideReviewResult> {
  const prisma = getPrisma();

  return prisma.$transaction(async (tx) => {
    const review = await tx.verifiedReview.findUnique({
      where: { id: verifiedReviewId },
      select: { id: true, branchId: true, hiddenAt: true },
    });
    if (!review) return { outcome: "REFUSED", reason: "REVIEW_NOT_FOUND" } as const;
    if (review.hiddenAt) return { outcome: "REFUSED", reason: "ALREADY_HIDDEN" } as const;

    await tx.verifiedReview.update({
      where: { id: verifiedReviewId },
      data: { hiddenAt: now, hiddenByUserId: actor.userId, hiddenReason: input.reason },
    });

    await logAuditEvent(
      {
        actorUserId: actor.userId,
        eventType: "REVIEW_HIDDEN",
        targetEntity: `review:${review.id}`,
        ipFingerprint,
        metadata: { verifiedReviewId: review.id, branchId: review.branchId, reason: input.reason },
      },
      tx
    );

    return { outcome: "HIDDEN", verifiedReviewId: review.id } as const;
  });
}
