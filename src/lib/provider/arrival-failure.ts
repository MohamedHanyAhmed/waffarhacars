import "server-only";
import { z } from "zod";
import type { ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import { coversReservation, type ProviderStaffActor } from "@/lib/provider/actor";
import { canReportArrivalFailure } from "@/lib/reservation/no-show";
import {
  fingerprintOf,
  priorCommand,
  receipt,
  type CommandReceipt,
} from "@/lib/reservation/service";

export const ReportArrivalFailureSchema = z
  .object({
    commandId: z.string().uuid(),
    reservationId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type ReportArrivalFailureInput = z.infer<typeof ReportArrivalFailureSchema>;

export type ArrivalFailureResult = {
  command: CommandReceipt;
  reservationId: string | null;
  reported: boolean;
};

type Reason =
  | "BRANCH_NOT_ASSIGNED"
  | "RESERVATION_NOT_REPORTABLE"
  | "VERSION_CONFLICT"
  | "TOO_EARLY_TO_REPORT"
  | "ALREADY_REPORTED";

const REASON_STATUS: Readonly<Record<Reason, 403 | 409 | 425>> = {
  BRANCH_NOT_ASSIGNED: 403,
  RESERVATION_NOT_REPORTABLE: 409,
  VERSION_CONFLICT: 409,
  // 425 Too Early says exactly this: the request is valid but its moment has not come.
  TOO_EARLY_TO_REPORT: 425,
  ALREADY_REPORTED: 409,
};

export const ARRIVAL_FAILURE_MESSAGE: Readonly<Record<Reason, string>> = {
  BRANCH_NOT_ASSIGNED: "You are not assigned to this branch.",
  RESERVATION_NOT_REPORTABLE: "This booking cannot be reported as a missed arrival.",
  VERSION_CONFLICT: "This booking changed; reload and try again.",
  TOO_EARLY_TO_REPORT: "The appointment has not started yet.",
  ALREADY_REPORTED: "A missed arrival was already reported for this booking.",
};

/**
 * Records that a customer did not turn up. This writes a report and nothing else.
 *
 * It deliberately does not change the reservation's state. Section 5 of docs/13 forbids
 * workshop staff marking a booking no_show, and the reason is an incentive: the workshop is
 * the party that gains from the slot being freed and the customer being blamed for it.
 * Operations finalises, once the grace period has elapsed, in `resolveArrivalFailure`.
 */
export async function reportArrivalFailure(
  actor: ProviderStaffActor,
  input: ReportArrivalFailureInput,
  ipFingerprint?: string
): Promise<ArrivalFailureResult> {
  const action = "REPORT_ARRIVAL_FAILURE";
  const prisma = getPrisma();
  const fingerprint = fingerprintOf(actor.userId, action, {
    reservationId: input.reservationId,
    note: input.note ?? "",
  });

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

      const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
      if (replay) {
        return {
          command: replay,
          reservationId: replay.reservationId,
          reported: replay.outcome === "APPLIED",
        };
      }

      const reject = async (
        reason: Reason,
        reservationId: string | null = input.reservationId
      ): Promise<ArrivalFailureResult> => {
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
        return { command: receipt(row), reservationId, reported: false };
      };

      const [reservation] = await tx.$queryRaw<
        Array<{
          id: string;
          status: ReservationStatus;
          version: number;
          branchId: string;
          providerOrganizationId: string;
          scheduledStartAt: Date;
        }>
      >`
        SELECT id, status, version, "branchId", "providerOrganizationId", "scheduledStartAt"
        FROM reservations WHERE id = ${input.reservationId}::uuid
        FOR UPDATE
      `;
      if (!reservation) {
        // An unknown id cannot be stored on the command, which refers to a real reservation.
        return reject("RESERVATION_NOT_REPORTABLE", null);
      }
      if (!coversReservation(actor, reservation)) return reject("BRANCH_NOT_ASSIGNED");
      // Only a booking still waiting for its customer can be missed. A checked-in car is
      // plainly here, and a cancelled one was never expected.
      if (reservation.status !== "CONFIRMED") return reject("RESERVATION_NOT_REPORTABLE");
      if (reservation.version !== input.expectedVersion) return reject("VERSION_CONFLICT");

      const now = new Date();
      if (!canReportArrivalFailure(reservation.scheduledStartAt, now)) {
        return reject("TOO_EARLY_TO_REPORT");
      }

      const existing = await tx.arrivalFailureReport.findUnique({
        where: { reservationId: reservation.id },
        select: { id: true },
      });
      if (existing) return reject("ALREADY_REPORTED");

      await tx.arrivalFailureReport.create({
        data: {
          reservationId: reservation.id,
          providerOrganizationId: reservation.providerOrganizationId,
          branchId: reservation.branchId,
          reportedByUserId: actor.userId,
          note: input.note,
          reportedAt: now,
        },
      });
      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "ARRIVAL_FAILURE_REPORTED",
          targetEntity: `reservation:${reservation.id}`,
          ipFingerprint,
          metadata: {
            commandId: input.commandId,
            reservationId: reservation.id,
            branchId: reservation.branchId,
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
          // The reservation did not move, and saying otherwise in the receipt would be a lie
          // a later reader could act on.
          resultVersion: reservation.version,
          resultStatus: reservation.status,
        },
      });

      return { command: receipt(row), reservationId: reservation.id, reported: true };
    },
    { timeout: 15_000 }
  );
}

/** Renders a report outcome, rejections included, from the recorded command. */
export function arrivalFailureResponse(result: ArrivalFailureResult): Response {
  const { command } = result;
  const body =
    command.outcome === "REJECTED"
      ? {
          error: command.errorCode,
          message: ARRIVAL_FAILURE_MESSAGE[command.errorCode as Reason] ?? "Rejected.",
          command: { ...command, createdAt: command.createdAt.toISOString() },
        }
      : {
          command: { ...command, createdAt: command.createdAt.toISOString() },
          reservationId: result.reservationId,
          // Stated plainly so no caller mistakes a report for a decision.
          reported: result.reported,
          pendingOperationsReview: true,
        };
  return Response.json(body, {
    status: command.httpStatus,
    headers: { "Cache-Control": "no-store" },
  });
}
