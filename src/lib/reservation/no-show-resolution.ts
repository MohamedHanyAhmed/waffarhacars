import "server-only";
import { z } from "zod";
import type { ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import { isNoShowEligible, noShowEligibleAt } from "@/lib/reservation/no-show";
import { ReservationError } from "@/lib/reservation/service";
import { RESERVATION_REVISION, canTransitionNow } from "@/lib/reservation/transitions";

export const ResolveArrivalFailureSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    outcome: z.enum(["CONFIRMED_NO_SHOW", "DISMISSED"]),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type ResolveArrivalFailureInput = z.infer<typeof ResolveArrivalFailureSchema>;

/**
 * Operations' decision on a reported missed arrival.
 *
 * This is the only path that can write NO_SHOW, and that separation is the point of the
 * feature rather than an implementation detail: the workshop reports, someone without a stake
 * in the answer decides, and only after the customer's grace period has run out.
 *
 * Dismissal is a first-class outcome. A customer who arrived late, or whom the workshop
 * mistook for someone else, must have a way back — and the report is kept either way, because
 * a workshop whose reports are regularly dismissed is a pattern worth being able to see.
 */
export async function resolveArrivalFailure(
  actor: { userId: string },
  reservationId: string,
  input: ResolveArrivalFailureInput,
  ipFingerprint?: string
) {
  const prisma = getPrisma();

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

      const [reservation] = await tx.$queryRaw<
        Array<{
          id: string;
          status: ReservationStatus;
          version: number;
          scheduledEndAt: Date;
        }>
      >`
        SELECT id, status, version, "scheduledEndAt"
        FROM reservations WHERE id = ${reservationId}::uuid
        FOR UPDATE
      `;
      if (!reservation) {
        throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }

      const report = await tx.arrivalFailureReport.findUnique({
        where: { reservationId: reservation.id },
      });
      if (!report) {
        throw new ReservationError(
          404,
          "NO_ARRIVAL_FAILURE_REPORT",
          "No missed arrival has been reported for this booking."
        );
      }
      if (report.status !== "PENDING") {
        throw new ReservationError(
          409,
          "ALREADY_RESOLVED",
          "This report has already been decided."
        );
      }
      if (reservation.version !== input.expectedVersion) {
        throw new ReservationError(
          409,
          "VERSION_CONFLICT",
          "This reservation changed; reload and try again."
        );
      }
      if (input.outcome === "CONFIRMED_NO_SHOW" && reservation.status !== "CONFIRMED") {
        // The customer turned up, or cancelled, after the report was filed. The booking's own
        // history is the better evidence, so a no-show is refused. Dismissing stays possible:
        // it changes nothing about the booking, and is the only way the report leaves the queue.
        throw new ReservationError(
          409,
          "RESERVATION_NOT_CONFIRMED",
          "This booking is no longer awaiting arrival."
        );
      }

      const now = new Date();
      if (
        input.outcome === "CONFIRMED_NO_SHOW" &&
        !isNoShowEligible(reservation.scheduledEndAt, now)
      ) {
        // The grace period is the promise to a customer stuck in traffic. Refusing early is
        // the whole reason this decision is not the workshop's to make.
        throw new ReservationError(
          425,
          "GRACE_PERIOD_ACTIVE",
          `The grace period runs until ${noShowEligibleAt(reservation.scheduledEndAt).toISOString()}.`
        );
      }

      let version = reservation.version;
      let status: ReservationStatus = reservation.status;
      if (input.outcome === "CONFIRMED_NO_SHOW") {
        if (!canTransitionNow(reservation.status, "NO_SHOW")) {
          throw new ReservationError(
            409,
            "TRANSITION_NOT_IMPLEMENTED",
            "This transition is not available."
          );
        }
        const updated = await tx.reservation.update({
          where: { id: reservation.id },
          data: {
            status: "NO_SHOW",
            revision: RESERVATION_REVISION.NO_SHOW,
            version: { increment: 1 },
          },
          select: { version: true, status: true },
        });
        version = updated.version;
        status = updated.status;
        // The pass is now worthless and must not be scannable: a no-show whose pass still
        // opens a discount is a discount given away for a visit that never happened.
        // Status only: the pass table has no revokedAt, and the moment is already on the
        // resolution row and in the audit event. Adding a column to restate a fact that two
        // other places record would be worse than reading it from them.
        await tx.discountCheckInPass.updateMany({
          where: { reservationId: reservation.id, status: "ACTIVE" },
          data: { status: "REVOKED" },
        });
      }

      await tx.arrivalFailureReport.update({
        where: { id: report.id },
        data: {
          status: input.outcome === "CONFIRMED_NO_SHOW" ? "FINALIZED" : "DISMISSED",
          resolvedAt: now,
          resolvedByUserId: actor.userId,
        },
      });

      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "ARRIVAL_FAILURE_RESOLVED",
          targetEntity: `reservation:${reservation.id}`,
          ipFingerprint,
          metadata: {
            reservationId: reservation.id,
            outcome: input.outcome,
            // Recorded so the decision and the party who asked for it are both on file.
            reportedByUserId: report.reportedByUserId,
          },
        },
        tx
      );

      return {
        reservationId: reservation.id,
        status,
        version,
        outcome: input.outcome,
        resolvedAt: now.toISOString(),
      };
    },
    { timeout: 15_000 }
  );
}

/** The operations queue: reported missed arrivals awaiting a decision. */
export async function listArrivalFailures(limit = 100) {
  const reports = await getPrisma().arrivalFailureReport.findMany({
    where: { status: "PENDING" },
    select: {
      id: true,
      reservationId: true,
      branchId: true,
      providerOrganizationId: true,
      note: true,
      reportedAt: true,
      reportedByUserId: true,
      reservation: {
        select: { status: true, version: true, scheduledStartAt: true, scheduledEndAt: true },
      },
    },
    orderBy: { reportedAt: "asc" },
    take: limit,
  });

  const now = new Date();
  return reports.map((report) => ({
    ...report,
    reportedAt: report.reportedAt.toISOString(),
    reservation: {
      ...report.reservation,
      scheduledStartAt: report.reservation.scheduledStartAt.toISOString(),
      scheduledEndAt: report.reservation.scheduledEndAt.toISOString(),
    },
    // Computed here rather than left to the caller, so every surface answers the same way
    // about whether this one may be finalised yet.
    eligibleAt: noShowEligibleAt(report.reservation.scheduledEndAt).toISOString(),
    eligibleNow:
      report.reservation.status === "CONFIRMED" &&
      isNoShowEligible(report.reservation.scheduledEndAt, now),
  }));
}
