import "server-only";
import { z } from "zod";
import type { Prisma, ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent } from "@/lib/dal";
import { createAccrualFromSnapshot } from "@/lib/reservation/accrual";
import { ReservationError } from "@/lib/reservation/service";
import { RESERVATION_REVISION, canTransitionNow } from "@/lib/reservation/transitions";

export const OpenDisputeSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    note: z.string().trim().max(2000).optional(),
  })
  .strict();
export type OpenDisputeInput = z.infer<typeof OpenDisputeSchema>;

export const DismissComplaintsSchema = z
  .object({ expectedVersion: z.number().int().min(1) })
  .strict();
export type DismissComplaintsInput = z.infer<typeof DismissComplaintsSchema>;

export const ResolveDisputeSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    outcome: z.enum(["RESOLVED_COMPLETED", "RESOLVED_CANCELLED"]),
    resolutionNote: z.string().trim().min(10).max(2000),
  })
  .strict();
export type ResolveDisputeInput = z.infer<typeof ResolveDisputeSchema>;

/**
 * Ends the visit's live credentials. Whatever operations decides, the car is not coming back,
 * and a pass or code still answering afterwards would let the counter settle a job around the
 * decision that was just made about it.
 *
 * The completion code becomes SUPERSEDED, not CONSUMED: nobody entered it. CONSUMED would put
 * a mutual confirmation on record that never happened.
 */
async function closeOutCredentials(tx: Prisma.TransactionClient, reservationId: string, now: Date) {
  await tx.discountCheckInPass.updateMany({
    where: { reservationId, status: "ACTIVE" },
    data: { status: "REVOKED" },
  });
  await tx.completionCredential.updateMany({
    where: { reservationId, status: "ACTIVE" },
    data: { status: "SUPERSEDED", supersededAt: now },
  });
}

/**
 * Operations opens a formal dispute over a visit in progress.
 *
 * This is the only path to DISPUTED. It requires at least one complaint already on file:
 * a console that could open disputes nobody raised would be inventing grievances, and the
 * resulting case would have no account of what went wrong to decide between.
 */
export async function openDispute(
  actor: { userId: string },
  reservationId: string,
  input: OpenDisputeInput,
  ipFingerprint?: string
) {
  const prisma = getPrisma();

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

      const [reservation] = await tx.$queryRaw<
        Array<{ id: string; status: ReservationStatus; version: number }>
      >`
        SELECT id, status, version FROM reservations WHERE id = ${reservationId}::uuid
        FOR UPDATE
      `;
      if (!reservation) {
        throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }
      if (reservation.version !== input.expectedVersion) {
        throw new ReservationError(
          409,
          "VERSION_CONFLICT",
          "This reservation changed; reload and try again."
        );
      }
      if (!canTransitionNow(reservation.status, "DISPUTED")) {
        throw new ReservationError(
          409,
          "RESERVATION_NOT_DISPUTABLE",
          "A dispute can only be opened while the visit is in progress."
        );
      }

      const existingCase = await tx.disputeCase.findUnique({
        where: { reservationId: reservation.id },
        select: { id: true },
      });
      if (existingCase) {
        throw new ReservationError(409, "DISPUTE_ALREADY_OPEN", "A dispute is already open.");
      }

      const complaints = await tx.disputeComplaint.findMany({
        where: { reservationId: reservation.id, status: "PENDING" },
        select: { id: true },
      });
      if (complaints.length === 0) {
        throw new ReservationError(
          409,
          "NO_COMPLAINT_ON_FILE",
          "No complaint has been raised about this visit."
        );
      }

      const now = new Date();
      const updated = await tx.reservation.update({
        where: { id: reservation.id },
        data: {
          status: "DISPUTED",
          revision: RESERVATION_REVISION.DISPUTED,
          version: { increment: 1 },
        },
        select: { version: true, status: true },
      });
      const disputeCase = await tx.disputeCase.create({
        data: {
          reservationId: reservation.id,
          openedByUserId: actor.userId,
          openedAt: now,
          resolutionNote: input.note,
        },
        select: { id: true },
      });
      // The complaints are marked reviewed, not consumed: each side's account stays readable
      // beside the case it produced.
      await tx.disputeComplaint.updateMany({
        where: { reservationId: reservation.id, status: "PENDING" },
        data: { status: "OPENED", reviewedAt: now, reviewedByUserId: actor.userId },
      });
      await closeOutCredentials(tx, reservation.id, now);

      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "DISPUTE_OPENED",
          targetEntity: `reservation:${reservation.id}`,
          ipFingerprint,
          metadata: { reservationId: reservation.id, complaintCount: complaints.length },
        },
        tx
      );

      return {
        reservationId: reservation.id,
        disputeCaseId: disputeCase.id,
        status: updated.status,
        version: updated.version,
        complaintCount: complaints.length,
      };
    },
    { timeout: 15_000 }
  );
}

