import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { POST as reportRoute } from "@/app/api/v1/provider/arrival-failure/route";
import { POST as resolveRoute } from "@/app/api/v1/staff/reservations/[reservationId]/no-show/route";
import { GET as queueRoute } from "@/app/api/v1/staff/arrival-failures/route";
import { GET as worklistRoute } from "@/app/api/v1/provider/worklist/route";
import {
  book,
  checkedIn,
  expectStaff,
  fixture,
  request,
  startAt,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

async function report(session: string | undefined, body: Record<string, unknown>) {
  const response = await reportRoute(
    request("/api/v1/provider/arrival-failure", "POST", session, {
      commandId: crypto.randomUUID(),
      expectedVersion: 1,
      ...body,
    })
  );
  return { response, body: await response.json() };
}

async function resolve(
  session: string | undefined,
  reservationId: string,
  body: Record<string, unknown>
) {
  const response = await resolveRoute(
    request(`/api/v1/staff/reservations/${reservationId}/no-show`, "POST", session, {
      expectedVersion: 1,
      ...body,
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

async function queue(session: string | undefined) {
  const response = await queueRoute(request("/api/v1/staff/arrival-failures", "GET", session));
  return { response, body: await response.json() };
}

/** A booking whose window has already opened, so the workshop may report it. */
async function late() {
  const f = await fixture();
  const staff = await expectStaff(f);
  const booked = await book(f, { scheduledStartAt: startAt(2) });
  expect(booked.response.status).toBe(201);
  const reservationId = booked.body.reservationId as string;
  // Move the window into the past rather than waiting two hours. Both ends shift together,
  // so the booking stays coherent.
  await getPrisma().reservation.update({
    where: { id: reservationId },
    data: {
      scheduledStartAt: new Date(Date.now() - 90 * 60_000),
      scheduledEndAt: new Date(Date.now() - 30 * 60_000),
    },
  });
  return { f, staff, reservationId };
}

describe("Missed arrivals through real sessions, routes, and PostgreSQL", () => {
  beforeAll(setupIntegrationWorld);
  afterAll(teardownIntegrationWorld);

  it("records a report without moving the reservation", async () => {
    // The heart of the feature: the workshop is heard, and decides nothing.
    const { staff, reservationId } = await late();

    const { response, body } = await report(staff.session, { reservationId });

    expect(response.status).toBe(201);
    expect(body.reported).toBe(true);
    expect(body.pendingOperationsReview).toBe(true);

    const db = getPrisma();
    const reservation = await db.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.status).toBe("CONFIRMED");
    expect(reservation.version).toBe(1);

    const stored = await db.arrivalFailureReport.findUniqueOrThrow({ where: { reservationId } });
    expect(stored.status).toBe("PENDING");
    expect(stored.reportedByUserId).toBe(staff.userId);
    expect(stored.resolvedAt).toBeNull();

    // The pass must still work: the customer may yet walk in during the grace period.
    const pass = await db.discountCheckInPass.findFirstOrThrow({ where: { reservationId } });
    expect(pass.status).toBe("ACTIVE");
  });

  it("refuses a report before the appointment has started", async () => {
    const f = await fixture();
    const staff = await expectStaff(f);
    const booked = await book(f, { scheduledStartAt: startAt(2) });

    const { response, body } = await report(staff.session, {
      reservationId: booked.body.reservationId,
    });

    expect(response.status).toBe(425);
    expect(body.error).toBe("TOO_EARLY_TO_REPORT");
    expect(
      await getPrisma().arrivalFailureReport.count({
        where: { reservationId: booked.body.reservationId },
      })
    ).toBe(0);
  });

  it("refuses a second report of the same missed arrival", async () => {
    const { staff, reservationId } = await late();
    expect((await report(staff.session, { reservationId })).response.status).toBe(201);

    const again = await report(staff.session, { reservationId });

    expect(again.response.status).toBe(409);
    expect(again.body.error).toBe("ALREADY_REPORTED");
    expect(await getPrisma().arrivalFailureReport.count({ where: { reservationId } })).toBe(1);
  });

  it("refuses a report about a booking that does not exist", async () => {
    const { staff } = await late();

    const { response, body } = await report(staff.session, { reservationId: crypto.randomUUID() });

    expect(response.status).toBe(409);
    expect(body.error).toBe("RESERVATION_NOT_REPORTABLE");
  });

  it("refuses a report from another provider's staff", async () => {
    const { reservationId } = await late();
    const other = await fixture();
    const intruder = await expectStaff(other);

    const { response, body } = await report(intruder.session, { reservationId });

    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_NOT_ASSIGNED");
  });

  it("refuses a report for a car that is already here", async () => {
    const visit = await checkedIn();

    const { response, body } = await report(visit.staff.session, {
      reservationId: visit.reservationId,
      expectedVersion: 2,
    });

    expect(response.status).toBe(409);
    expect(body.error).toBe("RESERVATION_NOT_REPORTABLE");
  });

  it("will not let the workshop write NO_SHOW itself, by any route it can reach", async () => {
    // The whole point of the two-step design. The provider session must be refused by the
    // operations endpoint, not merely discouraged from using it.
    const { staff, reservationId } = await late();
    await report(staff.session, { reservationId });

    const { response } = await resolve(staff.session, reservationId, {
      outcome: "CONFIRMED_NO_SHOW",
    });

    // Either refusal code is fine here and the breadth is deliberate: what this test defends
    // is that the workshop cannot reach the decision at all, not which number says so. The
    // customer tests below pin the codes, because there the distinction is the point.
    expect([401, 403]).toContain(response.status);
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: reservationId } })).status
    ).toBe("CONFIRMED");
  });

  it("refuses operations too, until the grace period has run out", async () => {
    const f = await fixture();
    const staff = await expectStaff(f);
    const booked = await book(f, { scheduledStartAt: startAt(2) });
    const reservationId = booked.body.reservationId as string;
    // Started, so reportable; ending in the future, so the grace period is plainly active.
    await getPrisma().reservation.update({
      where: { id: reservationId },
      data: {
        scheduledStartAt: new Date(Date.now() - 10 * 60_000),
        scheduledEndAt: new Date(Date.now() + 20 * 60_000),
      },
    });
    expect((await report(staff.session, { reservationId })).response.status).toBe(201);

    const { response, body } = await resolve(f.ops.session, reservationId, {
      outcome: "CONFIRMED_NO_SHOW",
    });

    expect(response.status).toBe(425);
    expect(body.error).toBe("GRACE_PERIOD_ACTIVE");
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: reservationId } })).status
    ).toBe("CONFIRMED");
  });

  it("lets operations finalise once the grace period has elapsed", async () => {
    const { f, reservationId, staff } = await late();
    await report(staff.session, { reservationId });
    // Well past the window plus its hour.
    await getPrisma().reservation.update({
      where: { id: reservationId },
      data: {
        scheduledStartAt: new Date(Date.now() - 5 * 3_600_000),
        scheduledEndAt: new Date(Date.now() - 4 * 3_600_000),
      },
    });

    const { response, body } = await resolve(f.ops.session, reservationId, {
      outcome: "CONFIRMED_NO_SHOW",
    });

    expect(response.status).toBe(200);
    expect(body.status).toBe("NO_SHOW");

    const db = getPrisma();
    const reservation = await db.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.status).toBe("NO_SHOW");
    expect(reservation.revision).toBe(2);
    expect(reservation.version).toBe(2);

    const stored = await db.arrivalFailureReport.findUniqueOrThrow({ where: { reservationId } });
    expect(stored.status).toBe("FINALIZED");
    expect(stored.resolvedByUserId).toBe(f.ops.id);
    expect(stored.resolvedAt).not.toBeNull();

    // A no-show whose pass still opens a discount is a discount given away for a visit that
    // never happened.
    const pass = await db.discountCheckInPass.findFirstOrThrow({ where: { reservationId } });
    expect(pass.status).toBe("REVOKED");

    // No money may have moved: nobody did any work.
    expect(await db.commissionAccrual.count({ where: { reservationId } })).toBe(0);
    expect(await db.completionRecord.count({ where: { reservationId } })).toBe(0);
  });

  it("lets operations dismiss a report, leaving the booking alive", async () => {
    // A customer who arrived late, or whom the workshop mistook for someone else, must have a
    // way back.
    const { f, reservationId, staff } = await late();
    await report(staff.session, { reservationId });

    const { response, body } = await resolve(f.ops.session, reservationId, {
      outcome: "DISMISSED",
    });

    expect(response.status).toBe(200);
    expect(body.outcome).toBe("DISMISSED");

    const db = getPrisma();
    const reservation = await db.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.status).toBe("CONFIRMED");
    expect(reservation.version).toBe(1);
    // The pass still works, so the customer can still be checked in.
    expect(
      (await db.discountCheckInPass.findFirstOrThrow({ where: { reservationId } })).status
    ).toBe("ACTIVE");
    // The report is kept rather than deleted: a workshop whose reports are regularly
    // dismissed is a pattern worth being able to see.
    const stored = await db.arrivalFailureReport.findUniqueOrThrow({ where: { reservationId } });
    expect(stored.status).toBe("DISMISSED");
    expect(stored.resolvedByUserId).toBe(f.ops.id);
  });

  it("refuses a second decision on the same report", async () => {
    const { f, reservationId, staff } = await late();
    await report(staff.session, { reservationId });
    expect(
      (await resolve(f.ops.session, reservationId, { outcome: "DISMISSED" })).response.status
    ).toBe(200);

    const again = await resolve(f.ops.session, reservationId, { outcome: "CONFIRMED_NO_SHOW" });

    expect(again.response.status).toBe(409);
    expect(again.body.error).toBe("ALREADY_RESOLVED");
  });

  it("refuses a decision where nothing was reported", async () => {
    const { f, reservationId } = await late();

    const { response, body } = await resolve(f.ops.session, reservationId, {
      outcome: "CONFIRMED_NO_SHOW",
    });

    expect(response.status).toBe(404);
    expect(body.error).toBe("NO_ARRIVAL_FAILURE_REPORT");
  });

  it("refuses a decision once the customer has actually arrived", async () => {
    // The booking's own history is better evidence than a report filed earlier.
    const { f, reservationId, staff } = await late();
    await report(staff.session, { reservationId });
    await getPrisma().reservation.update({
      where: { id: reservationId },
      data: { status: "CHECKED_IN", version: 2 },
    });

    const { response, body } = await resolve(f.ops.session, reservationId, {
      outcome: "CONFIRMED_NO_SHOW",
      expectedVersion: 2,
    });

    expect(response.status).toBe(409);
    expect(body.error).toBe("RESERVATION_NOT_CONFIRMED");
  });

  it("lets operations close a report once the customer has arrived", async () => {
    // Otherwise the report could never be decided and would hold a place in the queue for ever.
    const { f, reservationId, staff } = await late();
    await report(staff.session, { reservationId });
    await getPrisma().reservation.update({
      where: { id: reservationId },
      data: { status: "CHECKED_IN", version: 2 },
    });
    const inQueue = async () =>
      (await queue(f.ops.session)).body.data.some(
        (entry: { reservationId: string }) => entry.reservationId === reservationId
      );
    expect(await inQueue()).toBe(true);

    const { response, body } = await resolve(f.ops.session, reservationId, {
      outcome: "DISMISSED",
      expectedVersion: 2,
    });

    expect(response.status).toBe(200);
    expect(body.status).toBe("CHECKED_IN");
    expect(body.version).toBe(2);
    expect(await inQueue()).toBe(false);
  });

  it("shows operations the queue with the moment each becomes actionable", async () => {
    const { f, reservationId, staff } = await late();
    await report(staff.session, { reservationId, note: "Waited 40 minutes" });

    const { response, body } = await queue(f.ops.session);

    expect(response.status).toBe(200);
    const entry = body.data.find(
      (candidate: { reservationId: string }) => candidate.reservationId === reservationId
    );
    expect(entry).toBeDefined();
    expect(entry.note).toBe("Waited 40 minutes");
    // The window ended thirty minutes ago, so the hour has not yet run: ops must be told it
    // cannot act yet rather than discovering it from a refusal.
    expect(entry.eligibleNow).toBe(false);
    expect(new Date(entry.eligibleAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("refuses the queue and the decision to a customer, who is known but unprivileged", async () => {
    // 403, not 401: the platform's session policy distinguishes "we do not know you" from "we
    // know you and you may not do this", and a signed-in customer is the second. Asserted
    // exactly rather than loosely, because the difference is the authorization model.
    const { f, reservationId } = await late();

    expect((await queue(f.customer.session)).response.status).toBe(403);
    expect(
      (await resolve(f.customer.session, reservationId, { outcome: "DISMISSED" })).response.status
    ).toBe(403);
  });

  it("refuses the queue and the decision to an anonymous caller", async () => {
    const { reservationId } = await late();

    expect((await queue(undefined)).response.status).toBe(401);
    expect(
      (await resolve(undefined, reservationId, { outcome: "DISMISSED" })).response.status
    ).toBe(401);
  });

  it("stops offering the report once one has been filed", async () => {
    const { staff, reservationId } = await late();
    const before = await worklistRoute(request("/api/v1/provider/worklist", "GET", staff.session));
    const beforeBody = await before.json();
    expect(
      beforeBody.entries.find((e: { reservationId: string }) => e.reservationId === reservationId)
        .arrivalReportable
    ).toBe(true);

    await report(staff.session, { reservationId });

    const after = await worklistRoute(request("/api/v1/provider/worklist", "GET", staff.session));
    const afterBody = await after.json();
    expect(
      afterBody.entries.find((e: { reservationId: string }) => e.reservationId === reservationId)
        .arrivalReportable
    ).toBe(false);
  });

  it("replays a report instead of filing a second one", async () => {
    const { staff, reservationId } = await late();
    const commandId = crypto.randomUUID();

    const first = await report(staff.session, { reservationId, commandId });
    const replay = await report(staff.session, { reservationId, commandId });

    expect(first.response.status).toBe(201);
    expect(replay.response.status).toBe(201);
    expect(replay.body.command.commandId).toBe(first.body.command.commandId);
    expect(await getPrisma().arrivalFailureReport.count({ where: { reservationId } })).toBe(1);
  });
});
