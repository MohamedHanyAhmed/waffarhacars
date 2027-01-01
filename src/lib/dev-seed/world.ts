import "server-only";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { getPrisma } from "@/lib/db";
import { getServerEnv } from "@/lib/env";
import { POST as createOfferRoute } from "@/app/api/v1/staff/offers/route";
import { PUT as setFitmentRoute } from "@/app/api/v1/staff/offers/[offerId]/revisions/[revisionId]/fitment/route";
import { POST as submitOfferRoute } from "@/app/api/v1/staff/offers/[offerId]/revisions/[revisionId]/submit/route";
import { POST as approveOfferRoute } from "@/app/api/v1/staff/ops/offers/[offerId]/revisions/[revisionId]/approve/route";
import { POST as createPolicyRoute } from "@/app/api/v1/staff/branches/[branchId]/fitment-policies/route";
import { POST as submitPolicyRoute } from "@/app/api/v1/staff/branches/[branchId]/fitment-policies/[policyId]/submit/route";
import { POST as approvePolicyRoute } from "@/app/api/v1/staff/branches/[branchId]/fitment-policies/[policyId]/approve/route";
import { POST as publicationRoute } from "@/app/api/v1/staff/ops/offers/[offerId]/publication/route";

/**
 * A working local world: an active workshop with a vetted branch and a published offer that a
 * customer can actually find and book.
 *
 * Why this exists. Switching APP_DATA_BACKEND to `postgres` gives you an empty database, and
 * every feature built since the showcase -- discovery, booking, check-in, completion, disputes,
 * settlement, reviews -- then has nothing to act on and reads as broken. Building that world by
 * hand means knowing that an offer is only discoverable through two maker-checker chains and a
 * publication record, which is not obvious and not quick to rediscover.
 *
 * Why it drives the real routes rather than inserting rows. Those rules are the product: an
 * approved revision carries attestations, a branch capability is approved separately from the
 * offer, and publication is its own command with its own version. Rows inserted around all that
 * would give a world that looks populated and behaves wrongly, which is worse than an empty one.
 * Going through the routes means the world is valid by construction, and it stays valid when the
 * rules change, because it breaks loudly instead of drifting.
 *
 * `src/test/integration/dev-seed.test.ts` runs this against real PostgreSQL and asserts the
 * offer is served by the public discovery API, so a change that quietly stops the seed working
 * fails CI rather than greeting the next person who clones the repository.
 */

const SEED_TAG = "SEEDDEV";

