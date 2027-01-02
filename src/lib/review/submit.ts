import "server-only";
import { z } from "zod";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import { reviewRefusal, secondsLeftToReview, type ReviewRefusal } from "@/lib/review/eligibility";

export const SubmitReviewSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    priceHonored: z.boolean(),
    scopeHonored: z.boolean(),
    // Trimmed to null rather than stored blank, so a screen can tell "said nothing" from
    // "said something empty". The CHECK refuses a blank string either way.
    comment: z
      .string()
      .max(2000)
      .transform((value) => value.trim())
      .refine((value) => value.length <= 2000)
      .optional()
      .nullable(),
  })
  .strict();
export type SubmitReviewInput = z.infer<typeof SubmitReviewSchema>;

const REFUSAL_STATUS: Record<ReviewRefusal | "ALREADY_REVIEWED", 403 | 409> = {
  // A stranger is told the same thing whether or not the visit exists, so an id cannot be
  // probed for the existence of someone else's booking.
  NOT_YOUR_RESERVATION: 403,
  WORKS_AT_PROVIDER: 403,
  RESERVATION_NOT_REVIEWABLE: 409,
  REVIEW_WINDOW_CLOSED: 409,
  ALREADY_REVIEWED: 409,
};

const REFUSAL_MESSAGE: Record<ReviewRefusal | "ALREADY_REVIEWED", string> = {
  NOT_YOUR_RESERVATION: "This booking is not yours to review.",
  WORKS_AT_PROVIDER: "People who work at a center cannot review it.",
  RESERVATION_NOT_REVIEWABLE: "Only a completed visit can be reviewed.",
  REVIEW_WINDOW_CLOSED: "The window for reviewing this visit has closed.",
  ALREADY_REVIEWED: "You have already reviewed this visit.",
};

export type SubmitReviewResult =
  | { outcome: "RECORDED"; verifiedReviewId: string; submittedAt: string }
  | { outcome: "REFUSED"; reason: ReviewRefusal | "ALREADY_REVIEWED" };

