import "server-only";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { logAuditEvent, type AuthorizedStaffContext } from "@/lib/dal";
import { normalizeEgyptianPhone, formatMaskedPhone } from "@/lib/phone";
import { generatePlaceholderEmail } from "@/lib/otp/challenge-service";
import { ProviderError } from "@/lib/provider/service";

type TxClient = Prisma.TransactionClient;

export const ProvisionProviderStaffSchema = z.object({
  commandId: z.string().uuid(),
  phoneNumber: z.string().min(1).max(32),
  role: z.enum(["BRANCH_ATTENDANT", "BRANCH_MANAGER"]),
  branchIds: z.array(z.string().uuid()).min(1).max(20),
});

export type ProvisionProviderStaffInput = z.infer<typeof ProvisionProviderStaffSchema>;

export interface ProvisionedProviderStaff {
  membershipId: string;
  userId: string;
  providerOrganizationId: string;
  role: "BRANCH_ATTENDANT" | "BRANCH_MANAGER";
  status: "ACTIVE" | "SUSPENDED";
  branchIds: string[];
  maskedPhone: string;
  userAlreadyExisted: boolean;
}

/**
 * Finds the identity for a phone number, creating a dormant one when the employee has never
 * signed in.
 *
 * Provisioning normally runs before the person has an account, so there is nothing to attach
 * a membership to. The row is created exactly as the better-auth phone plugin would create it
 * on sign-up — a deterministic placeholder email derived from the phone, a masked display
 * name — but with `phoneNumberVerified: false`, because nobody has proved they hold the
 * number yet. The plugin matches this row by `phoneNumber` on the employee's first OTP
 * sign-in and flips it to verified; no second identity is created.
 *
 * Note that first sign-in also upserts a CustomerProfile, because
 * `callbackOnVerification` in src/lib/auth.ts does that for every phone login. A workshop
 * employee may well own a car, so that is correct; it is also why authorization keys off the
 * membership and never off the absence of a customer profile.
 */
async function resolveIdentity(
  tx: TxClient,
  canonicalE164: string
): Promise<{ userId: string; alreadyExisted: boolean }> {
  const existing = await tx.user.findFirst({
    where: { phoneNumber: canonicalE164 },
    select: { id: true, isSuspended: true },
  });
  if (existing) {
    if (existing.isSuspended) {
      throw new ProviderError(
        409,
        "IDENTITY_SUSPENDED",
        "This phone number belongs to a suspended account."
      );
    }
    return { userId: existing.id, alreadyExisted: true };
  }

  const created = await tx.user.create({
    data: {
      name: formatMaskedPhone(canonicalE164),
      email: generatePlaceholderEmail(canonicalE164),
      emailVerified: false,
      phoneNumber: canonicalE164,
      phoneNumberVerified: false,
    },
    select: { id: true },
  });
  return { userId: created.id, alreadyExisted: false };
}

/**
 * Enrols a workshop employee against one provider and the branches they may work.
 *
 * The provider must be ACTIVE and every branch must be an ACTIVE branch of that same
 * provider. The branch-ownership rule is additionally structural: both foreign keys on
 * `provider_branch_assignments` are composite and share `providerOrganizationId`, so the
 * database refuses a cross-provider assignment even if this check were removed. The check
 * is kept so the caller gets a useful error instead of a constraint violation.
 */
