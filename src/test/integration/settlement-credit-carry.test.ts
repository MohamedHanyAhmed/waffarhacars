import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { POST as completeRoute } from "@/app/api/v1/provider/complete/route";
import { POST as generateRoute } from "@/app/api/v1/staff/settlements/route";
import { GET as staffDetailRoute } from "@/app/api/v1/staff/settlements/[batchId]/route";
import { GET as providerStatementsRoute } from "@/app/api/v1/provider/statements/route";
import { cairoMonthBounds } from "@/lib/settlement/period";
import {
  CUSTOMER_PRICE_MINOR,
  checkedIn,
  identity,
  request,
  revealCompletionCode,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

/**
 * A credit raised after the statement that billed its job has closed.
 *
 * This is the hole this slice closes. Settlement only ever selected accruals with no line item,
 * and netted credits at that instant, so a credit created afterwards was netted by nothing and
 * reported by nothing: a correct row in commission_adjustments that no statement mentioned and
 * no screen showed. The workshop was simply short.
 */

const FIRST_YEAR = 2026;
const FIRST_MONTH = 6;
const SECOND_MONTH = 7;

beforeAll(setupIntegrationWorld, 240_000);
afterAll(teardownIntegrationWorld, 120_000);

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
      amountPaidMinor: CUSTOMER_PRICE_MINOR.toString(),
    })
  );
  expect(response.status).toBe(200);
  return visit;
}

async function accrueIn(reservationId: string, year: number, month: number) {
  const { startAt } = cairoMonthBounds(year, month);
  await getPrisma().commissionAccrual.update({
    where: { reservationId },
    data: { accruedAt: new Date(startAt.getTime() + 36 * 3_600_000) },
  });
}

async function generate(session: string | undefined, providerId: string, month: number) {
  const response = await generateRoute(
    request("/api/v1/staff/settlements", "POST", session, {
      providerOrganizationId: providerId,
      periodYear: FIRST_YEAR,
      periodMonth: month,
    })
  );
  return { response, body: await response.json() };
}

/**
 * A reversal raised against a job, by hand.
 *
 * The dispute flow cannot reach this state today -- COMPLETED is terminal, so a dispute
 * precedes any accrual -- which is precisely why the credit path has to be proven here: the
 * invariant must already hold on the day that flow is opened, and that day is too late to find
 * out it does not.
 */
async function reverse(reservationId: string, providerId: string, userId: string, amount: bigint) {
  return getPrisma().commissionAdjustment.create({
    data: {
      reservationId,
      providerOrganizationId: providerId,
      kind: "REVERSAL",
      currency: "EGP",
      amountMinor: amount,
      reason: "Ops voided the service after the statement had closed.",
      createdByUserId: userId,
    },
    select: { id: true, settlementBatchId: true },
  });
}

/**
 * Puts a second month's job under the same workshop as the first.
 *
 * Each fixture builds its own provider, so two jobs are otherwise two workshops and a credit
 * from one could never meet a statement of the other. Only the owner moves; the accrual's
 * amount, rate and date are untouched. The reservation is moved with it so the two cannot
 * disagree about whose job it was -- there is no composite key forcing that, only the reader.
 */
async function reassignTo(reservationId: string, providerId: string) {
  await getPrisma().reservation.update({
    where: { id: reservationId },
    data: { providerOrganizationId: providerId },
  });
  await getPrisma().commissionAccrual.update({
    where: { reservationId },
    data: { providerOrganizationId: providerId },
  });
}

