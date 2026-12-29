-- CreateEnum
CREATE TYPE "SettlementBatchStatus" AS ENUM ('ISSUED', 'PARTIALLY_PAID', 'SETTLED');

-- CreateTable
CREATE TABLE "settlement_batches" (
    "id" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "periodYear" INTEGER NOT NULL,
    "periodMonth" INTEGER NOT NULL,
    "periodLabel" VARCHAR(7) NOT NULL,
    "periodStartAt" TIMESTAMP(3) NOT NULL,
    "periodEndAt" TIMESTAMP(3) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "grossAmountMinor" BIGINT NOT NULL,
    "adjustmentAmountMinor" BIGINT NOT NULL DEFAULT 0,
    "netAmountMinor" BIGINT NOT NULL,
    "paidAmountMinor" BIGINT NOT NULL DEFAULT 0,
    "lineItemCount" INTEGER NOT NULL,
    "status" "SettlementBatchStatus" NOT NULL DEFAULT 'ISSUED',
    "generatedByUserId" UUID NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "settlement_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlement_line_items" (
    "id" UUID NOT NULL,
    "settlementBatchId" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "grossAmountMinor" BIGINT NOT NULL,
    "adjustmentAmountMinor" BIGINT NOT NULL DEFAULT 0,
    "netAmountMinor" BIGINT NOT NULL,
    "basis" "OfferCommissionBasis" NOT NULL,
    "rateBps" INTEGER NOT NULL,
    "accruedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "settlement_line_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "settlement_payments" (
    "id" UUID NOT NULL,
    "settlementBatchId" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "reference" VARCHAR(200) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "recordedByUserId" UUID NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "settlement_payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "settlement_batches_status_periodEndAt_idx" ON "settlement_batches"("status", "periodEndAt");

-- CreateIndex
CREATE INDEX "settlement_batches_providerOrganizationId_periodLabel_idx" ON "settlement_batches"("providerOrganizationId", "periodLabel");

-- CreateIndex
CREATE UNIQUE INDEX "settlement_batches_providerOrganizationId_periodYear_period_key" ON "settlement_batches"("providerOrganizationId", "periodYear", "periodMonth");

-- CreateIndex
CREATE UNIQUE INDEX "settlement_line_items_reservationId_key" ON "settlement_line_items"("reservationId");

-- CreateIndex
CREATE INDEX "settlement_line_items_settlementBatchId_accruedAt_idx" ON "settlement_line_items"("settlementBatchId", "accruedAt");

-- CreateIndex
CREATE INDEX "settlement_payments_settlementBatchId_receivedAt_idx" ON "settlement_payments"("settlementBatchId", "receivedAt");

-- AddForeignKey
ALTER TABLE "settlement_batches" ADD CONSTRAINT "settlement_batches_providerOrganizationId_fkey" FOREIGN KEY ("providerOrganizationId") REFERENCES "provider_organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_batches" ADD CONSTRAINT "settlement_batches_generatedByUserId_fkey" FOREIGN KEY ("generatedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_line_items" ADD CONSTRAINT "settlement_line_items_settlementBatchId_fkey" FOREIGN KEY ("settlementBatchId") REFERENCES "settlement_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_line_items" ADD CONSTRAINT "settlement_line_items_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "commission_accruals"("reservationId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_payments" ADD CONSTRAINT "settlement_payments_settlementBatchId_fkey" FOREIGN KEY ("settlementBatchId") REFERENCES "settlement_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "settlement_payments" ADD CONSTRAINT "settlement_payments_recordedByUserId_fkey" FOREIGN KEY ("recordedByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A statement's figures must be internally consistent, checked by the database rather than
-- trusted from whichever code path wrote them. Net is gross less credits, nothing is negative,
-- and nobody can be recorded as having paid more than they were billed.
ALTER TABLE "settlement_batches"
  ADD CONSTRAINT "settlement_batches_amounts_check" CHECK (
    "grossAmountMinor" >= 0
    AND "adjustmentAmountMinor" >= 0
    AND "paidAmountMinor" >= 0
    AND "netAmountMinor" = "grossAmountMinor" - "adjustmentAmountMinor"
    AND "netAmountMinor" >= 0
    AND "paidAmountMinor" <= "netAmountMinor"
  );

-- The status is derived from what has been paid, so the two cannot drift apart: a statement
-- reading SETTLED with money outstanding would be a collection quietly abandoned.
ALTER TABLE "settlement_batches"
  ADD CONSTRAINT "settlement_batches_status_check" CHECK (
    ("status" = 'ISSUED' AND "paidAmountMinor" = 0 AND "settledAt" IS NULL)
    OR (
      "status" = 'PARTIALLY_PAID'
      AND "paidAmountMinor" > 0
      AND "paidAmountMinor" < "netAmountMinor"
      AND "settledAt" IS NULL
    )
    OR (
      "status" = 'SETTLED'
      AND "paidAmountMinor" = "netAmountMinor"
      AND "settledAt" IS NOT NULL
    )
  );

ALTER TABLE "settlement_batches"
  ADD CONSTRAINT "settlement_batches_period_check" CHECK (
    "periodEndAt" > "periodStartAt"
    AND "periodMonth" BETWEEN 1 AND 12
    AND "periodYear" BETWEEN 2020 AND 2100
    AND "lineItemCount" > 0
    AND "version" > 0
  );

ALTER TABLE "settlement_line_items"
  ADD CONSTRAINT "settlement_line_items_amounts_check" CHECK (
    "grossAmountMinor" >= 0
    AND "adjustmentAmountMinor" >= 0
    AND "netAmountMinor" = "grossAmountMinor" - "adjustmentAmountMinor"
    AND "netAmountMinor" >= 0
    AND "rateBps" BETWEEN 0 AND 10000
  );

-- A zero payment records nothing and would only make a statement harder to read.
ALTER TABLE "settlement_payments"
  ADD CONSTRAINT "settlement_payments_amount_check" CHECK ("amountMinor" > 0);
