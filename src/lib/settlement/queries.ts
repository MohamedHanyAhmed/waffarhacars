import "server-only";
import type { SettlementBatchStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { SettlementError } from "@/lib/settlement/error";
import { toMinorUnits } from "@/lib/settlement/netting";

/** Money leaves this module as strings: BigInt does not survive JSON. */
function summarize(batch: {
  id: string;
  periodLabel: string;
  periodStartAt: Date;
  periodEndAt: Date;
  currency: string;
  grossAmountMinor: bigint;
  adjustmentAmountMinor: bigint;
  carriedCreditMinor: bigint;
  netAmountMinor: bigint;
  paidAmountMinor: bigint;
  status: SettlementBatchStatus;
  lineItemCount: number;
  generatedAt: Date;
  settledAt: Date | null;
  version: number;
}) {
  return {
    settlementBatchId: batch.id,
    periodLabel: batch.periodLabel,
    periodStartAt: batch.periodStartAt.toISOString(),
    periodEndAt: batch.periodEndAt.toISOString(),
    currency: batch.currency,
    grossAmountMinor: batch.grossAmountMinor.toString(),
    adjustmentAmountMinor: batch.adjustmentAmountMinor.toString(),
    // The part of the adjustment that reverses a job billed on an earlier, closed statement.
    carriedCreditMinor: batch.carriedCreditMinor.toString(),
    netAmountMinor: batch.netAmountMinor.toString(),
    paidAmountMinor: batch.paidAmountMinor.toString(),
    outstandingMinor: (batch.netAmountMinor - batch.paidAmountMinor).toString(),
    status: batch.status,
    lineItemCount: batch.lineItemCount,
    generatedAt: batch.generatedAt.toISOString(),
    settledAt: batch.settledAt?.toISOString() ?? null,
    // Travels with the row so a payment can be recorded against the state that was read.
    version: batch.version,
  };
}

const SUMMARY_SELECT = {
  id: true,
  periodLabel: true,
  periodStartAt: true,
  periodEndAt: true,
  currency: true,
  grossAmountMinor: true,
  adjustmentAmountMinor: true,
  carriedCreditMinor: true,
  netAmountMinor: true,
  paidAmountMinor: true,
  status: true,
  lineItemCount: true,
  generatedAt: true,
  settledAt: true,
  version: true,
} as const;

/** The finance view: every statement, newest period first. */
export async function listBatches(filter: {
  providerOrganizationId?: string;
  status?: SettlementBatchStatus;
}) {
  const prisma = getPrisma();
  const batches = await prisma.settlementBatch.findMany({
    where: {
      providerOrganizationId: filter.providerOrganizationId,
      status: filter.status,
    },
    select: {
      ...SUMMARY_SELECT,
      providerOrganization: { select: { id: true, nameEn: true, nameAr: true } },
    },
    orderBy: [{ periodYear: "desc" }, { periodMonth: "desc" }],
    take: 200,
  });
  return {
    batches: batches.map((batch) => ({
      ...summarize(batch),
      provider: batch.providerOrganization,
    })),
  };
}

/**
 * One statement in full.
 *
 * `providerOrganizationId` scopes the lookup when a workshop is asking, so a statement that is
 * not theirs is indistinguishable from one that does not exist. Returning 403 instead would
 * confirm the id is real, which is the whole of what an id-prober wants.
 */
export async function getBatch(settlementBatchId: string, providerOrganizationId?: string) {
  const prisma = getPrisma();
  const batch = await prisma.settlementBatch.findFirst({
    where: { id: settlementBatchId, providerOrganizationId },
    select: {
      ...SUMMARY_SELECT,
      providerOrganization: { select: { id: true, nameEn: true, nameAr: true } },
      lineItems: {
        select: {
          id: true,
          reservationId: true,
          currency: true,
          grossAmountMinor: true,
          adjustmentAmountMinor: true,
          netAmountMinor: true,
          basis: true,
          rateBps: true,
          accruedAt: true,
        },
        orderBy: { accruedAt: "asc" },
      },
      payments: {
        select: {
          id: true,
          amountMinor: true,
          currency: true,
          reference: true,
          receivedAt: true,
          recordedAt: true,
        },
        orderBy: { receivedAt: "asc" },
      },
    },
  });
  if (!batch) {
    throw new SettlementError(404, "SETTLEMENT_NOT_FOUND", "Statement not found.");
  }
  return {
    ...summarize(batch),
    provider: batch.providerOrganization,
    lineItems: batch.lineItems.map((line) => ({
      lineItemId: line.id,
      reservationId: line.reservationId,
      currency: line.currency,
      grossAmountMinor: line.grossAmountMinor.toString(),
      adjustmentAmountMinor: line.adjustmentAmountMinor.toString(),
      netAmountMinor: line.netAmountMinor.toString(),
      basis: line.basis,
      rateBps: line.rateBps,
      accruedAt: line.accruedAt.toISOString(),
    })),
    payments: batch.payments.map((payment) => ({
      paymentId: payment.id,
      amountMinor: payment.amountMinor.toString(),
      currency: payment.currency,
      reference: payment.reference,
      receivedAt: payment.receivedAt.toISOString(),
      recordedAt: payment.recordedAt.toISOString(),
    })),
  };
}

/** What one workshop owes and has paid. Scoped by the caller's own organization, never by id. */
/**
 * Credits owed to a workshop that no statement has given back yet.
 *
 * Normally zero. It is non-zero when a job was reversed after the statement that billed it had
 * closed, and the period since has not charged enough to absorb the credit. Surfaced on the
 * workshop's own page because an amount owed that nobody can see is the defect this exists to
 * close -- the credit is then waiting, not lost.
 */
export async function pendingCreditMinor(providerOrganizationId: string): Promise<bigint> {
  const rows = await getPrisma().$queryRaw<Array<{ total: unknown }>>`
    SELECT COALESCE(SUM("amountMinor"), 0)::bigint AS total
    FROM commission_adjustments
    WHERE "providerOrganizationId" = ${providerOrganizationId}::uuid
      AND "settlementBatchId" IS NULL
  `;
  return toMinorUnits(rows[0]?.total);
}

export async function listOwnStatements(providerOrganizationId: string) {
  const prisma = getPrisma();
  const batches = await prisma.settlementBatch.findMany({
    where: { providerOrganizationId },
    select: SUMMARY_SELECT,
    orderBy: [{ periodYear: "desc" }, { periodMonth: "desc" }],
    take: 60,
  });
  const outstandingMinor = batches.reduce(
    (sum, batch) => sum + (batch.netAmountMinor - batch.paidAmountMinor),
    0n
  );
  return {
    statements: batches.map(summarize),
    totalOutstandingMinor: outstandingMinor.toString(),
    // What this workshop is owed back and has not been given yet.
    pendingCreditMinor: (await pendingCreditMinor(providerOrganizationId)).toString(),
  };
}
