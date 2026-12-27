import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { GET as worklistRoute } from "@/app/api/v1/provider/worklist/route";
import {
  book,
  checkedIn,
  startAt,
  expectStaff,
  fixture,
  request,
  revealCompletionCode,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

async function worklist(session: string | undefined) {
  const response = await worklistRoute(request("/api/v1/provider/worklist", "GET", session));
  return { response, body: await response.json() };
}

describe("The terminal worklist through real sessions and PostgreSQL", () => {
  beforeAll(setupIntegrationWorld);
  afterAll(teardownIntegrationWorld);

  it("lists a booking expected at the employee's own branch", async () => {
    const f = await fixture();
    const staff = await expectStaff(f);
    const booked = await book(f, { scheduledStartAt: startAt(2) });
    expect(booked.response.status).toBe(201);

    const { response, body } = await worklist(staff.session);

    expect(response.status).toBe(200);
    const entry = body.entries.find(
      (candidate: { reservationId: string }) =>
        candidate.reservationId === booked.body.reservationId
    );
    expect(entry).toBeDefined();
    expect(entry.status).toBe("CONFIRMED");
    expect(entry.version).toBe(1);
    expect(entry.awaitingCode).toBe(false);
    // The frozen price travels with the row, as a string: it is a BigInt of piastres and must
    // not reach the screen through a float.
    expect(entry.customerPriceMinor).toBe("96000");
    expect(typeof entry.customerPriceMinor).toBe("string");
  });

  it("never reveals a code, only whether one is waiting", async () => {
    const visit = await checkedIn();
    const before = await worklist(visit.staff.session);
    expect(
      before.body.entries.find(
        (e: { reservationId: string }) => e.reservationId === visit.reservationId
      ).awaitingCode
    ).toBe(false);

    await revealCompletionCode(visit.f, visit.reservationId);
    const after = await worklist(visit.staff.session);

    const entry = after.body.entries.find(
      (e: { reservationId: string }) => e.reservationId === visit.reservationId
    );
    expect(entry.awaitingCode).toBe(true);
    // The response must not carry the code, a hash of it, or anything derived from it.
    expect(JSON.stringify(after.body)).not.toMatch(/codeHash|completionCode|"code"/);
  });

  it("keeps a car on the list after its slot has passed", async () => {
    // A car checked in at closing time must still be completable the next morning. Dropping
    // it because its scheduled window is over would strand real work on the lot.
    const visit = await checkedIn();
    await getPrisma().reservation.update({
      where: { id: visit.reservationId },
      data: {
        scheduledStartAt: new Date(Date.now() - 30 * 3_600_000),
        scheduledEndAt: new Date(Date.now() - 29 * 3_600_000),
      },
    });

    const { body } = await worklist(visit.staff.session);

    expect(
      body.entries.some((e: { reservationId: string }) => e.reservationId === visit.reservationId)
    ).toBe(true);
  });

  it("leaves tomorrow's bookings off today's screen", async () => {
    // The complement of the window: a reception desk wants the cars it is about to see, and a
    // list that reaches days ahead stops being a worklist.
    // One booking only: a customer's vehicle may hold a single live reservation, so asking
    // for two here is refused by the booking rules rather than by anything this test is about.
    // The positive half of the window is covered by the first test in this file.
    const f = await fixture();
    const staff = await expectStaff(f);
    const later = await book(f, { scheduledStartAt: startAt(48) });
    expect(later.response.status).toBe(201);

    const { body } = await worklist(staff.session);

    expect(
      body.entries.some(
        (e: { reservationId: string }) => e.reservationId === later.body.reservationId
      )
    ).toBe(false);
  });

  it("hides another provider's bookings", async () => {
    const mine = await fixture();
    const staff = await expectStaff(mine);
    const theirs = await fixture();
    // Inside the arrival window, so its absence proves the scoping rather than the clock.
    const theirBooking = await book(theirs, { scheduledStartAt: startAt(2) });
    expect(theirBooking.response.status).toBe(201);

    const { body } = await worklist(staff.session);

    expect(
      body.entries.some(
        (e: { reservationId: string }) => e.reservationId === theirBooking.body.reservationId
      )
    ).toBe(false);
  });

  it("hides a sister branch the employee is not assigned to", async () => {
    const f = await fixture();
    // Inside the arrival window, so its absence proves the branch scoping, not the clock.
    const booked = await book(f, { scheduledStartAt: startAt(2) });
    const otherBranch = await getPrisma().providerBranch.create({
      data: {
        providerOrganizationId: f.providerId,
        branchCode: `WL-${crypto.randomUUID().slice(0, 8)}`,
        nameEn: "Sister branch",
        nameAr: "فرع شقيق",
        cluster: "NASR_CITY_HELIOPOLIS",
        streetAddressEn: "3 Sister Street",
        streetAddressAr: "٣ شارع شقيق",
        latitude: "30.062000",
        longitude: "31.332000",
        contactPhone: "+20100000002",
        operatingHours: [{ dayOfWeek: 1, openTime: "09:00", closeTime: "17:00", isClosed: false }],
        status: "ACTIVE",
      },
    });
    // Assigned only to the sister branch, so the booking at the original branch is not theirs.
    const sisterStaff = await expectStaff(f, { branchIds: [otherBranch.id] });

    const { body } = await worklist(sisterStaff.session);

    expect(body.branches.map((b: { id: string }) => b.id)).toEqual([otherBranch.id]);
    expect(
      body.entries.some(
        (e: { reservationId: string }) => e.reservationId === booked.body.reservationId
      )
    ).toBe(false);
  });

  it("refuses a customer, a platform staff member and an anonymous caller", async () => {
    const f = await fixture();

    for (const session of [f.customer.session, f.ops.session, undefined]) {
      const { response } = await worklist(session);
      expect(response.status).toBe(401);
    }
  });

  it("is never cacheable, because the terminal is a shared screen", async () => {
    const f = await fixture();
    const staff = await expectStaff(f);

    const { response } = await worklist(staff.session);

    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Cache-Control")).toContain("private");
  });
});
