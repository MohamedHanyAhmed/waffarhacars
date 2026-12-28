import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { commissionBasisAmountMinor, commissionMinor } from "@/lib/money";

export type AccrualFigures = {
  currency: string;
  basisAmountMinor: bigint;
  amountMinor: bigint;
};

/**
 * Writes what the platform is owed for a fulfilled job, from the terms frozen at booking.
 *
 * Extracted from the completion transaction so the dispute resolution that also means
 * "the service was fulfilled" posts the identical figure. Two places computing commission is
 * how a platform ends up billing two different numbers for the same job.
 *
 * `mismatchError` is supplied by the caller because each transaction owns its own error type
 * and status; the condition it signals is the same in both.
 */
export async function createAccrualFromSnapshot(
  tx: Prisma.TransactionClient,
  reservation: { id: string; providerOrganizationId: string },
  mismatchError: () => Error
): Promise<AccrualFigures> {
  // The reservation's own frozen terms, never today's offer, which may since have been
  // republished at a different price.
  const snapshot = await tx.reservationSnapshot.findUniqueOrThrow({
    where: { reservationId: reservation.id },
    select: {
      currency: true,
      normalPriceMinor: true,
      customerPriceMinor: true,
      commissionBasis: true,
      commissionRateBps: true,
      commissionAmountMinor: true,
    },
  });

  // Recomputed from the frozen figures and checked against the frozen result, rather than
  // copied blindly: if the two ever disagree, the snapshot was written by a different rule
  // than the one in force, and that must stop the transaction rather than quietly post
  // whichever number happened to be stored.
  const basisAmountMinor = commissionBasisAmountMinor(snapshot.commissionBasis, {
    normalPriceMinor: snapshot.normalPriceMinor,
    customerPriceMinor: snapshot.customerPriceMinor,
  });
  const amountMinor = commissionMinor(basisAmountMinor, snapshot.commissionRateBps);
  if (amountMinor !== snapshot.commissionAmountMinor) {
    throw mismatchError();
  }

  // Accrued on the frozen basis, never on a figure the payer reports. The rate was agreed for
  // the job the platform brokered: charging on extras sold at the counter would claim
  // commission on work it did not introduce, and deriving the bill from a figure the payer
  // reports would let the payer choose what it owes.
  await tx.commissionAccrual.create({
    data: {
      reservationId: reservation.id,
      providerOrganizationId: reservation.providerOrganizationId,
      currency: snapshot.currency,
      basis: snapshot.commissionBasis,
      basisAmountMinor,
      rateBps: snapshot.commissionRateBps,
      amountMinor,
    },
  });

  return { currency: snapshot.currency, basisAmountMinor, amountMinor };
}
