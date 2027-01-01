import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { POST as checkInRoute } from "@/app/api/v1/provider/check-in/route";
import { POST as provisionStaffRoute } from "@/app/api/v1/staff/providers/[id]/staff/route";
import { POST as cancelReservationRoute } from "@/app/api/v1/reservations/[reservationId]/cancel/route";
import {
  arrival,
  book,
  checkIn,
  closePassWindow,
  expectStaff,
  fixture,
  identity,
  issuePass,
  openPassWindow,
  provisionStaff,
  request,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

describe("Workshop check-in through real sessions, routes, and PostgreSQL", () => {
  beforeAll(setupIntegrationWorld);
  afterAll(teardownIntegrationWorld);

  it("checks a customer in against a scanned pass and consumes it", async () => {
    const { staff, reservationId, payload } = await arrival();
    const db = getPrisma();

    const { response, body } = await checkIn(staff.session, { passPayload: payload });

    expect(response.status).toBe(200);
    expect(body.status).toBe("CHECKED_IN");
    expect(body.command.outcome).toBe("APPLIED");

    const reservation = await db.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.status).toBe("CHECKED_IN");
    // docs/13 section 5: check-in is revision 2, and the concurrency token moves separately.
    expect(reservation.revision).toBe(2);
    expect(reservation.version).toBe(2);

    const pass = await db.discountCheckInPass.findFirstOrThrow({ where: { reservationId } });
    expect(pass.status).toBe("CONSUMED");
    expect(pass.consumedByUserId).toBe(staff.userId);
    expect(pass.consumedAt).not.toBeNull();

    const event = await db.checkInEvent.findUniqueOrThrow({ where: { reservationId } });
    expect(event.method).toBe("SCANNED_TOKEN");
    expect(event.staffUserId).toBe(staff.userId);

    const audit = await db.securityAuditEvent.findFirst({
      where: { eventType: "RESERVATION_CHECKED_IN", targetEntity: `reservation:${reservationId}` },
    });
    expect(audit).not.toBeNull();
  });

  it("checks a customer in against the spoken fallback code", async () => {
    const { staff, reservationId, fallbackCode } = await arrival();

    const { response, body } = await checkIn(staff.session, { reservationId, fallbackCode });

    expect(response.status).toBe(200);
    expect(body.status).toBe("CHECKED_IN");
    const event = await getPrisma().checkInEvent.findUniqueOrThrow({ where: { reservationId } });
    expect(event.method).toBe("FALLBACK_CODE");
  });

  it("refuses a fallback code for a booking that does not exist", async () => {
    const { staff } = await arrival();

    const { response, body } = await checkIn(staff.session, {
      reservationId: crypto.randomUUID(),
      fallbackCode: "000000",
    });

    expect(response.status).toBe(404);
    expect(body.error).toBe("PASS_NOT_RECOGNISED");
  });

  it("admits exactly one of two terminals scanning the same pass at once", async () => {
    const { staff, reservationId, payload } = await arrival();

    // The reservation id is reachable only through the pass, so the first read of it cannot
    // be locked. Everything therefore hangs on re-checking under the lock; without that both
    // of these would commit.
    const [first, second] = await Promise.all([
      checkIn(staff.session, { passPayload: payload, commandId: crypto.randomUUID() }),
      checkIn(staff.session, { passPayload: payload, commandId: crypto.randomUUID() }),
    ]);

    const statuses = [first.response.status, second.response.status].sort();
    expect(statuses).toEqual([200, 409]);

    const db = getPrisma();
    expect(await db.checkInEvent.count({ where: { reservationId } })).toBe(1);
    const reservation = await db.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.status).toBe("CHECKED_IN");
    expect(reservation.version).toBe(2);
  });

  it("refuses a sister branch of the same provider the employee does not work", async () => {
    // The spec's test 4: an assignment is to branches, not to a company.
    const f = await fixture();
    const db = getPrisma();
    const otherBranch = await db.providerBranch.create({
      data: {
        providerOrganizationId: f.providerId,
        branchCode: `OTHER-${crypto.randomUUID().slice(0, 8)}`,
        nameEn: "Other branch",
        nameAr: "فرع آخر",
        cluster: "NASR_CITY_HELIOPOLIS",
        streetAddressEn: "1 Other Street",
        streetAddressAr: "١ شارع آخر",
        latitude: "30.060000",
        longitude: "31.330000",
        contactPhone: "+20100000000",
        // Must be a non-empty array: the staff providers endpoint returns every provider
        // with every branch and parses each one, so a single branch that fails
        // OperatingHoursSchema makes that endpoint fail for everyone, not just for this
        // test. An empty object here took down the offer form in the E2E suite.
        operatingHours: [{ dayOfWeek: 1, openTime: "09:00", closeTime: "17:00", isClosed: false }],
        status: "ACTIVE",
      },
    });
    const staff = await expectStaff(f, { branchIds: [otherBranch.id] });
    const booked = await book(f);
    await openPassWindow(booked.body.reservationId);

    const { response, body } = await checkIn(staff.session, {
      passPayload: booked.body.pass.payload,
    });

    // Reported as unrecognised, not as a branch error: otherwise a scanner could probe which
    // reservations exist at branches it does not work.
    expect(response.status).toBe(404);
    expect(body.error).toBe("PASS_NOT_RECOGNISED");
    const reservation = await db.reservation.findUniqueOrThrow({
      where: { id: booked.body.reservationId },
    });
    expect(reservation.status).toBe("CONFIRMED");

    // The truth is recorded where operations can see it, and only there.
    const audit = await db.securityAuditEvent.findFirst({
      where: {
        eventType: "CHECK_IN_REJECTED",
        targetEntity: `reservation:${booked.body.reservationId}`,
      },
      orderBy: { timestamp: "desc" },
    });
    expect((audit?.metadata as { reason?: string })?.reason).toBe("BRANCH_MISMATCH");
  });

  it("refuses staff from another provider organization", async () => {
    // The spec's test 5.
    const f = await fixture();
    const other = await fixture();
    const intruder = await expectStaff(other);
    const booked = await book(f);
    await openPassWindow(booked.body.reservationId);

    const { response, body } = await checkIn(intruder.session, {
      passPayload: booked.body.pass.payload,
    });

    expect(response.status).toBe(404);
    expect(body.error).toBe("PASS_NOT_RECOGNISED");
    expect(
      (
        await getPrisma().reservation.findUniqueOrThrow({
          where: { id: booked.body.reservationId },
        })
      ).status
    ).toBe("CONFIRMED");
  });

  it("names the reservation outright when a fallback code is tried across providers", async () => {
    // The fallback path supplies the reservation id, so it cannot hide behind "unrecognised";
    // it is refused as a branch the caller is not assigned to.
    const f = await fixture();
    const other = await fixture();
    const intruder = await expectStaff(other);
    const booked = await book(f);
    await openPassWindow(booked.body.reservationId);

    const { response, body } = await checkIn(intruder.session, {
      reservationId: booked.body.reservationId,
      fallbackCode: booked.body.pass.fallbackCode,
    });

    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_NOT_ASSIGNED");
  });

  it("locks the pass after three wrong fallback codes and freezes the count", async () => {
    const { staff, reservationId } = await arrival();
    const db = getPrisma();

    const first = await checkIn(staff.session, { reservationId, fallbackCode: "AAAAAA" });
    expect(first.response.status).toBe(401);
    expect(first.body.error).toBe("FALLBACK_CODE_INVALID");
    expect(
      (await db.discountCheckInPass.findFirstOrThrow({ where: { reservationId } }))
        .fallbackAttemptCount
    ).toBe(1);

    const second = await checkIn(staff.session, { reservationId, fallbackCode: "BBBBBB" });
    expect(second.response.status).toBe(401);

    const third = await checkIn(staff.session, { reservationId, fallbackCode: "CCCCCC" });
    expect(third.response.status).toBe(423);
    expect(third.body.error).toBe("PASS_LOCKED");

    const locked = await db.discountCheckInPass.findFirstOrThrow({ where: { reservationId } });
    expect(locked.fallbackAttemptCount).toBe(3);
    expect(locked.fallbackLockedAt).not.toBeNull();

    // A further attempt does not push the counter past the limit.
    const fourth = await checkIn(staff.session, { reservationId, fallbackCode: "DDDDDD" });
    expect(fourth.response.status).toBe(423);
    expect(
      (await db.discountCheckInPass.findFirstOrThrow({ where: { reservationId } }))
        .fallbackAttemptCount
    ).toBe(3);
  });

  it("refuses even the correct fallback code once the pass is locked", async () => {
    const { staff, reservationId, fallbackCode } = await arrival();

    for (const wrong of ["AAAAAA", "BBBBBB", "CCCCCC"]) {
      await checkIn(staff.session, { reservationId, fallbackCode: wrong });
    }
    const { response } = await checkIn(staff.session, { reservationId, fallbackCode });

    expect(response.status).toBe(423);
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: reservationId } })).status
    ).toBe("CONFIRMED");
  });

  it("still admits a scanned token while the fallback code is locked", async () => {
    // Lockout protects the low-entropy credential. The 128-bit token is not guessable, so
    // locking the code must not strand a customer whose phone still shows the QR.
    const { staff, reservationId, payload } = await arrival();
    for (const wrong of ["AAAAAA", "BBBBBB", "CCCCCC"]) {
      await checkIn(staff.session, { reservationId, fallbackCode: wrong });
    }

    const { response } = await checkIn(staff.session, { passPayload: payload });

    expect(response.status).toBe(200);
  });

  it("refuses a pass before its window opens and after it closes", async () => {
    const early = await arrival();
    await closePassWindow(early.reservationId, "BEFORE");
    const beforeWindow = await checkIn(early.staff.session, { passPayload: early.payload });
    expect(beforeWindow.response.status).toBe(410);
    expect(beforeWindow.body.error).toBe("PASS_OUT_OF_WINDOW");

    const late = await arrival();
    await closePassWindow(late.reservationId, "AFTER");
    const afterWindow = await checkIn(late.staff.session, { passPayload: late.payload });
    expect(afterWindow.response.status).toBe(410);

    const db = getPrisma();
    for (const id of [early.reservationId, late.reservationId]) {
      expect((await db.reservation.findUniqueOrThrow({ where: { id } })).status).toBe("CONFIRMED");
      expect(await db.checkInEvent.count({ where: { reservationId: id } })).toBe(0);
    }
  });

  it("refuses a token from a pass that has since been rotated", async () => {
    const { f, staff, reservationId, payload } = await arrival();

    const reissued = await issuePass(f, reservationId);
    expect(reissued.response.status).toBe(201);
    await openPassWindow(reservationId);

    const stale = await checkIn(staff.session, { passPayload: payload });
    expect(stale.response.status).toBe(409);
    expect(stale.body.error).toBe("PASS_NOT_ACTIVE");

    const fresh = await checkIn(staff.session, { passPayload: reissued.body.pass.payload });
    expect(fresh.response.status).toBe(200);
  });

  it("refuses a pass that has already been consumed", async () => {
    const { staff, reservationId, payload } = await arrival();
    expect((await checkIn(staff.session, { passPayload: payload })).response.status).toBe(200);

    const again = await checkIn(staff.session, { passPayload: payload });

    // The reservation has left CONFIRMED, so it is no longer checkable at all.
    expect(again.response.status).toBe(409);
    expect(await getPrisma().checkInEvent.count({ where: { reservationId } })).toBe(1);
  });

  it("refuses a cancelled reservation", async () => {
    const { f, staff, reservationId, payload } = await arrival();
    const cancelled = await cancelReservationRoute(
      request(`/api/v1/reservations/${reservationId}/cancel`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
        expectedVersion: 1,
      }),
      { params: Promise.resolve({ reservationId }) }
    );
    expect(cancelled.status).toBe(200);

    const { response, body } = await checkIn(staff.session, { passPayload: payload });

    expect(response.status).toBe(409);
    expect(body.error).toBe("RESERVATION_NOT_CHECKABLE");
  });

  it("refuses a stale expectedVersion", async () => {
    const { staff, reservationId, payload } = await arrival();

    const { response, body } = await checkIn(staff.session, {
      passPayload: payload,
      expectedVersion: 7,
    });

    expect(response.status).toBe(409);
    expect(body.error).toBe("VERSION_CONFLICT");
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: reservationId } })).status
    ).toBe("CONFIRMED");
  });

  it("replays a committed check-in instead of repeating it", async () => {
    const { staff, reservationId, payload } = await arrival();
    const commandId = crypto.randomUUID();

    const first = await checkIn(staff.session, { passPayload: payload, commandId });
    const replay = await checkIn(staff.session, { passPayload: payload, commandId });

    expect(first.response.status).toBe(200);
    expect(replay.response.status).toBe(200);
    expect(replay.body.command.commandId).toBe(first.body.command.commandId);
    expect(await getPrisma().checkInEvent.count({ where: { reservationId } })).toBe(1);
  });

  it("replays a refused attempt without counting it twice", async () => {
    // docs/13 section 7 invariant 4: retrying the identical wrong code returns the stored
    // failure rather than consuming another attempt.
    const { staff, reservationId } = await arrival();
    const commandId = crypto.randomUUID();

    const first = await checkIn(staff.session, {
      reservationId,
      fallbackCode: "AAAAAA",
      commandId,
    });
    const replay = await checkIn(staff.session, {
      reservationId,
      fallbackCode: "AAAAAA",
      commandId,
    });

    expect(first.response.status).toBe(401);
    expect(replay.response.status).toBe(401);
    expect(
      (await getPrisma().discountCheckInPass.findFirstOrThrow({ where: { reservationId } }))
        .fallbackAttemptCount
    ).toBe(1);
  });

  it("refuses a command id reused for a different request", async () => {
    const { staff, reservationId } = await arrival();
    const commandId = crypto.randomUUID();

    await checkIn(staff.session, { reservationId, fallbackCode: "AAAAAA", commandId });
    const reused = await checkIn(staff.session, {
      reservationId,
      fallbackCode: "BBBBBB",
      commandId,
    });

    expect(reused.response.status).toBe(409);
    expect(reused.body.error).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("checks in an employee who is also a customer in their own right", async () => {
    // Every phone sign-in upserts a customer profile, so authorization must key off the
    // membership and never off the absence of one.
    const { staff, reservationId, payload } = await arrival();
    const profile = await getPrisma().customerProfile.findUnique({
      where: { userId: staff.userId },
    });
    expect(profile).not.toBeNull();

    const { response } = await checkIn(staff.session, { passPayload: payload });

    expect(response.status).toBe(200);
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: reservationId } })).status
    ).toBe("CHECKED_IN");
  });

  it("refuses a suspended membership and a suspended identity", async () => {
    const db = getPrisma();

    const suspendedMembership = await arrival();
    await db.providerStaffMembership.update({
      where: { id: suspendedMembership.staff.membershipId },
      data: { status: "SUSPENDED" },
    });
    const refusedMembership = await checkIn(suspendedMembership.staff.session, {
      passPayload: suspendedMembership.payload,
    });
    expect(refusedMembership.response.status).toBe(401);

    const suspendedUser = await arrival();
    await db.user.update({
      where: { id: suspendedUser.staff.userId },
      data: { isSuspended: true },
    });
    const refusedUser = await checkIn(suspendedUser.staff.session, {
      passPayload: suspendedUser.payload,
    });
    // 403, not 401: a suspended account is refused by the platform's own session policy
    // before any provider logic runs. Only membership status is this slice's to conceal, and
    // overriding a platform-wide decision to make the two look alike would be the wrong call.
    expect(refusedUser.response.status).toBe(403);
  });

  it("refuses a workshop session past its shift or idle limit", async () => {
    const { staff, reservationId, payload } = await arrival();
    const db = getPrisma();
    const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000);

    await db.session.updateMany({
      where: { userId: staff.userId },
      data: { lastActivityAt: hoursAgo(2) },
    });
    expect((await checkIn(staff.session, { passPayload: payload })).response.status).toBe(401);

    await db.session.updateMany({
      where: { userId: staff.userId },
      data: { createdAt: hoursAgo(12), lastActivityAt: new Date() },
    });
    expect((await checkIn(staff.session, { passPayload: payload })).response.status).toBe(401);
    expect(await db.checkInEvent.count({ where: { reservationId } })).toBe(0);

    await db.session.updateMany({
      where: { userId: staff.userId },
      data: { createdAt: hoursAgo(11), lastActivityAt: hoursAgo(1) },
    });
    expect((await checkIn(staff.session, { passPayload: payload })).response.status).toBe(200);
  });

  it("refuses a customer cancelling alone once the car has been checked in", async () => {
    const { f, staff, reservationId, payload } = await arrival();
    expect((await checkIn(staff.session, { passPayload: payload })).response.status).toBe(200);

    const cancelled = await cancelReservationRoute(
      request(`/api/v1/reservations/${reservationId}/cancel`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
        expectedVersion: 2,
      }),
      { params: Promise.resolve({ reservationId }) }
    );

    expect(cancelled.status).toBe(409);
    expect((await cancelled.json()).error).toBe("TRANSITION_NOT_ALLOWED");
    const reservation = await getPrisma().reservation.findUniqueOrThrow({
      where: { id: reservationId },
    });
    expect(reservation.status).toBe("CHECKED_IN");
    expect(reservation.cancelledAt).toBeNull();
  });

  it("refuses a customer, a platform staff member and an anonymous caller", async () => {
    const { f, payload } = await arrival();
    const ops = f.ops;

    for (const session of [f.customer.session, ops.session, undefined]) {
      const { response } = await checkIn(session, { passPayload: payload });
      // None of these hold a provider staff membership.
      expect(response.status).toBe(401);
    }
  });

  it("refuses a staff member who has never signed in", async () => {
    // Provisioning creates the identity unverified; until the employee proves they hold the
    // number, the session must not be usable even if one exists.
    const f = await fixture();
    const staff = await expectStaff(f, { signIn: false });
    const booked = await book(f);
    await openPassWindow(booked.body.reservationId);

    const { response } = await checkIn(staff.session, { passPayload: booked.body.pass.payload });

    expect(response.status).toBe(401);
  });

  it("refuses a payload that is not a wcpass envelope", async () => {
    const { staff, reservationId } = await arrival();

    const url = await checkIn(staff.session, {
      passPayload: "https://waffarhacars.com/p/some-token",
    });

    expect(url.response.status).toBe(404);
    expect(url.body.error).toBe("PASS_NOT_RECOGNISED");
    expect(await getPrisma().checkInEvent.count({ where: { reservationId } })).toBe(0);
  });

  it("refuses an unknown but well-formed token, and records it", async () => {
    const { staff } = await arrival();

    const { response, body } = await checkIn(staff.session, {
      passPayload: `wcpass:v1:${crypto.randomBytes(16).toString("base64url")}`,
    });

    expect(response.status).toBe(404);
    expect(body.error).toBe("PASS_NOT_RECOGNISED");
    expect(body.command.outcome).toBe("REJECTED");
  });

  it("refuses a cross-origin check-in", async () => {
    const { staff, payload } = await arrival();

    const response = await checkInRoute(
      request(
        "/api/v1/provider/check-in",
        "POST",
        staff.session,
        { commandId: crypto.randomUUID(), expectedVersion: 1, passPayload: payload },
        "https://malicious-attacker.com"
      )
    );

    expect(response.status).toBe(403);
  });

  describe("Provisioning workshop staff", () => {
    it("enrols a new employee and lists them without a phone number", async () => {
      const f = await fixture();
      const staff = await provisionStaff(f);

      expect(staff.response.status).toBe(201);
      expect(staff.body.branchIds).toEqual([f.branchId]);
      expect(staff.body.userAlreadyExisted).toBe(false);
      // The stored display name is already masked; the raw number is never echoed back.
      expect(JSON.stringify(staff.body)).not.toContain(staff.phoneNumber);
    });

    it("refuses a branch belonging to another provider as absent", async () => {
      const f = await fixture();
      const other = await fixture();
      const refused = await provisionStaff(f, { branchIds: [other.branchId] });

      expect(refused.response.status).toBe(404);
      expect(refused.body.error).toBe("BRANCH_NOT_FOUND");
    });

    it("refuses a second membership for the same person", async () => {
      const f = await fixture();
      const first = await provisionStaff(f);
      expect(first.response.status).toBe(201);

      const again = await provisionProviderStaffAgain(f, first.phoneNumber!);

      expect(again.status).toBe(409);
      expect((await again.json()).error).toBe("ALREADY_PROVIDER_STAFF");
    });

    it("cannot be given another provider's branch even by writing the row directly", async () => {
      // The service refuses this as BRANCH_NOT_FOUND, so the test above never reaches the
      // database. This one bypasses the service entirely to prove the claim the schema makes:
      // both foreign keys are composite on (.., providerOrganizationId), so the pair
      // (another provider's branch, this provider) matches no row in provider_branches.
      const f = await fixture();
      const other = await fixture();
      const staff = await expectStaff(f);

      await expect(
        getPrisma().providerBranchAssignment.create({
          data: {
            membershipId: staff.membershipId,
            providerOrganizationId: f.providerId,
            branchId: other.branchId,
          },
        })
      ).rejects.toThrow();
    });

    it("refuses a sales agent, who may read the directory but not change it", async () => {
      const f = await fixture();
      const sales = await identity("SALES_AGENT");
      const refused = await provisionStaff(f, { opsSession: sales.session });

      expect(refused.response.status).toBe(403);
    });
  });
});

/** Re-runs provisioning for an existing phone number, to prove one employer per identity. */
async function provisionProviderStaffAgain(
  f: Awaited<ReturnType<typeof fixture>>,
  phoneNumber: string
) {
  return provisionStaffRoute(
    request(`/api/v1/staff/providers/${f.providerId}/staff`, "POST", f.ops.session, {
      commandId: crypto.randomUUID(),
      phoneNumber,
      role: "BRANCH_ATTENDANT",
      branchIds: [f.branchId],
    }),
    { params: Promise.resolve({ id: f.providerId }) }
  );
}