/**
 * Operations closes the pending complaints about a visit without opening a dispute.
 *
 * A dispute can only begin while the car is at the workshop, so once the visit completes or is
 * cancelled this is the only way a pending complaint leaves the queue. It is a decision someone
 * makes and is named for, never a side effect of completing: clearing complaints automatically
 * would let a workshop bury one by finishing the job. The reservation and the ledger are not
 * touched, and the complaints stay on file.
 */
export async function dismissComplaints(
  actor: { userId: string },
  reservationId: string,
  input: DismissComplaintsInput,
  ipFingerprint?: string
) {
  const prisma = getPrisma();

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

      const [reservation] = await tx.$queryRaw<
        Array<{ id: string; status: ReservationStatus; version: number }>
      >`
        SELECT id, status, version FROM reservations WHERE id = ${reservationId}::uuid
        FOR UPDATE
      `;
      if (!reservation) {
        throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }
      if (reservation.version !== input.expectedVersion) {
        throw new ReservationError(
          409,
          "VERSION_CONFLICT",
          "This reservation changed; reload and try again."
        );
      }

      const now = new Date();
      const dismissed = await tx.disputeComplaint.updateMany({
        where: { reservationId: reservation.id, status: "PENDING" },
        data: { status: "DISMISSED", reviewedAt: now, reviewedByUserId: actor.userId },
      });
      if (dismissed.count === 0) {
        throw new ReservationError(
          409,
          "NO_COMPLAINT_ON_FILE",
          "No complaint about this visit is awaiting a decision."
        );
      }

      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "DISPUTE_COMPLAINTS_DISMISSED",
          targetEntity: `reservation:${reservation.id}`,
          ipFingerprint,
          metadata: { reservationId: reservation.id, complaintCount: dismissed.count },
        },
        tx
      );

      return {
        reservationId: reservation.id,
        status: reservation.status,
        version: reservation.version,
        complaintCount: dismissed.count,
        dismissedAt: now.toISOString(),
      };
    },
    { timeout: 15_000 }
  );
}

/**
 * Operations decides a dispute.
 *
 * Outcome A, `RESOLVED_COMPLETED`: the service was fulfilled, so commission is owed on exactly
 * the terms frozen at booking -- the same accrual `COMPLETED` writes, through the same function,
 * because two ways of computing one bill is how a platform charges two different numbers for
 * one job.
 *
 * Outcome B, `RESOLVED_CANCELLED`: the service is voided, and nothing is owed. No accrual is
 * written. If one somehow exists, it is left exactly as it stands and a compensating reversal
 * is appended beside it -- docs/13 forbids deleting or silently modifying a receivable, and
 * an adjustment that stands next to the original is how a ledger stays readable.
 */
