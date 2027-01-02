/**
 * The world both reservation suites need: real staff and customer sessions, an active
 * provider with an attested branch, a published fixed-scope offer, and a garage of
 * compatible and incompatible cars. Extracted from reservation.test.ts when the check-in
 * suite needed the same setup; duplicating four hundred lines of it was the alternative.
 */
import { expect } from "vitest";
import crypto from "node:crypto";
import pg from "pg";
import { NextRequest } from "next/server";
import { getPrisma, disconnectDb } from "@/lib/db";
import { resetAuth } from "@/lib/auth";
import { resetServerEnvCache } from "@/lib/env";
import { POST as createOfferRoute } from "@/app/api/v1/staff/offers/route";
import { POST as provisionProviderStaffRoute } from "@/app/api/v1/staff/providers/[id]/staff/route";
import { PUT as setFitmentRoute } from "@/app/api/v1/staff/offers/[offerId]/revisions/[revisionId]/fitment/route";
import { POST as submitOfferRoute } from "@/app/api/v1/staff/offers/[offerId]/revisions/[revisionId]/submit/route";
import { POST as approveOfferRoute } from "@/app/api/v1/staff/ops/offers/[offerId]/revisions/[revisionId]/approve/route";
import { POST as createPolicyRoute } from "@/app/api/v1/staff/branches/[branchId]/fitment-policies/route";
import { POST as submitPolicyRoute } from "@/app/api/v1/staff/branches/[branchId]/fitment-policies/[policyId]/submit/route";
import { POST as approvePolicyRoute } from "@/app/api/v1/staff/branches/[branchId]/fitment-policies/[policyId]/approve/route";
import { POST as publicationRoute } from "@/app/api/v1/staff/ops/offers/[offerId]/publication/route";
import { POST as createReservationRoute } from "@/app/api/v1/reservations/route";
import { POST as issuePassRoute } from "@/app/api/v1/reservations/[reservationId]/pass/route";
import { POST as checkInRoute } from "@/app/api/v1/provider/check-in/route";
import { POST as revealCodeRoute } from "@/app/api/v1/reservations/[reservationId]/completion-code/route";

export const databaseUrl =
  process.env.DATABASE_URL ||
  "postgresql://test_user:test_password@localhost:5432/waffarhacars_test";
const secret = "reservation-test-secret-at-least-32-characters-long";
const originalEnv = { ...process.env };

