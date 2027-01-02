import "server-only";
import { z } from "zod";
import type { ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import {
  canComplainAbout,
  isPartyToReservation,
  type ComplainantActor,
} from "@/lib/dispute/eligibility";
import {
  fingerprintOf,
  priorCommand,
  receipt,
  type CommandReceipt,
} from "@/lib/reservation/service";

export const FileComplaintSchema = z
  .object({
    commandId: z.string().uuid(),
    reservationId: z.string().uuid(),
    category: z.enum(["SERVICE_NOT_PERFORMED", "QUALITY", "OVERCHARGE", "VEHICLE_DAMAGE", "OTHER"]),
    description: z.string().trim().min(10).max(2000),
  })
  .strict();
export type FileComplaintInput = z.infer<typeof FileComplaintSchema>;

export type ComplaintResult = {
  command: CommandReceipt;
  reservationId: string | null;
  filed: boolean;
};

type Reason = "NOT_PARTY_TO_RESERVATION" | "RESERVATION_NOT_COMPLAINABLE" | "ALREADY_COMPLAINED";

const REASON_STATUS: Readonly<Record<Reason, 403 | 409>> = {
  NOT_PARTY_TO_RESERVATION: 403,
  RESERVATION_NOT_COMPLAINABLE: 409,
  ALREADY_COMPLAINED: 409,
};

export const COMPLAINT_MESSAGE: Readonly<Record<Reason, string>> = {
  NOT_PARTY_TO_RESERVATION: "This booking is not yours.",
  RESERVATION_NOT_COMPLAINABLE: "A complaint can only be raised while the visit is in progress.",
  ALREADY_COMPLAINED: "You have already raised a complaint about this visit.",
};

/**
 * Records one side's account of a visit that went wrong.
 *
 * It changes nothing about the reservation. Neither the customer nor the workshop may move a
 * booking to DISPUTED: both have money riding on the answer, and the party that gains from a
 * verdict should not be the party that reaches it. Operations opens the case, in `openDispute`.
 */
export async function fileComplaint(
  actor: ComplainantActor & { userId: string },
  input: FileComplaintInput,
  ipFingerprint?: string
): Promise<ComplaintResult> {
  const action = "FILE_DISPUTE_COMPLAINT";
  const prisma = getPrisma();
  const fingerprint = fingerprintOf(actor.userId, action, {
    reservationId: input.reservationId,
    category: input.category,
    description: input.description,
  });

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

      const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
      if (replay) {
        return {
          command: replay,
          reservationId: replay.reservationId,
          filed: replay.outcome === "APPLIED",
        };
      }

      const reject = async (
        reason: Reason,
        reservationId: string | null = input.reservationId
      ): Promise<ComplaintResult> => {
        const row = await tx.reservationCommand.create({
          data: {
            commandId: input.commandId,
            actorUserId: actor.userId,
            action,
            reservationId,
            fingerprint,
            outcome: "REJECTED",
            httpStatus: REASON_STATUS[reason],
            errorCode: reason,
          },
        });
        return { command: receipt(row), reservationId, filed: false };
      };

      const [reservation] = await tx.$queryRaw<
        Array<{
          id: string;
          status: ReservationStatus;
          version: number;
          customerUserId: string;
          providerOrganizationId: string;
          branchId: string;
        }>
      >`
        SELECT id, status, version, "customerUserId", "providerOrganizationId", "branchId"
        FROM reservations WHERE id = ${input.reservationId}::uuid
        FOR UPDATE
      `;
      // A reservation that does not exist and one belonging to somebody else answer alike:
      // probing ids should not tell a stranger which bookings are real.
      if (!reservation || !isPartyToReservation(reservation, actor)) {
        // So the command records no reservation in either case. An unknown id cannot be stored,
        // and storing only the real ones would let the receipt tell the two apart.
        return reject("NOT_PARTY_TO_RESERVATION", null);
      }
      if (!canComplainAbout(reservation.status)) {
        return reject("RESERVATION_NOT_COMPLAINABLE");
      }

      const existing = await tx.disputeComplaint.findUnique({
        where: {
          reservationId_raisedByUserId: {
            reservationId: reservation.id,
            raisedByUserId: actor.userId,
          },
        },
        select: { id: true },
      });
      if (existing) return reject("ALREADY_COMPLAINED");

      await tx.disputeComplaint.create({
        data: {
          reservationId: reservation.id,
          raisedByUserId: actor.userId,
          raisedBy: actor.kind,
          category: input.category,
          description: input.description,
        },
      });
      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "DISPUTE_COMPLAINT_FILED",
          targetEntity: `reservation:${reservation.id}`,
          ipFingerprint,
          metadata: {
            commandId: input.commandId,
            reservationId: reservation.id,
            raisedBy: actor.kind,
            category: input.category,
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
          httpStatus: 201,
          // The reservation did not move, and a receipt claiming otherwise would mislead a
          // later reader into thinking the dispute had begun.
          resultVersion: reservation.version,
          resultStatus: reservation.status,
        },
      });

      return { command: receipt(row), reservationId: reservation.id, filed: true };
    },
    { timeout: 15_000 }
  );
}

/** Renders a complaint outcome, rejections included, from the recorded command. */
export function complaintResponse(result: ComplaintResult): Response {
  const { command } = result;
  const body =
    command.outcome === "REJECTED"
      ? {
          error: command.errorCode,
          message: COMPLAINT_MESSAGE[command.errorCode as Reason] ?? "Rejected.",
          command: { ...command, createdAt: command.createdAt.toISOString() },
        }
      : {
          command: { ...command, createdAt: command.createdAt.toISOString() },
          reservationId: result.reservationId,
          filed: result.filed,
          // Said plainly so neither side mistakes a complaint for a decision.
          pendingOperationsReview: true,
        };
  return Response.json(body, {
    status: command.httpStatus,
    headers: { "Cache-Control": "no-store" },
  });
}
