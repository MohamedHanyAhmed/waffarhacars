import "server-only";
import { z } from "zod";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import { SettlementError } from "@/lib/settlement/error";

export const RecordPaymentSchema = z
  .object({
    // A string, because a payment in piastres can exceed what a JSON number holds safely once a
    // statement covers a busy month.
    amountMinor: z
      .string()
      .regex(/^[1-9]\d{0,17}$/, "A payment must be a positive whole number of minor units."),
    reference: z.string().trim().min(1).max(200),
    receivedAt: z.string().datetime(),
    expectedVersion: z.number().int().positive(),
  })
  .strict();
export type RecordPaymentInput = z.infer<typeof RecordPaymentSchema>;

/**
 * Records money that arrived against a statement.
 *
 * The running total is re-summed from the payment rows on every call rather than incremented:
 * an increment that is applied twice, or lost to a retry, leaves a balance nobody can explain,
 * whereas a sum over an append-only table cannot drift from the rows it sums.
 */
export async function recordPayment(
  actor: { userId: string },
  settlementBatchId: string,
  input: RecordPaymentInput,
  now: Date = new Date(),
  ipFingerprint?: string
) {
  const prisma = getPrisma();
  const amountMinor = BigInt(input.amountMinor);
  const receivedAt = new Date(input.receivedAt);

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '5000ms', true)`;
      await tx.$executeRaw`
        SELECT 1 FROM settlement_batches WHERE id = ${settlementBatchId}::uuid FOR UPDATE
      `;

      const batch = await tx.settlementBatch.findUnique({
        where: { id: settlementBatchId },
        select: {
          id: true,
          status: true,
          version: true,
          currency: true,
          netAmountMinor: true,
          paidAmountMinor: true,
          periodLabel: true,
        },
      });
      if (!batch) {
        throw new SettlementError(404, "SETTLEMENT_NOT_FOUND", "Statement not found.");
      }
      if (batch.version !== input.expectedVersion) {
        throw new SettlementError(
          409,
          "VERSION_CONFLICT",
          "This statement changed while you were looking at it. Reload and try again."
        );
      }
      if (batch.status === "SETTLED") {
        throw new SettlementError(
          409,
          "ALREADY_SETTLED",
          `Statement ${batch.periodLabel} is already paid in full.`
        );
      }

      if (receivedAt.getTime() > now.getTime()) {
        throw new SettlementError(
          422,
          "RECEIVED_IN_FUTURE",
          "A payment cannot be recorded as having arrived in the future."
        );
      }

      const outstanding = batch.netAmountMinor - batch.paidAmountMinor;
      if (amountMinor > outstanding) {
        // Refused rather than accepted and credited: chasing an overpayment back out through a
        // credit note costs finance far more than being told the figure now.
        throw new SettlementError(
          409,
          "OVERPAYMENT",
          `That is more than is outstanding. ${outstanding.toString()} minor units remain on statement ${batch.periodLabel}.`
        );
      }

      await tx.settlementPayment.create({
        data: {
          settlementBatchId,
          currency: batch.currency,
          amountMinor,
          reference: input.reference,
          receivedAt,
          recordedByUserId: actor.userId,
          recordedAt: now,
        },
      });

      // Summed from the rows, not carried forward from the figure read above.
      const totals = await tx.settlementPayment.aggregate({
        where: { settlementBatchId },
        _sum: { amountMinor: true },
      });
      const paidAmountMinor = totals._sum.amountMinor ?? 0n;
      if (paidAmountMinor > batch.netAmountMinor) {
        throw new SettlementError(
          409,
          "OVERPAYMENT",
          "Recorded payments would exceed the statement total."
        );
      }

      const settled = paidAmountMinor === batch.netAmountMinor;
      await tx.settlementBatch.update({
        where: { id: settlementBatchId, version: input.expectedVersion },
        data: {
          paidAmountMinor,
          status: settled ? "SETTLED" : "PARTIALLY_PAID",
          settledAt: settled ? now : null,
          version: { increment: 1 },
        },
      });

      if (settled) {
        // Only now. On an accrual, SETTLED means the money arrived -- not that someone was
        // invoiced for it, which the existence of a line item already records.
        await tx.commissionAccrual.updateMany({
          where: {
            settlementLineItem: { settlementBatchId },
            status: "ACCRUED",
          },
          // When it was settled is the batch's settledAt, reachable from the accrual through its
          // line item. A second copy here could only ever disagree with it.
          data: { status: "SETTLED" },
        });
      }

      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "SETTLEMENT_PAYMENT_RECORDED",
          targetEntity: `settlement:${settlementBatchId}`,
          ipFingerprint,
          metadata: {
            settlementBatchId,
            amountMinor: amountMinor.toString(),
            resultingStatus: settled ? ("SETTLED" as const) : ("PARTIALLY_PAID" as const),
            outstandingMinor: (batch.netAmountMinor - paidAmountMinor).toString(),
          },
        },
        tx
      );

      return {
        settlementBatchId,
        status: settled ? "SETTLED" : "PARTIALLY_PAID",
        paidAmountMinor: paidAmountMinor.toString(),
        outstandingMinor: (batch.netAmountMinor - paidAmountMinor).toString(),
        version: input.expectedVersion + 1,
      };
    },
    { timeout: 15_000 }
  );
}