function cookie(token: string) {
  const signature = crypto.createHmac("sha256", secret).update(token).digest("base64");
  return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

export function request(
  path: string,
  method: string,
  session?: string,
  payload?: unknown,
  origin?: string
) {
  const headers = new Headers({ "content-type": "application/json" });
  if (session) headers.set("cookie", session);
  if (method !== "GET") headers.set("origin", origin ?? "http://localhost:3000");
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

export async function identity(
  role: "SALES_AGENT" | "OPS_SUPERVISOR" | "FINANCE_OFFICER" | "CUSTOMER"
) {
  const db = getPrisma();
  const user = await db.user.create({
    data: {
      name: `Synthetic reservation ${role}`,
      email: `reservation-${crypto.randomUUID()}@test.eg`,
      ...(role === "CUSTOMER"
        ? {
            phoneNumber: `+2010${crypto.randomInt(10_000_000, 100_000_000)}`,
            phoneNumberVerified: true,
          }
        : { twoFactorEnabled: true }),
    },
  });
  if (role === "CUSTOMER") {
    await db.customerProfile.create({ data: { userId: user.id } });
  } else {
    const membership = await db.internalStaffMembership.create({
      data: {
        userId: user.id,
        employeeNumber: `R${crypto.randomUUID().slice(0, 12)}`,
        department:
          role === "SALES_AGENT" ? "SALES" : role === "FINANCE_OFFICER" ? "FINANCE" : "OPERATIONS",
        isActive: true,
        mustChangePassword: false,
      },
    });
    await db.internalRoleAssignment.create({
      data: { staffMembershipId: membership.id, role, isActive: true },
    });
    await db.twoFactor.create({
      data: { userId: user.id, secret: "JBSWY3DPEHPK3PXP", backupCodes: "[]", verified: true },
    });
  }
  const token = `reservation-${crypto.randomUUID()}`;
  await db.session.create({
    data: {
      userId: user.id,
      token,
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      lastActivityAt: new Date(),
      mfaVerifiedAt: role === "CUSTOMER" ? null : new Date(),
    },
  });
  return { id: user.id, session: cookie(token) };
}

export type Identity = Awaited<ReturnType<typeof identity>>;
export type Fixture = {
  sales: Identity;
  ops: Identity;
  customer: Identity;
  otherCustomer: Identity;
  thirdCustomer: Identity;
  providerId: string;
  branchId: string;
  categoryId: string;
  offerId: string;
  revisionId: string;
  makeId: string;
  modelId: string;
  vehicleId: string;
  otherVehicleId: string;
  thirdVehicleId: string;
  uncoveredVehicleId: string;
  durationMinutes: number;
  offerFields: Record<string, unknown>;
};

export const DURATION_MINUTES = 90;
export const NORMAL_PRICE_MINOR = 120000n;
export const CUSTOMER_PRICE_MINOR = 96000n;
export const COMMISSION_RATE_BPS = 1000;

/** Builds an active provider, a published fixed-scope offer and a compatible garage. */
export async function fixture(options: { bookingRule?: string; capacity?: number } = {}) {
  const db = getPrisma();
  const sales = await identity("SALES_AGENT");
  const ops = await identity("OPS_SUPERVISOR");
  const customer = await identity("CUSTOMER");
  const otherCustomer = await identity("CUSTOMER");
  const thirdCustomer = await identity("CUSTOMER");
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();

  const provider = await db.providerOrganization.create({
    data: {
      nameEn: "Synthetic reservation provider",
      nameAr: "مزود حجز اختباري",
      legalName: "Synthetic reservation legal name",
      taxRegistrationNumber: `${crypto.randomInt(100000000, 999999999)}`,
      commercialRegistrationNumber: `RES-${suffix}`,
      primaryCluster: "NASR_CITY_HELIOPOLIS",
      status: "ACTIVE",
      version: 1,
      contactPersonName: "Synthetic Contact",
      contactEmail: `reservation-${suffix}@test.eg`,
      contactPhone: "+201011112222",
      createdByUserId: sales.id,
      activatedByUserId: ops.id,
      activatedAt: new Date(),
    },
  });
  const branch = await db.providerBranch.create({
    data: {
      providerOrganizationId: provider.id,
      branchCode: `RES-${suffix}`,
      nameEn: "Synthetic reservation branch",
      nameAr: "فرع حجز اختباري",
      cluster: "NASR_CITY_HELIOPOLIS",
      streetAddressEn: "Synthetic reservation street",
      streetAddressAr: "شارع حجز اختباري",
      latitude: "30.061200",
      longitude: "31.341100",
      contactPhone: "+201033334444",
      // Always open, because these suites book relative to now, whatever time that is.
      operatingHours: Array.from({ length: 7 }, (_, dayOfWeek) => ({
        dayOfWeek,
        openTime: "00:00",
        closeTime: "23:59",
        isClosed: false,
      })),
      status: "ACTIVE",
      version: 2,
      concurrentCapacity: options.capacity ?? 5,
      legalIdentityChecked: true,
      physicalLocationChecked: true,
      contactAndHoursChecked: true,
      evidenceDocumentRef: `RES-BR-${suffix}`,
      vettedByUserId: ops.id,
      vettedAt: new Date(),
    },
  });
  const category = await db.serviceCategory.findUniqueOrThrow({
    where: { code: "EXPRESS_MAINTENANCE" },
  });
  const service = await db.serviceDefinition.create({
    data: {
      code: `RES_SERVICE_${suffix}`,
      categoryId: category.id,
      nameEn: "Synthetic fixed-scope service",
      nameAr: "خدمة ثابتة اختبارية",
      scopeEn: "Same fixed scope for every tested variant",
      scopeAr: "نفس النطاق لكل الفئات المختبرة",
      pricingMode: "FIXED_SCOPE",
      createdByUserId: ops.id,
      updatedByUserId: ops.id,
    },
  });
  const make = await db.vehicleMake.create({
    data: {
      code: `RES_${suffix}`,
      nameEn: "Synthetic make",
      nameAr: "ماركة اختبارية",
      evidenceRef: "CI:RESERVATION:MAKE",
    },
  });
  const model = await db.vehicleModel.create({
    data: {
      makeId: make.id,
      code: "MODEL_A",
      nameEn: "Synthetic model A",
      nameAr: "طراز أ اختباري",
      evidenceRef: "CI:RESERVATION:MODEL_A",
    },
  });
  const profile = await db.customerProfile.findUniqueOrThrow({ where: { userId: customer.id } });
  const otherProfile = await db.customerProfile.findUniqueOrThrow({
    where: { userId: otherCustomer.id },
  });
  const thirdProfile = await db.customerProfile.findUniqueOrThrow({
    where: { userId: thirdCustomer.id },
  });
  const vehicle = await db.customerVehicle.create({
    data: {
      ownerUserId: customer.id,
      customerProfileId: profile.id,
      makeId: make.id,
      modelId: model.id,
      modelYear: 2022,
    },
  });
  const otherVehicle = await db.customerVehicle.create({
    data: {
      ownerUserId: otherCustomer.id,
      customerProfileId: otherProfile.id,
      makeId: make.id,
      modelId: model.id,
      modelYear: 2022,
    },
  });
  const thirdVehicle = await db.customerVehicle.create({
    data: {
      ownerUserId: thirdCustomer.id,
      customerProfileId: thirdProfile.id,
      makeId: make.id,
      modelId: model.id,
      modelYear: 2022,
    },
  });
  // Same model, a year outside the attested coverage below.
  const uncoveredVehicle = await db.customerVehicle.create({
    data: {
      ownerUserId: customer.id,
      customerProfileId: profile.id,
      makeId: make.id,
      modelId: model.id,
      modelYear: 2008,
    },
  });

  const now = Date.now();
  const offerFields = {
    titleEn: "Synthetic reservation offer",
    titleAr: "عرض حجز اختباري",
    includedLaborEn: "One bounded service",
    includedLaborAr: "خدمة واحدة محددة",
    includedPartsEn: "Same parts for all attested variants",
    includedPartsAr: "نفس الأجزاء لكل الفئات المثبتة",
    excludedLaborEn: "Diagnostics",
    excludedLaborAr: "فحص",
    excludedPartsEn: "Other parts",
    excludedPartsAr: "أجزاء أخرى",
    bookingRule: options.bookingRule ?? "APPOINTMENT_REQUIRED",
    durationMinutes: DURATION_MINUTES,
    validFrom: new Date(now - 60 * 60_000).toISOString(),
    validUntil: new Date(now + 30 * 24 * 60 * 60_000).toISOString(),
    normalPriceMinor: NORMAL_PRICE_MINOR.toString(),
    customerPriceMinor: CUSTOMER_PRICE_MINOR.toString(),
    evidencePacketId: "RES-PRICE-001",
    evidenceType: "PROVIDER_PRICE_LIST",
    evidenceDate: new Date(now - 24 * 60 * 60_000).toISOString(),
    priceBasisNotes: "Synthetic price evidence",
    commercialTermsPacketId: "RES-TERMS-001",
    commercialTermsAgreedAt: new Date(now - 24 * 60 * 60_000).toISOString(),
    commissionBasis: "DISCOUNTED_CUSTOMER_PRICE",
    commissionRateBps: COMMISSION_RATE_BPS,
  };
  const createOffer = await createOfferRoute(
    request("/api/v1/staff/offers", "POST", sales.session, {
      creationRequestId: crypto.randomUUID(),
      revisionRequestId: crypto.randomUUID(),
      providerOrganizationId: provider.id,
      branchId: branch.id,
      serviceDefinitionId: service.id,
      fields: offerFields,
    })
  );
  expect(createOffer.status).toBe(201);
  const created = await createOffer.json();
  const f: Fixture = {
    sales,
    ops,
    customer,
    otherCustomer,
    thirdCustomer,
    providerId: provider.id,
    branchId: branch.id,
    categoryId: category.id,
    offerId: created.offer.id,
    revisionId: created.revision.id,
    makeId: make.id,
    modelId: model.id,
    vehicleId: vehicle.id,
    otherVehicleId: otherVehicle.id,
    thirdVehicleId: thirdVehicle.id,
    uncoveredVehicleId: uncoveredVehicle.id,
    durationMinutes: DURATION_MINUTES,
    offerFields,
  };

  const coverage = [{ makeId: make.id, modelId: model.id, yearFrom: 2020, yearTo: 2024 }];
  const offerCtx = { params: Promise.resolve({ offerId: f.offerId, revisionId: f.revisionId }) };

  const policy = await createPolicyRoute(
    request(`/api/v1/staff/branches/${f.branchId}/fitment-policies`, "POST", sales.session, {
      commandId: crypto.randomUUID(),
      categoryId: category.id,
      evidenceRef: "CI:PROVIDER:BRANCH_CAPABILITY:001",
      coverage,
    }),
    { params: Promise.resolve({ branchId: f.branchId }) }
  );
  expect(policy.status).toBe(201);
  const policyId = (await policy.json()).command.policyId as string;
  const policyCtx = { params: Promise.resolve({ branchId: f.branchId, policyId }) };
  expect(
    (
      await submitPolicyRoute(
        request(
          `/api/v1/staff/branches/${f.branchId}/fitment-policies/${policyId}/submit`,
          "POST",
          sales.session,
          { commandId: crypto.randomUUID(), expectedVersion: 1 }
        ),
        policyCtx
      )
    ).status
  ).toBe(200);
  expect(
    (
      await approvePolicyRoute(
        request(
          `/api/v1/staff/branches/${f.branchId}/fitment-policies/${policyId}/approve`,
          "POST",
          ops.session,
          { commandId: crypto.randomUUID(), expectedVersion: 2, attested: true }
        ),
        policyCtx
      )
    ).status
  ).toBe(200);

  expect(
    (
      await setFitmentRoute(
        request(
          `/api/v1/staff/offers/${f.offerId}/revisions/${f.revisionId}/fitment`,
          "PUT",
          sales.session,
          {
            commandId: crypto.randomUUID(),
            expectedVersion: 1,
            mode: "BASE_VEHICLE_ALL_VARIANTS_VERIFIED",
            evidenceRef: "CI:PROVIDER:ALL_VARIANTS:001",
            coverage,
          }
        ),
        offerCtx
      )
    ).status
  ).toBe(200);
  expect(
    (
      await submitOfferRoute(
        request(
          `/api/v1/staff/offers/${f.offerId}/revisions/${f.revisionId}/submit`,
          "POST",
          sales.session,
          { expectedVersion: 2 }
        ),
        offerCtx
      )
    ).status
  ).toBe(200);
  expect(
    (
      await approveOfferRoute(
        request(
          `/api/v1/staff/ops/offers/${f.offerId}/revisions/${f.revisionId}/approve`,
          "POST",
          ops.session,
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
        offerCtx
      )
    ).status
  ).toBe(200);
  expect(
    (
      await publicationRoute(
        request(`/api/v1/staff/ops/offers/${f.offerId}/publication`, "POST", ops.session, {
          commandId: crypto.randomUUID(),
          action: "PUBLISH",
          expectedVersion: 0,
          revisionId: f.revisionId,
        }),
        { params: Promise.resolve({ offerId: f.offerId }) }
      )
    ).status
  ).toBe(200);

  return f;
}

/** A start time comfortably inside the booking window and the offer's validity. */
export function startAt(hoursFromNow = 24) {
  return new Date(Date.now() + hoursFromNow * 60 * 60_000).toISOString();
}

export async function book(
  f: Fixture,
  overrides: Partial<{
    commandId: string;
    offerId: string;
    customerVehicleId: string;
    scheduledStartAt: string;
    session: string;
  }> = {}
) {
  const { session, ...payload } = overrides;
  const response = await createReservationRoute(
    request("/api/v1/reservations", "POST", session ?? f.customer.session, {
      commandId: crypto.randomUUID(),
      offerId: f.offerId,
      customerVehicleId: f.vehicleId,
      scheduledStartAt: startAt(),
      ...payload,
    })
  );
  return { response, body: await response.json() };
}

export function reservationCtx(reservationId: string) {
  return { params: Promise.resolve({ reservationId }) };
}

/**
 * Proves PostgreSQL is reachable and puts the process into the showcase profile the
 * integration suites expect. Called from each suite's beforeAll, before any fixture runs,
 * because the fixtures read the cached server env.
 */
export async function setupIntegrationWorld(): Promise<void> {
  const probe = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 3000 });
  try {
    await probe.connect();
    await probe.query("SELECT 1");
  } finally {
    await probe.end().catch(() => {});
  }
  process.env.APP_RUNTIME_PROFILE = "showcase";
  process.env.APP_DATA_BACKEND = "postgres";
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATABASE_DIRECT_URL = databaseUrl;
  process.env.BETTER_AUTH_SECRET = secret;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.OFFER_PUBLICATION_ENABLED = "true";
  process.env.OFFER_PUBLICATION_PILOT_CLUSTER = "NASR_CITY_HELIOPOLIS";
  process.env.OFFER_EVIDENCE_PACKET_REPOSITORY_READY = "true";
  resetServerEnvCache();
  resetAuth();
}

export async function teardownIntegrationWorld(): Promise<void> {
  await disconnectDb();
  process.env = originalEnv;
  resetServerEnvCache();
  resetAuth();
}

/**
 * Enrols a workshop employee through the real ops route, then puts them in the state they
 * would be in after their first OTP sign-in.
 *
 * Provisioning deliberately creates the identity unverified, because nobody has proved they
 * hold the number yet; `providerStaffActor` refuses an unverified phone. Flipping the flag
 * and minting a session here stands in for that first sign-in, which better-auth owns and
 * which is not what these suites are testing.
 */
export async function provisionStaff(
  f: Fixture,
  options: {
    branchIds?: string[];
    role?: "BRANCH_ATTENDANT" | "BRANCH_MANAGER";
    providerId?: string;
    opsSession?: string;
    signIn?: boolean;
  } = {}
) {
  const db = getPrisma();
  const phoneNumber = `+2011${crypto.randomInt(10_000_000, 100_000_000)}`;
  const providerId = options.providerId ?? f.providerId;
  const response = await provisionProviderStaffRoute(
    request(
      `/api/v1/staff/providers/${providerId}/staff`,
      "POST",
      options.opsSession ?? f.ops.session,
      {
        commandId: crypto.randomUUID(),
        phoneNumber,
        role: options.role ?? "BRANCH_ATTENDANT",
        branchIds: options.branchIds ?? [f.branchId],
      }
    ),
    { params: Promise.resolve({ id: providerId }) }
  );
  const body = await response.json();
  if (response.status !== 201) {
    // Returned, not thrown, because several tests provision deliberately-refused staff and
    // assert the status themselves. Callers that need a usable employee must assert 201;
    // `expectStaff` below does it for them.
    return { response, body, session: undefined, userId: undefined, membershipId: undefined };
  }

  if (options.signIn !== false) {
    await db.user.update({
      where: { id: body.userId },
      data: { phoneNumberVerified: true },
    });
    // Every phone sign-in upserts a customer profile, so an employee legitimately holds one;
    // the check-in suite asserts that this does not change their authorization.
    await db.customerProfile.upsert({
      where: { userId: body.userId },
      create: { userId: body.userId },
      update: {},
    });
  }

  const token = `provider-staff-${crypto.randomUUID()}`;
  await db.session.create({
    data: {
      userId: body.userId,
      token,
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      lastActivityAt: new Date(),
    },
  });

  return {
    response,
    body,
    session: cookie(token),
    userId: body.userId as string,
    membershipId: body.membershipId as string,
    phoneNumber,
  };
}

/** Reads the live pass plaintext by issuing one, as the customer app would. */
export async function issuePass(f: Fixture, reservationId: string) {
  const response = await issuePassRoute(
    request(`/api/v1/reservations/${reservationId}/pass`, "POST", f.customer.session, {
      commandId: crypto.randomUUID(),
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}

/**
 * Moves a pass's window so that it is open right now.
 *
 * A booking must be at least MINIMUM_BOOKING_LEAD_MINUTES ahead and a pass opens only
 * PASS_VALID_FROM_OFFSET_MINUTES before the appointment, so a freshly issued pass is never
 * valid at the moment it is issued. Rather than sleep, the suites move the window: check-in
 * reads validFrom and validUntil from the row, so this is the honest way to put the clock
 * inside the window without touching anything else the transaction decides.
 */
export async function openPassWindow(reservationId: string, offsetMinutes = 1): Promise<void> {
  await getPrisma().discountCheckInPass.updateMany({
    where: { reservationId, status: "ACTIVE" },
    data: { validFrom: new Date(Date.now() - offsetMinutes * 60_000) },
  });
}

/** Closes a pass's window, by either end, to test refusal outside it. */
export async function closePassWindow(
  reservationId: string,
  edge: "BEFORE" | "AFTER"
): Promise<void> {
  const now = Date.now();
  await getPrisma().discountCheckInPass.updateMany({
    where: { reservationId, status: "ACTIVE" },
    data:
      edge === "BEFORE"
        ? { validFrom: new Date(now + 60 * 60_000) }
        : { validFrom: new Date(now - 120 * 60_000), validUntil: new Date(now - 60 * 60_000) },
  });
}

/**
 * Provisions an employee who must succeed, and says so loudly when they do not.
 *
 * Without this a failed provision returns no session, every later request answers 401, and a
 * whole suite reports an authentication problem it does not have. The body is included in the
 * message because the route's own error code is the only clue to why.
 */
export async function expectStaff(
  ...args: Parameters<typeof provisionStaff>
): Promise<Awaited<ReturnType<typeof provisionStaff>> & { session: string; userId: string }> {
  const staff = await provisionStaff(...args);
  if (staff.response.status !== 201 || !staff.session || !staff.userId) {
    throw new Error(
      `Provisioning staff failed with ${staff.response.status}: ${JSON.stringify(staff.body)}`
    );
  }
  return staff as Awaited<ReturnType<typeof provisionStaff>> & {
    session: string;
    userId: string;
  };
}

export type CheckInBody = {
  commandId?: string;
  expectedVersion?: number;
  passPayload?: string;
  reservationId?: string;
  fallbackCode?: string;
};

/** Drives the real check-in route. Defaults make the common, valid call the short one. */
export async function checkIn(session: string | undefined, body: CheckInBody) {
  const response = await checkInRoute(
    request("/api/v1/provider/check-in", "POST", session, {
      commandId: crypto.randomUUID(),
      expectedVersion: 1,
      ...body,
    })
  );
  return { response, body: await response.json() };
}

/** A confirmed reservation with its pass window open and an employee who may scan it. */
export async function arrival(options: Parameters<typeof fixture>[0] = {}) {
  const f = await fixture(options);
  const staff = await expectStaff(f);
  const booked = await book(f);
  expect(booked.response.status).toBe(201);
  const reservationId = booked.body.reservationId as string;
  await openPassWindow(reservationId);
  return {
    f,
    staff,
    reservationId,
    payload: booked.body.pass.payload as string,
    fallbackCode: booked.body.pass.fallbackCode as string,
  };
}

/**
 * A car already checked in, which is where completion begins. The version is returned
 * because check-in advances it, and the completion command must supply the current one.
 */
export async function checkedIn(options: Parameters<typeof fixture>[0] = {}) {
  const visit = await arrival(options);
  const { response } = await checkIn(visit.staff.session, { passPayload: visit.payload });
  expect(response.status).toBe(200);
  return { ...visit, version: 2 };
}

/** Reveals a confirmation code as the customer would, returning the plaintext once. */
export async function revealCompletionCode(f: Fixture, reservationId: string) {
  const response = await revealCodeRoute(
    request(`/api/v1/reservations/${reservationId}/completion-code`, "POST", f.customer.session, {
      commandId: crypto.randomUUID(),
    }),
    { params: Promise.resolve({ reservationId }) }
  );
  return { response, body: await response.json() };
}
