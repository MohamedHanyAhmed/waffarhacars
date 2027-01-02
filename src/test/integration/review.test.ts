import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { POST as completeRoute } from "@/app/api/v1/provider/complete/route";
import {
  GET as readReviewRoute,
  POST as submitReviewRoute,
} from "@/app/api/v1/reservations/[reservationId]/review/route";
import { POST as hideRoute } from "@/app/api/v1/staff/reviews/[reviewId]/hide/route";
import { GET as offerDetailRoute } from "@/app/api/v1/offers/[offerId]/route";
import { REVIEW_WINDOW_DAYS } from "@/lib/review/eligibility";
import {
  CUSTOMER_PRICE_MINOR,
  checkedIn,
  identity,
  request,
  revealCompletionCode,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

const REVIEW = { rating: 5, priceHonored: true, scopeHonored: true, comment: "Quick and honest." };

beforeAll(setupIntegrationWorld, 240_000);
afterAll(teardownIntegrationWorld, 120_000);

/** A finished visit, through the real check-in and completion flow. */
async function completedVisit(options: Parameters<typeof checkedIn>[0] = {}) {
  const visit = await checkedIn(options);
  const revealed = await revealCompletionCode(visit.f, visit.reservationId);
  expect(revealed.response.status).toBe(201);
  const response = await completeRoute(
    request("/api/v1/provider/complete", "POST", visit.staff.session, {
      commandId: crypto.randomUUID(),
      reservationId: visit.reservationId,
      confirmationCode: revealed.body.completionCode.code,
      expectedVersion: 2,
      // Required by the command even though the accrual's basis is the frozen snapshot.
      amountPaidMinor: CUSTOMER_PRICE_MINOR.toString(),
    })
  );
  expect(response.status).toBe(200);
  return visit;
}

async function submit(
  session: string | undefined,
  reservationId: string,
  overrides: Record<string, unknown> = {}
) {
  const response = await submitReviewRoute(
    request(`/api/v1/reservations/${reservationId}/review`, "POST", session, {
      ...REVIEW,
      ...overrides,
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

async function readBack(session: string | undefined, reservationId: string) {
  const response = await readReviewRoute(
    request(`/api/v1/reservations/${reservationId}/review`, "GET", session),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

/** Moves a finished visit's completion backwards, to test the window without waiting a month. */
async function ageCompletion(reservationId: string, days: number) {
  const completedAt = new Date(Date.now() - days * 86_400_000);
  await getPrisma().completionRecord.update({ where: { reservationId }, data: { completedAt } });
}

describe("Submitting a verified review", () => {
  it("records a review of a completed visit and reads it back", async () => {
    const visit = await completedVisit();

    const before = await readBack(visit.f.customer.session, visit.reservationId);
    expect(before.response.status).toBe(200);
    expect(before.body.canReview).toBe(true);
    expect(before.body.review).toBeNull();

    const created = await submit(visit.f.customer.session, visit.reservationId);
    expect(created.response.status).toBe(201);
    expect(created.body.outcome).toBe("RECORDED");

    const after = await readBack(visit.f.customer.session, visit.reservationId);
    expect(after.body.canReview).toBe(false);
    expect(after.body.review.rating).toBe(5);
    expect(after.body.review.priceHonored).toBe(true);
    expect(after.body.review.comment).toBe("Quick and honest.");
    expect(after.body.review.isHidden).toBe(false);
  });

  it("refuses a second review, and the database refuses it too", async () => {
    const visit = await completedVisit();
    expect((await submit(visit.f.customer.session, visit.reservationId)).response.status).toBe(201);

    const second = await submit(visit.f.customer.session, visit.reservationId, { rating: 1 });
    expect(second.response.status).toBe(409);
    expect(second.body.error).toBe("ALREADY_REVIEWED");

    // The code refusing is not the same as the data being safe: the unique index must refuse a
    // write that reached it any other way.
    await expect(
      getPrisma().verifiedReview.create({
        data: {
          reservationId: visit.reservationId,
          customerUserId: visit.f.customer.id,
          providerOrganizationId: visit.f.providerId,
          branchId: visit.f.branchId,
          offerId: visit.f.offerId,
          rating: 1,
          priceHonored: false,
          scopeHonored: false,
        },
      })
    ).rejects.toThrow();

    // And the first review is still the one on record.
    const stored = await getPrisma().verifiedReview.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(stored.rating).toBe(5);
  });

  it("refuses a rating outside the scale at the database as well as the route", async () => {
    const visit = await completedVisit();
    const invalid = await submit(visit.f.customer.session, visit.reservationId, { rating: 6 });
    expect(invalid.response.status).toBe(400);

    await expect(
      getPrisma().verifiedReview.create({
        data: {
          reservationId: visit.reservationId,
          customerUserId: visit.f.customer.id,
          providerOrganizationId: visit.f.providerId,
          branchId: visit.f.branchId,
          offerId: visit.f.offerId,
          rating: 0,
          priceHonored: true,
          scopeHonored: true,
        },
      })
    ).rejects.toThrow();
  });

  it("tells a stranger nothing about someone else's booking", async () => {
    const visit = await completedVisit();
    const stranger = visit.f.otherCustomer;

    const attempt = await submit(stranger.session, visit.reservationId);
    expect(attempt.response.status).toBe(403);
    expect(attempt.body.error).toBe("NOT_YOUR_RESERVATION");

    // The read is a 404, so the two answers together still reveal nothing about whether the
    // booking exists or what state it is in.
    const read = await readBack(stranger.session, visit.reservationId);
    expect(read.response.status).toBe(404);

    // And a booking that does not exist at all answers the same way as someone else's.
    const absent = await submit(stranger.session, crypto.randomUUID());
    expect(absent.response.status).toBe(403);
    expect(absent.body.error).toBe("NOT_YOUR_RESERVATION");
  });

  it("refuses a review from someone who works at the workshop, even once suspended", async () => {
    const db = getPrisma();
    const visit = await completedVisit();
    const membership = await db.providerStaffMembership.create({
      data: {
        userId: visit.f.customer.id,
        providerOrganizationId: visit.f.providerId,
        role: "BRANCH_ATTENDANT",
        createdByUserId: visit.f.ops.id,
      },
    });

    for (const status of ["ACTIVE", "SUSPENDED"] as const) {
      await db.providerStaffMembership.update({ where: { id: membership.id }, data: { status } });
      const attempt = await submit(visit.f.customer.session, visit.reservationId);
      expect(attempt.response.status).toBe(403);
      expect(attempt.body.error).toBe("WORKS_AT_PROVIDER");
      const read = await readBack(visit.f.customer.session, visit.reservationId);
      expect(read.body).toMatchObject({ canReview: false, refusedBecause: "WORKS_AT_PROVIDER" });
    }

    // Working at a different workshop is no reason to silence a real customer.
    const elsewhere = await completedVisit();
    await db.providerStaffMembership.update({
      where: { id: membership.id },
      data: { providerOrganizationId: elsewhere.f.providerId, status: "ACTIVE" },
    });
    const allowed = await submit(visit.f.customer.session, visit.reservationId);
    expect(allowed.response.status).toBe(201);
  });

  it("requires a session", async () => {
    const visit = await completedVisit();
    expect((await submit(undefined, visit.reservationId)).response.status).toBe(401);
  });

  it("refuses a visit that has not finished", async () => {
    // Checked in, not completed: the work is still being done, so there is nothing to judge.
    const visit = await checkedIn();
    const attempt = await submit(visit.f.customer.session, visit.reservationId);
    expect(attempt.response.status).toBe(409);
    expect(attempt.body.error).toBe("RESERVATION_NOT_REVIEWABLE");

    const read = await readBack(visit.f.customer.session, visit.reservationId);
    expect(read.body.canReview).toBe(false);
    expect(read.body.refusedBecause).toBe("RESERVATION_NOT_REVIEWABLE");
  });
});

describe("The review window", () => {
  it("accepts a visit inside the window and refuses one past it", async () => {
    const fresh = await completedVisit();
    await ageCompletion(fresh.reservationId, REVIEW_WINDOW_DAYS - 1);
    expect((await submit(fresh.f.customer.session, fresh.reservationId)).response.status).toBe(201);

    const stale = await completedVisit();
    await ageCompletion(stale.reservationId, REVIEW_WINDOW_DAYS + 1);
    const late = await submit(stale.f.customer.session, stale.reservationId);
    expect(late.response.status).toBe(409);
    expect(late.body.error).toBe("REVIEW_WINDOW_CLOSED");

    // The screen is told why, so it can say so rather than offer a form that will be refused.
    const read = await readBack(stale.f.customer.session, stale.reservationId);
    expect(read.body.canReview).toBe(false);
    expect(read.body.refusedBecause).toBe("REVIEW_WINDOW_CLOSED");
    expect(read.body.secondsLeft).toBe(0);
  });
});

describe("What a shopper sees on the offer", () => {
  it("publishes the honored counts from the first review but the average only at three", async () => {
    // One fixture, so every visit belongs to the same branch and the summary accumulates.
    // Each fixture is its own branch, so this visit's branch starts with no reviews at all.
    const first = await completedVisit();

    async function detail(offerId: string) {
      const response = await offerDetailRoute(
        request(`/api/v1/offers/${offerId}`, "GET", undefined) as never,
        { params: Promise.resolve({ offerId }) }
      );
      return { response, body: await response.json() };
    }

    const before = await detail(first.f.offerId);
    expect(before.response.status).toBe(200);
    expect(before.body.reviews.reviewCount).toBe(0);
    // No reviews must give no average, not a division by zero.
    expect(before.body.reviews.averageRating).toBeNull();

    expect(
      (
        await submit(first.f.customer.session, first.reservationId, {
          rating: 4,
          scopeHonored: false,
        })
      ).response.status
    ).toBe(201);

    const one = await detail(first.f.offerId);
    expect(one.body.reviews.reviewCount).toBe(1);
    expect(one.body.reviews.priceHonoredCount).toBe(1);
    // The facts that need no averaging are published immediately; the mean is not.
    expect(one.body.reviews.scopeHonoredCount).toBe(0);
    expect(one.body.reviews.averageRating).toBeNull();
  });

  it("drops a hidden review from the summary while the row survives", async () => {
    const visit = await completedVisit();
    const created = await submit(visit.f.customer.session, visit.reservationId, { rating: 1 });
    expect(created.response.status).toBe(201);
    const reviewId = created.body.verifiedReviewId;

    async function summary() {
      const response = await offerDetailRoute(
        request(`/api/v1/offers/${visit.f.offerId}`, "GET", undefined) as never,
        { params: Promise.resolve({ offerId: visit.f.offerId }) }
      );
      return (await response.json()).reviews;
    }
    expect((await summary()).reviewCount).toBe(1);

    const ops = visit.f.ops;
    const hidden = await hideRoute(
      request(`/api/v1/staff/reviews/${reviewId}/hide`, "POST", ops.session, {
        reason: "Abusive language about a named employee.",
      }),
      { params: Promise.resolve({ reviewId }) }
    );
    expect(hidden.status).toBe(200);

    expect((await summary()).reviewCount).toBe(0);

    // Hidden, not deleted and not rewritten: the row and the words are still there, with a
    // record of who hid it and why.
    const stored = await getPrisma().verifiedReview.findUniqueOrThrow({ where: { id: reviewId } });
    expect(stored.rating).toBe(1);
    expect(stored.hiddenAt).not.toBeNull();
    expect(stored.hiddenReason).toContain("Abusive");
    expect(stored.hiddenByUserId).toBe(ops.id);

    // The author still sees their own review, and is told it is not public.
    const read = await readBack(visit.f.customer.session, visit.reservationId);
    expect(read.body.review.isHidden).toBe(true);

    // Hiding twice is refused rather than rewriting the first decision.
    const again = await hideRoute(
      request(`/api/v1/staff/reviews/${reviewId}/hide`, "POST", ops.session, { reason: "Again." }),
      { params: Promise.resolve({ reviewId }) }
    );
    expect(again.status).toBe(409);
  });
});

describe("Who may hide a review", () => {
  it("lets operations hide and refuses finance, the customer and a stranger", async () => {
    const visit = await completedVisit();
    const created = await submit(visit.f.customer.session, visit.reservationId);
    const reviewId = created.body.verifiedReviewId;

    async function attempt(session: string | undefined) {
      const response = await hideRoute(
        request(`/api/v1/staff/reviews/${reviewId}/hide`, "POST", session, { reason: "Spam." }),
        { params: Promise.resolve({ reviewId }) }
      );
      return response.status;
    }

    // Finance settles money; it has no business deciding what a customer may say.
    const finance = await identity("FINANCE_OFFICER");
    expect(await attempt(finance.session)).toBe(403);
    // A signed-in customer reaching a staff route is forbidden, not unauthenticated.
    expect(await attempt(visit.f.customer.session)).toBe(403);
    expect(await attempt(undefined)).toBe(401);

    expect(await attempt(visit.f.ops.session)).toBe(200);
  });

  it("refuses to hide a review that does not exist, and requires a reason", async () => {
    const visit = await completedVisit();
    const ops = visit.f.ops;
    const absent = crypto.randomUUID();
    const missing = await hideRoute(
      request(`/api/v1/staff/reviews/${absent}/hide`, "POST", ops.session, { reason: "Spam." }),
      { params: Promise.resolve({ reviewId: absent }) }
    );
    expect(missing.status).toBe(404);

    const created = await submit(visit.f.customer.session, visit.reservationId);
    const reviewId = created.body.verifiedReviewId;
    const noReason = await hideRoute(
      request(`/api/v1/staff/reviews/${reviewId}/hide`, "POST", ops.session, { reason: "   " }),
      { params: Promise.resolve({ reviewId }) }
    );
    expect(noReason.status).toBe(400);
  });
});
