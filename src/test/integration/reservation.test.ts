import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { getPrisma } from "@/lib/db";
import { MAX_UPCOMING_BOOKINGS } from "@/lib/reservation/booking-window";
import { hashPassToken, parsePassPayload } from "@/lib/reservation/pass";
import { POST as newRevisionRoute } from "@/app/api/v1/staff/offers/[offerId]/revisions/route";
import { PATCH as updateDraftRoute } from "@/app/api/v1/staff/offers/[offerId]/revisions/[revisionId]/route";
import { POST as submitOfferRoute } from "@/app/api/v1/staff/offers/[offerId]/revisions/[revisionId]/submit/route";
import { POST as approveOfferRoute } from "@/app/api/v1/staff/ops/offers/[offerId]/revisions/[revisionId]/approve/route";
import { POST as publicationRoute } from "@/app/api/v1/staff/ops/offers/[offerId]/publication/route";
import {
  GET as listReservationsRoute,
  POST as createReservationRoute,
} from "@/app/api/v1/reservations/route";
import { GET as readReservationRoute } from "@/app/api/v1/reservations/[reservationId]/route";
import { POST as cancelReservationRoute } from "@/app/api/v1/reservations/[reservationId]/cancel/route";
import {
  GET as readPassRoute,
  POST as issuePassRoute,
} from "@/app/api/v1/reservations/[reservationId]/pass/route";
import { GET as commandReceiptRoute } from "@/app/api/v1/reservations/commands/[commandId]/route";
import {
  COMMISSION_RATE_BPS,
  CUSTOMER_PRICE_MINOR,
  DURATION_MINUTES,
  NORMAL_PRICE_MINOR,
  book,
  fixture,
  request,
  reservationCtx,
  setupIntegrationWorld,
  startAt,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

describe("Customer reservations through real sessions, routes, and PostgreSQL", () => {
  beforeAll(setupIntegrationWorld);
  afterAll(teardownIntegrationWorld);

  it("confirms a reservation, freezes the commercial terms and issues one pass", async () => {
    const f = await fixture();
    const db = getPrisma();
    const scheduledStartAt = startAt();
    const { response, body } = await book(f, { scheduledStartAt });

    expect(response.status).toBe(201);
    expect(body.command.outcome).toBe("APPLIED");
    expect(body.reservationId).toEqual(expect.any(String));
    // The plaintext credentials are returned exactly once, here.
    expect(body.pass.payload).toMatch(/^wcpass:v1:[A-Za-z0-9_-]{22}$/);
    expect(body.pass.fallbackCode).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);

    const reservation = await db.reservation.findUniqueOrThrow({
      where: { id: body.reservationId },
      include: { snapshot: true, checkInPasses: true },
    });
    expect(reservation.status).toBe("CONFIRMED");
    expect(reservation.revision).toBe(1);
    expect(reservation.version).toBe(1);
    expect(reservation.customerUserId).toBe(f.customer.id);
    expect(reservation.offerRevisionId).toBe(f.revisionId);
    // The end is derived from the offer's own duration, never supplied by the client.
    expect(reservation.scheduledEndAt.getTime() - reservation.scheduledStartAt.getTime()).toBe(
      DURATION_MINUTES * 60_000
    );

    const snapshot = reservation.snapshot!;
    expect(snapshot.normalPriceMinor).toBe(NORMAL_PRICE_MINOR);
    expect(snapshot.customerPriceMinor).toBe(CUSTOMER_PRICE_MINOR);
    expect(snapshot.discountMinor).toBe(NORMAL_PRICE_MINOR - CUSTOMER_PRICE_MINOR);
    // 96000 piastres at 1000 bps is exactly 9600.
    expect(snapshot.commissionAmountMinor).toBe(9600n);
    expect(snapshot.commissionRateBps).toBe(COMMISSION_RATE_BPS);
    expect(snapshot.currency).toBe("EGP");
    expect(snapshot.titleAr).toBe("عرض حجز اختباري");
    expect(snapshot.branchContactPhone).toBe("+201033334444");

    // Only the digest is stored, and it matches the token the customer was handed.
    expect(reservation.checkInPasses).toHaveLength(1);
    const pass = reservation.checkInPasses[0];
    expect(pass.status).toBe("ACTIVE");
    expect(pass.tokenHash).toBe(hashPassToken(parsePassPayload(body.pass.payload)!));
    expect(pass.validFrom.getTime()).toBe(reservation.scheduledStartAt.getTime() - 30 * 60_000);
    expect(pass.validUntil.getTime()).toBe(reservation.scheduledEndAt.getTime() + 60 * 60_000);
  });

  it("admits exactly one of two concurrent bookings for the last place at a branch", async () => {
    const f = await fixture({ capacity: 1 });
    const db = getPrisma();
    const scheduledStartAt = startAt();

    // Both customers aim at the same window at a branch that can take one car. The count
    // and the insert must be serialized, or both would see the place free.
    const [first, second] = await Promise.all([
      book(f, { scheduledStartAt }),
      book(f, {
        scheduledStartAt,
        customerVehicleId: f.otherVehicleId,
        session: f.otherCustomer.session,
      }),
    ]);

    const statuses = [first.response.status, second.response.status].sort();
    expect(statuses).toEqual([201, 409]);
    const rejected = first.response.status === 409 ? first : second;
    expect(rejected.body.error).toBe("CAPACITY_EXHAUSTED");

    expect(
      await db.reservation.count({
        where: { branchId: f.branchId, status: { in: ["CONFIRMED", "CHECKED_IN"] } },
      })
    ).toBe(1);
  });

  it("counts only overlapping windows against capacity", async () => {
    const f = await fixture({ capacity: 1 });
    const first = await book(f, { scheduledStartAt: startAt(24) });
    expect(first.response.status).toBe(201);

    // Starts after the first appointment ends, so the place is free again.
    const later = await book(f, {
      scheduledStartAt: new Date(
        Date.now() + 24 * 60 * 60_000 + (DURATION_MINUTES + 1) * 60_000
      ).toISOString(),
      customerVehicleId: f.otherVehicleId,
      session: f.otherCustomer.session,
    });
    expect(later.response.status).toBe(201);

    // Starts while the first is still under way. A third customer, so the duplicate guard
    // cannot be what rejects it.
    const overlapping = await book(f, {
      scheduledStartAt: new Date(
        Date.now() + 24 * 60 * 60_000 + (DURATION_MINUTES - 10) * 60_000
      ).toISOString(),
      customerVehicleId: f.thirdVehicleId,
      session: f.thirdCustomer.session,
    });
    expect(overlapping.response.status).toBe(409);
    expect(overlapping.body.error).toBe("CAPACITY_EXHAUSTED");
  });

  it("releases the place back to the branch when a reservation is cancelled", async () => {
    const f = await fixture({ capacity: 1 });
    const scheduledStartAt = startAt();
    const first = await book(f, { scheduledStartAt });
    expect(first.response.status).toBe(201);

    const blocked = await book(f, {
      scheduledStartAt,
      customerVehicleId: f.otherVehicleId,
      session: f.otherCustomer.session,
    });
    expect(blocked.body.error).toBe("CAPACITY_EXHAUSTED");

    const cancel = await cancelReservationRoute(
      request(
        `/api/v1/reservations/${first.body.reservationId}/cancel`,
        "POST",
        f.customer.session,
        { commandId: crypto.randomUUID(), expectedVersion: 1, reason: "Changed my mind" }
      ),
      reservationCtx(first.body.reservationId)
    );
    expect(cancel.status).toBe(200);

    const after = await book(f, {
      scheduledStartAt,
      customerVehicleId: f.otherVehicleId,
      session: f.otherCustomer.session,
    });
    expect(after.response.status).toBe(201);
  });

  it("replays a committed booking exactly once and binds the command to its payload", async () => {
    const f = await fixture();
    const commandId = crypto.randomUUID();
    const scheduledStartAt = startAt();
    const first = await book(f, { commandId, scheduledStartAt });
    expect(first.response.status).toBe(201);

    const replay = await book(f, { commandId, scheduledStartAt });
    expect(replay.response.status).toBe(201);
    expect(replay.body.reservationId).toBe(first.body.reservationId);
    // Credentials are not re-issued on a replay: only their digests are stored.
    expect(replay.body.pass).toBeNull();
    expect(await getPrisma().reservation.count({ where: { customerUserId: f.customer.id } })).toBe(
      1
    );

    // The same key with a different payload is a client bug, not a retry.
    const reused = await book(f, { commandId, scheduledStartAt: startAt(48) });
    expect(reused.response.status).toBe(409);
    expect(reused.body.error).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("does not leak a command receipt to another customer", async () => {
    const f = await fixture();
    const commandId = crypto.randomUUID();
    const booked = await book(f, { commandId });
    expect(booked.response.status).toBe(201);

    const mine = await commandReceiptRoute(
      request(`/api/v1/reservations/commands/${commandId}`, "GET", f.customer.session),
      { params: Promise.resolve({ commandId }) }
    );
    expect(mine.status).toBe(200);

    const theirs = await commandReceiptRoute(
      request(`/api/v1/reservations/commands/${commandId}`, "GET", f.otherCustomer.session),
      { params: Promise.resolve({ commandId }) }
    );
    expect(theirs.status).toBe(404);
  });

  it("keeps the snapshot fixed when the offer is later republished at a new price", async () => {
    const f = await fixture();
    const db = getPrisma();
    const booked = await book(f);
    expect(booked.response.status).toBe(201);
    const before = await db.reservationSnapshot.findUniqueOrThrow({
      where: { reservationId: booked.body.reservationId },
    });

    // The provider renegotiates. An approved revision is immutable — the database refuses to
    // alter one — so a new price means a successor revision that is approved and pinned in
    // place of the old one, which is what the staff UI actually does.
    const draft = await newRevisionRoute(
      request(`/api/v1/staff/offers/${f.offerId}/revisions`, "POST", f.sales.session, {
        requestId: crypto.randomUUID(),
      }),
      { params: Promise.resolve({ offerId: f.offerId }) }
    );
    expect(draft.status).toBe(201);
    const successorId = (await draft.json()).id as string;
    const successorCtx = {
      params: Promise.resolve({ offerId: f.offerId, revisionId: successorId }),
    };

    expect(
      (
        await updateDraftRoute(
          request(
            `/api/v1/staff/offers/${f.offerId}/revisions/${successorId}`,
            "PATCH",
            f.sales.session,
            {
              expectedVersion: 1,
              fields: {
                ...f.offerFields,
                normalPriceMinor: "150000",
                customerPriceMinor: "50000",
              },
            }
          ),
          successorCtx
        )
      ).status
    ).toBe(200);
    expect(
      (
        await submitOfferRoute(
          request(
            `/api/v1/staff/offers/${f.offerId}/revisions/${successorId}/submit`,
            "POST",
            f.sales.session,
            { expectedVersion: 2 }
          ),
          successorCtx
        )
      ).status
    ).toBe(200);
    expect(
      (
        await approveOfferRoute(
          request(
            `/api/v1/staff/ops/offers/${f.offerId}/revisions/${successorId}/approve`,
            "POST",
            f.ops.session,
            {
              expectedVersion: 3,
              evidenceInspected: true,
              priceVerified: true,
              scopeVerified: true,
              providerConsentVerified: true,
              fitmentAllVariantsAttested: true,
              fitmentScopePriceAttested: true,
            }
          ),
          successorCtx
        )
      ).status
    ).toBe(200);
    expect(
      (
        await publicationRoute(
          request(`/api/v1/staff/ops/offers/${f.offerId}/publication`, "POST", f.ops.session, {
            commandId: crypto.randomUUID(),
            action: "REPLACE",
            expectedVersion: 1,
            revisionId: successorId,
          }),
          { params: Promise.resolve({ offerId: f.offerId }) }
        )
      ).status
    ).toBe(200);

    // The live offer now sells at the new price, and the booked reservation does not notice.
    const republished = await db.offerPublication.findFirstOrThrow({
      where: { offerId: f.offerId },
    });
    expect(republished.pinnedRevisionId).toBe(successorId);

    const after = await db.reservationSnapshot.findUniqueOrThrow({
      where: { reservationId: booked.body.reservationId },
    });
    expect(after).toEqual(before);
    expect(after.customerPriceMinor).toBe(CUSTOMER_PRICE_MINOR);
    expect(after.normalPriceMinor).toBe(NORMAL_PRICE_MINOR);
    expect(after.commissionAmountMinor).toBe(9600n);
    // The reservation still points at the revision it was booked against, not the successor.
    const reservation = await db.reservation.findUniqueOrThrow({
      where: { id: booked.body.reservationId as string },
    });
    expect(reservation.offerRevisionId).toBe(f.revisionId);
  });

  it("refuses a vehicle outside the attested coverage", async () => {
    const f = await fixture();
    const { response, body } = await book(f, { customerVehicleId: f.uncoveredVehicleId });
    expect(response.status).toBe(422);
    expect(body.error).toBe("VEHICLE_NOT_COMPATIBLE");
    expect(await getPrisma().reservation.count({ where: { customerUserId: f.customer.id } })).toBe(
      0
    );
  });

  it("refuses someone else's vehicle as absent rather than forbidden", async () => {
    const f = await fixture();
    const { response, body } = await book(f, { customerVehicleId: f.otherVehicleId });
    expect(response.status).toBe(404);
    expect(body.error).toBe("VEHICLE_NOT_FOUND");
  });

  it("refuses an offer the provider only takes by phone", async () => {
    const f = await fixture({ bookingRule: "CONTACT_TO_BOOK" });
    const { response, body } = await book(f);
    expect(response.status).toBe(422);
    expect(body.error).toBe("BOOKING_NOT_SUPPORTED");
  });

  it("refuses an unpublished offer", async () => {
    const f = await fixture();
    await getPrisma().offerPublication.update({
      where: { offerId: f.offerId },
      data: { status: "UNPUBLISHED" },
    });
    const { response, body } = await book(f);
    expect(response.status).toBe(409);
    expect(body.error).toBe("OFFER_NOT_BOOKABLE");
  });

  it("refuses a branch that operations has paused", async () => {
    const f = await fixture();
    await getPrisma().providerBranch.update({
      where: { id: f.branchId },
      data: { status: "PAUSED" },
    });
    const { response, body } = await book(f);
    // A paused branch drops out of the published view entirely.
    expect(response.status).toBe(409);
    expect(body.error).toBe("OFFER_NOT_BOOKABLE");
  });

  it("refuses a time when the branch is closed", async () => {
    const f = await fixture();
    await getPrisma().providerBranch.update({
      where: { id: f.branchId },
      data: {
        operatingHours: Array.from({ length: 7 }, (_, dayOfWeek) => ({
          dayOfWeek,
          openTime: "09:00",
          closeTime: "17:00",
          isClosed: true,
        })),
      },
    });

    const { response, body } = await book(f);

    expect(response.status).toBe(422);
    expect(body.error).toBe("OUTSIDE_OPENING_HOURS");
    expect(await getPrisma().reservation.count({ where: { branchId: f.branchId } })).toBe(0);
  });

  it("refuses a time in the past or too close to now", async () => {
    const f = await fixture();
    const past = await book(f, { scheduledStartAt: new Date(Date.now() - 60_000).toISOString() });
    expect(past.response.status).toBe(422);
    expect(past.body.error).toBe("SCHEDULE_OUT_OF_RANGE");

    const tooSoon = await book(f, {
      scheduledStartAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    });
    expect(tooSoon.response.status).toBe(422);
    expect(tooSoon.body.error).toBe("SCHEDULE_OUT_OF_RANGE");
  });

  it("refuses a time past the end of the offer's validity", async () => {
    const f = await fixture();
    const { response, body } = await book(f, { scheduledStartAt: startAt(24 * 40) });
    expect(response.status).toBe(422);
    expect(body.error).toBe("SCHEDULE_OUT_OF_RANGE");
  });

  it("refuses a second live reservation for the same offer and car", async () => {
    const f = await fixture();
    const first = await book(f);
    expect(first.response.status).toBe(201);
    const duplicate = await book(f, { scheduledStartAt: startAt(48) });
    expect(duplicate.response.status).toBe(409);
    expect(duplicate.body.error).toBe("DUPLICATE_RESERVATION");

    // Cancelling frees the customer to book the same service again.
    const cancel = await cancelReservationRoute(
      request(
        `/api/v1/reservations/${first.body.reservationId}/cancel`,
        "POST",
        f.customer.session,
        { commandId: crypto.randomUUID(), expectedVersion: 1 }
      ),
      reservationCtx(first.body.reservationId)
    );
    expect(cancel.status).toBe(200);
    const again = await book(f, { scheduledStartAt: startAt(48) });
    expect(again.response.status).toBe(201);
  });

  it("refuses to book one car at two workshops at the same time", async () => {
    const f = await fixture();
    const elsewhere = await fixture();
    const db = getPrisma();
    expect((await book(f)).response.status).toBe(201);

    // The second workshop serves a different model, so the car is made to match it. What is
    // under test is the car's own calendar, which the fitment rule would otherwise hide.
    const fits = await db.customerVehicle.findUniqueOrThrow({
      where: { id: elsewhere.vehicleId },
    });
    await db.customerVehicle.update({
      where: { id: f.vehicleId },
      data: { makeId: fits.makeId, modelId: fits.modelId, modelYear: fits.modelYear },
    });
    const there = {
      offerId: elsewhere.offerId,
      customerVehicleId: f.vehicleId,
      session: f.customer.session,
    };

    const clash = await book(elsewhere, there);
    expect(clash.response.status).toBe(409);
    expect(clash.body.error).toBe("VEHICLE_ALREADY_BOOKED");

    // The next day the car is free.
    const later = await book(elsewhere, { ...there, scheduledStartAt: startAt(48) });
    expect(later.response.status).toBe(201);
  });

  it("caps how many visits one customer can have ahead of them", async () => {
    const f = await fixture({ capacity: 20 });
    const db = getPrisma();
    const mine = await db.customerVehicle.findUniqueOrThrow({ where: { id: f.vehicleId } });
    const cars = [f.vehicleId];
    while (cars.length < MAX_UPCOMING_BOOKINGS + 2) {
      const car = await db.customerVehicle.create({
        data: {
          ownerUserId: mine.ownerUserId,
          customerProfileId: mine.customerProfileId,
          makeId: mine.makeId,
          modelId: mine.modelId,
          modelYear: mine.modelYear,
        },
      });
      cars.push(car.id);
    }

    const made: string[] = [];
    for (const customerVehicleId of cars.slice(0, MAX_UPCOMING_BOOKINGS - 1)) {
      const { response, body } = await book(f, { customerVehicleId });
      expect(response.status).toBe(201);
      made.push(body.reservationId);
    }

    // One place left and two requests at once: the limit must hold between them.
    const [nextCar, otherCar, lastCar] = cars.slice(MAX_UPCOMING_BOOKINGS - 1);
    const pair = await Promise.all([
      book(f, { customerVehicleId: nextCar }),
      book(f, { customerVehicleId: otherCar }),
    ]);
    expect(pair.map(({ response }) => response.status).sort()).toEqual([201, 409]);
    expect(pair.find(({ response }) => response.status === 409)?.body.error).toBe(
      "TOO_MANY_UPCOMING_BOOKINGS"
    );

    // Someone else is not affected, and a visit whose time has passed stops counting.
    const other = await book(f, {
      customerVehicleId: f.otherVehicleId,
      session: f.otherCustomer.session,
    });
    expect(other.response.status).toBe(201);
    await db.reservation.update({
      where: { id: made[0] },
      data: {
        scheduledStartAt: new Date(Date.now() - 3 * 60 * 60_000),
        scheduledEndAt: new Date(Date.now() - 60 * 60_000),
      },
    });
    expect((await book(f, { customerVehicleId: lastCar })).response.status).toBe(201);
  });

  it("rotates the pass and retires the previous token", async () => {
    const f = await fixture();
    const db = getPrisma();
    const booked = await book(f);
    const reservationId = booked.body.reservationId as string;
    const firstToken = parsePassPayload(booked.body.pass.payload)!;

    const reissue = await issuePassRoute(
      request(`/api/v1/reservations/${reservationId}/pass`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
      }),
      reservationCtx(reservationId)
    );
    expect(reissue.status).toBe(201);
    const reissued = await reissue.json();
    const secondToken = parsePassPayload(reissued.pass.payload)!;
    expect(secondToken).not.toBe(firstToken);

    const passes = await db.discountCheckInPass.findMany({
      where: { reservationId },
      orderBy: { issuedAt: "asc" },
    });
    expect(passes).toHaveLength(2);
    const retired = passes.find((p) => p.tokenHash === hashPassToken(firstToken))!;
    const active = passes.find((p) => p.tokenHash === hashPassToken(secondToken))!;
    expect(retired.status).toBe("REVOKED");
    expect(retired.supersededAt).not.toBeNull();
    expect(active.status).toBe("ACTIVE");
    // At most one live token, so a provider terminal can never match two.
    expect(passes.filter((p) => p.status === "ACTIVE")).toHaveLength(1);
  });

  it("never returns a token from a read", async () => {
    const f = await fixture();
    const booked = await book(f);
    const reservationId = booked.body.reservationId as string;

    const read = await readPassRoute(
      request(`/api/v1/reservations/${reservationId}/pass`, "GET", f.customer.session),
      reservationCtx(reservationId)
    );
    expect(read.status).toBe(200);
    const payload = await read.json();
    expect(payload.data.status).toBe("ACTIVE");
    expect(JSON.stringify(payload)).not.toContain("wcpass:");
    expect(payload.data.tokenHash).toBeUndefined();
    expect(payload.data.fallbackCodeHash).toBeUndefined();
  });

  it("stops issuing a pass once the reservation is cancelled", async () => {
    const f = await fixture();
    const booked = await book(f);
    const reservationId = booked.body.reservationId as string;
    await cancelReservationRoute(
      request(`/api/v1/reservations/${reservationId}/cancel`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
        expectedVersion: 1,
      }),
      reservationCtx(reservationId)
    );

    const reissue = await issuePassRoute(
      request(`/api/v1/reservations/${reservationId}/pass`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
      }),
      reservationCtx(reservationId)
    );
    expect(reissue.status).toBe(409);
    expect((await reissue.json()).error).toBe("PASS_NOT_AVAILABLE");

    // The pass issued before the cancellation is no longer live either.
    expect(
      await getPrisma().discountCheckInPass.count({ where: { reservationId, status: "ACTIVE" } })
    ).toBe(0);
  });

  it("rejects a stale cancellation and a second cancellation", async () => {
    const f = await fixture();
    const booked = await book(f);
    const reservationId = booked.body.reservationId as string;

    const stale = await cancelReservationRoute(
      request(`/api/v1/reservations/${reservationId}/cancel`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
        expectedVersion: 99,
      }),
      reservationCtx(reservationId)
    );
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toBe("CONCURRENT_MODIFICATION");

    const cancel = await cancelReservationRoute(
      request(`/api/v1/reservations/${reservationId}/cancel`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
        expectedVersion: 1,
      }),
      reservationCtx(reservationId)
    );
    expect(cancel.status).toBe(200);

    const twice = await cancelReservationRoute(
      request(`/api/v1/reservations/${reservationId}/cancel`, "POST", f.customer.session, {
        commandId: crypto.randomUUID(),
        expectedVersion: 2,
      }),
      reservationCtx(reservationId)
    );
    expect(twice.status).toBe(409);
    expect((await twice.json()).error).toBe("TRANSITION_NOT_ALLOWED");
  });

  it("shows a customer only their own reservations", async () => {
    const f = await fixture();
    const booked = await book(f);
    const reservationId = booked.body.reservationId as string;

    const mine = await listReservationsRoute(
      request("/api/v1/reservations", "GET", f.customer.session)
    );
    expect(mine.status).toBe(200);
    const list = await mine.json();
    expect(list.data.map((r: { id: string }) => r.id)).toContain(reservationId);
    // Money crosses the wire as a decimal string, never a JSON number.
    expect(list.data[0].snapshot.customerPriceMinor).toBe(CUSTOMER_PRICE_MINOR.toString());

    const theirs = await listReservationsRoute(
      request("/api/v1/reservations", "GET", f.otherCustomer.session)
    );
    expect((await theirs.json()).data).toHaveLength(0);

    const foreignRead = await readReservationRoute(
      request(`/api/v1/reservations/${reservationId}`, "GET", f.otherCustomer.session),
      reservationCtx(reservationId)
    );
    expect(foreignRead.status).toBe(404);
  });

  it("refuses an unauthenticated booking and a cross-origin one", async () => {
    const f = await fixture();
    const anonymous = await createReservationRoute(
      request("/api/v1/reservations", "POST", undefined, {
        commandId: crypto.randomUUID(),
        offerId: f.offerId,
        customerVehicleId: f.vehicleId,
        scheduledStartAt: startAt(),
      })
    );
    expect(anonymous.status).toBe(401);

    const crossOrigin = await createReservationRoute(
      request(
        "/api/v1/reservations",
        "POST",
        f.customer.session,
        {
          commandId: crypto.randomUUID(),
          offerId: f.offerId,
          customerVehicleId: f.vehicleId,
          scheduledStartAt: startAt(),
        },
        "https://evil.example.com"
      )
    );
    expect(crossOrigin.status).toBe(403);
    expect((await crossOrigin.json()).error).toBe("ORIGIN_DENIED");
    expect(await getPrisma().reservation.count({ where: { customerUserId: f.customer.id } })).toBe(
      0
    );
  });
});
