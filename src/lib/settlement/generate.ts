import "server-only";
import { z } from "zod";
import type { OfferCommissionBasis } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import { SettlementError } from "@/lib/settlement/error";
import { netLine, toMinorUnits } from "@/lib/settlement/netting";
import { cairoMonthBounds, isPeriodClosed, periodLabel } from "@/lib/settlement/period";
import { allocateCredits, statementTotalsAgree } from "@/lib/settlement/carry";

export const GenerateBatchSchema = z
  .object({
    providerOrganizationId: z.string().uuid(),
    periodYear: z.number().int().min(2020).max(2100),
    periodMonth: z.number().int().min(1).max(12),
  })
  .strict();
export type GenerateBatchInput = z.infer<typeof GenerateBatchSchema>;

type BillableAccrual = {
  reservationId: string;
  currency: string;
  basis: OfferCommissionBasis;
  rateBps: number;
  amountMinor: bigint;
  accruedAt: Date;
  // numeric from SUM(), whatever the cast: coerced through netLine, never used raw.
  adjustmentMinor: unknown;
};

/**
 * Issues one month's statement to one workshop.
 *
 * Selection is strict to the period: an earlier month's jobs are never swept in, because a
 * statement labelled November that contains October's work is a statement nobody can reconcile.
 * The cost of that strictness is that a month nobody generated leaves money uncollected and
 * unmentioned, so the result carries `unbilledBeforePeriod` -- the count of older accruals still
 * on no statement. Finance sees the number and can issue the month it missed.
 */
