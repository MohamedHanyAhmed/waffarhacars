Loaded Prisma config from prisma.config.ts.

-- CreateEnum
CREATE TYPE "ArrivalFailureStatus" AS ENUM ('PENDING', 'FINALIZED', 'DISMISSED');

-- CreateTable
CREATE TABLE "arrival_failure_reports" (
    "id" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "reportedByUserId" TEXT NOT NULL,
    "note" VARCHAR(500),
    "status" "ArrivalFailureStatus" NOT NULL DEFAULT 'PENDING',
    "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    "resolvedByUserId" TEXT,

    CONSTRAINT "arrival_failure_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "arrival_failure_reports_reservationId_key" ON "arrival_failure_reports"("reservationId");

-- CreateIndex
CREATE INDEX "arrival_failure_reports_status_reportedAt_idx" ON "arrival_failure_reports"("status", "reportedAt");

-- AddForeignKey
ALTER TABLE "arrival_failure_reports" ADD CONSTRAINT "arrival_failure_reports_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arrival_failure_reports" ADD CONSTRAINT "arrival_failure_reports_reportedByUserId_fkey" FOREIGN KEY ("reportedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "arrival_failure_reports" ADD CONSTRAINT "arrival_failure_reports_resolvedByUserId_fkey" FOREIGN KEY ("resolvedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A decision is a fact with an author and a time, or it has not been made. Splitting those
-- three apart in code alone would let a half-written resolution survive a partial failure.
ALTER TABLE "arrival_failure_reports"
  ADD CONSTRAINT "arrival_failure_reports_resolution_check" CHECK (
    ("status" = 'PENDING' AND "resolvedAt" IS NULL AND "resolvedByUserId" IS NULL)
    OR ("status" <> 'PENDING' AND "resolvedAt" IS NOT NULL AND "resolvedByUserId" IS NOT NULL)
  );
