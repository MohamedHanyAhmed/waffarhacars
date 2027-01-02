import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { deriveOfferPricing } from "@/domain/offerPricing";
import { getServerEnv } from "@/lib/env";
import { OperatingHoursSchema } from "@/lib/provider/validation";
import { branchReviewSummary } from "@/lib/review/aggregate";

export const PUBLIC_CATEGORY_CODES = [
  "EXPRESS_MAINTENANCE",
  "GENERAL_REPAIRS",
  "CAR_WASH",
  "ACCESSORIES",
] as const;
export const PUBLIC_CAIRO_CLUSTERS = [
  "NASR_CITY_HELIOPOLIS",
  "NEW_CAIRO",
  "MAADI",
  "OCTOBER_ZAYED",
] as const;

type PublicOfferRow = {
  offerId: string;
  revisionId: string;
  providerId: string;
  providerNameEn: string;
  providerNameAr: string;
  branchId: string;
  branchNameEn: string;
  branchNameAr: string;
  branchCluster: string;
  streetAddressEn: string;
  streetAddressAr: string;
  landmarkEn: string | null;
  landmarkAr: string | null;
  latitude: Prisma.Decimal;
  longitude: Prisma.Decimal;
  operatingHours: unknown;
  categoryCode: string;
  categoryNameEn: string;
  categoryNameAr: string;
  serviceCode: string;
  serviceNameEn: string;
  serviceNameAr: string;
  serviceScopeEn: string;
  serviceScopeAr: string;
  titleEn: string;
  titleAr: string;
  includedLaborEn: string;
  includedLaborAr: string;
  includedPartsEn: string;
  includedPartsAr: string;
  excludedLaborEn: string;
  excludedLaborAr: string;
  excludedPartsEn: string;
  excludedPartsAr: string;
  bookingRule: string;
  durationMinutes: number;
  validFrom: Date;
  validUntil: Date;
  normalPriceMinor: bigint;
  customerPriceMinor: bigint;
};

export function discoveryEnabled() {
  const env = getServerEnv();
  return (
    env.APP_DATA_BACKEND === "postgres" &&
    env.OFFER_PUBLICATION_ENABLED &&
    env.OFFER_EVIDENCE_PACKET_REPOSITORY_READY &&
    env.OFFER_PUBLICATION_PILOT_CLUSTER !== null
  );
}

function mapPublicOffer(row: PublicOfferRow) {
  const pricing = deriveOfferPricing(row.normalPriceMinor, row.customerPriceMinor);
  const hours = OperatingHoursSchema.safeParse(row.operatingHours);
  return {
    offerId: row.offerId,
    revisionId: row.revisionId,
    provider: { id: row.providerId, nameEn: row.providerNameEn, nameAr: row.providerNameAr },
    branch: {
      id: row.branchId,
      nameEn: row.branchNameEn,
      nameAr: row.branchNameAr,
      cluster: row.branchCluster,
      streetAddressEn: row.streetAddressEn,
      streetAddressAr: row.streetAddressAr,
      landmarkEn: row.landmarkEn,
      landmarkAr: row.landmarkAr,
      latitude: String(row.latitude),
      longitude: String(row.longitude),
      operatingHours: hours.success
        ? hours.data.map(({ dayOfWeek, openTime, closeTime, isClosed }) => ({
            dayOfWeek,
            openTime,
            closeTime,
            isClosed,
          }))
        : [],
    },
    category: {
      code: row.categoryCode,
      nameEn: row.categoryNameEn,
      nameAr: row.categoryNameAr,
    },
    service: {
      code: row.serviceCode,
      nameEn: row.serviceNameEn,
      nameAr: row.serviceNameAr,
      scopeEn: row.serviceScopeEn,
      scopeAr: row.serviceScopeAr,
    },
    titleEn: row.titleEn,
    titleAr: row.titleAr,
    includedLaborEn: row.includedLaborEn,
    includedLaborAr: row.includedLaborAr,
    includedPartsEn: row.includedPartsEn,
    includedPartsAr: row.includedPartsAr,
    excludedLaborEn: row.excludedLaborEn,
    excludedLaborAr: row.excludedLaborAr,
    excludedPartsEn: row.excludedPartsEn,
    excludedPartsAr: row.excludedPartsAr,
    bookingRule: row.bookingRule,
    durationMinutes: row.durationMinutes,
    validFrom: row.validFrom.toISOString(),
    validUntil: row.validUntil.toISOString(),
    normalPriceMinor: row.normalPriceMinor.toString(),
    customerPriceMinor: row.customerPriceMinor.toString(),
    savingsMinor: pricing.savingsMinor.toString(),
    discountRateBps: pricing.discountRateBps.toString(),
  };
}