export async function generateBatch(
  actor: { userId: string },
  input: GenerateBatchInput,
  now: Date = new Date(),
  ipFingerprint?: string
) {
  const prisma = getPrisma();
  const { periodYear, periodMonth, providerOrganizationId } = input;

  if (!isPeriodClosed(periodYear, periodMonth, now)) {
    // Billing a month still running would send a statement that is wrong before it arrives,
    // and then need a correction nobody asked for.
    throw new SettlementError(
      425,
      "PERIOD_NOT_CLOSED",
      "This month has not finished yet, so its statement cannot be final."
    );
  }

  const { startAt, endAt } = cairoMonthBounds(periodYear, periodMonth);
  const label = periodLabel(periodYear, periodMonth);

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '5000ms', true)`;
      // Serialises two clerks generating the same provider at once. The unique period key would
      // refuse the second write regardless; this turns a constraint violation into an orderly
      // wait and a clear refusal.
      await tx.$executeRaw`
        SELECT 1 FROM provider_organizations WHERE id = ${providerOrganizationId}::uuid FOR UPDATE
      `;

      const provider = await tx.providerOrganization.findUnique({
        where: { id: providerOrganizationId },
        select: { id: true },
      });
      if (!provider) {
        throw new SettlementError(404, "PROVIDER_NOT_FOUND", "Provider not found.");
      }

      const existing = await tx.settlementBatch.findUnique({
        where: {
          providerOrganizationId_periodYear_periodMonth: {
            providerOrganizationId,
            periodYear,
            periodMonth,
          },
        },
        select: { id: true },
      });
      if (existing) {
        throw new SettlementError(
          409,
          "PERIOD_ALREADY_BILLED",
          `A statement for ${label} already exists.`
        );
      }

      // Accruals in this window that are on no statement, with any credits against them
      // already netted. Joined in SQL rather than fetched and reduced in JS so the set and its
      // credits are read at one instant under one lock.
      const billable = await tx.$queryRaw<BillableAccrual[]>`
        SELECT
          a."reservationId",
          a."currency",
          a."basis",
          a."rateBps",
          a."amountMinor",
          a."accruedAt",
          COALESCE(adj.total, 0)::bigint AS "adjustmentMinor"
        FROM commission_accruals a
        LEFT JOIN settlement_line_items li ON li."reservationId" = a."reservationId"
        LEFT JOIN (
          SELECT "reservationId", SUM("amountMinor")::bigint AS total
          FROM commission_adjustments
          WHERE "settlementBatchId" IS NULL
          GROUP BY "reservationId"
        ) adj ON adj."reservationId" = a."reservationId"
        WHERE a."providerOrganizationId" = ${providerOrganizationId}::uuid
          AND a."accruedAt" >= ${startAt}
          AND a."accruedAt" < ${endAt}
          AND li.id IS NULL
        ORDER BY a."accruedAt" ASC
      `;

      if (billable.length === 0) {
        // An empty invoice is noise a workshop has to read and decide to ignore.
        throw new SettlementError(409, "NOTHING_TO_BILL", `No unbilled commission for ${label}.`);
      }

      const currencies = new Set(billable.map((accrual) => accrual.currency));
      if (currencies.size > 1) {
        // One currency today. The day there are two, this must stop rather than add them
        // together and produce a number that looks right.
        throw new SettlementError(
          409,
          "MIXED_CURRENCY",
          "This period contains more than one currency and cannot be billed as one statement."
        );
      }
      const currency = billable[0].currency;

      const lines = billable.map((accrual) => ({
        reservationId: accrual.reservationId,
        currency: accrual.currency,
        ...netLine(accrual.amountMinor, accrual.adjustmentMinor),
        basis: accrual.basis,
        rateBps: accrual.rateBps,
        accruedAt: accrual.accruedAt,
      }));

      const grossAmountMinor = lines.reduce((sum, line) => sum + line.grossAmountMinor, 0n);
      const lineAdjustmentMinor = lines.reduce((sum, line) => sum + line.adjustmentAmountMinor, 0n);

      // Credits against jobs that were billed on a statement already closed. Their own statement
      // cannot be reopened, and the unique reservation on settlement_line_items means they
      // cannot be billed again as a line, so they are given back here or they are given back
      // nowhere. Before this they were given back nowhere.
      const pending = await tx.$queryRaw<Array<{ id: string; amountMinor: unknown }>>`
        SELECT adj.id, adj."amountMinor"
        FROM commission_adjustments adj
        JOIN settlement_line_items li ON li."reservationId" = adj."reservationId"
        WHERE adj."providerOrganizationId" = ${providerOrganizationId}::uuid
          AND adj."settlementBatchId" IS NULL
          AND adj."currency" = ${currency}
        ORDER BY adj."createdAt" ASC, adj.id ASC
      `;

      const carried = allocateCredits({
        grossAmountMinor,
        lineAdjustmentMinor,
        pending,
      });

      const adjustmentAmountMinor = lineAdjustmentMinor + carried.appliedMinor;
      const netAmountMinor = grossAmountMinor - adjustmentAmountMinor;

      const batch = await tx.settlementBatch.create({
        data: {
          providerOrganizationId,
          periodYear,
          periodMonth,
          periodLabel: label,
          periodStartAt: startAt,
          periodEndAt: endAt,
          currency,
          grossAmountMinor,
          adjustmentAmountMinor,
          carriedCreditMinor: carried.appliedMinor,
          netAmountMinor,
          lineItemCount: lines.length,
          // A month whose every job was reversed owes nothing, so it is square the moment it is
          // issued. Left ISSUED it could never be cleared -- any payment against a zero balance
          // is an overpayment -- and it would sit in the collections queue for ever.
          status: netAmountMinor === 0n ? "SETTLED" : "ISSUED",
          settledAt: netAmountMinor === 0n ? now : null,
          generatedByUserId: actor.userId,
          generatedAt: now,
        },
        select: { id: true },
      });
      await tx.settlementLineItem.createMany({
        data: lines.map((line) => ({ ...line, settlementBatchId: batch.id })),
      });
      if (netAmountMinor === 0n) {
        // Recording the final payment is what normally settles the accruals, and a statement
        // with nothing owed never receives one.
        await tx.commissionAccrual.updateMany({
          where: { settlementLineItem: { settlementBatchId: batch.id }, status: "ACCRUED" },
          data: { status: "SETTLED" },
        });
      }

      // Every credit this statement accounts for is stamped with it: the ones carried from
      // earlier periods, and the ones netted inline against this statement's own lines. The
      // stamp is what lets anyone ask later whether a credit was ever given back, which is the
      // question that could not be asked before.
      const accountedCreditIds = [
        ...carried.appliedIds,
        ...(
          await tx.commissionAdjustment.findMany({
            where: {
              providerOrganizationId,
              settlementBatchId: null,
              reservationId: { in: lines.map((line) => line.reservationId) },
            },
            select: { id: true },
          })
        ).map((row) => row.id),
      ];
      if (accountedCreditIds.length > 0) {
        const stamped = await tx.commissionAdjustment.updateMany({
          // settlementBatchId stays in the filter: two concurrent generations must not both
          // claim the same credit, and the row lock alone does not span providers.
          where: { id: { in: accountedCreditIds }, settlementBatchId: null },
          data: { settlementBatchId: batch.id, creditedAt: now },
        });
        if (stamped.count !== accountedCreditIds.length) {
          throw new SettlementError(
            409,
            "CREDIT_ALREADY_ACCOUNTED",
            "A credit on this statement was accounted for by another statement. Nothing was billed."
          );
        }
      }

      // The totals are read back from the rows that were written, not trusted from the
      // variables that wrote them. A statement whose total disagrees with its own lines is the
      // one error a workshop will certainly find.
      const written = await tx.settlementLineItem.aggregate({
        where: { settlementBatchId: batch.id },
        _sum: { grossAmountMinor: true, adjustmentAmountMinor: true, netAmountMinor: true },
        _count: true,
      });
      if (
        written._count !== lines.length ||
        !statementTotalsAgree({
          lineGrossMinor: written._sum.grossAmountMinor ?? 0n,
          lineAdjustmentMinor: written._sum.adjustmentAmountMinor ?? 0n,
          lineNetMinor: written._sum.netAmountMinor ?? 0n,
          carriedCreditMinor: carried.appliedMinor,
          batchGrossMinor: grossAmountMinor,
          batchAdjustmentMinor: adjustmentAmountMinor,
          batchNetMinor: netAmountMinor,
        })
      ) {
        throw new SettlementError(
          409,
          "TOTALS_MISMATCH",
          "The statement total does not match its line items."
        );
      }

      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "SETTLEMENT_BATCH_GENERATED",
          targetEntity: `settlement:${batch.id}`,
          ipFingerprint,
          metadata: {
            settlementBatchId: batch.id,
            providerOrganizationId,
            periodLabel: label,
            lineItemCount: lines.length,
            netAmountMinor: netAmountMinor.toString(),
          },
        },
        tx
      );

      const unbilledBeforePeriod = await tx.$queryRaw<Array<{ count: bigint }>>`
        SELECT COUNT(*)::bigint AS count
        FROM commission_accruals a
        LEFT JOIN settlement_line_items li ON li."reservationId" = a."reservationId"
        WHERE a."providerOrganizationId" = ${providerOrganizationId}::uuid
          AND a."accruedAt" < ${startAt}
          AND li.id IS NULL
      `;

      return {
        settlementBatchId: batch.id,
        status: netAmountMinor === 0n ? "SETTLED" : "ISSUED",
        periodLabel: label,
        currency,
        grossAmountMinor: grossAmountMinor.toString(),
        adjustmentAmountMinor: adjustmentAmountMinor.toString(),
        netAmountMinor: netAmountMinor.toString(),
        lineItemCount: lines.length,
        carriedCreditMinor: carried.appliedMinor.toString(),
        // Credits this statement could not give back, because doing so would have made it
        // negative. Still owed, carried to the next statement, and reported here rather than
        // left for somebody to notice.
        pendingCreditMinor: carried.remainingMinor.toString(),
        // Not a failure, but finance should see it: these are jobs on no statement at all.
        unbilledBeforePeriod: Number(toMinorUnits(unbilledBeforePeriod[0]?.count)),
      };
    },
    { timeout: 20_000 }
  );
}
