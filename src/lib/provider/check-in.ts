import "server-only";
import { z } from "zod";
import type { ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import {
  digestsMatch,
  fingerprintCredential,
  hashFallbackCode,
  hashPassToken,
  MAX_FALLBACK_ATTEMPTS,
  parsePassPayload,
} from "@/lib/reservation/pass";
import {
  fingerprintOf,
  priorCommand,
  receipt,
  type CommandReceipt,
} from "@/lib/reservation/service";
import { RESERVATION_REVISION, canTransitionNow } from "@/lib/reservation/transitions";
import { coversReservation, type ProviderStaffActor } from "@/lib/provider/actor";

/**
 * Check-in needs statuses the reservation surface never returns — 401 for a wrong fallback
 * code, 410 for a credential whose window has closed, 423 for a locked one — so it carries
 * its own error type rather than widening `ReservationError` for every reservation route.
 *
 * This is thrown only for faults that identify no reservation and so record no command.
 * Every business rejection is *returned* as a recorded command, exactly as the reservation
 * service does, so a retry answers as the first attempt did and any state the rejection
 * changed — notably the fallback attempt counter — commits with it.
 */
export class CheckInError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 423 | 429 | 503,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "CheckInError";
  }

  toResponse(): Response {
    return Response.json(
      { error: this.code, message: this.message },
      { status: this.status, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export const CheckInSchema = z
  .object({
    commandId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    passPayload: z.string().trim().min(1).max(256).optional(),
    reservationId: z.string().uuid().optional(),
    fallbackCode: z.string().trim().min(1).max(32).optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.passPayload !== undefined) !==
      (value.reservationId !== undefined && value.fallbackCode !== undefined),
    {
      // A fallback code is meaningless on its own: its HMAC is bound to the reservation and
      // branch, so there is nothing to verify it against without knowing which reservation.
      message: "Provide either passPayload, or both reservationId and fallbackCode.",
    }
  );
export type CheckInInput = z.infer<typeof CheckInSchema>;

export type CheckInResult = {
  command: CommandReceipt;
  reservationId: string | null;
  status: ReservationStatus | null;
};

type RejectionReason =
  | "PASS_NOT_RECOGNISED"
  | "BRANCH_MISMATCH"
  | "BRANCH_NOT_ASSIGNED"
  | "PASS_NOT_ACTIVE"
  | "PASS_OUT_OF_WINDOW"
  | "PASS_LOCKED"
  | "FALLBACK_CODE_INVALID"
  | "RESERVATION_NOT_CHECKABLE"
  | "VERSION_CONFLICT";

const REJECTION_STATUS: Readonly<Record<RejectionReason, 401 | 403 | 404 | 409 | 410 | 423>> = {
  PASS_NOT_RECOGNISED: 404,
  // Never surfaced under this name: a branch mismatch is reported to the caller as
  // PASS_NOT_RECOGNISED and recorded under its true reason only in the audit trail.
  BRANCH_MISMATCH: 404,
  BRANCH_NOT_ASSIGNED: 403,
  PASS_NOT_ACTIVE: 409,
  PASS_OUT_OF_WINDOW: 410,
  PASS_LOCKED: 423,
  FALLBACK_CODE_INVALID: 401,
  RESERVATION_NOT_CHECKABLE: 409,
  VERSION_CONFLICT: 409,
};

/** What the caller is told, which for a branch mismatch is deliberately less than the truth. */
function publicCode(reason: RejectionReason): string {
  return reason === "BRANCH_MISMATCH" ? "PASS_NOT_RECOGNISED" : reason;
}

export async function executeCheckIn(
  actor: ProviderStaffActor,
  input: CheckInInput,
  ipFingerprint?: string
): Promise<CheckInResult> {
  const action = "CHECK_IN";
  const method = input.passPayload ? "SCANNED_TOKEN" : "FALLBACK_CODE";

  const token = input.passPayload ? parsePassPayload(input.passPayload) : null;
  if (input.passPayload && !token) {
    // Not even a wcpass:v1: envelope. Nothing is looked up and no command is recorded,
    // because no reservation was ever named.
    throw new CheckInError(404, "PASS_NOT_RECOGNISED", "This pass was not recognised.");
  }
  const tokenHash = token ? hashPassToken(token) : null;

  const prisma = getPrisma();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

    // Which reservation is being claimed. For a scanned token it is reachable only *through*
    // the pass, so this read takes no lock and nothing concluded from it may be trusted;
    // every decision is made again under the lock further down.
    let reservationId = input.reservationId ?? null;
    let unlockedReason: RejectionReason | null = null;
    let scannedBranchId: string | null = null;

    if (tokenHash) {
      const found = await tx.discountCheckInPass.findUnique({
        where: { tokenHash },
        select: { reservationId: true, branchId: true },
      });
      if (!found) {
        unlockedReason = "PASS_NOT_RECOGNISED";
      } else if (!actor.branchIds.includes(found.branchId)) {
        // A pass issued for a branch this person does not work is, to them, identical to a
        // pass that does not exist. Otherwise they could probe other branches for arrivals.
        unlockedReason = "BRANCH_MISMATCH";
        reservationId = found.reservationId;
        scannedBranchId = found.branchId;
      } else {
        reservationId = found.reservationId;
        scannedBranchId = found.branchId;
      }
    }

    // The fingerprint identifies this attempt without storing anything that could reveal the
    // credential: a scanned token contributes its sha256, a fallback code its keyed digest.
    const credentialDigest = tokenHash
      ? tokenHash
      : fingerprintCredential({ reservationId, credential: input.fallbackCode ?? "" });
    const fingerprint = fingerprintOf(actor.userId, action, {
      method,
      reservationId,
      credentialDigest,
    });

    /** Records a refusal and returns it. Must run after the replay check, never before. */
    const reject = async (
      reason: RejectionReason,
      fallbackAttemptCount: number | null = null
    ): Promise<CheckInResult> => {
      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "CHECK_IN_REJECTED",
          targetEntity: reservationId ? `reservation:${reservationId}` : undefined,
          ipFingerprint,
          metadata: {
            commandId: input.commandId,
            reason,
            reservationId,
            scannedBranchId,
            fallbackAttemptCount,
          },
        },
        tx
      );
      const row = await tx.reservationCommand.create({
        data: {
          commandId: input.commandId,
          actorUserId: actor.userId,
          action,
          reservationId,
          fingerprint,
          outcome: "REJECTED",
          httpStatus: REJECTION_STATUS[reason],
          errorCode: publicCode(reason),
        },
      });
      return { command: receipt(row), reservationId, status: null };
    };

    // Before any write, so one command id can never insert two rows.
    const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
    if (replay) {
      return { command: replay, reservationId: replay.reservationId, status: replay.resultStatus };
    }

    if (unlockedReason) return reject(unlockedReason);
    if (!reservationId) return reject("PASS_NOT_RECOGNISED");

    // Parent first, then the credential, matching docs/13 section 7 and every other mutation
    // route in the repo.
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
      FROM reservations WHERE id = ${reservationId}::uuid
      FOR UPDATE
    `;
    if (!reservation) {
      // An unknown id cannot be stored on the command, which refers to a real reservation.
      reservationId = null;
      return reject("PASS_NOT_RECOGNISED");
    }

    if (!coversReservation(actor, reservation)) {
      // Reached when a fallback code names a reservation at an unassigned branch or another
      // company; the scanned-token path already filtered that above.
      return reject("BRANCH_NOT_ASSIGNED");
    }
    if (reservation.status !== "CONFIRMED" || !canTransitionNow(reservation.status, "CHECKED_IN")) {
      return reject("RESERVATION_NOT_CHECKABLE");
    }
    if (reservation.version !== input.expectedVersion) {
      return reject("VERSION_CONFLICT");
    }

    // Now the credential, under its own lock and verified from scratch. The unlocked read
    // above may be stale; without re-checking here, two terminals scanning the same pass at
    // the same moment could both have got past it.
    const [pass] = await tx.$queryRaw<
      Array<{
        id: string;
        branchId: string;
        tokenHash: string;
        fallbackCodeHash: string;
        fallbackCodeKeyVersion: number;
        fallbackAttemptCount: number;
        fallbackLockedAt: Date | null;
        validFrom: Date;
        validUntil: Date;
      }>
    >`
      SELECT id, "branchId", "tokenHash", "fallbackCodeHash", "fallbackCodeKeyVersion",
             "fallbackAttemptCount", "fallbackLockedAt", "validFrom", "validUntil"
      FROM discount_check_in_passes
      WHERE "reservationId" = ${reservation.id}::uuid AND status = 'ACTIVE'::"CheckInPassStatus"
      FOR UPDATE
    `;
    if (!pass) return reject("PASS_NOT_ACTIVE");
    // A token scanned from a pass that has since been rotated no longer matches the live one,
    // which is exactly what rotation is for.
    if (tokenHash && !digestsMatch(pass.tokenHash, tokenHash)) return reject("PASS_NOT_ACTIVE");
    if (pass.branchId !== reservation.branchId) return reject("BRANCH_MISMATCH");

    const now = new Date();
    if (now < pass.validFrom || now > pass.validUntil) return reject("PASS_OUT_OF_WINDOW");

    if (method === "FALLBACK_CODE") {
      if (pass.fallbackLockedAt) return reject("PASS_LOCKED", pass.fallbackAttemptCount);

      const expected = hashFallbackCode({
        code: input.fallbackCode ?? "",
        reservationId: reservation.id,
        branchId: pass.branchId,
        keyVersion: pass.fallbackCodeKeyVersion,
      });
      if (!digestsMatch(pass.fallbackCodeHash, expected)) {
        const attempts = pass.fallbackAttemptCount + 1;
        const locked = attempts >= MAX_FALLBACK_ATTEMPTS;
        // This increment has to survive the refusal or the attempt limit is decorative. It
        // does because a rejection is committed, not thrown.
        await tx.discountCheckInPass.update({
          where: { id: pass.id },
          data: { fallbackAttemptCount: attempts, fallbackLockedAt: locked ? now : null },
        });
        return reject(locked ? "PASS_LOCKED" : "FALLBACK_CODE_INVALID", attempts);
      }
    }

    const updated = await tx.reservation.update({
      where: { id: reservation.id },
      data: {
        status: "CHECKED_IN",
        revision: RESERVATION_REVISION.CHECKED_IN,
        version: { increment: 1 },
      },
      select: { version: true, status: true },
    });
    await tx.discountCheckInPass.update({
      where: { id: pass.id },
      data: { status: "CONSUMED", consumedAt: now, consumedByUserId: actor.userId },
    });
    await tx.checkInEvent.create({
      data: {
        reservationId: reservation.id,
        passId: pass.id,
        branchId: reservation.branchId,
        staffUserId: actor.userId,
        method,
        occurredAt: now,
      },
    });
    await logAuditEvent(
      {
        actorUserId: actor.userId,
        eventType: "RESERVATION_CHECKED_IN",
        targetEntity: `reservation:${reservation.id}`,
        ipFingerprint,
        metadata: {
          commandId: input.commandId,
          reservationId: reservation.id,
          branchId: reservation.branchId,
          method,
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

    return { command: receipt(row), reservationId: reservation.id, status: updated.status };
  });
}

/** Renders a check-in outcome, rejections included, from the recorded command. */
export function checkInResponse(result: CheckInResult): Response {
  const { command } = result;
  if (command.outcome === "REJECTED") {
    return Response.json(
      {
        error: command.errorCode,
        message: "The check-in was rejected.",
        command: { ...command, createdAt: command.createdAt.toISOString() },
      },
      { status: command.httpStatus, headers: { "Cache-Control": "no-store" } }
    );
  }
  return Response.json(
    {
      command: { ...command, createdAt: command.createdAt.toISOString() },
      reservationId: result.reservationId,
      status: result.status,
    },
    { status: command.httpStatus, headers: { "Cache-Control": "no-store" } }
  );
}