export async function provisionProviderStaff(
  actor: AuthorizedStaffContext,
  providerOrganizationId: string,
  input: ProvisionProviderStaffInput,
  ipFingerprint?: string
): Promise<ProvisionedProviderStaff> {
  const normalized = normalizeEgyptianPhone(input.phoneNumber);
  if (!normalized.success || !normalized.canonicalE164) {
    throw new ProviderError(
      422,
      "INVALID_PHONE_NUMBER",
      "Phone number is not a valid Egyptian number."
    );
  }
  const canonicalE164 = normalized.canonicalE164;

  // Duplicates in the request would otherwise fail on the unique index halfway through.
  const branchIds = [...new Set(input.branchIds)];

  const prisma = getPrisma();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

    const provider = await tx.providerOrganization.findUnique({
      where: { id: providerOrganizationId },
      select: { id: true, status: true },
    });
    if (!provider) {
      throw new ProviderError(404, "PROVIDER_NOT_FOUND", "Provider not found.");
    }
    if (provider.status !== "ACTIVE") {
      throw new ProviderError(
        409,
        "PROVIDER_NOT_ACTIVE",
        "Staff can only be enrolled against an active provider."
      );
    }

    const branches = await tx.providerBranch.findMany({
      where: { id: { in: branchIds }, providerOrganizationId },
      select: { id: true, status: true },
    });
    if (branches.length !== branchIds.length) {
      // A branch of another provider is reported as absent rather than forbidden, so the
      // endpoint cannot be used to confirm that a given branch id exists elsewhere.
      throw new ProviderError(404, "BRANCH_NOT_FOUND", "One or more branches were not found.");
    }
    const inactive = branches.find((branch) => branch.status !== "ACTIVE");
    if (inactive) {
      throw new ProviderError(
        409,
        "BRANCH_NOT_ACTIVE",
        "Staff can only be assigned to active branches."
      );
    }

    const identity = await resolveIdentity(tx, canonicalE164);

    const priorMembership = await tx.providerStaffMembership.findUnique({
      where: { userId: identity.userId },
      select: { providerOrganizationId: true },
    });
    if (priorMembership) {
      // One employer per identity, so that the authorization lookup stays single-valued.
      throw new ProviderError(
        409,
        "ALREADY_PROVIDER_STAFF",
        priorMembership.providerOrganizationId === providerOrganizationId
          ? "This person is already staff at this provider."
          : "This person is already staff at another provider."
      );
    }

    const membership = await tx.providerStaffMembership.create({
      data: {
        userId: identity.userId,
        providerOrganizationId,
        role: input.role,
        createdByUserId: actor.userId,
        branchAssignments: {
          // Only the branch is named here. `providerOrganizationId` is a relation scalar of
          // this membership, so Prisma fills it from the parent and rejects it being passed
          // again. That is what makes the composite key do its work: the branch foreign key
          // becomes (branchId, this membership's provider), so a branch belonging to another
          // workshop cannot be referenced at all.
          create: branchIds.map((branchId) => ({ branchId })),
        },
      },
      select: {
        id: true,
        role: true,
        status: true,
        branchAssignments: { select: { branchId: true } },
      },
    });

    await logAuditEvent(
      {
        actorUserId: actor.userId,
        eventType: "PROVIDER_STAFF_PROVISIONED",
        targetEntity: `provider_staff_membership:${membership.id}`,
        ipFingerprint,
        metadata: {
          commandId: input.commandId,
          providerOrganizationId,
          membershipId: membership.id,
          role: membership.role,
          branchCount: branchIds.length,
          userAlreadyExisted: identity.alreadyExisted,
        },
      },
      tx
    );

    return {
      membershipId: membership.id,
      userId: identity.userId,
      providerOrganizationId,
      role: membership.role,
      status: membership.status,
      branchIds: membership.branchAssignments.map((assignment) => assignment.branchId),
      maskedPhone: formatMaskedPhone(canonicalE164),
      userAlreadyExisted: identity.alreadyExisted,
    };
  });
}

/** The provider's staff directory, for the ops console. Never returns a phone number. */
export async function listProviderStaff(providerOrganizationId: string) {
  const prisma = getPrisma();
  const memberships = await prisma.providerStaffMembership.findMany({
    where: { providerOrganizationId },
    select: {
      id: true,
      userId: true,
      role: true,
      status: true,
      createdAt: true,
      user: { select: { name: true, phoneNumberVerified: true } },
      branchAssignments: { select: { branchId: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  return memberships.map((membership) => ({
    membershipId: membership.id,
    userId: membership.userId,
    role: membership.role,
    status: membership.status,
    // Already masked at creation: formatMaskedPhone's output is the stored display name.
    displayName: membership.user.name,
    hasSignedIn: membership.user.phoneNumberVerified === true,
    branchIds: membership.branchAssignments.map((assignment) => assignment.branchId),
    createdAt: membership.createdAt.toISOString(),
  }));
}