function sign(token: string, secret: string) {
  const signature = crypto.createHmac("sha256", secret).update(token).digest("base64");
  return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

function call(path: string, method: string, session: string, payload?: unknown) {
  const headers = new Headers({ "content-type": "application/json" });
  headers.set("cookie", session);
  if (method !== "GET") headers.set("origin", "http://localhost:3000");
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
}

/** Fails with the route's own message, which says far more than "seeding failed". */
async function expectOk(label: string, response: Response, expected = 200) {
  if (response.status !== expected) {
    const body = await response.text();
    throw new Error(`[seed] ${label} returned ${response.status}, expected ${expected}: ${body}`);
  }
  return response;
}

/**
 * A staff member who exists only to author the seeded records.
 *
 * Maker-checker is enforced, so the world needs a sales agent to draft and an operations
 * supervisor to approve; those are real columns on the records, not decoration. These accounts
 * have no password and cannot be signed into -- use `npm run staff:provision` for an account you
 * can log in with. The session is minted directly because the seed calls the route handlers in
 * process, exactly as the integration suites do.
 */
async function seedStaff(role: "SALES_AGENT" | "OPS_SUPERVISOR", secret: string) {
  const db = getPrisma();
  const user = await db.user.create({
    data: {
      name: `Seed ${role}`,
      email: `seed-${role.toLowerCase()}-${crypto.randomUUID()}@waffarhacars.local`,
      twoFactorEnabled: true,
    },
  });
  const membership = await db.internalStaffMembership.create({
    data: {
      userId: user.id,
      employeeNumber: `${SEED_TAG}${crypto.randomUUID().slice(0, 10)}`,
      department: role === "SALES_AGENT" ? "SALES" : "OPERATIONS",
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
  const token = `seed-${crypto.randomUUID()}`;
  await db.session.create({
    data: {
      userId: user.id,
      token,
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      lastActivityAt: new Date(),
      mfaVerifiedAt: new Date(),
    },
  });
  return { id: user.id, session: sign(token, secret) };
}

export type SeededWorld = {
  providerId: string;
  branchId: string;
  offerId: string;
  revisionId: string;
  makeId: string;
  modelId: string;
  makeName: string;
  modelName: string;
  coveredYears: { from: number; to: number };
  customerPriceMinor: string;
  normalPriceMinor: string;
};

/** Whether a world has already been seeded, so a second run says so instead of duplicating it. */
export async function alreadySeeded(): Promise<boolean> {
  const existing = await getPrisma().providerOrganization.findFirst({
    where: { commercialRegistrationNumber: { startsWith: SEED_TAG } },
    select: { id: true },
  });
  return existing !== null;
}

export async function seedDevWorld(): Promise<SeededWorld> {
  // Refusing outright rather than trusting the caller. This mints staff sessions and publishes
  // an offer; on a real database that is not a seed, it is an incident.
  const env = getServerEnv();
  if (env.APP_RUNTIME_PROFILE === "production") {
    throw new Error("[seed] Refusing to seed: APP_RUNTIME_PROFILE is production.");
  }
  if (env.APP_DATA_BACKEND !== "postgres") {
    throw new Error(
      `[seed] APP_DATA_BACKEND is "${env.APP_DATA_BACKEND}". The seed writes to PostgreSQL; set it to "postgres" first.`
    );
  }

  // Checked here rather than left to the publication route, which would refuse the last step
  // with GATE_DISABLED after building everything else -- and which says nothing about the two
  // settings responsible. With the shipped .env.example both are off, so without this the first
  // thing a new contributor sees is a 422 and an empty discovery page.
  if (!env.OFFER_PUBLICATION_ENABLED || env.OFFER_PUBLICATION_PILOT_CLUSTER === null) {
    throw new Error(
      [
        "[seed] Publication is gated off, so a seeded offer would be invisible.",
        "",
        "  Set both in .env.local:",
        "    OFFER_PUBLICATION_ENABLED=true",
        "    OFFER_PUBLICATION_PILOT_CLUSTER=NASR_CITY_HELIOPOLIS",
        "",
        "  The seeded branch is in NASR_CITY_HELIOPOLIS; an offer outside the pilot cluster is",
        "  refused on purpose.",
      ].join("\n")
    );
  }

  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("[seed] BETTER_AUTH_SECRET is required to mint a staff session.");

  const db = getPrisma();
  const sales = await seedStaff("SALES_AGENT", secret);
  const ops = await seedStaff("OPS_SUPERVISOR", secret);
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
  const now = Date.now();

  const provider = await db.providerOrganization.create({
    data: {
      nameEn: "Orbit Auto Care",
      nameAr: "أوربت لرعاية السيارات",
      legalName: "Orbit Auto Care LLC",
      taxRegistrationNumber: `${crypto.randomInt(100000000, 999999999)}`,
      commercialRegistrationNumber: `${SEED_TAG}-${suffix}`,
      primaryCluster: "NASR_CITY_HELIOPOLIS",
      status: "ACTIVE",
      version: 1,
      contactPersonName: "Seed Contact",
      contactEmail: `seed-provider-${suffix}@waffarhacars.local`,
      contactPhone: "+201011112222",
      createdByUserId: sales.id,
      activatedByUserId: ops.id,
      activatedAt: new Date(),
    },
  });

  const branch = await db.providerBranch.create({
    data: {
      providerOrganizationId: provider.id,
      branchCode: `${SEED_TAG}-${suffix}`,
      nameEn: "Orbit Auto Care Heliopolis",
      nameAr: "أوربت لرعاية السيارات مصر الجديدة",
      cluster: "NASR_CITY_HELIOPOLIS",
      streetAddressEn: "12 Baghdad Street, Heliopolis",
      streetAddressAr: "١٢ شارع بغداد، مصر الجديدة",
      latitude: "30.061200",
      longitude: "31.341100",
      contactPhone: "+201033334444",
      // Open every day, so a seeded offer is bookable whenever somebody runs this.
      operatingHours: Array.from({ length: 7 }, (_, day) => ({
        dayOfWeek: day,
        openTime: "09:00",
        closeTime: "18:00",
        isClosed: false,
      })),
      status: "ACTIVE",
      version: 2,
      concurrentCapacity: 5,
      legalIdentityChecked: true,
      physicalLocationChecked: true,
      contactAndHoursChecked: true,
      evidenceDocumentRef: `${SEED_TAG}-BR-${suffix}`,
      vettedByUserId: ops.id,
      vettedAt: new Date(),
    },
  });

  // Shipped by the catalog migration, so a freshly migrated database already has it.
  const category = await db.serviceCategory.findUniqueOrThrow({
    where: { code: "EXPRESS_MAINTENANCE" },
  });

  const service = await db.serviceDefinition.create({
    data: {
      code: `SEED_OIL_CHANGE_${suffix}`,
      categoryId: category.id,
      nameEn: "Full synthetic oil change",
      nameAr: "تغيير زيت تخليقي بالكامل",
      scopeEn: "Drain, replace filter, refill with full synthetic oil, multi-point check",
      scopeAr: "تصريف الزيت وتغيير الفلتر وإعادة التعبئة بزيت تخليقي مع فحص شامل",
      pricingMode: "FIXED_SCOPE",
      createdByUserId: ops.id,
      updatedByUserId: ops.id,
    },
  });

  const make = await db.vehicleMake.create({
    data: {
      code: `SEED_TOYOTA_${suffix}`,
      nameEn: "Toyota",
      nameAr: "تويوتا",
      evidenceRef: "SEED:MAKE:TOYOTA",
    },
  });
  const model = await db.vehicleModel.create({
    data: {
      makeId: make.id,
      code: `SEED_COROLLA_${suffix}`,
      nameEn: "Corolla",
      nameAr: "كورولا",
      evidenceRef: "SEED:MODEL:COROLLA",
    },
  });

  const normalPriceMinor = "120000";
  const customerPriceMinor = "96000";

  const created = await (
    await expectOk(
      "create offer",
      await createOfferRoute(
        call("/api/v1/staff/offers", "POST", sales.session, {
          creationRequestId: crypto.randomUUID(),
          revisionRequestId: crypto.randomUUID(),
          providerOrganizationId: provider.id,
          branchId: branch.id,
          serviceDefinitionId: service.id,
          fields: {
            titleEn: "Full synthetic oil change",
            titleAr: "تغيير زيت تخليقي بالكامل",
            includedLaborEn: "Drain, filter replacement, refill, multi-point check",
            includedLaborAr: "تصريف وتغيير فلتر وإعادة تعبئة وفحص شامل",
            includedPartsEn: "Oil filter and up to 5 litres of full synthetic oil",
            includedPartsAr: "فلتر زيت وحتى ٥ لترات زيت تخليقي",
            excludedLaborEn: "Diagnostics and repairs",
            excludedLaborAr: "الفحص التشخيصي والإصلاحات",
            excludedPartsEn: "Any part not listed above",
            excludedPartsAr: "أي قطعة غير مذكورة أعلاه",
            bookingRule: "APPOINTMENT_REQUIRED",
            durationMinutes: 90,
            validFrom: new Date(now - 60 * 60_000).toISOString(),
            validUntil: new Date(now + 180 * 24 * 60 * 60_000).toISOString(),
            normalPriceMinor,
            customerPriceMinor,
            evidencePacketId: `${SEED_TAG}-PRICE-001`,
            evidenceType: "PROVIDER_PRICE_LIST",
            evidenceDate: new Date(now - 24 * 60 * 60_000).toISOString(),
            priceBasisNotes: "Seeded local price evidence",
            commercialTermsPacketId: `${SEED_TAG}-TERMS-001`,
            commercialTermsAgreedAt: new Date(now - 24 * 60 * 60_000).toISOString(),
            commissionBasis: "DISCOUNTED_CUSTOMER_PRICE",
            commissionRateBps: 1000,
          },
        })
      ),
      201
    )
  ).json();

  const offerId = created.offer.id as string;
  const revisionId = created.revision.id as string;
  const coverage = [{ makeId: make.id, modelId: model.id, yearFrom: 2018, yearTo: 2025 }];
  const offerCtx = { params: Promise.resolve({ offerId, revisionId }) };

  // The branch must be attested to service these cars before the offer may claim it can. Two
  // separate maker-checker chains, and the offer's approval checks this one has completed.
  const policyBody = await (
    await expectOk(
      "create fitment policy",
      await createPolicyRoute(
        call(`/api/v1/staff/branches/${branch.id}/fitment-policies`, "POST", sales.session, {
          commandId: crypto.randomUUID(),
          categoryId: category.id,
          evidenceRef: "SEED:BRANCH_CAPABILITY:001",
          coverage,
        }),
        { params: Promise.resolve({ branchId: branch.id }) }
      ),
      201
    )
  ).json();
  const policyId = policyBody.command.policyId as string;
  const policyCtx = { params: Promise.resolve({ branchId: branch.id, policyId }) };

  await expectOk(
    "submit fitment policy",
    await submitPolicyRoute(
      call(
        `/api/v1/staff/branches/${branch.id}/fitment-policies/${policyId}/submit`,
        "POST",
        sales.session,
        { commandId: crypto.randomUUID(), expectedVersion: 1 }
      ),
      policyCtx
    )
  );
  await expectOk(
    "approve fitment policy",
    await approvePolicyRoute(
      call(
        `/api/v1/staff/branches/${branch.id}/fitment-policies/${policyId}/approve`,
        "POST",
        ops.session,
        { commandId: crypto.randomUUID(), expectedVersion: 2, attested: true }
      ),
      policyCtx
    )
  );

  await expectOk(
    "set offer fitment",
    await setFitmentRoute(
      call(
        `/api/v1/staff/offers/${offerId}/revisions/${revisionId}/fitment`,
        "PUT",
        sales.session,
        {
          commandId: crypto.randomUUID(),
          expectedVersion: 1,
          mode: "BASE_VEHICLE_ALL_VARIANTS_VERIFIED",
          evidenceRef: "SEED:ALL_VARIANTS:001",
          coverage,
        }
      ),
      offerCtx
    )
  );
  await expectOk(
    "submit offer revision",
    await submitOfferRoute(
      call(
        `/api/v1/staff/offers/${offerId}/revisions/${revisionId}/submit`,
        "POST",
        sales.session,
        {
          expectedVersion: 2,
        }
      ),
      offerCtx
    )
  );
  await expectOk(
    "approve offer revision",
    await approveOfferRoute(
      call(
        `/api/v1/staff/ops/offers/${offerId}/revisions/${revisionId}/approve`,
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
  );

  // Approved is not the same as visible. Publication is its own command, and without it the
  // discovery API returns nothing and the offer looks like it was never created.
  await expectOk(
    "publish offer",
    await publicationRoute(
      call(`/api/v1/staff/ops/offers/${offerId}/publication`, "POST", ops.session, {
        commandId: crypto.randomUUID(),
        action: "PUBLISH",
        expectedVersion: 0,
        revisionId,
      }),
      { params: Promise.resolve({ offerId }) }
    )
  );

  return {
    providerId: provider.id,
    branchId: branch.id,
    offerId,
    revisionId,
    makeId: make.id,
    modelId: model.id,
    makeName: "Toyota",
    modelName: "Corolla",
    coveredYears: { from: 2018, to: 2025 },
    customerPriceMinor,
    normalPriceMinor,
  };
}
