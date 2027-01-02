import { describe, expect, it } from "vitest";
import { mfaVerifiedAtForNewSession } from "@/lib/auth/session-mfa";
import {
  STAFF_ACTIVITY_REFRESH_MS,
  isStaffSessionExpired,
  needsActivityRefresh,
  staffSessionLimits,
} from "@/lib/staff/session-policy";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date("2027-01-01T12:00:00.000Z").getTime();
const ago = (ms: number) => new Date(NOW - ms);

describe("Staff session limits", () => {
  it("matches the durations docs/14 section 2 assigns", () => {
    expect(staffSessionLimits("SALES", [])).toEqual({ maxAgeMs: 10 * HOUR, maxIdleMs: HOUR });
    expect(staffSessionLimits("OPERATIONS", [])).toEqual({ maxAgeMs: 10 * HOUR, maxIdleMs: HOUR });
    expect(staffSessionLimits("FINANCE", [])).toEqual({
      maxAgeMs: 8 * HOUR,
      maxIdleMs: 30 * MINUTE,
    });
    expect(staffSessionLimits("ADMIN", [])).toEqual({ maxAgeMs: 4 * HOUR, maxIdleMs: 15 * MINUTE });
  });

  it("applies the strictest limit when department and role disagree", () => {
    const admin = staffSessionLimits("ADMIN", []);
    expect(staffSessionLimits("SALES", ["PLATFORM_ADMIN"])).toEqual(admin);
    expect(staffSessionLimits("ADMIN", ["SALES_AGENT"])).toEqual(admin);
  });

  const limits = staffSessionLimits("SALES", ["SALES_AGENT"]);
  const live = {
    createdAt: ago(2 * HOUR),
    lastActivityAt: ago(MINUTE),
    expiresAt: new Date(NOW + 24 * HOUR),
    mfaVerifiedAt: ago(2 * HOUR),
  };

  it("keeps a session inside every limit", () => {
    expect(isStaffSessionExpired(live, limits, NOW)).toBe(false);
  });

  it("expires at the idle limit, the absolute limit, and the stored expiry", () => {
    expect(isStaffSessionExpired({ ...live, lastActivityAt: ago(HOUR) }, limits, NOW)).toBe(true);
    expect(isStaffSessionExpired({ ...live, createdAt: ago(10 * HOUR) }, limits, NOW)).toBe(true);
    expect(isStaffSessionExpired({ ...live, expiresAt: ago(0) }, limits, NOW)).toBe(true);
  });

  it("does not let a rotated session restart the absolute limit", () => {
    const rotated = { ...live, createdAt: ago(MINUTE), mfaVerifiedAt: ago(10 * HOUR) };
    expect(isStaffSessionExpired(rotated, limits, NOW)).toBe(true);
  });

  it("records activity at most once per refresh window", () => {
    expect(needsActivityRefresh(ago(STAFF_ACTIVITY_REFRESH_MS - 1), NOW)).toBe(false);
    expect(needsActivityRefresh(ago(STAFF_ACTIVITY_REFRESH_MS), NOW)).toBe(true);
  });
});

describe("MFA proof on a new session", () => {
  const now = new Date(NOW);
  const earlier = ago(HOUR);

  it("is granted only by the endpoints that check a second factor", () => {
    expect(mfaVerifiedAtForNewSession("/two-factor/verify-totp", null, now)).toBe(now);
    expect(mfaVerifiedAtForNewSession("/two-factor/verify-backup-code", null, now)).toBe(now);
  });

  it("is never granted by phone OTP, a password alone, or an unknown path", () => {
    for (const path of ["/phone-number/verify", "/sign-in/email", "/sign-out", undefined]) {
      expect(mfaVerifiedAtForNewSession(path, { mfaVerifiedAt: earlier }, now)).toBeNull();
    }
  });

  it("survives a password change only when the current session already had it", () => {
    expect(mfaVerifiedAtForNewSession("/change-password", { mfaVerifiedAt: earlier }, now)).toBe(
      earlier
    );
    expect(mfaVerifiedAtForNewSession("/change-password", { mfaVerifiedAt: null }, now)).toBeNull();
    expect(mfaVerifiedAtForNewSession("/change-password", null, now)).toBeNull();
  });
});
