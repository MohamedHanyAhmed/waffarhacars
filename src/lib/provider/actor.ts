import "server-only";
import type { NextRequest } from "next/server";
import { assertAuthenticated, AuthorizationError } from "@/lib/dal";
import { getPrisma } from "@/lib/db";
import { normalizeEgyptianPhone } from "@/lib/phone";

/** Absolute and idle session ceilings for workshop staff, from docs/14 section 2. */
const SESSION_MAX_AGE_MS = 12 * 3_600_000;
const SESSION_MAX_IDLE_MS = 2 * 3_600_000;
const ACTIVITY_REFRESH_MS = 5 * 60_000;

export interface ProviderStaffActor {
  userId: string;
  membershipId: string;
  providerOrganizationId: string;
  role: "BRANCH_ATTENDANT" | "BRANCH_MANAGER";
  /** Exactly the branches this person may act for. */
  branchIds: readonly string[];
}

function unauthenticated(): AuthorizationError {
  return new AuthorizationError(401, "UNAUTHENTICATED", "Authentication required");
}

/**
 * Resolves the workshop employee behind a request.
 *
 * Requires a live session inside both the absolute and idle ceilings, and a verified Egyptian
 * phone number stored in its canonical form. A provider terminal is a shared device standing
 * in a public workshop, so the ceilings are one shift, far shorter than the 30 days
 * `customerActor` in src/lib/vehicle/service.ts allows on a customer's own phone.
 *
 * Everything that makes the caller ineligible — no membership, a suspended membership, a
 * suspended identity — is reported as unauthenticated rather than as a distinct error. A
 * dismissed employee should not be able to tell "your account is suspended" apart from "you
 * were never staff here", and neither answer should hint at branch structure.
 *
 * Authorization is keyed off the membership, never off the absence of a customer profile:
 * `callbackOnVerification` in src/lib/auth.ts gives every phone sign-in a CustomerProfile, so
 * a workshop employee who also owns a car legitimately holds both.
 */
export async function providerStaffActor(req: NextRequest): Promise<ProviderStaffActor> {
  const session = await assertAuthenticated(req.headers);
  const prisma = getPrisma();

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: {
      isSuspended: true,
      phoneNumber: true,
      phoneNumberVerified: true,
      providerStaffMembership: {
        select: {
          id: true,
          providerOrganizationId: true,
          role: true,
          status: true,
          providerOrganization: { select: { status: true } },
          branchAssignments: { select: { branchId: true } },
        },
      },
    },
  });

  const membership = user?.providerStaffMembership;
  if (!user || user.isSuspended || !membership || membership.status !== "ACTIVE") {
    throw unauthenticated();
  }
  // A paused or rejected workshop cannot transact at all, so neither can its staff.
  if (membership.providerOrganization.status !== "ACTIVE") {
    throw unauthenticated();
  }
  if (user.phoneNumberVerified !== true || !user.phoneNumber) {
    throw unauthenticated();
  }
  const normalized = normalizeEgyptianPhone(user.phoneNumber);
  if (!normalized.success || normalized.canonicalE164 !== user.phoneNumber) {
    throw unauthenticated();
  }

  const persisted = await prisma.session.findFirst({
    where: { id: session.session.id, userId: session.user.id },
    select: { createdAt: true, lastActivityAt: true, expiresAt: true },
  });
  const now = Date.now();
  if (
    !persisted ||
    persisted.expiresAt.getTime() <= now ||
    persisted.createdAt.getTime() + SESSION_MAX_AGE_MS <= now ||
    persisted.lastActivityAt.getTime() + SESSION_MAX_IDLE_MS <= now
  ) {
    throw unauthenticated();
  }
  if (persisted.lastActivityAt.getTime() + ACTIVITY_REFRESH_MS <= now) {
    await prisma.session.updateMany({
      where: {
        id: session.session.id,
        userId: session.user.id,
        lastActivityAt: persisted.lastActivityAt,
      },
      data: { lastActivityAt: new Date(now) },
    });
  }

  return {
    userId: session.user.id,
    membershipId: membership.id,
    providerOrganizationId: membership.providerOrganizationId,
    role: membership.role,
    branchIds: membership.branchAssignments.map((assignment) => assignment.branchId),
  };
}

/**
 * Whether this employee may act for a reservation's workshop and branch.
 *
 * Both halves matter. The organization check alone would let a branch attendant check in a
 * car at a sister branch across the city; the branch check alone would, in the presence of a
 * recycled branch id, cross companies. Kept pure so the decision table can be tested without
 * a database or a session.
 */
export function coversReservation(
  actor: Pick<ProviderStaffActor, "providerOrganizationId" | "branchIds">,
  reservation: { providerOrganizationId: string; branchId: string }
): boolean {
  return (
    actor.providerOrganizationId === reservation.providerOrganizationId &&
    actor.branchIds.includes(reservation.branchId)
  );
}
