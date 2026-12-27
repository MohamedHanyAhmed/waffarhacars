import "server-only";
import { z } from "zod";
import type { ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import { commissionBasisAmountMinor, commissionMinor } from "@/lib/money";
import {
  MAX_COMPLETION_ATTEMPTS,
  fingerprintCompletionCode,
  hashCompletionCode,
} from "@/lib/reservation/completion-pin";
import { digestsMatch } from "@/lib/reservation/pass";
import {
  fingerprintOf,
  priorCommand,
  receipt,
  type CommandReceipt,
} from "@/lib/reservation/service";
import { RESERVATION_REVISION, canTransitionNow } from "@/lib/reservation/transitions";
import { coversReservation, type ProviderStaffActor } from "@/lib/provider/actor";

/**
 * Completion needs statuses the reservation surface never returns — 401 for a wrong code,
 * 410 for an expired one, 423 for a locked credential — so it carries its own error type.
 *
 * Thrown only for faults that identify no reservation. Every business rejection is returned
 * as a recorded command, so the attempt counter it increments commits with it and a retry
 * answers exactly as the first attempt did.
 */
export class CompletionError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 423 | 429 | 503,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "CompletionError";
  }

  toResponse(): Response {
    return Response.json(
      { error: this.code, message: this.message },
      { status: this.status, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export const CompleteReservationSchema = z
  .object({
    commandId: z.string().uuid(),
    reservationId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    confirmationCode: z
      .string()
      .trim()
      .regex(/^\d{6}$/),
    // What the customer actually handed over. Recorded for reconciliation; it does not
    // drive the accrual. See the comment on the accrual write below.
    amountPaidMinor: z
      .union([z.string().regex(/^\d{1,18}$/), z.number().int().min(0)])
      .transform((value) => BigInt(value)),
  })
  .strict();
export type CompleteReservationInput = z.infer<typeof CompleteReservationSchema>;

export type CompletionResult = {
  command: CommandReceipt;
  reservationId: string | null;
  status: ReservationStatus | null;
  commission: { amountMinor: string; currency: string } | null;
};

type RejectionReason =
  | "BRANCH_NOT_ASSIGNED"
  | "RESERVATION_NOT_COMPLETABLE"
  | "VERSION_CONFLICT"
  | "NO_COMPLETION_CODE"
  | "COMPLETION_CODE_EXPIRED"
  | "COMPLETION_CODE_LOCKED"
  | "COMPLETION_CODE_INVALID";

const REJECTION_STATUS: Readonly<Record<RejectionReason, 401 | 403 | 409 | 410 | 423>> = {
  BRANCH_NOT_ASSIGNED: 403,
  RESERVATION_NOT_COMPLETABLE: 409,
  VERSION_CONFLICT: 409,
  NO_COMPLETION_CODE: 409,
  COMPLETION_CODE_EXPIRED: 410,
  COMPLETION_CODE_LOCKED: 423,
  COMPLETION_CODE_INVALID: 401,
};

const REJECTION_MESSAGE: Readonly<Record<RejectionReason, string>> = {
  BRANCH_NOT_ASSIGNED: "You are not assigned to this branch.",
  RESERVATION_NOT_COMPLETABLE: "This reservation cannot be completed.",
  VERSION_CONFLICT: "This reservation changed; reload and try again.",
  NO_COMPLETION_CODE: "The customer has not revealed a confirmation code yet.",
  COMPLETION_CODE_EXPIRED: "That code has expired; ask the customer for a new one.",
  COMPLETION_CODE_LOCKED: "Too many incorrect codes; ask the customer for a new one.",
  COMPLETION_CODE_INVALID: "That code is not correct.",
};

/**
 * Closes a visit: the workshop enters the code the customer read out, the reservation
 * becomes COMPLETED, and the platform's commission is accrued — all in one transaction, so
 * a completed job without a receivable, or a receivable without a completed job, cannot
 * exist.
 */
export async function completeReservation(
  actor: ProviderStaffActor,
  input: CompleteReservationInput,
  ipFingerprint?: string
): Promise<CompletionResult> {
  const action = "COMPLETE";
  const prisma = getPrisma();

  // Keyed, so the stored fingerprint cannot be inverted: six digits is a million guesses.
  const fingerprint = fingerprintOf(actor.userId, action, {
    reservationId: input.reservationId,
    codeDigest: fingerprintCompletionCode({
      reservationId: input.reservationId,
      code: input.confirmationCode,
    }),
    amountPaidMinor: input.amountPaidMinor.toString(),
  });

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

      const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
      if (replay) {
        const accrual = replay.reservationId
          ? await tx.commissionAccrual.findUnique({
              where: { reservationId: replay.reservationId },
              select: { amountMinor: true, currency: true },
            })
          : null;
        return {
          command: replay,
          reservationId: replay.reservationId,
          status: replay.resultStatus,
          commission: accrual
            ? { amountMinor: accrual.amountMinor.toString(), currency: accrual.currency }
            : null,
        };
      }

      const reject = async (
        reason: RejectionReason,
        attemptCount: number | null = null
      ): Promise<CompletionResult> => {
        await logAuditEvent(
          {
            actorUserId: actor.userId,
            eventType: "COMPLETION_REJECTED",
            targetEntity: `reservation:${input.reservationId}`,
            ipFingerprint,
            metadata: {
              commandId: input.commandId,
              reason,
              reservationId: input.reservationId,
              attemptCount,
            },
          },
          tx
        );
        const row = await tx.reservationCommand.create({
          data: {
            commandId: input.commandId,
            actorUserId: actor.userId,
            action,
            reservationId: input.reservationId,
            fingerprint,
            outcome: "REJECTED",
            httpStatus: REJECTION_STATUS[reason],
            errorCode: reason,
          },
        });
        return {
          command: receipt(row),
          reservationId: input.reservationId,
          status: null,
          commission: null,
        };
      };

      // Parent first, as every mutation route here does.
      const [reservation] = await tx.$queryRaw<
        Array<{
          id: string;
          status: ReservationStatus;
          version: number;
          branchId: string;
          providerOrganizationId: string;
        }>
      >`
        SELECT id, status, version, "branchId", "providerOrganizationId"
        FROM reservations WHERE id = ${input.reservationId}::uuid
        FOR UPDATE
      `;
      if (!reservation) {
        throw new CompletionError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }
      if (!coversReservation(actor, reservation)) return reject("BRANCH_NOT_ASSIGNED");
      if (
        reservation.status !== "CHECKED_IN" ||
        !canTransitionNow(reservation.status, "COMPLETED")
      ) {
        return reject("RESERVATION_NOT_COMPLETABLE");
      }
      if (reservation.version !== input.expectedVersion) return reject("VERSION_CONFLICT");

      // Then the credential, under its own lock.
      const [credential] = await tx.$queryRaw<
        Array<{
          id: string;
          codeHash: string;
          codeKeyVersion: number;
          attemptCount: number;
          lockedAt: Date | null;
          expiresAt: Date;
        }>
      >`
        SELECT id, "codeHash", "codeKeyVersion", "attemptCount", "lockedAt", "expiresAt"
        FROM completion_credentials
        WHERE "reservationId" = ${reservation.id}::uuid
          AND status = 'ACTIVE'::"CompletionCredentialStatus"
        FOR UPDATE
      `;
      if (!credential) return reject("NO_COMPLETION_CODE");
      if (credential.lockedAt) return reject("COMPLETION_CODE_LOCKED", credential.attemptCount);

      const now = new Date();
      if (now > credential.expiresAt) return reject("COMPLETION_CODE_EXPIRED");

      const expected = hashCompletionCode({
        code: input.confirmationCode,
        reservationId: reservation.id,
        keyVersion: credential.codeKeyVersion,
      });
      if (!digestsMatch(credential.codeHash, expected)) {
        const attempts = credential.attemptCount + 1;
        const locked = attempts >= MAX_COMPLETION_ATTEMPTS;
        await tx.completionCredential.update({
          where: { id: credential.id },
          // The credential stays ACTIVE and is marked by lockedAt, as the check-in pass is by
          // fallbackLockedAt. A status that hid the row from the lookup above would make the
          // next attempt answer "no code revealed" rather than "locked".
          data: { attemptCount: attempts, lockedAt: locked ? now : null },
        });
        return reject(locked ? "COMPLETION_CODE_LOCKED" : "COMPLETION_CODE_INVALID", attempts);
      }

      // The commercial terms were frozen at booking. Read them rather than recompute from
      // today's offer, which may since have been republished at a different price.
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

      // Recomputed from the frozen figures and checked against the frozen result, rather
      // than copied blindly: if the two ever disagree, the snapshot was written by a
      // different rule than the one in force, and that must stop the transaction rather
      // than quietly post whichever number happened to be stored.
      const basisAmountMinor = commissionBasisAmountMinor(snapshot.commissionBasis, {
        normalPriceMinor: snapshot.normalPriceMinor,
        customerPriceMinor: snapshot.customerPriceMinor,
      });
      const amountMinor = commissionMinor(basisAmountMinor, snapshot.commissionRateBps);
      if (amountMinor !== snapshot.commissionAmountMinor) {
        throw new CompletionError(
          409,
          "COMMISSION_SNAPSHOT_MISMATCH",
          "The frozen commission does not match the agreed terms."
        );
      }

      const updated = await tx.reservation.update({
        where: { id: reservation.id },
        data: {
          status: "COMPLETED",
          revision: RESERVATION_REVISION.COMPLETED,
          version: { increment: 1 },
        },
        select: { version: true, status: true },
      });
      await tx.completionCredential.update({
        where: { id: credential.id },
        data: { status: "CONSUMED", consumedAt: now },
      });
      await tx.completionRecord.create({
        data: {
          reservationId: reservation.id,
          providerOrganizationId: reservation.providerOrganizationId,
          branchId: reservation.branchId,
          completedByUserId: actor.userId,
          currency: snapshot.currency,
          amountPaidMinor: input.amountPaidMinor,
          completedAt: now,
        },
      });
      // Accrued on the frozen basis, never on `amountPaidMinor`. The rate was agreed for
      // the job the platform brokered: charging on extras sold at the counter would claim
      // commission on work it did not introduce, and deriving the bill from a figure the
      // payer reports would let the payer choose what it owes.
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
      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "RESERVATION_COMPLETED",
          targetEntity: `reservation:${reservation.id}`,
          ipFingerprint,
          metadata: {
            commandId: input.commandId,
            reservationId: reservation.id,
            branchId: reservation.branchId,
            commissionAmountMinor: amountMinor.toString(),
            currency: snapshot.currency,
          },
        },
        tx
      );

      const row = await tx.reservationCommand.create({
        data: {
          commandId: input.commandId,
          actorUserId: actor.userId,
          action,
          reservationId: reservation.id,
          fingerprint,
          outcome: "APPLIED",
          httpStatus: 200,
          resultVersion: updated.version,
          resultStatus: updated.status,
        },
      });

      return {
        command: receipt(row),
        reservationId: reservation.id,
        status: updated.status,
        commission: { amountMinor: amountMinor.toString(), currency: snapshot.currency },
      };
    },
    { timeout: 15_000 }
  );
}

/** Renders a completion outcome, rejections included, from the recorded command. */
export function completionResponse(result: CompletionResult): Response {
  const { command } = result;
  const body =
    command.outcome === "REJECTED"
      ? {
          error: command.errorCode,
          message: REJECTION_MESSAGE[command.errorCode as RejectionReason] ?? "Rejected.",
          command: { ...command, createdAt: command.createdAt.toISOString() },
        }
      : {
          command: { ...command, createdAt: command.createdAt.toISOString() },
          reservationId: result.reservationId,
          status: result.status,
          commission: result.commission,
        };
  return Response.json(body, {
    status: command.httpStatus,
    headers: { "Cache-Control": "no-store" },
  });
}
