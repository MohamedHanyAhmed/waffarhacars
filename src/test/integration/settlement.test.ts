import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { POST as completeRoute } from "@/app/api/v1/provider/complete/route";
import { GET as staffListRoute, POST as generateRoute } from "@/app/api/v1/staff/settlements/route";
import { GET as staffDetailRoute } from "@/app/api/v1/staff/settlements/[batchId]/route";
import { POST as paymentRoute } from "@/app/api/v1/staff/settlements/[batchId]/payments/route";
import { GET as providerStatementsRoute } from "@/app/api/v1/provider/statements/route";
import { cairoMonthBounds, monthOf } from "@/lib/settlement/period";
import {
  CUSTOMER_PRICE_MINOR,
  checkedIn,
  identity,
  request,
  revealCompletionCode,
  setupIntegrationWorld,
  teardownIntegrationWorld,
  type Fixture,
} from "./helpers/reservation-world";

/** A month that is certainly finished, so its statement can be final. */
const BILLED_YEAR = 2026;
const BILLED_MONTH = 6;
const NEXT_YEAR = 2026;
const NEXT_MONTH = 7;

async function finance() {
  const who = await identity("FINANCE_OFFICER");
  return who;
}

async function completeJob(options: Parameters<typeof checkedIn>[0] = {}) {
  const visit = await checkedIn(options);
  const revealed = await revealCompletionCode(visit.f, visit.reservationId);
  expect(revealed.response.status).toBe(201);
  const response = await completeRoute(
    request("/api/v1/provider/complete", "POST", visit.staff.session, {
      commandId: crypto.randomUUID(),
      reservationId: visit.reservationId,
      confirmationCode: revealed.body.completionCode.code,
      expectedVersion: 2,
      // What the customer actually paid. The accrual's basis is the frozen snapshot rather than
      // this figure, but the command will not be accepted without it.
      amountPaidMinor: CUSTOMER_PRICE_MINOR.toString(),
    })
  );
  expect(response.status).toBe(200);
  return visit;
}

/**
 * Moves a finished job's accrual into a past month.
 *
 * The accrual itself is created by the real completion flow; only when it happened is moved,
 * which is exactly what "this job was done last month" means. Without this every accrual would
 * land in the current month, which is not closed and so cannot be billed at all.
 */
async function accrueIn(reservationId: string, year: number, month: number) {
  const { startAt } = cairoMonthBounds(year, month);
  const accruedAt = new Date(startAt.getTime() + 36 * 3_600_000);
  await getPrisma().commissionAccrual.update({
    where: { reservationId },
    data: { accruedAt },
  });
  return accruedAt;
}

async function generate(
  session: string | undefined,
  providerOrganizationId: string,
  year = BILLED_YEAR,
  month = BILLED_MONTH
) {
  const response = await generateRoute(
    request("/api/v1/staff/settlements", "POST", session, {
      providerOrganizationId,
      periodYear: year,
      periodMonth: month,
    })
  );
  return { response, body: await response.json() };
}

async function pay(
  session: string | undefined,
  batchId: string,
  amountMinor: string,
  expectedVersion: number
) {
  const response = await paymentRoute(
    request(`/api/v1/staff/settlements/${batchId}/payments`, "POST", session, {
      amountMinor,
      reference: `BANK-${crypto.randomUUID().slice(0, 8)}`,
      receivedAt: new Date().toISOString(),
      expectedVersion,
    }),
    { params: Promise.resolve({ batchId }) }
  );
  return { response, body: await response.json() };
}

function providerIdOf(f: Fixture): string {
  return f.providerId;
}