describe("A credit raised after its statement closed", () => {
  it("is carried onto the next statement instead of vanishing", async () => {
    const june = await completeJob();
    const providerId = june.f.providerId;
    const ops = june.f.ops;
    await accrueIn(june.reservationId, FIRST_YEAR, FIRST_MONTH);

    const finance = await identity("FINANCE_OFFICER");
    const first = await generate(finance.session, providerId, FIRST_MONTH);
    expect(first.response.status).toBe(201);
    expect(first.body.carriedCreditMinor).toBe("0");
    const billedGross = BigInt(first.body.grossAmountMinor);
    expect(billedGross).toBeGreaterThan(0n);

    // The job is now on a closed statement. The reversal arrives afterwards.
    const credit = await reverse(june.reservationId, providerId, ops.id, billedGross);
    expect(credit.settlementBatchId).toBeNull();

    // Before this change the money stopped here. The workshop must be told it is owed.
    const own = await providerStatementsRoute(
      request("/api/v1/provider/statements", "GET", june.staff.session)
    );
    const ownBody = await own.json();
    expect(own.status).toBe(200);
    expect(BigInt(ownBody.pendingCreditMinor)).toBe(billedGross);

    // July has its own job, large enough to absorb the credit.
    const july = await completeJob();
    await reassignTo(july.reservationId, providerId);
    await accrueIn(july.reservationId, FIRST_YEAR, SECOND_MONTH);

    const second = await generate(finance.session, providerId, SECOND_MONTH);
    expect(second.response.status).toBe(201);
    // The credit is given back on this statement.
    expect(BigInt(second.body.carriedCreditMinor)).toBe(billedGross);
    expect(second.body.pendingCreditMinor).toBe("0");
    expect(BigInt(second.body.netAmountMinor)).toBe(
      BigInt(second.body.grossAmountMinor) - billedGross
    );

    // And it is stamped, so nothing can give it back twice.
    const stamped = await getPrisma().commissionAdjustment.findUniqueOrThrow({
      where: { id: credit.id },
    });
    expect(stamped.settlementBatchId).toBe(second.body.settlementBatchId);
    expect(stamped.creditedAt).not.toBeNull();

    // Nothing is owed any more.
    const after = await providerStatementsRoute(
      request("/api/v1/provider/statements", "GET", june.staff.session)
    );
    expect((await after.json()).pendingCreditMinor).toBe("0");

    // The earlier statement is untouched: a closed statement is a record, not a draft.
    const firstDetail = await staffDetailRoute(
      request(`/api/v1/staff/settlements/${first.body.settlementBatchId}`, "GET", finance.session),
      { params: Promise.resolve({ batchId: first.body.settlementBatchId }) }
    );
    const firstBody = await firstDetail.json();
    expect(firstBody.grossAmountMinor).toBe(first.body.grossAmountMinor);
    expect(firstBody.carriedCreditMinor).toBe("0");
  });

  it("waits, visibly, when the next statement is too small to absorb it", async () => {
    const june = await completeJob();
    const providerId = june.f.providerId;
    await accrueIn(june.reservationId, FIRST_YEAR, FIRST_MONTH);

    const finance = await identity("FINANCE_OFFICER");
    const first = await generate(finance.session, providerId, FIRST_MONTH);
    expect(first.response.status).toBe(201);
    const billedGross = BigInt(first.body.grossAmountMinor);

    // A credit far larger than anything the next period will charge.
    const credit = await reverse(
      june.reservationId,
      providerId,
      june.f.ops.id,
      billedGross * 1000n
    );

    const july = await completeJob();
    await reassignTo(july.reservationId, providerId);
    await accrueIn(july.reservationId, FIRST_YEAR, SECOND_MONTH);

    const second = await generate(finance.session, providerId, SECOND_MONTH);
    expect(second.response.status).toBe(201);
    // Applying it would have made the statement negative, which the database forbids outright.
    expect(second.body.carriedCreditMinor).toBe("0");
    expect(BigInt(second.body.netAmountMinor)).toBeGreaterThan(0n);
    // So it is still owed, and says so.
    expect(BigInt(second.body.pendingCreditMinor)).toBe(billedGross * 1000n);

    const stillPending = await getPrisma().commissionAdjustment.findUniqueOrThrow({
      where: { id: credit.id },
    });
    expect(stillPending.settlementBatchId).toBeNull();
    expect(stillPending.creditedAt).toBeNull();
  });

  it("never counts a credit twice, inline and then carried", async () => {
    // A reversal raised before billing is netted against its own line. It must not then be
    // picked up again as a carried credit on the following statement.
    const june = await completeJob();
    const providerId = june.f.providerId;
    await accrueIn(june.reservationId, FIRST_YEAR, FIRST_MONTH);

    const half = CUSTOMER_PRICE_MINOR / 100n;
    const credit = await reverse(june.reservationId, providerId, june.f.ops.id, half);

    const finance = await identity("FINANCE_OFFICER");
    const first = await generate(finance.session, providerId, FIRST_MONTH);
    expect(first.response.status).toBe(201);
    // Netted inline, against the line for its own job.
    expect(BigInt(first.body.adjustmentAmountMinor)).toBe(half);
    expect(first.body.carriedCreditMinor).toBe("0");

    // And stamped to that statement, so it is accounted for exactly once.
    const stamped = await getPrisma().commissionAdjustment.findUniqueOrThrow({
      where: { id: credit.id },
    });
    expect(stamped.settlementBatchId).toBe(first.body.settlementBatchId);

    const july = await completeJob();
    await reassignTo(july.reservationId, providerId);
    await accrueIn(july.reservationId, FIRST_YEAR, SECOND_MONTH);

    const second = await generate(finance.session, providerId, SECOND_MONTH);
    expect(second.response.status).toBe(201);
    expect(second.body.carriedCreditMinor).toBe("0");
    expect(second.body.pendingCreditMinor).toBe("0");
    expect(BigInt(second.body.netAmountMinor)).toBe(BigInt(second.body.grossAmountMinor));
  });

  it("keeps the database's own guarantee that a credit is accounted for or it is not", async () => {
    const june = await completeJob();
    const credit = await reverse(june.reservationId, june.f.providerId, june.f.ops.id, 500n);

    // A batch id with no date, or a date with no batch, would be a moderation of the books
    // nobody could audit. The CHECK refuses both halves.
    await expect(
      getPrisma().commissionAdjustment.update({
        where: { id: credit.id },
        data: { creditedAt: new Date() },
      })
    ).rejects.toThrow();
  });
});
