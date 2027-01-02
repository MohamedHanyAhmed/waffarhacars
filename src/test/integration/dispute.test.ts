import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { DisputeQueueSchema } from "@/lib/dispute/queue-contract";
import { GET as listReservationsRoute } from "@/app/api/v1/reservations/route";
import { POST as customerComplaintRoute } from "@/app/api/v1/reservations/[reservationId]/complaints/route";
import { POST as providerComplaintRoute } from "@/app/api/v1/provider/complaints/route";
import { GET as queueRoute } from "@/app/api/v1/staff/disputes/route";
import { POST as openRoute } from "@/app/api/v1/staff/reservations/[reservationId]/dispute/route";
import { POST as dismissRoute } from "@/app/api/v1/staff/reservations/[reservationId]/dispute/dismiss/route";
import { POST as completeRoute } from "@/app/api/v1/provider/complete/route";
import { POST as resolveRoute } from "@/app/api/v1/staff/reservations/[reservationId]/dispute/resolve/route";
import {
  CUSTOMER_PRICE_MINOR,
  checkedIn,
  expectStaff,
  fixture,
  request,
  revealCompletionCode,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

const COMPLAINT = {
  category: "QUALITY" as const,
  description: "The brake noise is exactly as it was when the car came in.",
};

async function customerComplains(
  session: string | undefined,
  reservationId: string,
  overrides: Record<string, unknown> = {}
) {
  const response = await customerComplaintRoute(
    request(`/api/v1/reservations/${reservationId}/complaints`, "POST", session, {
      commandId: crypto.randomUUID(),
      reservationId,
      ...COMPLAINT,
      ...overrides,
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

async function providerComplains(
  session: string | undefined,
  reservationId: string,
  overrides: Record<string, unknown> = {}
) {
  const response = await providerComplaintRoute(
    request("/api/v1/provider/complaints", "POST", session, {
      commandId: crypto.randomUUID(),
      reservationId,
      category: "OTHER",
      description: "Customer refused the recommended work and disputed the diagnosis.",
      ...overrides,
    })
  );
  return { response, body: await response.json() };
}

async function open(session: string | undefined, reservationId: string, expectedVersion = 2) {
  const response = await openRoute(
    request(`/api/v1/staff/reservations/${reservationId}/dispute`, "POST", session, {
      expectedVersion,
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

async function dismiss(session: string | undefined, reservationId: string, expectedVersion = 2) {
  const response = await dismissRoute(
    request(`/api/v1/staff/reservations/${reservationId}/dispute/dismiss`, "POST", session, {
      expectedVersion,
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

async function resolve(
  session: string | undefined,
  reservationId: string,
  outcome: "RESOLVED_COMPLETED" | "RESOLVED_CANCELLED",
  expectedVersion = 3
) {
  const response = await resolveRoute(
    request(`/api/v1/staff/reservations/${reservationId}/dispute/resolve`, "POST", session, {
      expectedVersion,
      outcome,
      resolutionNote: "Reviewed the workshop's photographs and the customer's account.",
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

/** A checked-in visit with a complaint already on file, ready for operations. */
async function complainedAbout() {
  const visit = await checkedIn();
  const filed = await customerComplains(visit.f.customer.session, visit.reservationId);
  expect(filed.response.status).toBe(201);
  return visit;
}

describe("Disputes through real sessions, routes, and PostgreSQL", () => {
  beforeAll(setupIntegrationWorld);
  afterAll(teardownIntegrationWorld);

  it("records a complaint without moving the reservation", async () => {
    const visit = await checkedIn();

    const { response, body } = await customerComplains(
      visit.f.customer.session,
      visit.reservationId
    );

    expect(response.status).toBe(201);
    expect(body.filed).toBe(true);
    expect(body.pendingOperationsReview).toBe(true);

    const db = getPrisma();
    const reservation = await db.reservation.findUniqueOrThrow({
      where: { id: visit.reservationId },
    });
    expect(reservation.status).toBe("CHECKED_IN");
    expect(reservation.version).toBe(2);
    expect(await db.disputeCase.count({ where: { reservationId: visit.reservationId } })).toBe(0);

    const complaint = await db.disputeComplaint.findFirstOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(complaint.status).toBe("PENDING");
    expect(complaint.raisedBy).toBe("CUSTOMER");
    expect(complaint.reviewedAt).toBeNull();
  });

  it("keeps both accounts when customer and workshop each complain", async () => {
    // Two sides of one story. Folding them into a single row would discard whichever arrived
    // second, which is the account most likely to contradict the first.
    const visit = await checkedIn();

    const fromCustomer = await customerComplains(visit.f.customer.session, visit.reservationId);
    const fromWorkshop = await providerComplains(visit.staff.session, visit.reservationId);

    expect(fromCustomer.response.status).toBe(201);
    expect(fromWorkshop.response.status).toBe(201);

    const complaints = await getPrisma().disputeComplaint.findMany({
      where: { reservationId: visit.reservationId },
      orderBy: { filedAt: "asc" },
    });
    expect(complaints).toHaveLength(2);
    expect(complaints.map((complaint) => complaint.raisedBy).sort()).toEqual([
      "CUSTOMER",
      "PROVIDER_STAFF",
    ]);
  });

  it("refuses a second complaint from the same person", async () => {
    const visit = await complainedAbout();

    const again = await customerComplains(visit.f.customer.session, visit.reservationId);

    expect(again.response.status).toBe(409);
    expect(again.body.error).toBe("ALREADY_COMPLAINED");
    expect(
      await getPrisma().disputeComplaint.count({ where: { reservationId: visit.reservationId } })
    ).toBe(1);
  });

  it("refuses a complaint from someone party to neither side", async () => {
    const visit = await checkedIn();
    const stranger = await fixture();
    const foreignStaff = await expectStaff(stranger);

    const fromStranger = await customerComplains(stranger.customer.session, visit.reservationId);
    const fromForeignStaff = await providerComplains(foreignStaff.session, visit.reservationId);

    expect(fromStranger.response.status).toBe(403);
    expect(fromStranger.body.error).toBe("NOT_PARTY_TO_RESERVATION");
    expect(fromForeignStaff.response.status).toBe(403);
    expect(
      await getPrisma().disputeComplaint.count({ where: { reservationId: visit.reservationId } })
    ).toBe(0);
  });

  it("refuses a complaint before the customer has even arrived", async () => {
    const visit = await checkedIn();
    await getPrisma().reservation.update({
      where: { id: visit.reservationId },
      data: { status: "CONFIRMED", version: 1 },
    });

    const { response, body } = await customerComplains(
      visit.f.customer.session,
      visit.reservationId
    );

    expect(response.status).toBe(409);
    expect(body.error).toBe("RESERVATION_NOT_COMPLAINABLE");
  });

  it("will not let the workshop open or decide a dispute, by any route it can reach", async () => {
    // The control this whole feature exists to provide, asserted rather than assumed.
    const visit = await complainedAbout();

    const opened = await open(visit.staff.session, visit.reservationId);
    expect([401, 403]).toContain(opened.response.status);

    const resolved = await resolve(visit.staff.session, visit.reservationId, "RESOLVED_COMPLETED");
    expect([401, 403]).toContain(resolved.response.status);

    const db = getPrisma();
    expect(
      (await db.reservation.findUniqueOrThrow({ where: { id: visit.reservationId } })).status
    ).toBe("CHECKED_IN");
    expect(await db.disputeCase.count({ where: { reservationId: visit.reservationId } })).toBe(0);
  });

  it("refuses the queue and decisions to a signed-in customer", async () => {
    const visit = await complainedAbout();

    const queue = await queueRoute(
      request("/api/v1/staff/disputes", "GET", visit.f.customer.session)
    );
    expect(queue.status).toBe(403);
    expect((await open(visit.f.customer.session, visit.reservationId)).response.status).toBe(403);
  });

  it("will not open a dispute nobody raised", async () => {
    // A console that could invent grievances would be a way to move a booking with no account
    // of what went wrong behind it.
    const visit = await checkedIn();

    const { response, body } = await open(visit.f.ops.session, visit.reservationId);

    expect(response.status).toBe(409);
    expect(body.error).toBe("NO_COMPLAINT_ON_FILE");
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: visit.reservationId } }))
        .status
    ).toBe("CHECKED_IN");
  });

  it("opens a dispute, marking the complaints reviewed and killing the live code", async () => {
    const visit = await complainedAbout();

    const { response, body } = await open(visit.f.ops.session, visit.reservationId);

    expect(response.status).toBe(201);
    expect(body.status).toBe("DISPUTED");
    expect(body.complaintCount).toBe(1);

    const db = getPrisma();
    const reservation = await db.reservation.findUniqueOrThrow({
      where: { id: visit.reservationId },
    });
    expect(reservation.status).toBe("DISPUTED");
    expect(reservation.revision).toBe(3);
    expect(reservation.version).toBe(3);

    const complaint = await db.disputeComplaint.findFirstOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(complaint.status).toBe("OPENED");
    expect(complaint.reviewedByUserId).toBe(visit.f.ops.id);
    expect(complaint.reviewedAt).not.toBeNull();

    // The counter must not be able to settle the job around the dispute just opened on it.
    expect(
      await db.completionCredential.count({
        where: { reservationId: visit.reservationId, status: "ACTIVE" },
      })
    ).toBe(0);
  });

  it("lets operations close a complaint left behind by a completed visit", async () => {
    const visit = await complainedAbout();
    const { reservationId } = visit;
    const db = getPrisma();
    const revealed = await revealCompletionCode(visit.f, reservationId);
    const completed = await completeRoute(
      request("/api/v1/provider/complete", "POST", visit.staff.session, {
        commandId: crypto.randomUUID(),
        reservationId,
        expectedVersion: 2,
        confirmationCode: revealed.body.completionCode.code,
        amountPaidMinor: CUSTOMER_PRICE_MINOR.toString(),
      })
    );
    expect(completed.status).toBe(200);
    // Completing must not bury the complaint, and it is too late for a dispute.
    expect((await db.disputeComplaint.findFirstOrThrow({ where: { reservationId } })).status).toBe(
      "PENDING"
    );
    expect((await open(visit.f.ops.session, reservationId, 3)).body.error).toBe(
      "RESERVATION_NOT_DISPUTABLE"
    );

    const { response, body } = await dismiss(visit.f.ops.session, reservationId, 3);

    expect(response.status).toBe(200);
    expect(body.complaintCount).toBe(1);
    const complaint = await db.disputeComplaint.findFirstOrThrow({ where: { reservationId } });
    expect(complaint.status).toBe("DISMISSED");
    expect(complaint.reviewedByUserId).toBe(visit.f.ops.id);
    // Neither the booking nor the commission moves.
    const reservation = await db.reservation.findUniqueOrThrow({ where: { id: reservationId } });
    expect(reservation.status).toBe("COMPLETED");
    expect(reservation.version).toBe(3);
    expect(await db.commissionAccrual.count({ where: { reservationId } })).toBe(1);

    const again = await dismiss(visit.f.ops.session, reservationId, 3);
    expect(again.response.status).toBe(409);
    expect(again.body.error).toBe("NO_COMPLAINT_ON_FILE");
  });

  it("refuses dismissal to both parties and to an anonymous caller", async () => {
    const visit = await complainedAbout();

    for (const session of [visit.f.customer.session, visit.staff.session]) {
      expect((await dismiss(session, visit.reservationId)).response.status).toBe(403);
    }
    expect((await dismiss(undefined, visit.reservationId)).response.status).toBe(401);
  });

  it("answers alike for a booking that does not exist and one that is somebody else's", async () => {
    const visit = await checkedIn();
    const stranger = await fixture();
    const staff = await expectStaff(stranger);

    for (const [complain, session] of [
      [customerComplains, stranger.customer.session],
      [providerComplains, staff.session],
    ] as const) {
      for (const reservationId of [crypto.randomUUID(), visit.reservationId]) {
        const commandId = crypto.randomUUID();
        // Sent twice: a retry replays the stored answer, which must give away no more.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const { response, body } = await complain(session, reservationId, { commandId });
          expect(response.status).toBe(403);
          expect(body.error).toBe("NOT_PARTY_TO_RESERVATION");
          expect(body.command.reservationId).toBeNull();
        }
      }
    }
  });

  it("refuses a second dispute over one visit", async () => {
    const visit = await complainedAbout();
    expect((await open(visit.f.ops.session, visit.reservationId)).response.status).toBe(201);

    const again = await open(visit.f.ops.session, visit.reservationId, 3);

    expect(again.response.status).toBe(409);
    expect(["DISPUTE_ALREADY_OPEN", "RESERVATION_NOT_DISPUTABLE"]).toContain(again.body.error);
  });

  it("accrues commission on the frozen terms when operations finds for the workshop", async () => {
    const visit = await complainedAbout();
    await open(visit.f.ops.session, visit.reservationId);

    const { response, body } = await resolve(
      visit.f.ops.session,
      visit.reservationId,
      "RESOLVED_COMPLETED"
    );

    expect(response.status).toBe(200);
    expect(body.status).toBe("RESOLVED_COMPLETED");

    const db = getPrisma();
    const reservation = await db.reservation.findUniqueOrThrow({
      where: { id: visit.reservationId },
    });
    expect(reservation.status).toBe("RESOLVED_COMPLETED");
    expect(reservation.revision).toBe(4);

    // The figure must be the one frozen at booking, not anything recomputed from today's offer
    // or reported by either party.
    const snapshot = await db.reservationSnapshot.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    const accrual = await db.commissionAccrual.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(accrual.amountMinor).toBe(snapshot.commissionAmountMinor);
    expect(accrual.rateBps).toBe(snapshot.commissionRateBps);
    expect(accrual.currency).toBe(snapshot.currency);
    expect(body.commissionAmountMinor).toBe(snapshot.commissionAmountMinor.toString());

    // Confirmed by operations, not at the counter, so no amount was ever reported.
    const record = await db.completionRecord.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(record.amountPaidMinor).toBe(0n);
    expect(record.completedByUserId).toBe(visit.f.ops.id);

    expect(
      await db.commissionAdjustment.count({ where: { reservationId: visit.reservationId } })
    ).toBe(0);
  });

  it("charges nothing when operations voids the service", async () => {
    const visit = await complainedAbout();
    await open(visit.f.ops.session, visit.reservationId);

    const { response, body } = await resolve(
      visit.f.ops.session,
      visit.reservationId,
      "RESOLVED_CANCELLED"
    );

    expect(response.status).toBe(200);
    expect(body.outcome).toBe("RESOLVED_CANCELLED");
    expect(body.commissionAmountMinor).toBeNull();

    const db = getPrisma();
    expect(
      (await db.reservation.findUniqueOrThrow({ where: { id: visit.reservationId } })).status
    ).toBe("RESOLVED_CANCELLED");
    // Nothing was owed, so nothing is charged and nothing is reversed.
    expect(
      await db.commissionAccrual.count({ where: { reservationId: visit.reservationId } })
    ).toBe(0);
    expect(await db.completionRecord.count({ where: { reservationId: visit.reservationId } })).toBe(
      0
    );
    expect(
      await db.commissionAdjustment.count({ where: { reservationId: visit.reservationId } })
    ).toBe(0);
  });

  it("appends a reversal beside an existing accrual rather than touching it", async () => {
    // Unreachable through the current lifecycle, which is why it is reached here by hand: the
    // invariant that a receivable is never deleted or silently modified has to hold on the day
    // the flow does allow it, and that is too late to find out.
    const visit = await complainedAbout();
    await open(visit.f.ops.session, visit.reservationId);
    const db = getPrisma();
    const snapshot = await db.reservationSnapshot.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    const before = await db.commissionAccrual.create({
      data: {
        reservationId: visit.reservationId,
        providerOrganizationId: visit.f.providerId,
        currency: snapshot.currency,
        basis: snapshot.commissionBasis,
        basisAmountMinor: snapshot.normalPriceMinor,
        rateBps: snapshot.commissionRateBps,
        amountMinor: snapshot.commissionAmountMinor,
      },
    });

    const { response, body } = await resolve(
      visit.f.ops.session,
      visit.reservationId,
      "RESOLVED_CANCELLED"
    );

    expect(response.status).toBe(200);
    expect(body.reversalAmountMinor).toBe(before.amountMinor.toString());

    const after = await db.commissionAccrual.findUniqueOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(after).toEqual(before);

    const adjustment = await db.commissionAdjustment.findFirstOrThrow({
      where: { reservationId: visit.reservationId },
    });
    expect(adjustment.kind).toBe("REVERSAL");
    // Stored positive, with the direction carried by `kind`.
    expect(adjustment.amountMinor).toBe(before.amountMinor);
    expect(adjustment.amountMinor > 0n).toBe(true);
    expect(adjustment.createdByUserId).toBe(visit.f.ops.id);
  });

  it("refuses a second decision on one dispute", async () => {
    const visit = await complainedAbout();
    await open(visit.f.ops.session, visit.reservationId);
    expect(
      (await resolve(visit.f.ops.session, visit.reservationId, "RESOLVED_CANCELLED")).response
        .status
    ).toBe(200);

    const again = await resolve(visit.f.ops.session, visit.reservationId, "RESOLVED_COMPLETED", 4);

    expect(again.response.status).toBe(409);
    expect(again.body.error).toBe("DISPUTE_ALREADY_RESOLVED");
  });

  it("refuses a decision against a stale version", async () => {
    const visit = await complainedAbout();
    await open(visit.f.ops.session, visit.reservationId);

    const stale = await resolve(visit.f.ops.session, visit.reservationId, "RESOLVED_COMPLETED", 2);

    expect(stale.response.status).toBe(409);
    expect(stale.body.error).toBe("VERSION_CONFLICT");
    expect(
      (await getPrisma().reservation.findUniqueOrThrow({ where: { id: visit.reservationId } }))
        .status
    ).toBe("DISPUTED");
  });

  it("refuses a decision where no dispute was opened", async () => {
    const visit = await complainedAbout();

    const { response, body } = await resolve(
      visit.f.ops.session,
      visit.reservationId,
      "RESOLVED_COMPLETED",
      2
    );

    expect(response.status).toBe(404);
    expect(body.error).toBe("NO_DISPUTE_OPEN");
  });

  it("replays a complaint instead of filing a second one", async () => {
    const visit = await checkedIn();
    const commandId = crypto.randomUUID();

    const first = await customerComplains(visit.f.customer.session, visit.reservationId, {
      commandId,
    });
    const replay = await customerComplains(visit.f.customer.session, visit.reservationId, {
      commandId,
    });

    expect(first.response.status).toBe(201);
    expect(replay.response.status).toBe(201);
    expect(replay.body.command.commandId).toBe(first.body.command.commandId);
    expect(
      await getPrisma().disputeComplaint.count({ where: { reservationId: visit.reservationId } })
    ).toBe(1);
  });

  it("shows operations the complaints and the cases awaiting a decision", async () => {
    const visit = await complainedAbout();

    const pendingView = await queueRoute(
      request("/api/v1/staff/disputes", "GET", visit.f.ops.session)
    );
    const pendingBody = await pendingView.json();
    expect(pendingView.status).toBe(200);
    expect(
      pendingBody.pendingComplaints.some(
        (complaint: { reservationId: string }) => complaint.reservationId === visit.reservationId
      )
    ).toBe(true);

    await open(visit.f.ops.session, visit.reservationId);

    const openedView = await queueRoute(
      request("/api/v1/staff/disputes", "GET", visit.f.ops.session)
    );
    const openedBody = await openedView.json();
    // It moves from one list to the other: a complaint already turned into a case must not
    // still read as needing one.
    expect(
      openedBody.pendingComplaints.some(
        (complaint: { reservationId: string }) => complaint.reservationId === visit.reservationId
      )
    ).toBe(false);
    expect(
      openedBody.openCases.some(
        (openCase: { reservationId: string }) => openCase.reservationId === visit.reservationId
      )
    ).toBe(true);
  });

  it("gives whoever decides a case both accounts and the agreed terms", async () => {
    const visit = await complainedAbout();
    const workshop = await providerComplains(visit.staff.session, visit.reservationId);
    expect(workshop.response.status).toBe(201);

    const readQueue = async () => {
      const response = await queueRoute(
        request("/api/v1/staff/disputes", "GET", visit.f.ops.session)
      );
      // The screen refuses anything that does not parse, so this is the same test it applies.
      return DisputeQueueSchema.parse(await response.json());
    };
    const waiting = (await readQueue()).pendingComplaints.filter(
      (complaint) => complaint.reservationId === visit.reservationId
    );
    expect(waiting.map((complaint) => complaint.raisedBy)).toEqual(["CUSTOMER", "PROVIDER_STAFF"]);
    expect(waiting[0].reservation.snapshot?.customerPriceMinor).toBe(
      CUSTOMER_PRICE_MINOR.toString()
    );

    await open(visit.f.ops.session, visit.reservationId);
    const openCase = (await readQueue()).openCases.find(
      (candidate) => candidate.reservationId === visit.reservationId
    );
    expect(openCase?.reservation.version).toBe(3);
    expect(openCase?.reservation.disputeComplaints.map((account) => account.description)).toEqual(
      waiting.map((complaint) => complaint.description)
    );
  });

  it("shows a customer their own report but not the workshop's", async () => {
    const visit = await checkedIn();
    const own = async () => {
      const response = await listReservationsRoute(
        request("/api/v1/reservations", "GET", visit.f.customer.session)
      );
      const { data } = await response.json();
      return data.find((row: { id: string }) => row.id === visit.reservationId).disputeComplaints;
    };
    await providerComplains(visit.staff.session, visit.reservationId);
    expect(await own()).toEqual([]);
    await customerComplains(visit.f.customer.session, visit.reservationId);
    expect(await own()).toEqual([
      { id: expect.any(String), status: "PENDING", filedAt: expect.any(String) },
    ]);
  });
});
