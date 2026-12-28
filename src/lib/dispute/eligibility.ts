import type { ReservationStatus } from "@/generated/prisma/client";

/**
 * The visit states a complaint can be filed against.
 *
 * Only CHECKED_IN, because the lifecycle in docs/13 section 5 allows a dispute to be opened
 * from CHECKED_IN and nowhere else. Accepting a complaint on a reservation that can never
 * reach DISPUTED would be a form that goes nowhere: the customer would believe they had
 * raised something and nobody could act on it.
 *
 * This is also the sharpest edge of the current lifecycle, recorded in docs/13: the complaint
 * that happens most -- the customer drives away and the fault shows up the next morning -- has
 * no path at all, because COMPLETED is terminal. Widening that is a commercial decision about
 * clawing back commission already billed, not a technical one.
 */
export const COMPLAINABLE_STATUSES: readonly ReservationStatus[] = ["CHECKED_IN"];

export function canComplainAbout(status: ReservationStatus): boolean {
  return COMPLAINABLE_STATUSES.includes(status);
}

export type ComplainantActor =
  | { kind: "CUSTOMER"; userId: string }
  | { kind: "PROVIDER_STAFF"; providerOrganizationId: string; branchIds: readonly string[] };

/**
 * Whether this actor is party to the visit being complained about.
 *
 * A dispute is between the two people who were there. Someone who was not is neither helped by
 * complaining nor entitled to add an account of it, so a stranger's complaint is refused
 * rather than filed and ignored.
 */
export function isPartyToReservation(
  reservation: { customerUserId: string; providerOrganizationId: string; branchId: string },
  actor: ComplainantActor
): boolean {
  if (actor.kind === "CUSTOMER") {
    return reservation.customerUserId === actor.userId;
  }
  return (
    reservation.providerOrganizationId === actor.providerOrganizationId &&
    actor.branchIds.includes(reservation.branchId)
  );
}
