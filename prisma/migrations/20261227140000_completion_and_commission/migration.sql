-- Completion and commission accrual (docs/13 section 7, PR 5B).
--
-- Completion is the step that creates a receivable, so the guarantees here are written into
-- the database rather than trusted to the transaction that normally upholds them:
--
--   * one completion record and one accrual per reservation, by primary key, so a duplicate
--     receivable is impossible even under an isolation failure;
--   * at most one live confirmation code per reservation, by partial unique index;
--   * non-negative money and a commission rate within 0..10000 basis points, by CHECK.

-- CreateEnum
CREATE TYPE "CompletionCredentialStatus" AS ENUM ('ACTIVE', 'CONSUMED', 'SUPERSEDED', 'LOCKED');

-- CreateEnum
CREATE TYPE "CommissionAccrualStatus" AS ENUM ('ACCRUED', 'SETTLED', 'WRITTEN_OFF');

-- CreateTable
CREATE TABLE "completion_credentials" (
    "id" UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
    "reservationId" UUID NOT NULL,
    "codeHash" CHAR(64) NOT NULL,
    "codeKeyVersion" INTEGER NOT NULL DEFAULT 1,
    "status" "CompletionCredentialStatus" NOT NULL DEFAULT 'ACTIVE',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lockedAt" TIMESTAMP(3),
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),

    CONSTRAINT "completion_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "completion_records" (
    "reservationId" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "completedByUserId" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "amountPaidMinor" BIGINT NOT NULL,
    "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "completion_records_pkey" PRIMARY KEY ("reservationId")
);

-- CreateTable
CREATE TABLE "commission_accruals" (
    "reservationId" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "basis" "OfferCommissionBasis" NOT NULL,
    "basisAmountMinor" BIGINT NOT NULL,
    "rateBps" INTEGER NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "status" "CommissionAccrualStatus" NOT NULL DEFAULT 'ACCRUED',
    "accruedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commission_accruals_pkey" PRIMARY KEY ("reservationId")
);

-- CreateIndex
CREATE INDEX "completion_credentials_reservationId_status_idx" ON "completion_credentials"("reservationId", "status");

-- CreateIndex
CREATE INDEX "completion_records_providerOrganizationId_completedAt_idx" ON "completion_records"("providerOrganizationId", "completedAt");

-- CreateIndex
CREATE INDEX "commission_accruals_providerOrganizationId_status_accruedAt_idx" ON "commission_accruals"("providerOrganizationId", "status", "accruedAt");

-- AddForeignKey
ALTER TABLE "completion_credentials" ADD CONSTRAINT "completion_credentials_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "completion_records" ADD CONSTRAINT "completion_records_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "completion_records" ADD CONSTRAINT "completion_records_completedByUserId_fkey" FOREIGN KEY ("completedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_accruals" ADD CONSTRAINT "commission_accruals_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_accruals" ADD CONSTRAINT "commission_accruals_providerOrganizationId_fkey" FOREIGN KEY ("providerOrganizationId") REFERENCES "provider_organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- At most one live confirmation code per reservation: revealing again supersedes the
-- previous one in the same transaction, so two codes can never both be accepted.
CREATE UNIQUE INDEX "completion_credentials_active_reservation_key"
  ON "completion_credentials"("reservationId")
  WHERE "status" = 'ACTIVE';

ALTER TABLE "completion_credentials"
  ADD CONSTRAINT "completion_credentials_attempts_check" CHECK ("attemptCount" >= 0),
  ADD CONSTRAINT "completion_credentials_window_check" CHECK ("expiresAt" > "issuedAt");

ALTER TABLE "completion_records"
  ADD CONSTRAINT "completion_records_amount_check" CHECK ("amountPaidMinor" >= 0);

-- Money and rate bounds. The accrual is copied from a snapshot frozen at booking, so these
-- can only fire if that snapshot was itself wrong; they are here to make that loud rather
-- than let a bad receivable sit in the ledger.
ALTER TABLE "commission_accruals"
  ADD CONSTRAINT "commission_accruals_amount_check" CHECK ("amountMinor" >= 0),
  ADD CONSTRAINT "commission_accruals_basis_check" CHECK ("basisAmountMinor" >= 0),
  ADD CONSTRAINT "commission_accruals_rate_check" CHECK ("rateBps" >= 0 AND "rateBps" <= 10000),
  ADD CONSTRAINT "commission_accruals_not_exceeding_basis_check" CHECK ("amountMinor" <= "basisAmountMinor");