export async function resolveDispute(
  actor: { userId: string },
  reservationId: string,
  input: ResolveDisputeInput,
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
          providerOrganizationId: string;
          branchId: string;
        }>
      >`
        SELECT id, status, version, "providerOrganizationId", "branchId"
        FROM reservations WHERE id = ${reservationId}::uuid
        FOR UPDATE
      `;
      if (!reservation) {
        throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }

      const disputeCase = await tx.disputeCase.findUnique({
        where: { reservationId: reservation.id },
      });
      if (!disputeCase) {
        throw new ReservationError(404, "NO_DISPUTE_OPEN", "No dispute is open on this booking.");
      }
      if (disputeCase.outcome !== null) {
        throw new ReservationError(
          409,
          "DISPUTE_ALREADY_RESOLVED",
          "This dispute has already been decided."
        );
      }
      if (reservation.version !== input.expectedVersion) {
        throw new ReservationError(
          409,
          "VERSION_CONFLICT",
          "This reservation changed; reload and try again."
        );
      }
      if (!canTransitionNow(reservation.status, input.outcome)) {
        throw new ReservationError(
          409,
          "TRANSITION_NOT_AVAILABLE",
          "This resolution is not available from the booking's current state."
        );
      }

      const now = new Date();
      let commissionAmountMinor: string | undefined;
      let reversalAmountMinor: string | undefined;

      if (input.outcome === "RESOLVED_COMPLETED") {
        const figures = await createAccrualFromSnapshot(
          tx,
          reservation,
          () =>
            new ReservationError(
              409,
              "COMMISSION_SNAPSHOT_MISMATCH",
              "The frozen commission does not match the agreed terms."
            )
        );
        commissionAmountMinor = figures.amountMinor.toString();
        // A completion record with no amount paid: the service was confirmed by operations,
        // not at the counter, and nobody reported a figure. Inventing one would put a number
        // nobody stated into the money tables.
        await tx.completionRecord.create({
          data: {
            reservationId: reservation.id,
            providerOrganizationId: reservation.providerOrganizationId,
            branchId: reservation.branchId,
            completedByUserId: actor.userId,
            currency: figures.currency,
            amountPaidMinor: 0n,
            completedAt: now,
          },
        });
      } else {
        const accrual = await tx.commissionAccrual.findUnique({
          where: { reservationId: reservation.id },
          select: { amountMinor: true, currency: true },
        });
        if (accrual) {
          // Unreachable while a dispute can only begin at CHECKED_IN, which precedes any
          // accrual. Written anyway, because the day COMPLETED --> DISPUTED is allowed this is
          // the path that must already be correct, and because a reversal is cheaper to get
          // right now than after a receivable has been billed.
          await tx.commissionAdjustment.create({
            data: {
              reservationId: reservation.id,
              providerOrganizationId: reservation.providerOrganizationId,
              kind: "REVERSAL",
              currency: accrual.currency,
              amountMinor: accrual.amountMinor,
              reason: input.resolutionNote,
              createdByUserId: actor.userId,
            },
          });
          reversalAmountMinor = accrual.amountMinor.toString();
        }
      }

      const updated = await tx.reservation.update({
        where: { id: reservation.id },
        data: {
          status: input.outcome,
          revision: RESERVATION_REVISION[input.outcome],
          version: { increment: 1 },
        },
        select: { version: true, status: true },
      });
      await tx.disputeCase.update({
        where: { id: disputeCase.id },
        data: {
          outcome: input.outcome,
          resolutionNote: input.resolutionNote,
          resolvedAt: now,
          resolvedByUserId: actor.userId,
          version: { increment: 1 },
        },
      });
      await closeOutCredentials(tx, reservation.id, now);

      await logAuditEvent(
        {
          actorUserId: actor.userId,
          eventType: "DISPUTE_RESOLVED",
          targetEntity: `reservation:${reservation.id}`,
          ipFingerprint,
          metadata: {
            reservationId: reservation.id,
            outcome: input.outcome,
            ...(commissionAmountMinor ? { commissionAmountMinor } : {}),
            ...(reversalAmountMinor ? { reversalAmountMinor } : {}),
          },
        },
        tx
      );

      return {
        reservationId: reservation.id,
        status: updated.status,
        version: updated.version,
        outcome: input.outcome,
        resolvedAt: now.toISOString(),
        commissionAmountMinor: commissionAmountMinor ?? null,
        reversalAmountMinor: reversalAmountMinor ?? null,
      };
    },
    { timeout: 15_000 }
  );
}

const accountSelect = {
  id: true,
  raisedBy: true,
  category: true,
  description: true,
  filedAt: true,
} satisfies Prisma.DisputeComplaintSelect;

/** Enough to know which visit this is and what was promised. The customer is not identified. */
const visitSelect = {
  status: true,
  version: true,
  branchId: true,
  scheduledStartAt: true,
  snapshot: {
    select: {
      titleEn: true,
      titleAr: true,
      currency: true,
      customerPriceMinor: true,
      branchNameEn: true,
      branchNameAr: true,
      branchContactPhone: true,
    },
  },
} satisfies Prisma.ReservationSelect;

/** The operations queue: complaints awaiting a case, and cases awaiting a decision. */
export async function listDisputes(limit = 100) {
  const prisma = getPrisma();

  const [pending, open] = await Promise.all([
    prisma.disputeComplaint.findMany({
      where: { status: "PENDING" },
      select: {
        ...accountSelect,
        reservationId: true,
        reservation: { select: visitSelect },
      },
      orderBy: { filedAt: "asc" },
      take: limit,
    }),
    prisma.disputeCase.findMany({
      where: { outcome: null },
      select: {
        id: true,
        reservationId: true,
        openedAt: true,
        openedByUserId: true,
        reservation: {
          select: {
            ...visitSelect,
            // Both accounts travel with the case: whoever decides it has to read them.
            disputeComplaints: {
              where: { status: "OPENED" },
              select: accountSelect,
              orderBy: { filedAt: "asc" },
            },
          },
        },
      },
      orderBy: { openedAt: "asc" },
      take: limit,
    }),
  ]);

  return { pendingComplaints: pending, openCases: open };
}