export function reviewResponse(result: SubmitReviewResult): Response {
  if (result.outcome === "RECORDED") {
    return Response.json(result, { status: 201, headers: { "Cache-Control": "no-store" } });
  }
  return Response.json(
    { error: result.reason, message: REFUSAL_MESSAGE[result.reason] },
    { status: REFUSAL_STATUS[result.reason], headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * Whether this person has a staff account at the workshop. Suspended accounts count: leaving
 * does not turn someone into an ordinary customer, and suspending one must not unlock a review.
 */
async function worksAtProvider(
  db: Pick<ReturnType<typeof getPrisma>, "providerStaffMembership">,
  userId: string,
  providerOrganizationId: string
): Promise<boolean> {
  const membership = await db.providerStaffMembership.findFirst({
    where: { userId, providerOrganizationId },
    select: { id: true },
  });
  return membership !== null;
}

/**
 * Records a customer's review of a visit.
 *
 * Refusals are returned rather than thrown. Throwing out of `$transaction` would roll back the
 * state a rejection had just recorded -- the lesson from PR 5A's check-in -- and here it would
 * also turn an ordinary "you already reviewed this" into a 500.
 */
export async function submitReview(
  actor: { userId: string },
  reservationId: string,
  input: SubmitReviewInput,
  now: Date = new Date(),
  ipFingerprint?: string
): Promise<SubmitReviewResult> {
  const prisma = getPrisma();

  return prisma.$transaction(
    async (tx) => {
      const reservation = await tx.reservation.findUnique({
        where: { id: reservationId },
        select: {
          id: true,
          status: true,
          customerUserId: true,
          providerOrganizationId: true,
          branchId: true,
          offerId: true,
          // The only record of when the visit actually closed.
          completionRecord: { select: { completedAt: true } },
          verifiedReview: { select: { id: true } },
        },
      });

      // A missing booking is refused exactly as someone else's is.
      if (!reservation) {
        return { outcome: "REFUSED", reason: "NOT_YOUR_RESERVATION" } as const;
      }

      const refusal = reviewRefusal(
        {
          status: reservation.status,
          customerUserId: reservation.customerUserId,
          completedAt: reservation.completionRecord?.completedAt ?? null,
          worksAtProvider: await worksAtProvider(
            tx,
            actor.userId,
            reservation.providerOrganizationId
          ),
        },
        actor.userId,
        now
      );
      if (refusal) return { outcome: "REFUSED", reason: refusal } as const;

      // Checked after ownership and eligibility so the message never reveals that a stranger's
      // booking has been reviewed.
      if (reservation.verifiedReview) {
        return { outcome: "REFUSED", reason: "ALREADY_REVIEWED" } as const;
      }

      const comment = input.comment && input.comment.length > 0 ? input.comment : null;

      const review = await tx.verifiedReview.create({
        data: {
          reservationId: reservation.id,
          customerUserId: actor.userId,
          providerOrganizationId: reservation.providerOrganizationId,
          branchId: reservation.branchId,
          offerId: reservation.offerId,
          rating: input.rating,
          priceHonored: input.priceHonored,
          scopeHonored: input.scopeHonored,
          comment,
          submittedAt: now,
        },
        select: { id: true, submittedAt: true },
      });

      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "REVIEW_SUBMITTED",
          targetEntity: `review:${review.id}`,
          ipFingerprint,
          metadata: {
            verifiedReviewId: review.id,
            reservationId: reservation.id,
            branchId: reservation.branchId,
            rating: input.rating,
            priceHonored: input.priceHonored,
            scopeHonored: input.scopeHonored,
            // Whether anything was written, never the words: the audit trail is not a second
            // copy of what a customer said.
            hasComment: comment !== null,
          },
        },
        tx
      );

      return {
        outcome: "RECORDED",
        verifiedReviewId: review.id,
        submittedAt: review.submittedAt.toISOString(),
      } as const;
    },
    { timeout: 15_000 }
  );
}

/** A customer reading back their own review, and whether they may still write one. */
export async function readOwnReview(actor: { userId: string }, reservationId: string) {
  const prisma = getPrisma();
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    select: {
      customerUserId: true,
      providerOrganizationId: true,
      status: true,
      completionRecord: { select: { completedAt: true } },
      verifiedReview: {
        select: {
          id: true,
          rating: true,
          priceHonored: true,
          scopeHonored: true,
          comment: true,
          submittedAt: true,
          hiddenAt: true,
        },
      },
    },
  });

  if (!reservation || reservation.customerUserId !== actor.userId) return null;

  const completedAt = reservation.completionRecord?.completedAt ?? null;
  const refusal = reviewRefusal(
    {
      status: reservation.status,
      customerUserId: reservation.customerUserId,
      completedAt,
      worksAtProvider: await worksAtProvider(
        prisma,
        actor.userId,
        reservation.providerOrganizationId
      ),
    },
    actor.userId,
    new Date()
  );

  return {
    canReview: refusal === null && !reservation.verifiedReview,
    // Why not, so the screen can say so instead of showing a form that will be refused.
    refusedBecause: reservation.verifiedReview ? "ALREADY_REVIEWED" : refusal,
    secondsLeft: completedAt ? secondsLeftToReview(completedAt, new Date()) : 0,
    review: reservation.verifiedReview
      ? {
          verifiedReviewId: reservation.verifiedReview.id,
          rating: reservation.verifiedReview.rating,
          priceHonored: reservation.verifiedReview.priceHonored,
          scopeHonored: reservation.verifiedReview.scopeHonored,
          comment: reservation.verifiedReview.comment,
          submittedAt: reservation.verifiedReview.submittedAt.toISOString(),
          // The author still sees their own hidden review; only the public summary drops it.
          isHidden: reservation.verifiedReview.hiddenAt !== null,
        }
      : null,
  };
}