describe("Settlement statements through real routes and PostgreSQL", () => {
  beforeAll(setupIntegrationWorld);
  afterAll(teardownIntegrationWorld);

  it("bills a finished job as one line on its month's statement", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();

    const { response, body } = await generate(officer.session, providerIdOf(visit.f));

    expect(response.status).toBe(201);
    expect(body.periodLabel).toBe("2026-06");
    expect(body.lineItemCount).toBe(1);
    // 96 000 piastres at 1000 bps, the frozen terms the completion accrued on.
    expect(body.grossAmountMinor).toBe("9600");
    expect(body.adjustmentAmountMinor).toBe("0");
    expect(body.netAmountMinor).toBe("9600");
    expect(body.currency).toBe("EGP");

    const detail = await staffDetailRoute(
      request(`/api/v1/staff/settlements/${body.settlementBatchId}`, "GET", officer.session),
      { params: Promise.resolve({ batchId: body.settlementBatchId }) }
    );
    const full = await detail.json();
    expect(detail.status).toBe(200);
    expect(full.lineItems).toHaveLength(1);
    expect(full.lineItems[0].reservationId).toBe(visit.reservationId);
    expect(full.lineItems[0].netAmountMinor).toBe("9600");
    expect(full.lineItems[0].rateBps).toBe(1000);
    expect(full.status).toBe("ISSUED");
    expect(full.paidAmountMinor).toBe("0");
    expect(full.outstandingMinor).toBe("9600");
  });

  it("refuses to bill the same month twice", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();

    const first = await generate(officer.session, providerIdOf(visit.f));
    expect(first.response.status).toBe(201);

    const second = await generate(officer.session, providerIdOf(visit.f));
    expect(second.response.status).toBe(409);
    // NOTHING_TO_BILL would also be a refusal, but for the wrong reason: the period must be
    // recognised as already billed, not merely as empty now that its jobs are on a statement.
    expect(second.body.error).toBe("PERIOD_ALREADY_BILLED");
  });

  it("has the database refuse a duplicate period, not only the code", async () => {
    // The route's check races with itself under concurrency; this is the constraint that holds
    // when it loses. Written directly, bypassing the code path that means to prevent it.
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body } = await generate(officer.session, providerIdOf(visit.f));

    const db = getPrisma();
    const original = await db.settlementBatch.findUniqueOrThrow({
      where: { id: body.settlementBatchId },
    });
    await expect(
      db.settlementBatch.create({
        data: {
          providerOrganizationId: original.providerOrganizationId,
          periodYear: original.periodYear,
          periodMonth: original.periodMonth,
          periodLabel: original.periodLabel,
          periodStartAt: original.periodStartAt,
          periodEndAt: original.periodEndAt,
          currency: original.currency,
          grossAmountMinor: 1n,
          netAmountMinor: 1n,
          lineItemCount: 1,
          generatedByUserId: officer.id,
        },
      })
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("never puts one job on two statements", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const billed = await generate(officer.session, providerIdOf(visit.f));
    expect(billed.response.status).toBe(201);

    // The adjacent month holds nothing, which is itself the proof that strict period selection
    // did not reach backwards and sweep the billed job in again.
    const adjacent = await generate(officer.session, providerIdOf(visit.f), NEXT_YEAR, NEXT_MONTH);
    expect(adjacent.response.status).toBe(409);
    expect(adjacent.body.error).toBe("NOTHING_TO_BILL");

    const db = getPrisma();
    expect(
      await db.settlementLineItem.count({ where: { reservationId: visit.reservationId } })
    ).toBe(1);
    // And the database refuses a second line for that job however it is attempted.
    const line = await db.settlementLineItem.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    await expect(
      db.settlementLineItem.create({
        data: {
          settlementBatchId: line.settlementBatchId,
          reservationId: line.reservationId,
          currency: line.currency,
          grossAmountMinor: line.grossAmountMinor,
          netAmountMinor: line.netAmountMinor,
          basis: line.basis,
          rateBps: line.rateBps,
          accruedAt: line.accruedAt,
        },
      })
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("refuses a month that has not finished", async () => {
    const visit = await completeJob();
    const officer = await finance();
    const current = monthOf(new Date());

    const { response, body } = await generate(
      officer.session,
      providerIdOf(visit.f),
      current.year,
      current.month
    );

    expect(response.status).toBe(425);
    expect(body.error).toBe("PERIOD_NOT_CLOSED");
  });

  it("refuses an empty month rather than issuing a blank statement", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();

    const { response, body } = await generate(officer.session, providerIdOf(visit.f), 2026, 3);

    expect(response.status).toBe(409);
    expect(body.error).toBe("NOTHING_TO_BILL");
  });

  it("shows a reversed job netted to zero rather than omitting it", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const db = getPrisma();

    await db.commissionAdjustment.create({
      data: {
        reservationId: visit.reservationId,
        providerOrganizationId: providerIdOf(visit.f),
        kind: "REVERSAL",
        currency: "EGP",
        amountMinor: 9600n,
        reason: "Resolved in the customer's favour.",
        createdByUserId: officer.id,
      },
    });

    const { response, body } = await generate(officer.session, providerIdOf(visit.f));

    expect(response.status).toBe(201);
    // The job is on the statement, charged and credited in full. Omitting it would leave the
    // workshop unable to see that the credit was applied at all.
    expect(body.lineItemCount).toBe(1);
    expect(body.grossAmountMinor).toBe("9600");
    expect(body.adjustmentAmountMinor).toBe("9600");
    expect(body.netAmountMinor).toBe("0");

    // Nothing is owed, so the statement is square on issue. Were it left ISSUED it could never
    // be cleared, because any payment against a zero balance is an overpayment.
    expect(body.status).toBe("SETTLED");
    const stored = await db.settlementBatch.findUniqueOrThrow({
      where: { id: body.settlementBatchId },
    });
    expect(stored.status).toBe("SETTLED");
    expect(stored.settledAt).not.toBeNull();
    // No payment will ever arrive to settle the job itself, so issuing the statement does.
    const accrual = await db.commissionAccrual.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(accrual.status).toBe("SETTLED");

    const attempt = await pay(officer.session, body.settlementBatchId, "1", 1);
    expect(attempt.response.status).toBe(409);
    expect(attempt.body.error).toBe("ALREADY_SETTLED");
  });

  it("accumulates part-payments and settles only when the balance reaches zero", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body: batch } = await generate(officer.session, providerIdOf(visit.f));
    const db = getPrisma();

    const first = await pay(officer.session, batch.settlementBatchId, "4000", 1);
    expect(first.response.status).toBe(201);
    expect(first.body.status).toBe("PARTIALLY_PAID");
    expect(first.body.paidAmountMinor).toBe("4000");
    expect(first.body.outstandingMinor).toBe("5600");
    expect(first.body.version).toBe(2);

    // Still accrued: the workshop has been invoiced, not paid up.
    expect(
      (
        await db.commissionAccrual.findUniqueOrThrow({
          where: { reservationId: visit.reservationId },
        })
      ).status
    ).toBe("ACCRUED");

    const second = await pay(officer.session, batch.settlementBatchId, "5600", 2);
    expect(second.response.status).toBe(201);
    expect(second.body.status).toBe("SETTLED");
    expect(second.body.outstandingMinor).toBe("0");

    const settled = await db.settlementBatch.findUniqueOrThrow({
      where: { id: batch.settlementBatchId },
    });
    expect(settled.status).toBe("SETTLED");
    expect(settled.settledAt).not.toBeNull();
    expect(settled.paidAmountMinor).toBe(9600n);

    // Only now does the accrual read as money received.
    expect(
      (
        await db.commissionAccrual.findUniqueOrThrow({
          where: { reservationId: visit.reservationId },
        })
      ).status
    ).toBe("SETTLED");
  });

  it("keeps the paid total equal to the sum of its payment rows", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body: batch } = await generate(officer.session, providerIdOf(visit.f));

    await pay(officer.session, batch.settlementBatchId, "1000", 1);
    await pay(officer.session, batch.settlementBatchId, "2500", 2);
    await pay(officer.session, batch.settlementBatchId, "100", 3);

    const db = getPrisma();
    const rows = await db.settlementPayment.aggregate({
      where: { settlementBatchId: batch.settlementBatchId },
      _sum: { amountMinor: true },
      _count: true,
    });
    const stored = await db.settlementBatch.findUniqueOrThrow({
      where: { id: batch.settlementBatchId },
    });
    expect(rows._count).toBe(3);
    expect(stored.paidAmountMinor).toBe(rows._sum.amountMinor);
    expect(stored.paidAmountMinor).toBe(3600n);
  });

  it("refuses an overpayment and names what is outstanding", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body: batch } = await generate(officer.session, providerIdOf(visit.f));

    await pay(officer.session, batch.settlementBatchId, "9000", 1);
    const over = await pay(officer.session, batch.settlementBatchId, "601", 2);

    expect(over.response.status).toBe(409);
    expect(over.body.error).toBe("OVERPAYMENT");
    // The figure finance needs is in the message, so the next attempt is right first time.
    expect(over.body.message).toContain("600");

    const exact = await pay(officer.session, batch.settlementBatchId, "600", 2);
    expect(exact.response.status).toBe(201);
    expect(exact.body.status).toBe("SETTLED");
  });

  it("refuses a payment against a settled statement", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body: batch } = await generate(officer.session, providerIdOf(visit.f));

    await pay(officer.session, batch.settlementBatchId, "9600", 1);
    const again = await pay(officer.session, batch.settlementBatchId, "1", 2);

    expect(again.response.status).toBe(409);
    expect(again.body.error).toBe("ALREADY_SETTLED");
  });

  it("refuses a payment recorded against a stale version", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body: batch } = await generate(officer.session, providerIdOf(visit.f));

    await pay(officer.session, batch.settlementBatchId, "1000", 1);
    const stale = await pay(officer.session, batch.settlementBatchId, "1000", 1);

    expect(stale.response.status).toBe(409);
    expect(stale.body.error).toBe("VERSION_CONFLICT");
  });

  it("refuses a payment dated in the future", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body: batch } = await generate(officer.session, providerIdOf(visit.f));

    const response = await paymentRoute(
      request(
        `/api/v1/staff/settlements/${batch.settlementBatchId}/payments`,
        "POST",
        officer.session,
        {
          amountMinor: "100",
          reference: "BANK-FUTURE",
          receivedAt: new Date(Date.now() + 86_400_000).toISOString(),
          expectedVersion: 1,
        }
      ),
      { params: Promise.resolve({ batchId: batch.settlementBatchId }) }
    );

    expect(response.status).toBe(422);
    expect((await response.json()).error).toBe("RECEIVED_IN_FUTURE");
  });

  it("counts the jobs an earlier unbilled month left behind", async () => {
    const visit = await completeJob();
    // Two jobs for one provider: one in the month being billed, one in a month nobody billed.
    const earlier = await completeJob();
    await getPrisma().commissionAccrual.update({
      where: { reservationId: earlier.reservationId },
      data: {
        providerOrganizationId: providerIdOf(visit.f),
        accruedAt: cairoMonthBounds(2026, 4).startAt,
      },
    });
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();

    const { response, body } = await generate(officer.session, providerIdOf(visit.f));

    expect(response.status).toBe(201);
    expect(body.lineItemCount).toBe(1);
    // Not an error, but finance must see it: this is revenue on no statement at all.
    expect(body.unbilledBeforePeriod).toBe(1);
  });

  it("shows a workshop its own statements and hides everyone else's", async () => {
    const mine = await completeJob();
    await accrueIn(mine.reservationId, BILLED_YEAR, BILLED_MONTH);
    const officer = await finance();
    const { body: myBatch } = await generate(officer.session, providerIdOf(mine.f));

    const theirs = await completeJob();
    await accrueIn(theirs.reservationId, BILLED_YEAR, BILLED_MONTH);
    const { body: theirBatch } = await generate(officer.session, providerIdOf(theirs.f));
    expect(theirBatch.settlementBatchId).not.toBe(myBatch.settlementBatchId);

    const own = await providerStatementsRoute(
      request("/api/v1/provider/statements", "GET", mine.staff.session)
    );
    const ownBody = await own.json();
    expect(own.status).toBe(200);
    expect(ownBody.statements).toHaveLength(1);
    expect(ownBody.statements[0].settlementBatchId).toBe(myBatch.settlementBatchId);
    expect(ownBody.totalOutstandingMinor).toBe("9600");

    // Another workshop's statement reads as absent, not as forbidden: a 403 would confirm the
    // id is real, which is the whole of what someone probing ids is after.
    const foreign = await providerStatementsRoute(
      request(
        `/api/v1/provider/statements?batchId=${theirBatch.settlementBatchId}`,
        "GET",
        mine.staff.session
      )
    );
    expect(foreign.status).toBe(404);
    expect((await foreign.json()).error).toBe("SETTLEMENT_NOT_FOUND");
  });

  it("keeps billing away from the people who decide disputes", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);
    const ops = await identity("OPS_SUPERVISOR");

    // Operations decides whether a job was fulfilled, so it must not also bill for it.
    const generated = await generate(ops.session, providerIdOf(visit.f));
    expect(generated.response.status).toBe(403);

    const officer = await finance();
    const { body: batch } = await generate(officer.session, providerIdOf(visit.f));
    const paid = await pay(ops.session, batch.settlementBatchId, "100", 1);
    expect(paid.response.status).toBe(403);

    // And finance can read the ledger it is responsible for.
    const list = await staffListRoute(request("/api/v1/staff/settlements", "GET", officer.session));
    expect(list.status).toBe(200);
    expect((await list.json()).batches.length).toBeGreaterThan(0);
  });

  it("refuses an unauthenticated caller and a customer alike", async () => {
    const visit = await completeJob();
    await accrueIn(visit.reservationId, BILLED_YEAR, BILLED_MONTH);

    const anonymous = await generate(undefined, providerIdOf(visit.f));
    expect(anonymous.response.status).toBe(401);

    // Signed in, but not staff at all: refused for who they are, not for being unknown.
    const asCustomer = await generate(visit.f.customer.session, providerIdOf(visit.f));
    expect(asCustomer.response.status).toBe(403);
  });
});
