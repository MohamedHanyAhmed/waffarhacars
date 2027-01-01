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
  book,
  checkIn,
  expectStaff,
  fixture,
  identity,
  openPassWindow,
  request,
  revealCompletionCode,
  setupIntegrationWorld,
  teardownIntegrationWorld,
  type Fixture,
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

/**
 * A second car for the same customer.
 *
 * Both jobs in these tests must belong to one workshop, and each fixture builds its own, so
 * they cannot be two fixtures. Moving a job between providers afterwards is not an option
 * either: `reservations_branchId_providerOrganizationId_fkey` is a composite foreign key
 * declared in raw SQL, so a reservation's branch and provider must agree, and a reassignment
 * that changed only the provider is refused by the database. Two cars, one customer, one
 * workshop is what the schema actually allows -- and it is also what really happens.
 */
async function secondCar(f: Fixture) {
  const first = await getPrisma().customerVehicle.findUniqueOrThrow({
    where: { id: f.vehicleId },
    select: {
      ownerUserId: true,
      customerProfileId: true,
      makeId: true,
      modelId: true,
      modelYear: true,
    },
  });
  const car = await getPrisma().customerVehicle.create({ data: first, select: { id: true } });
  return car.id;
}

/** One job, booked and finished for real, on a fixture that already exists. */
async function finishJob(f: Fixture, staffSession: string, customerVehicleId: string) {
  const booked = await book(f, { customerVehicleId });
  expect(booked.response.status).toBe(201);
  const reservationId = booked.body.reservationId as string;

  await openPassWindow(reservationId);
  const arrived = await checkIn(staffSession, { passPayload: booked.body.pass.payload });
  expect(arrived.response.status).toBe(200);

  const revealed = await revealCompletionCode(f, reservationId);
  expect(revealed.response.status).toBe(201);
  const done = await completeRoute(
    request("/api/v1/provider/complete", "POST", staffSession, {
      commandId: crypto.randomUUID(),
      reservationId,
      confirmationCode: revealed.body.completionCode.code,
      expectedVersion: 2,
      amountPaidMinor: CUSTOMER_PRICE_MINOR.toString(),
    })
  );
  expect(done.status).toBe(200);
  return reservationId;
}

/** A workshop with two finished jobs: one billed in June, one available for July. */
async function workshopWithTwoJobs() {
  const f = await fixture();
  const staff = await expectStaff(f);
  const june = await finishJob(f, staff.session, f.vehicleId);
  const july = await finishJob(f, staff.session, await secondCar(f));
  await accrueIn(june, FIRST_YEAR, FIRST_MONTH);
  await accrueIn(july, FIRST_YEAR, SECOND_MONTH);
  return { f, staff, june, july };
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

describe("A credit raised after its statement closed", () => {
  it("is carried onto the next statement instead of vanishing", async () => {
    const { f, staff, june } = await workshopWithTwoJobs();
    const finance = await identity("FINANCE_OFFICER");

    const first = await generate(finance.session, f.providerId, FIRST_MONTH);
    expect(first.response.status).toBe(201);
    expect(first.body.carriedCreditMinor).toBe("0");
    const billedGross = BigInt(first.body.grossAmountMinor);
    expect(billedGross).toBeGreaterThan(0n);

    // June's job is now on a closed statement. The reversal arrives afterwards.
    const credit = await reverse(june, f.providerId, f.ops.id, billedGross);
    expect(credit.settlementBatchId).toBeNull();

    // Before this change the money stopped here. The workshop must be told it is owed.
    const own = await providerStatementsRoute(
      request("/api/v1/provider/statements", "GET", staff.session)
    );
    const ownBody = await own.json();
    expect(own.status).toBe(200);
    expect(BigInt(ownBody.pendingCreditMinor)).toBe(billedGross);

    const second = await generate(finance.session, f.providerId, SECOND_MONTH);
    expect(second.response.status).toBe(201);
    expect(BigInt(second.body.carriedCreditMinor)).toBe(billedGross);
    expect(second.body.pendingCreditMinor).toBe("0");
    expect(BigInt(second.body.netAmountMinor)).toBe(
      BigInt(second.body.grossAmountMinor) - billedGross
    );

    // Stamped, so nothing can give it back twice.
    const stamped = await getPrisma().commissionAdjustment.findUniqueOrThrow({
      where: { id: credit.id },
    });
    expect(stamped.settlementBatchId).toBe(second.body.settlementBatchId);
    expect(stamped.creditedAt).not.toBeNull();

    const after = await providerStatementsRoute(
      request("/api/v1/provider/statements", "GET", staff.session)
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
    const { f, june } = await workshopWithTwoJobs();
    const finance = await identity("FINANCE_OFFICER");

    const first = await generate(finance.session, f.providerId, FIRST_MONTH);
    expect(first.response.status).toBe(201);
    const huge = BigInt(first.body.grossAmountMinor) * 1000n;

    const credit = await reverse(june, f.providerId, f.ops.id, huge);

    const second = await generate(finance.session, f.providerId, SECOND_MONTH);
    expect(second.response.status).toBe(201);
    // Applying it would have made the statement negative, which the database forbids outright.
    expect(second.body.carriedCreditMinor).toBe("0");
    expect(BigInt(second.body.netAmountMinor)).toBeGreaterThan(0n);
    // So it is still owed, and says so.
    expect(BigInt(second.body.pendingCreditMinor)).toBe(huge);

    const stillPending = await getPrisma().commissionAdjustment.findUniqueOrThrow({
      where: { id: credit.id },
    });
    expect(stillPending.settlementBatchId).toBeNull();
    expect(stillPending.creditedAt).toBeNull();
  });

  it("never counts a credit twice, inline and then carried", async () => {
    // A reversal raised before billing is netted against its own line. It must not then be
    // picked up again as a carried credit on the following statement.
    const { f, june } = await workshopWithTwoJobs();
    const finance = await identity("FINANCE_OFFICER");

    const part = CUSTOMER_PRICE_MINOR / 100n;
    const credit = await reverse(june, f.providerId, f.ops.id, part);

    const first = await generate(finance.session, f.providerId, FIRST_MONTH);
    expect(first.response.status).toBe(201);
    expect(BigInt(first.body.adjustmentAmountMinor)).toBe(part);
    expect(first.body.carriedCreditMinor).toBe("0");

    const stamped = await getPrisma().commissionAdjustment.findUniqueOrThrow({
      where: { id: credit.id },
    });
    expect(stamped.settlementBatchId).toBe(first.body.settlementBatchId);

    const second = await generate(finance.session, f.providerId, SECOND_MONTH);
    expect(second.response.status).toBe(201);
    expect(second.body.carriedCreditMinor).toBe("0");
    expect(second.body.pendingCreditMinor).toBe("0");
    expect(BigInt(second.body.netAmountMinor)).toBe(BigInt(second.body.grossAmountMinor));
  });

  it("keeps the database's own guarantee that a credit is accounted for or it is not", async () => {
    const { f, june } = await workshopWithTwoJobs();
    const credit = await reverse(june, f.providerId, f.ops.id, 500n);

    // A batch id with no date, or a date with no batch, would be a change to the books that
    // nobody could audit. The CHECK refuses both halves.
    await expect(
      getPrisma().commissionAdjustment.update({
        where: { id: credit.id },
        data: { creditedAt: new Date() },
      })
    ).rejects.toThrow();
  });
});
