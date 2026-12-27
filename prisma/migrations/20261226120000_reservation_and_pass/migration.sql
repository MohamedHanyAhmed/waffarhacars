-- Reservation aggregate, immutable commercial snapshot and discount check-in pass.
-- Back half of PR 4 (docs/13 sections 5, 6 and 8). Check-in consumption, completion
-- credentials and commission accruals arrive in PR 5.

-- Maximum vehicles a branch can service concurrently. Defaults to 1 so an existing branch
-- never silently accepts unlimited bookings; Operations raises it per branch.
ALTER TABLE "provider_branches"
  ADD COLUMN "concurrentCapacity" INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT "provider_branches_concurrentCapacity_check" CHECK ("concurrentCapacity" >= 0);

CREATE TYPE "ReservationStatus" AS ENUM (
  'DRAFT','CONFIRMED','CHECKED_IN','COMPLETED','CANCELLED','EXPIRED','NO_SHOW',
  'DISPUTED','RESOLVED_COMPLETED','RESOLVED_CANCELLED'
);
CREATE TYPE "CheckInPassStatus" AS ENUM ('ACTIVE','CONSUMED','REVOKED','EXPIRED');
CREATE TYPE "ReservationCommandOutcome" AS ENUM ('APPLIED','REJECTED');

CREATE TABLE "reservations" (
  "id" UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  "customerUserId" UUID NOT NULL,
  "customerVehicleId" UUID NOT NULL,
  "offerId" UUID NOT NULL,
  "offerRevisionId" UUID NOT NULL,
  "providerOrganizationId" UUID NOT NULL,
  "branchId" UUID NOT NULL,
  "status" "ReservationStatus" NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "version" INTEGER NOT NULL DEFAULT 1,
  "scheduledStartAt" TIMESTAMP(3) NOT NULL,
  "scheduledEndAt" TIMESTAMP(3) NOT NULL,
  "confirmedAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "cancelledByUserId" UUID,
  "cancellationReason" VARCHAR(1000),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "reservations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "reservations_revision_check" CHECK ("revision" > 0),
  CONSTRAINT "reservations_version_check" CHECK ("version" > 0),
  -- A reservation always occupies a positive interval; the capacity count below relies on it.
  CONSTRAINT "reservations_window_check" CHECK ("scheduledEndAt" > "scheduledStartAt"),
  CONSTRAINT "reservations_customerUserId_fkey" FOREIGN KEY ("customerUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reservations_customerVehicleId_fkey" FOREIGN KEY ("customerVehicleId") REFERENCES "customer_vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reservations_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reservations_offerRevisionId_offerId_fkey" FOREIGN KEY ("offerRevisionId", "offerId") REFERENCES "offer_revisions"("id", "offerId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reservations_providerOrganizationId_fkey" FOREIGN KEY ("providerOrganizationId") REFERENCES "provider_organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reservations_branchId_providerOrganizationId_fkey" FOREIGN KEY ("branchId", "providerOrganizationId") REFERENCES "provider_branches"("id", "providerOrganizationId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "reservations_customerUserId_createdAt_idx" ON "reservations"("customerUserId", "createdAt");
CREATE INDEX "reservations_branchId_scheduledStartAt_status_idx" ON "reservations"("branchId", "scheduledStartAt", "status");

-- One live reservation per customer, offer and vehicle. Partial, so cancelled and
-- completed history never blocks a genuine rebooking. Prisma cannot express the
-- predicate, so it is defined here and referenced by a comment in schema.prisma.
CREATE UNIQUE INDEX "reservations_live_customer_offer_vehicle_key"
  ON "reservations"("customerUserId", "offerId", "customerVehicleId")
  WHERE "status" IN ('CONFIRMED','CHECKED_IN');

-- Supports the overlap count that enforces branch capacity. The timestamps are stored
-- without a time zone (naive UTC, as elsewhere in this schema), so the service compares
-- them with tsrange rather than tstzrange, which would depend on the session TimeZone.
CREATE INDEX "reservations_branch_window_live_idx"
  ON "reservations"("branchId", "scheduledStartAt", "scheduledEndAt")
  WHERE "status" IN ('CONFIRMED','CHECKED_IN');

CREATE TABLE "reservation_snapshots" (
  "reservationId" UUID NOT NULL,
  "categoryCode" VARCHAR(48) NOT NULL,
  "categoryNameEn" VARCHAR(100) NOT NULL,
  "categoryNameAr" VARCHAR(100) NOT NULL,
  "serviceCode" VARCHAR(64) NOT NULL,
  "serviceNameEn" VARCHAR(160) NOT NULL,
  "serviceNameAr" VARCHAR(160) NOT NULL,
  "titleEn" VARCHAR(160) NOT NULL,
  "titleAr" VARCHAR(160) NOT NULL,
  "serviceScopeEn" VARCHAR(1000) NOT NULL,
  "serviceScopeAr" VARCHAR(1000) NOT NULL,
  "includedLaborEn" VARCHAR(1000) NOT NULL,
  "includedLaborAr" VARCHAR(1000) NOT NULL,
  "includedPartsEn" VARCHAR(1000) NOT NULL,
  "includedPartsAr" VARCHAR(1000) NOT NULL,
  "excludedLaborEn" VARCHAR(1000) NOT NULL,
  "excludedLaborAr" VARCHAR(1000) NOT NULL,
  "excludedPartsEn" VARCHAR(1000) NOT NULL,
  "excludedPartsAr" VARCHAR(1000) NOT NULL,
  "bookingRule" "OfferBookingRule" NOT NULL,
  "durationMinutes" INTEGER NOT NULL,
  "currency" CHAR(3) NOT NULL,
  "normalPriceMinor" BIGINT NOT NULL,
  "customerPriceMinor" BIGINT NOT NULL,
  "discountMinor" BIGINT NOT NULL,
  "commissionBasis" "OfferCommissionBasis" NOT NULL,
  "commissionRateBps" INTEGER NOT NULL,
  "commissionAmountMinor" BIGINT NOT NULL,
  "branchNameEn" VARCHAR(128) NOT NULL,
  "branchNameAr" VARCHAR(128) NOT NULL,
  "branchStreetAddressEn" VARCHAR(255) NOT NULL,
  "branchStreetAddressAr" VARCHAR(255) NOT NULL,
  "branchContactPhone" VARCHAR(20) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "reservation_snapshots_pkey" PRIMARY KEY ("reservationId"),
  -- Money is non-negative integer piastres; the discount is the gap the customer is promised.
  CONSTRAINT "reservation_snapshots_prices_check" CHECK (
    "normalPriceMinor" >= 0 AND "customerPriceMinor" >= 0 AND "commissionAmountMinor" >= 0
    AND "customerPriceMinor" <= "normalPriceMinor"
    AND "discountMinor" = "normalPriceMinor" - "customerPriceMinor"
  ),
  CONSTRAINT "reservation_snapshots_commissionRateBps_check" CHECK ("commissionRateBps" BETWEEN 0 AND 10000),
  CONSTRAINT "reservation_snapshots_durationMinutes_check" CHECK ("durationMinutes" > 0),
  CONSTRAINT "reservation_snapshots_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "discount_check_in_passes" (
  "id" UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  "reservationId" UUID NOT NULL,
  "branchId" UUID NOT NULL,
  "tokenHash" CHAR(64) NOT NULL,
  "fallbackCodeHash" CHAR(64) NOT NULL,
  "fallbackCodeKeyVersion" INTEGER NOT NULL DEFAULT 1,
  "fallbackAttemptCount" INTEGER NOT NULL DEFAULT 0,
  "fallbackLockedAt" TIMESTAMP(3),
  "status" "CheckInPassStatus" NOT NULL DEFAULT 'ACTIVE',
  "validFrom" TIMESTAMP(3) NOT NULL,
  "validUntil" TIMESTAMP(3) NOT NULL,
  "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "supersededAt" TIMESTAMP(3),
  "consumedAt" TIMESTAMP(3),
  "consumedByUserId" UUID,
  CONSTRAINT "discount_check_in_passes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "discount_check_in_passes_window_check" CHECK ("validUntil" > "validFrom"),
  CONSTRAINT "discount_check_in_passes_attempts_check" CHECK ("fallbackAttemptCount" >= 0),
  CONSTRAINT "discount_check_in_passes_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "discount_check_in_passes_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "provider_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "discount_check_in_passes_consumedByUserId_fkey" FOREIGN KEY ("consumedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "discount_check_in_passes_tokenHash_key" ON "discount_check_in_passes"("tokenHash");
CREATE INDEX "discount_check_in_passes_reservationId_status_idx" ON "discount_check_in_passes"("reservationId", "status");
CREATE INDEX "discount_check_in_passes_branchId_status_validUntil_idx" ON "discount_check_in_passes"("branchId", "status", "validUntil");

-- At most one ACTIVE pass per reservation: rotation supersedes the previous one in the
-- same transaction, so the provider terminal can never match two live tokens.
CREATE UNIQUE INDEX "discount_check_in_passes_active_reservation_key"
  ON "discount_check_in_passes"("reservationId")
  WHERE "status" = 'ACTIVE';

CREATE TABLE "reservation_commands" (
  "commandId" UUID NOT NULL,
  "actorUserId" UUID NOT NULL,
  "action" VARCHAR(32) NOT NULL,
  "reservationId" UUID,
  "fingerprint" VARCHAR(64) NOT NULL,
  "outcome" "ReservationCommandOutcome" NOT NULL,
  "httpStatus" INTEGER NOT NULL,
  "errorCode" VARCHAR(64),
  "resultVersion" INTEGER,
  "resultStatus" "ReservationStatus",
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "reservation_commands_pkey" PRIMARY KEY ("commandId"),
  CONSTRAINT "reservation_commands_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "reservation_commands_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "reservation_commands_actorUserId_createdAt_idx" ON "reservation_commands"("actorUserId", "createdAt");
CREATE INDEX "reservation_commands_reservationId_createdAt_idx" ON "reservation_commands"("reservationId", "createdAt");
