import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { POST as completeRoute } from "@/app/api/v1/provider/complete/route";
import { POST as revealRoute } from "@/app/api/v1/reservations/[reservationId]/completion-code/route";
import {
  CUSTOMER_PRICE_MINOR,
  book,
  checkedIn,
  expectStaff,
  fixture,
  request,
  revealCompletionCode,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

type CompleteBody = {
  commandId?: string;
  reservationId?: string;
  expectedVersion?: number;
  confirmationCode?: string;
  amountPaidMinor?: string | number;
};

async function complete(session: string | undefined, body: CompleteBody) {
  const response = await completeRoute(
    request("/api/v1/provider/complete", "POST", session, {
      commandId: crypto.randomUUID(),
      expectedVersion: 2,
      amountPaidMinor: CUSTOMER_PRICE_MINOR.toString(),
      ...body,
    })
  );
  return { response, body: await response.json() };
}

/** A checked-in car whose customer has already revealed their code. */
async function readyToComplete(options: Parameters<typeof fixture>[0] = {}) {
  const visit = await checkedIn(options);
  const revealed = await revealCompletionCode(visit.f, visit.reservationId);
  expect(revealed.response.status).toBe(201);
  return { ...visit, code: revealed.body.completionCode.code as string };
}

describe("Completion and commission through real sessions, routes, and PostgreSQL", () => {
  beforeAll(setupIntegrationWorld);
  afterAll(teardownIntegrationWorld);

  it("completes a visit and accrues commission on the frozen terms", async () => {
    const { staff, reservationId, code } = await readyToComplete();
    const db = getPrisma();

    const { response, body } = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
    });

    expect(response.status).toBe(200);
    expect(body.status).toBe("COMPLETED");
    expect(body.command.outcome).toBe("APPLIED");

    const reservation = await db.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.status).toBe("COMPLETED");
    expect(reservation.revision).toBe(4);
    expect(reservation.version).toBe(3);

    const record = await db.completionRecord.findUniqueOrThrow({ where: { reservationId } });
    expect(record.completedByUserId).toBe(staff.userId);
    expect(record.amountPaidMinor).toBe(CUSTOMER_PRICE_MINOR);

    // 96 000 piastres at 1000 bps is exactly 9 600.
    const accrual = await db.commissionAccrual.findUniqueOrThrow({ where: { reservationId } });
    expect(accrual.amountMinor).toBe(9600n);
    expect(accrual.basisAmountMinor).toBe(CUSTOMER_PRICE_MINOR);
    expect(accrual.rateBps).toBe(1000);
    expect(accrual.status).toBe("ACCRUED");
    expect(accrual.currency).toBe("EGP");

    const credential = await db.completionCredential.findFirstOrThrow({
      where: { reservationId },
      orderBy: { issuedAt: "desc" },
    });
    expect(credential.status).toBe("CONSUMED");

    const audit = await db.securityAuditEvent.findFirst({
      where: {
        eventType: "RESERVATION_COMPLETED",
        targetEntity: `reservation:${reservationId}`,
      },
    });
    expect(audit).not.toBeNull();
  });

  it("accrues on the agreed terms even when the customer pays more at the counter", async () => {
    // Extra work sold at the workshop is between the workshop and its customer. The
    // platform brokered the quoted job and is owed commission on that, no more.
    const { staff, reservationId, code } = await readyToComplete();

    const { response, body } = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      amountPaidMinor: (CUSTOMER_PRICE_MINOR * 3n).toString(),
    });

    expect(response.status).toBe(200);
    expect(body.commission.amountMinor).toBe("9600");
    const db = getPrisma();
    const accrual = await db.commissionAccrual.findUniqueOrThrow({ where: { reservationId } });
    expect(accrual.amountMinor).toBe(9600n);
    const record = await db.completionRecord.findUniqueOrThrow({ where: { reservationId } });
    expect(record.amountPaidMinor).toBe(CUSTOMER_PRICE_MINOR * 3n);
  });

  it("accrues nothing extra when the customer pays less than quoted", async () => {
    // The mirror image: a provider must not be able to shrink what it owes by reporting a
    // smaller figure.
    const { staff, reservationId, code } = await readyToComplete();

    await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      amountPaidMinor: "1",
    });

    const accrual = await getPrisma().commissionAccrual.findUniqueOrThrow({
      where: { reservationId },
    });
    expect(accrual.amountMinor).toBe(9600n);
  });

  it("admits exactly one of two terminals completing the same visit at once", async () => {
    const { staff, reservationId, code } = await readyToComplete();

    const [first, second] = await Promise.all([
      complete(staff.session, { reservationId, confirmationCode: code }),
      complete(staff.session, { reservationId, confirmationCode: code }),
    ]);

    expect([first.response.status, second.response.status].sort()).toEqual([200, 409]);
    const db = getPrisma();
    expect(await db.commissionAccrual.count({ where: { reservationId } })).toBe(1);
    expect(await db.completionRecord.count({ where: { reservationId } })).toBe(1);
    expect((await db.reservation.findUniqueOrThrow({ where: { id: reservationId } })).version).toBe(
      3
    );
  });

  it("refuses a duplicate accrual at the database, not just in the transaction", async () => {
    // The spec's test 8. The primary key is the last line of defence: even if the
    // transaction were somehow to run twice, a second receivable cannot be written.
    const { staff, reservationId, code } = await readyToComplete();
    await complete(staff.session, { reservationId, confirmationCode: code });
    const existing = await getPrisma().commissionAccrual.findUniqueOrThrow({
      where: { reservationId },
    });

    await expect(
      getPrisma().commissionAccrual.create({
        data: {
          reservationId,
          providerOrganizationId: existing.providerOrganizationId,
          currency: existing.currency,
          basis: existing.basis,
          basisAmountMinor: existing.basisAmountMinor,
          rateBps: existing.rateBps,
          amountMinor: existing.amountMinor,
        },
      })
    ).rejects.toThrow();
  });

  it("locks the code after three wrong entries and refuses the right one after", async () => {
    const { staff, reservationId, code } = await readyToComplete();
    const db = getPrisma();

    const first = await complete(staff.session, { reservationId, confirmationCode: "000001" });
    expect(first.response.status).toBe(401);
    expect(first.body.error).toBe("COMPLETION_CODE_INVALID");

    await complete(staff.session, { reservationId, confirmationCode: "000002" });
    const third = await complete(staff.session, { reservationId, confirmationCode: "000003" });
    expect(third.response.status).toBe(423);
    expect(third.body.error).toBe("COMPLETION_CODE_LOCKED");

    const locked = await db.completionCredential.findFirstOrThrow({
      where: { reservationId },
      orderBy: { issuedAt: "desc" },
    });
    expect(locked.attemptCount).toBe(3);
    expect(locked.lockedAt).not.toBeNull();

    // Even the correct code is refused now, and the count does not move past the limit.
    const correct = await complete(staff.session, { reservationId, confirmationCode: code });
    expect(correct.response.status).toBe(423);
    expect(
      (
        await db.completionCredential.findFirstOrThrow({
          where: { reservationId },
          orderBy: { issuedAt: "desc" },
        })
      ).attemptCount
    ).toBe(3);
    expect((await db.reservation.findUniqueOrThrow({ where: { id: reservationId } })).status).toBe(
      "CHECKED_IN"
    );
  });

  it("lets the customer reveal a fresh code after a lockout", async () => {
    // Lockout must not strand a real customer at the counter: revealing again supersedes
    // the locked credential with a clean one.
    const { f, staff, reservationId } = await readyToComplete();
    for (const wrong of ["000001", "000002", "000003"]) {
      await complete(staff.session, { reservationId, confirmationCode: wrong });
    }

    const revealed = await revealCompletionCode(f, reservationId);
    expect(revealed.response.status).toBe(201);
    const { response } = await complete(staff.session, {
      reservationId,
      confirmationCode: revealed.body.completionCode.code,
    });

    expect(response.status).toBe(200);
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: reservationId } })).status
    ).toBe("COMPLETED");
  });

  it("refuses an expired code and leaves the visit checked in", async () => {
    const { staff, reservationId, code } = await readyToComplete();
    // Shift the whole window into the past, as time passing would. Pulling expiresAt behind
    // issuedAt is refused by the window CHECK constraint, and rightly so.
    await getPrisma().completionCredential.updateMany({
      where: { reservationId, status: "ACTIVE" },
      data: {
        issuedAt: new Date(Date.now() - 3_600_000),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    const { response, body } = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
    });

    expect(response.status).toBe(410);
    expect(body.error).toBe("COMPLETION_CODE_EXPIRED");
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: reservationId } })).status
    ).toBe("CHECKED_IN");
  });

  it("refuses a superseded code once the customer reveals a new one", async () => {
    const { f, staff, reservationId, code } = await readyToComplete();
    const reissued = await revealCompletionCode(f, reservationId);
    expect(reissued.response.status).toBe(201);

    const stale = await complete(staff.session, { reservationId, confirmationCode: code });
    expect(stale.response.status).toBe(401);

    const fresh = await complete(staff.session, {
      reservationId,
      confirmationCode: reissued.body.completionCode.code,
    });
    expect(fresh.response.status).toBe(200);
  });

  it("refuses completion before the customer has revealed anything", async () => {
    const visit = await checkedIn();

    const { response, body } = await complete(visit.staff.session, {
      reservationId: visit.reservationId,
      confirmationCode: "123456",
    });

    expect(response.status).toBe(409);
    expect(body.error).toBe("NO_COMPLETION_CODE");
  });

  it("refuses a reservation that was never checked in", async () => {
    const f = await fixture();
    const staff = await expectStaff(f);
    const booked = await book(f);

    const { response, body } = await complete(staff.session, {
      reservationId: booked.body.reservationId,
      expectedVersion: 1,
      confirmationCode: "123456",
    });

    expect(response.status).toBe(409);
    expect(body.error).toBe("RESERVATION_NOT_COMPLETABLE");
  });

  it("refuses a second completion of the same visit", async () => {
    const { staff, reservationId, code } = await readyToComplete();
    expect(
      (await complete(staff.session, { reservationId, confirmationCode: code })).response.status
    ).toBe(200);

    const again = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      expectedVersion: 3,
    });

    expect(again.response.status).toBe(409);
    expect(again.body.error).toBe("RESERVATION_NOT_COMPLETABLE");
    expect(await getPrisma().commissionAccrual.count({ where: { reservationId } })).toBe(1);
  });

  it("refuses a stale expectedVersion", async () => {
    const { staff, reservationId, code } = await readyToComplete();

    const { response, body } = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      expectedVersion: 9,
    });

    expect(response.status).toBe(409);
    expect(body.error).toBe("VERSION_CONFLICT");
    expect(await getPrisma().commissionAccrual.count({ where: { reservationId } })).toBe(0);
  });

  it("refuses staff from another provider organization", async () => {
    // The spec's test 5.
    const visit = await readyToComplete();
    const other = await fixture();
    const intruder = await expectStaff(other);

    const { response, body } = await complete(intruder.session, {
      reservationId: visit.reservationId,
      confirmationCode: visit.code,
    });

    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_NOT_ASSIGNED");
    expect(
      await getPrisma().commissionAccrual.count({ where: { reservationId: visit.reservationId } })
    ).toBe(0);
  });

  it("refuses an employee assigned only to a sister branch", async () => {
    // The spec's test 4: completion is permitted only at the branch that took the booking.
    const visit = await readyToComplete();
    const db = getPrisma();
    const otherBranch = await db.providerBranch.create({
      data: {
        providerOrganizationId: visit.f.providerId,
        branchCode: `SIS-${crypto.randomUUID().slice(0, 8)}`,
        nameEn: "Sister branch",
        nameAr: "فرع شقيق",
        cluster: "NASR_CITY_HELIOPOLIS",
        streetAddressEn: "2 Sister Street",
        streetAddressAr: "٢ شارع شقيق",
        latitude: "30.061000",
        longitude: "31.331000",
        contactPhone: "+20100000001",
        operatingHours: [{ dayOfWeek: 1, openTime: "09:00", closeTime: "17:00", isClosed: false }],
        status: "ACTIVE",
      },
    });
    const sisterStaff = await expectStaff(visit.f, { branchIds: [otherBranch.id] });

    const { response, body } = await complete(sisterStaff.session, {
      reservationId: visit.reservationId,
      confirmationCode: visit.code,
    });

    expect(response.status).toBe(403);
    expect(body.error).toBe("BRANCH_NOT_ASSIGNED");
  });

  it("replays a committed completion instead of accruing twice", async () => {
    const { staff, reservationId, code } = await readyToComplete();
    const commandId = crypto.randomUUID();

    const first = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      commandId,
    });
    const replay = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      commandId,
    });

    expect(first.response.status).toBe(200);
    expect(replay.response.status).toBe(200);
    expect(replay.body.command.commandId).toBe(first.body.command.commandId);
    expect(replay.body.commission.amountMinor).toBe("9600");
    expect(await getPrisma().commissionAccrual.count({ where: { reservationId } })).toBe(1);
  });

  it("replays a refused attempt without counting it twice", async () => {
    const { staff, reservationId } = await readyToComplete();
    const commandId = crypto.randomUUID();

    const first = await complete(staff.session, {
      reservationId,
      confirmationCode: "000001",
      commandId,
    });
    const replay = await complete(staff.session, {
      reservationId,
      confirmationCode: "000001",
      commandId,
    });

    expect(first.response.status).toBe(401);
    expect(replay.response.status).toBe(401);
    expect(
      (
        await getPrisma().completionCredential.findFirstOrThrow({
          where: { reservationId },
          orderBy: { issuedAt: "desc" },
        })
      ).attemptCount
    ).toBe(1);
  });

  it("refuses a command id reused for a different amount", async () => {
    // The spec's test 2: the same key with a different payload must not take over.
    const { staff, reservationId, code } = await readyToComplete();
    const commandId = crypto.randomUUID();

    await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      amountPaidMinor: "100",
      commandId,
    });
    const reused = await complete(staff.session, {
      reservationId,
      confirmationCode: code,
      amountPaidMinor: "200",
      commandId,
    });

    expect(reused.response.status).toBe(409);
    expect(reused.body.error).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("refuses a customer, a platform staff member and an anonymous caller", async () => {
    const visit = await readyToComplete();

    for (const session of [visit.f.customer.session, visit.f.ops.session, undefined]) {
      const { response } = await complete(session, {
        reservationId: visit.reservationId,
        confirmationCode: visit.code,
      });
      expect(response.status).toBe(401);
    }
    expect(
      await getPrisma().commissionAccrual.count({ where: { reservationId: visit.reservationId } })
    ).toBe(0);
  });

  it("refuses a cross-origin completion", async () => {
    const visit = await readyToComplete();

    const response = await completeRoute(
      request(
        "/api/v1/provider/complete",
        "POST",
        visit.staff.session,
        {
          commandId: crypto.randomUUID(),
          reservationId: visit.reservationId,
          expectedVersion: 2,
          confirmationCode: visit.code,
          amountPaidMinor: "1",
        },
        "https://malicious-attacker.com"
      )
    );

    expect(response.status).toBe(403);
  });

  describe("Revealing the confirmation code", () => {
    it("is refused before the car is checked in", async () => {
      // Nothing to confirm yet, and a code read off a phone early could close a job that
      // never happened.
      const f = await fixture();
      const booked = await book(f);

      const revealed = await revealCompletionCode(f, booked.body.reservationId);

      expect(revealed.response.status).toBe(409);
      expect(revealed.body.command.errorCode).toBe("COMPLETION_CODE_NOT_AVAILABLE");
    });

    it("supersedes the previous code, leaving exactly one live", async () => {
      const visit = await checkedIn();
      await revealCompletionCode(visit.f, visit.reservationId);
      await revealCompletionCode(visit.f, visit.reservationId);

      const live = await getPrisma().completionCredential.count({
        where: { reservationId: visit.reservationId, status: "ACTIVE" },
      });
      expect(live).toBe(1);
      const superseded = await getPrisma().completionCredential.count({
        where: { reservationId: visit.reservationId, status: "SUPERSEDED" },
      });
      expect(superseded).toBe(1);
    });

    it("is refused to another customer", async () => {
      const visit = await checkedIn();
      const other = await fixture();

      const revealed = await revealCompletionCode(
        { ...visit.f, customer: other.customer },
        visit.reservationId
      );

      expect(revealed.response.status).toBe(404);
    });

    it("returns no code when the same command is replayed", async () => {
      // The plaintext is not stored, so a replay honestly returns the receipt alone rather
      // than minting a second code under the first command's identity.
      const visit = await checkedIn();
      const commandId = crypto.randomUUID();
      const call = () =>
        revealRoute(
          request(
            `/api/v1/reservations/${visit.reservationId}/completion-code`,
            "POST",
            visit.f.customer.session,
            { commandId }
          ),
          { params: Promise.resolve({ reservationId: visit.reservationId }) }
        );

      const first = await (await call()).json();
      const replay = await (await call()).json();

      expect(first.completionCode.code).toMatch(/^\d{6}$/);
      expect(replay.completionCode).toBeNull();
      expect(replay.command.commandId).toBe(first.command.commandId);
    });
  });
});
