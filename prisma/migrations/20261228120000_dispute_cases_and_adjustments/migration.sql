-- CreateEnum
CREATE TYPE "DisputeRaisedBy" AS ENUM ('CUSTOMER', 'PROVIDER_STAFF');

-- CreateEnum
CREATE TYPE "DisputeCategory" AS ENUM ('SERVICE_NOT_PERFORMED', 'QUALITY', 'OVERCHARGE', 'VEHICLE_DAMAGE', 'OTHER');

-- CreateEnum
CREATE TYPE "DisputeComplaintStatus" AS ENUM ('PENDING', 'OPENED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "DisputeOutcome" AS ENUM ('RESOLVED_COMPLETED', 'RESOLVED_CANCELLED');

-- CreateEnum
CREATE TYPE "CommissionAdjustmentKind" AS ENUM ('REVERSAL', 'WRITE_OFF');

-- CreateTable
CREATE TABLE "dispute_complaints" (
    "id" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "raisedByUserId" UUID NOT NULL,
    "raisedBy" "DisputeRaisedBy" NOT NULL,
    "category" "DisputeCategory" NOT NULL,
    "description" VARCHAR(2000) NOT NULL,
    "status" "DisputeComplaintStatus" NOT NULL DEFAULT 'PENDING',
    "filedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewedByUserId" UUID,

    CONSTRAINT "dispute_complaints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "dispute_cases" (
    "id" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "openedByUserId" UUID NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "outcome" "DisputeOutcome",
    "resolutionNote" VARCHAR(2000),
    "resolvedAt" TIMESTAMP(3),
    "resolvedByUserId" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "dispute_cases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "commission_adjustments" (
    "id" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "kind" "CommissionAdjustmentKind" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "createdByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "commission_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dispute_complaints_status_filedAt_idx" ON "dispute_complaints"("status", "filedAt");

-- CreateIndex
CREATE UNIQUE INDEX "dispute_complaints_reservationId_raisedByUserId_key" ON "dispute_complaints"("reservationId", "raisedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "dispute_cases_reservationId_key" ON "dispute_cases"("reservationId");

-- CreateIndex
CREATE INDEX "dispute_cases_outcome_openedAt_idx" ON "dispute_cases"("outcome", "openedAt");

-- CreateIndex
CREATE INDEX "commission_adjustments_providerOrganizationId_kind_createdA_idx" ON "commission_adjustments"("providerOrganizationId", "kind", "createdAt");

-- AddForeignKey
ALTER TABLE "dispute_complaints" ADD CONSTRAINT "dispute_complaints_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispute_complaints" ADD CONSTRAINT "dispute_complaints_raisedByUserId_fkey" FOREIGN KEY ("raisedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispute_complaints" ADD CONSTRAINT "dispute_complaints_reviewedByUserId_fkey" FOREIGN KEY ("reviewedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispute_cases" ADD CONSTRAINT "dispute_cases_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispute_cases" ADD CONSTRAINT "dispute_cases_openedByUserId_fkey" FOREIGN KEY ("openedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dispute_cases" ADD CONSTRAINT "dispute_cases_resolvedByUserId_fkey" FOREIGN KEY ("resolvedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_adjustments" ADD CONSTRAINT "commission_adjustments_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "commission_accruals"("reservationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "commission_adjustments" ADD CONSTRAINT "commission_adjustments_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A reviewed complaint carries both a time and a reviewer, and a pending one carries neither.
-- Half a resolution is worse than none: it reads as decided while naming nobody accountable.
ALTER TABLE "dispute_complaints"
  ADD CONSTRAINT "dispute_complaints_review_check" CHECK (
    ("status" = 'PENDING' AND "reviewedAt" IS NULL AND "reviewedByUserId" IS NULL)
    OR ("status" <> 'PENDING' AND "reviewedAt" IS NOT NULL AND "reviewedByUserId" IS NOT NULL)
  );

-- A dispute is either open with no decision, or decided with an outcome, a time and a decider.
ALTER TABLE "dispute_cases"
  ADD CONSTRAINT "dispute_cases_resolution_check" CHECK (
    ("outcome" IS NULL AND "resolvedAt" IS NULL AND "resolvedByUserId" IS NULL)
    OR ("outcome" IS NOT NULL AND "resolvedAt" IS NOT NULL AND "resolvedByUserId" IS NOT NULL)
  );

ALTER TABLE "dispute_cases"
  ADD CONSTRAINT "dispute_cases_version_check" CHECK ("version" > 0);

-- Direction lives in `kind`, so the amount is always positive. A zero adjustment is not a
-- correction of anything and would only add noise to a statement.
ALTER TABLE "commission_adjustments"
  ADD CONSTRAINT "commission_adjustments_amount_check" CHECK ("amountMinor" > 0);
