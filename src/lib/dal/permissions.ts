import "server-only";
import type { StaffRole, StaffDepartment } from "@/generated/prisma/client";

/**
 * Authoritative enumerated catalog of internal staff permissions.
 *
 * Invariants:
 * 1. Strictly explicit capabilities - NO wildcard "*" permissions exist.
 * 2. Separation of duties: PLATFORM_ADMIN possesses administrative governance
 *    capabilities but is strictly excluded from maker-checker offer approvals and payouts.
 * 3. SALES_AGENT holds maker capabilities (draft creation, submission).
 * 4. OPS_SUPERVISOR holds checker capabilities (review, approval, rejection).
 * 5. FINANCE_OFFICER holds settlement capabilities (payout, ledger).
 */
export const STAFF_PERMISSIONS = [
  // Directory & Self
  "staff:read",
  "provider:read",

  // Administration & Governance
  "staff:provision",
  "staff:manage_roles",
  "audit:read",

  // Provider & Branch lifecycle (Maker)
  "provider:create",
  "provider:edit",
  "provider:submit",
  "branch:create",
  "branch:edit",

  // Provider & Branch lifecycle (Checker)
  "provider:review",
  "provider:activate",
  "provider:reject",
  "provider:pause",
  "provider:resume",
  "branch:activate",
  "branch:reject",
  "branch:pause",
  "branch:resume",
  "branch:set_capacity",

  // Controlled service catalogue
  "service_catalog:read",
  "service_catalog:manage",
  "vehicle_catalog:manage",

  // Reviewed branch/category vehicle capability (maker/checker)
  "branch_fitment:read",
  "branch_fitment:create",
  "branch_fitment:edit",
  "branch_fitment:submit",
  "branch_fitment:approve",
  "branch_fitment:reject",
  "branch_fitment:withdraw",

  // Offer lifecycle (Maker)
  "offer_draft:read",
  "offer_draft:create",
  "offer_draft:edit",
  "offer_draft:submit",

  // Offer lifecycle (Checker)
  "offer_draft:review",
  "offer_draft:approve",
  "offer_draft:reject",
  "offer_publication:manage",

  // Workshop staff directory (the provider's own employees, not platform staff)
  "provider_staff:read",
  "provider_staff:manage",

  // Reservation outcomes operations owns, which workshop staff deliberately cannot reach
  "reservation:read",
  "reservation:resolve",

  // Disputes. Finance deliberately holds neither: the party that bills must not be the party
  // that decides whether the bill is owed.
  "dispute:read",
  "dispute:resolve",

  // Reviews. Only hiding, never editing: moderation conceals an abusive review, it does not
  // rewrite what a customer said. Operations holds it, as it holds disputes; finance does not.
  "review:moderate",

  // Finance & Settlement. Finance holds no dispute:* and operations holds none of these: the
  // party that decides whether a job was fulfilled must not be the party that bills it.
  "payout:view",
  "payout:export",
  "ledger:read",
  "settlement:generate",
  "settlement:record_payment",
] as const;

export type StaffPermission = (typeof STAFF_PERMISSIONS)[number];

/**
 * Static Role-to-Permission mapping.
 * Pure in-memory catalog guaranteeing O(1) permission resolution without wildcard elevation.
 */
export const ROLE_PERMISSIONS_CATALOG: Record<StaffRole, ReadonlySet<StaffPermission>> = {
  SALES_AGENT: new Set<StaffPermission>([
    "staff:read",
    "provider:read",
    "provider:create",
    "provider:edit",
    "provider:submit",
    "branch:create",
    "branch:edit",
    "service_catalog:read",
    "branch_fitment:read",
    "branch_fitment:create",
    "branch_fitment:edit",
    "branch_fitment:submit",
    "offer_draft:read",
    "offer_draft:create",
    "offer_draft:edit",
    "offer_draft:submit",
    "provider_staff:read",
  ]),
  OPS_SUPERVISOR: new Set<StaffPermission>([
    "staff:read",
    "provider:read",
    "provider:review",
    "provider:activate",
    "provider:reject",
    "provider:pause",
    "provider:resume",
    "branch:activate",
    "branch:reject",
    "branch:pause",
    "branch:resume",
    "branch:set_capacity",
    "service_catalog:read",
    "service_catalog:manage",
    "vehicle_catalog:manage",
    "branch_fitment:read",
    "branch_fitment:approve",
    "branch_fitment:reject",
    "branch_fitment:withdraw",
    "offer_draft:read",
    "offer_draft:review",
    "offer_draft:approve",
    "offer_draft:reject",
    "offer_publication:manage",
    "provider_staff:read",
    "provider_staff:manage",
    "reservation:read",
    "reservation:resolve",
    "dispute:read",
    "dispute:resolve",
    "review:moderate",
  ]),
  FINANCE_OFFICER: new Set<StaffPermission>([
    "staff:read",
    "provider:read",
    "payout:view",
    "payout:export",
    "ledger:read",
    "settlement:generate",
    "settlement:record_payment",
  ]),
  PLATFORM_ADMIN: new Set<StaffPermission>([
    "staff:read",
    "provider:read",
    "staff:provision",
    "staff:manage_roles",
    "audit:read",
    "provider_staff:read",
  ]),
};

/**
 * Expected role mapping per department for staff provisioning.
 */
export const DEPARTMENT_ROLE_MAP: Record<StaffDepartment, StaffRole> = {
  SALES: "SALES_AGENT",
  OPERATIONS: "OPS_SUPERVISOR",
  FINANCE: "FINANCE_OFFICER",
  ADMIN: "PLATFORM_ADMIN",
};

/**
 * Verifies compatibility between a role and a department.
 * Invariant: PLATFORM_ADMIN is ONLY compatible with ADMIN department in one-time bootstrap mode.
 */
export function isRoleCompatibleWithDepartment(
  role: StaffRole,
  department: StaffDepartment,
  isBootstrap: boolean = false
): boolean {
  if (role === "PLATFORM_ADMIN") {
    return isBootstrap && department === "ADMIN";
  }
  if (department === "ADMIN") {
    return false; // Ordinary staff cannot have ADMIN department
  }
  return DEPARTMENT_ROLE_MAP[department] === role;
}

/**
 * Type guard for known staff permissions.
 * Fails closed on unknown strings.
 */
export function isStaffPermission(permission: unknown): permission is StaffPermission {
  return (
    typeof permission === "string" && (STAFF_PERMISSIONS as readonly string[]).includes(permission)
  );
}

/**
 * Pure evaluation of role permission membership.
 * Fails closed if role is unrecognized or permission is unknown.
 */
export function roleHasPermission(role: StaffRole, permission: unknown): boolean {
  if (!isStaffPermission(permission)) {
    return false;
  }
  const roleSet = ROLE_PERMISSIONS_CATALOG[role];
  if (!roleSet) {
    return false;
  }
  return roleSet.has(permission);
}
