import "server-only";
import type { ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import type { ProviderStaffActor } from "@/lib/provider/actor";
import { canReportArrivalFailure } from "@/lib/reservation/no-show";

/**
 * How far either side of now a scheduled arrival still belongs on the screen. A reception desk
 * wants today's cars, but "today" is a timezone question and the answer must not change with
 * where the server runs, so the window is relative to now instead.
 */
const ARRIVAL_LOOKBACK_MS = 6 * 3_600_000;
const ARRIVAL_LOOKAHEAD_MS = 18 * 3_600_000;
/** Completed work stays visible for one shift, so staff can see what they just closed. */
const COMPLETED_VISIBLE_MS = 12 * 3_600_000;

export type WorklistEntry = {
  reservationId: string;
  status: ReservationStatus;
  /** The terminal must send this back with any command, so it travels with the row. */
  version: number;
  branchId: string;
  scheduledStartAt: string;
  scheduledEndAt: string;
  serviceNameEn: string;
  serviceNameAr: string;
  currency: string;
  customerPriceMinor: string;
  /** Whether the customer has a live code to read out. Never the code itself. */
  awaitingCode: boolean;
  /**
   * Whether a missed arrival may be reported yet. Decided here with the same function the
   * transaction uses, so the screen and the rule can never disagree, and so the terminal
   * needs no clock of its own.
   */
  arrivalReportable: boolean;
};

export type Worklist = {
  branches: Array<{ id: string; branchCode: string; nameEn: string; nameAr: string }>;
  entries: WorklistEntry[];
};

/**
 * Today's cars at the branches this employee is assigned to.
 *
 * A CHECKED_IN reservation is always listed, whatever its scheduled time: the car is
 * physically on the lot, and one left overnight must still be completable in the morning.
 * Dropping it from the list because its slot has passed would strand real work.
 */
export async function branchWorklist(actor: ProviderStaffActor): Promise<Worklist> {
  const prisma = getPrisma();
  const now = Date.now();
  const branchIds = [...actor.branchIds];

  // Not merely a filter for the caller's convenience: the branch scope and the organization
  // are both constrained here, so a membership can never read another provider's bookings
  // even if a branch id were guessed.
  const where = {
    providerOrganizationId: actor.providerOrganizationId,
    branchId: { in: branchIds },
    OR: [
      { status: "CHECKED_IN" as const },
      {
        status: "CONFIRMED" as const,
        scheduledStartAt: {
          gte: new Date(now - ARRIVAL_LOOKBACK_MS),
          lte: new Date(now + ARRIVAL_LOOKAHEAD_MS),
        },
      },
      {
        status: "COMPLETED" as const,
        completionRecord: { completedAt: { gte: new Date(now - COMPLETED_VISIBLE_MS) } },
      },
    ],
  };

  const [branches, reservations] = await Promise.all([
    prisma.providerBranch.findMany({
      where: { id: { in: branchIds }, providerOrganizationId: actor.providerOrganizationId },
      select: { id: true, branchCode: true, nameEn: true, nameAr: true },
      orderBy: { branchCode: "asc" },
    }),
    prisma.reservation.findMany({
      where,
      select: {
        id: true,
        status: true,
        version: true,
        branchId: true,
        scheduledStartAt: true,
        scheduledEndAt: true,
        snapshot: {
          select: {
            serviceNameEn: true,
            serviceNameAr: true,
            currency: true,
            customerPriceMinor: true,
          },
        },
        completionCredentials: {
          where: { status: "ACTIVE" },
          select: { expiresAt: true, lockedAt: true },
        },
        // A booking already reported must not offer the button again: the second report is
        // the same fact, and the endpoint would refuse it.
        arrivalFailureReport: { select: { status: true } },
      },
      orderBy: [{ scheduledStartAt: "asc" }, { id: "asc" }],
      take: 100,
    }),
  ]);

  return {
    branches,
    entries: reservations.flatMap((reservation) => {
      // A reservation without its frozen snapshot cannot be priced or named, and inventing a
      // placeholder would put a made-up figure on a screen people bill from. PR 4 writes the
      // snapshot in the booking transaction, so this cannot happen; if it ever does, the row
      // is withheld rather than guessed at.
      if (!reservation.snapshot) return [];
      const live = reservation.completionCredentials.find(
        (credential) => credential.lockedAt === null && credential.expiresAt > new Date(now)
      );
      return [
        {
          reservationId: reservation.id,
          status: reservation.status,
          version: reservation.version,
          branchId: reservation.branchId,
          scheduledStartAt: reservation.scheduledStartAt.toISOString(),
          scheduledEndAt: reservation.scheduledEndAt.toISOString(),
          serviceNameEn: reservation.snapshot.serviceNameEn,
          serviceNameAr: reservation.snapshot.serviceNameAr,
          currency: reservation.snapshot.currency,
          customerPriceMinor: reservation.snapshot.customerPriceMinor.toString(),
          awaitingCode: live !== undefined,
          arrivalReportable:
            reservation.status === "CONFIRMED" &&
            reservation.arrivalFailureReport === null &&
            canReportArrivalFailure(reservation.scheduledStartAt, new Date(now)),
        },
      ];
    }),
  };
}
