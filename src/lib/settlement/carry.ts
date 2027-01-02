import { toMinorUnits } from "@/lib/settlement/netting";

/**
 * Deciding which credits from earlier periods a statement can give back.
 *
 * Pure, and separate from the query that feeds it. The rule it encodes is the whole point of
 * this slice: a credit raised after its job was billed belongs to the workshop, and must end up
 * either on a statement or in plain sight as still owed -- never nowhere, which is where it went
 * before.
 */

export type PendingCredit = {
  id: string;
  /** Always positive; direction lives in the adjustment's kind, as the table requires. */
  amountMinor: unknown;
};

export type CreditAllocation = {
  /** Credit ids this statement gives back, oldest first. */
  appliedIds: string[];
  appliedMinor: bigint;
  /** Still owed after this statement, and shown as such. */
  remainingMinor: bigint;
};

/**
 * Applies pending credits to a statement, oldest first, as far as its charges allow.
 *
 * Two rules decide this, and both are forced by constraints that already exist:
 *
 * A statement can never be negative -- `settlement_batches_amounts_check` says so -- so credits
 * can only be given back up to what this period charges, after its own reversals.
 *
 * And a credit is applied whole or not at all. Splitting one across two statements would mean a
 * single row was partly accounted for, which no single batch pointer can express, and the
 * invariant that makes this safe is that every credit is accounted for exactly once.
 *
 * Oldest first, and it stops at the first credit too large to fit rather than stepping over it
 * to apply a smaller one. A workshop reading two statements should see its credits returned in
 * the order they arose; "we paid you March before February" invites exactly the call this
 * feature exists to prevent.
 */
export function allocateCredits(args: {
  grossAmountMinor: bigint;
  /** Reversals of this statement's own lines, already netted into it. */
  lineAdjustmentMinor: bigint;
  /** Unaccounted credits, oldest first. */
  pending: PendingCredit[];
}): CreditAllocation {
  const room = args.grossAmountMinor - args.lineAdjustmentMinor;
  const appliedIds: string[] = [];
  let appliedMinor = 0n;
  let remainingMinor = 0n;
  let stopped = false;

  for (const credit of args.pending) {
    const amount = toMinorUnits(credit.amountMinor);
    if (amount < 0n) {
      // The column is positive by construction; a negative here means somebody has started
      // signing amounts, and silently treating it as a credit would hide that.
      throw new Error(`NEGATIVE_PENDING_CREDIT: ${credit.id}`);
    }
    if (!stopped && appliedMinor + amount <= room) {
      appliedIds.push(credit.id);
      appliedMinor += amount;
      continue;
    }
    stopped = true;
    remainingMinor += amount;
  }

  return { appliedIds, appliedMinor, remainingMinor };
}

/**
 * Whether a statement's totals agree with the lines written under it.
 *
 * Pulled out of the transaction deliberately. The identity is only arithmetic, but a carried
 * credit reduces the statement while belonging to no line on it, so the lines net to more than
 * the statement does by exactly the amount carried -- and every one of the three comparisons has
 * to account for that, or none of them do. Getting the adjustment right and leaving the net
 * alone made this guard refuse a statement that was correct, which is how the omission was
 * found: in CI, by a database, where arithmetic has no business being checked for the first
 * time.
 */
export function statementTotalsAgree(totals: {
  lineGrossMinor: bigint;
  lineAdjustmentMinor: bigint;
  lineNetMinor: bigint;
  carriedCreditMinor: bigint;
  batchGrossMinor: bigint;
  batchAdjustmentMinor: bigint;
  batchNetMinor: bigint;
}): boolean {
  return (
    totals.lineGrossMinor === totals.batchGrossMinor &&
    totals.lineAdjustmentMinor + totals.carriedCreditMinor === totals.batchAdjustmentMinor &&
    totals.lineNetMinor - totals.carriedCreditMinor === totals.batchNetMinor
  );
}
