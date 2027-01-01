import type { StaffDepartment, StaffRole } from "@/generated/prisma/client";

/**
 * Internal staff session ceilings from docs/14 section 2.
 *
 * Better Auth has one global lifetime for every actor, so these are enforced here, on each
 * staff request, against the persisted session row.
 */
export interface StaffSessionLimits {
  maxAgeMs: number;
  maxIdleMs: number;
}

export interface StaffSessionTimes {
  createdAt: Date;
  lastActivityAt: Date;
  expiresAt: Date;
  mfaVerifiedAt: Date | null;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const DEPARTMENT_LIMITS: Readonly<Record<StaffDepartment, StaffSessionLimits>> = {
  SALES: { maxAgeMs: 10 * HOUR_MS, maxIdleMs: HOUR_MS },
  OPERATIONS: { maxAgeMs: 10 * HOUR_MS, maxIdleMs: HOUR_MS },
  FINANCE: { maxAgeMs: 8 * HOUR_MS, maxIdleMs: 30 * MINUTE_MS },
  ADMIN: { maxAgeMs: 4 * HOUR_MS, maxIdleMs: 15 * MINUTE_MS },
};

const ROLE_LIMITS: Readonly<Record<StaffRole, StaffSessionLimits>> = {
  SALES_AGENT: DEPARTMENT_LIMITS.SALES,
  OPS_SUPERVISOR: DEPARTMENT_LIMITS.OPERATIONS,
  FINANCE_OFFICER: DEPARTMENT_LIMITS.FINANCE,
  PLATFORM_ADMIN: DEPARTMENT_LIMITS.ADMIN,
};

/**
 * How stale `lastActivityAt` may get before a request rewrites it. Kept well under the
 * 15-minute admin idle limit, because activity inside this window goes unrecorded.
 */
export const STAFF_ACTIVITY_REFRESH_MS = MINUTE_MS;

/** The strictest limits among the department and every active role, should they ever disagree. */
export function staffSessionLimits(
  department: StaffDepartment,
  roles: readonly StaffRole[]
): StaffSessionLimits {
  const applicable = [DEPARTMENT_LIMITS[department], ...roles.map((role) => ROLE_LIMITS[role])];
  return {
    maxAgeMs: Math.min(...applicable.map((limits) => limits.maxAgeMs)),
    maxIdleMs: Math.min(...applicable.map((limits) => limits.maxIdleMs)),
  };
}

export function isStaffSessionExpired(
  session: StaffSessionTimes,
  limits: StaffSessionLimits,
  now: number = Date.now()
): boolean {
  // A password change rotates the session but carries its MFA proof over, so age is counted
  // from whichever came first. Otherwise rotating would restart the absolute limit.
  const startedAt = Math.min(
    session.createdAt.getTime(),
    session.mfaVerifiedAt?.getTime() ?? Infinity
  );
  return (
    session.expiresAt.getTime() <= now ||
    startedAt + limits.maxAgeMs <= now ||
    session.lastActivityAt.getTime() + limits.maxIdleMs <= now
  );
}

export function needsActivityRefresh(lastActivityAt: Date, now: number = Date.now()): boolean {
  return lastActivityAt.getTime() + STAFF_ACTIVITY_REFRESH_MS <= now;
}
