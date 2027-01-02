-- AlterTable
ALTER TABLE "commission_adjustments" ADD COLUMN     "creditedAt" TIMESTAMP(3),
ADD COLUMN     "settlementBatchId" UUID;

-- AlterTable
ALTER TABLE "settlement_batches" ADD COLUMN     "carriedCreditMinor" BIGINT NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "commission_adjustments_providerOrganizationId_settlementBat_idx" ON "commission_adjustments"("providerOrganizationId", "settlementBatchId", "createdAt");

-- AddForeignKey
ALTER TABLE "commission_adjustments" ADD CONSTRAINT "commission_adjustments_settlementBatchId_fkey" FOREIGN KEY ("settlementBatchId") REFERENCES "settlement_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A credit is either accounted for on a statement or it is not. Both fields move together, so
-- there can be no credit stamped to a batch without a date, and no date without the batch that
-- gave it back.
ALTER TABLE "commission_adjustments"
  ADD CONSTRAINT "commission_adjustments_credited_check" CHECK (
    ("settlementBatchId" IS NULL AND "creditedAt" IS NULL)
    OR ("settlementBatchId" IS NOT NULL AND "creditedAt" IS NOT NULL)
  );

-- A carried credit is part of the statement's total adjustment and can never exceed it. The
-- existing amounts check already forbids a negative net, which is what bounds how much may be
-- carried onto any one statement.
ALTER TABLE "settlement_batches"
  ADD CONSTRAINT "settlement_batches_carried_credit_check" CHECK (
    "carriedCreditMinor" >= 0 AND "carriedCreditMinor" <= "adjustmentAmountMinor"
  );