export function eligibleRowsQuery(args: {
  offerId?: string;
  category?: string;
  cluster?: string;
  cursor?: { validUntil: Date; offerId: string };
  limit?: number;
  asOf?: Date;
}) {
  const pilot = getServerEnv().OFFER_PUBLICATION_PILOT_CLUSTER;
  if (!pilot) throw new Error("Publication pilot cluster is unset.");
  const databaseNow = args.asOf
    ? Prisma.sql`${args.asOf}::timestamp`
    : Prisma.sql`(statement_timestamp() AT TIME ZONE 'UTC')`;
  return Prisma.sql`
    SELECT o.id AS "offerId", r.id AS "revisionId", po.id AS "providerId",
      po."nameEn" AS "providerNameEn", po."nameAr" AS "providerNameAr",
      b.id AS "branchId", b."nameEn" AS "branchNameEn", b."nameAr" AS "branchNameAr",
      b.cluster AS "branchCluster", b."streetAddressEn", b."streetAddressAr",
      b."landmarkEn", b."landmarkAr", b.latitude, b.longitude, b."operatingHours",
      r."categoryCode", r."categoryNameEn", r."categoryNameAr",
      r."serviceCode", r."serviceNameEn", r."serviceNameAr", r."serviceScopeEn", r."serviceScopeAr",
      r."titleEn", r."titleAr", r."includedLaborEn", r."includedLaborAr", r."includedPartsEn",
      r."includedPartsAr", r."excludedLaborEn", r."excludedLaborAr", r."excludedPartsEn",
      r."excludedPartsAr", r."bookingRule", r."durationMinutes", r."validFrom", r."validUntil",
      r."normalPriceMinor", r."customerPriceMinor"
    FROM offer_publications pub
    JOIN offers o ON o.id = pub."offerId"
    JOIN offer_revisions r ON r.id = pub."pinnedRevisionId" AND r."offerId" = o.id
    JOIN provider_organizations po ON po.id = o."providerOrganizationId"
    JOIN provider_branches b ON b.id = o."branchId" AND b."providerOrganizationId" = po.id
    JOIN service_definitions sd ON sd.id = r."serviceDefinitionId"
    JOIN service_categories c ON c.id = sd."categoryId"
    WHERE pub.status = 'PUBLISHED'::"OfferPublicationStatus"
      AND r.status = 'APPROVED'::"OfferRevisionStatus"
      AND po.status = 'ACTIVE'::"ProviderStatus"
      AND b.status = 'ACTIVE'::"BranchStatus"
      AND b.cluster = ${pilot}::"CairoCluster"
      AND b."legalIdentityChecked" = true AND b."physicalLocationChecked" = true
      AND b."contactAndHoursChecked" = true AND b."evidenceDocumentRef" IS NOT NULL
      AND b."vettedByUserId" IS NOT NULL AND b."vettedAt" IS NOT NULL
      AND sd."isActive" = true AND c."isActive" = true
      AND sd."pricingMode" = 'FIXED_SCOPE'::"ServicePricingMode"
      AND o."serviceDefinitionId" = r."serviceDefinitionId"
      AND sd.code = r."serviceCode" AND c.code = r."categoryCode"
      AND r."evidenceInspected" = true AND r."priceVerified" = true
      AND r."scopeVerified" = true AND r."providerConsentVerified" = true
      AND r."fitmentMode" IS NOT NULL AND r."fitmentEvidenceRef" IS NOT NULL
      AND r."fitmentAllVariantsAttested" = true AND r."fitmentScopePriceAttested" = true
      AND EXISTS (
        SELECT 1 FROM branch_capability_current bc
        JOIN branch_capability_versions cv ON cv.id = bc."activeVersionId"
        JOIN offer_fitment_coverage ofc ON ofc."revisionId" = r.id
        JOIN branch_capability_coverage bcc ON bcc."versionId" = cv.id AND bcc."modelId" = ofc."modelId"
          AND bcc."yearFrom" <= ofc."yearTo" AND ofc."yearFrom" <= bcc."yearTo"
        JOIN vehicle_makes vm ON vm.id = ofc."makeId" AND vm."isActive" = true
        JOIN vehicle_models vmo ON vmo.id = ofc."modelId" AND vmo."isActive" = true
        WHERE bc."branchId" = b.id AND bc."categoryId" = c.id
          AND cv.status = 'ACTIVE'::"BranchCapabilityStatus" AND cv.attested = true
          AND cv."evidenceRef" IS NOT NULL
      )
      AND r."validFrom" <= ${databaseNow} AND ${databaseNow} < r."validUntil"
      ${args.offerId ? Prisma.sql`AND o.id = ${args.offerId}::uuid` : Prisma.empty}
      ${args.category ? Prisma.sql`AND c.code = ${args.category}` : Prisma.empty}
      ${args.cluster ? Prisma.sql`AND b.cluster = ${args.cluster}::"CairoCluster"` : Prisma.empty}
      ${
        args.cursor
          ? Prisma.sql`AND (r."validUntil", o.id) > (${args.cursor.validUntil}::timestamp, ${args.cursor.offerId}::uuid)`
          : Prisma.empty
      }
    ORDER BY r."validUntil" ASC, o.id ASC
    LIMIT ${args.limit ?? 1}
  `;
}

export async function getPublicOffer(offerId: string, asOf?: Date) {
  if (!discoveryEnabled()) return null;
  const rows = await getPrisma().$queryRaw<PublicOfferRow[]>(
    eligibleRowsQuery({ offerId, asOf, limit: 1 })
  );
  if (!rows[0]) return null;
  // Verified reviews ride along on the detail only, never on the list: a per-row aggregate on
  // the listing path would want a counter denormalised onto the branch, and a counter that can
  // drift from the rows it counts is exactly what PR 6B's payment total was written to avoid.
  const reviews = await branchReviewSummary(rows[0].branchId);
  return { ...mapPublicOffer(rows[0]), reviews };
}

export async function listPublicOffers(args: {
  category?: string;
  cluster?: string;
  cursor?: { validUntil: Date; offerId: string };
  limit: number;
  asOf?: Date;
}) {
  if (!discoveryEnabled()) return { items: [], nextCursor: null };
  const rows = await getPrisma().$queryRaw<PublicOfferRow[]>(
    eligibleRowsQuery({ ...args, limit: args.limit + 1 })
  );
  const page = rows.slice(0, args.limit);
  const nextCursor =
    rows.length > args.limit && page.length > 0
      ? Buffer.from(
          JSON.stringify({
            validUntil: page[page.length - 1].validUntil.toISOString(),
            offerId: page[page.length - 1].offerId,
          })
        ).toString("base64url")
      : null;
  return { items: page.map(mapPublicOffer), nextCursor };
}
