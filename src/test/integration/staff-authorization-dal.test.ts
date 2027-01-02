import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import pg from "pg";
import crypto from "node:crypto";
import { getPrisma, disconnectDb } from "@/lib/db";
import { resetAuth } from "@/lib/auth";
import { resetServerEnvCache } from "@/lib/env";
import {
  provisionStaffMember,
  ProvisioningError,
  ProvisioningOperationalError,
} from "@/lib/staff/provisioning";
import { assertStaffPermission, assertAuthenticated, AuthorizationError } from "@/lib/dal";
import { logAuditEvent, createAuditFingerprint } from "@/lib/dal/audit";
import { resolveStaffSession } from "@/lib/staff/staff-session";
import { handleAuth } from "@/app/api/auth/[...all]/route";
import { POST as changePasswordHandler } from "@/app/api/v1/staff/auth/change-password/route";
import { NextRequest } from "next/server";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import type { StaffDepartment, StaffRole } from "@/generated/prisma/client";

function extractTotpSecret(totpURI: string): string {
  const url = new URL(totpURI);
  const base32Secret = url.searchParams.get("secret")!;
  return Buffer.from(base32.decode(base32Secret)).toString("utf-8");
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  if (setCookies.length === 0) {
    const raw = response.headers.get("set-cookie");
    if (!raw) return "";
    setCookies.push(raw);
  }
  return setCookies
    .map((sc) => sc.split(";")[0].trim())
    .filter((c) => c && !c.endsWith("="))
    .join("; ");
}

function createSignedSessionCookie(token: string, secret: string = TEST_SECRET): string {
  const signature = crypto.createHmac("sha256", secret).update(token).digest("base64");
  return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

const DEFAULT_TEST_DB_URL =
  process.env.DATABASE_URL ||
  "postgresql://test_user:test_password@localhost:5432/waffarhacars_test";

const TEST_SECRET = "test-secret-at-least-32-characters-long-12345";

async function postAuthJson(
  path: string,
  body: Record<string, unknown>,
  cookie?: string
): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
  });
  if (cookie) {
    headers.set("cookie", cookie);
  }
  const req = new NextRequest(`http://localhost:3000${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return handleAuth(req);
}

describe("Central Authorization DAL & Security Audit PostgreSQL Integration Suite", () => {
  let isDbReachable = false;
  const originalEnv = { ...process.env };
  const createdUserEmails: string[] = [];

  beforeAll(async () => {
    const probe = new pg.Client({
      connectionString: DEFAULT_TEST_DB_URL,
      connectionTimeoutMillis: 3000,
    });
    try {
      await probe.connect();
      const res = await probe.query("SELECT 1 AS probe");
      if (res.rows[0]?.probe === 1) {
        isDbReachable = true;
      }
    } catch {
      isDbReachable = false;
    } finally {
      await probe.end().catch(() => {});
    }
  });

  beforeEach(async () => {
    resetServerEnvCache();
    resetAuth();
    process.env = { ...originalEnv };
    process.env.APP_RUNTIME_PROFILE = "showcase";
    process.env.APP_DATA_BACKEND = "postgres";
    process.env.DATABASE_URL = DEFAULT_TEST_DB_URL;
    process.env.DATABASE_DIRECT_URL = DEFAULT_TEST_DB_URL;
    process.env.BETTER_AUTH_SECRET = TEST_SECRET;
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    process.env.PHONE_LOOKUP_HMAC_KEY = "test-lookup-key-at-least-32-characters-long-12345";
    process.env.STAFF_LOGIN_HMAC_KEY = "test-staff-login-key-at-least-32-characters-long-12345";
    process.env.PASS_HMAC_SECRET = "test-pass-secret-at-least-32-characters-long-12345";
    process.env.PIN_HMAC_SECRET = "test-pin-secret-at-least-32-characters-long-12345";
    process.env.OTP_PEPPER_SECRET = "test-otp-pepper-key-at-least-32-characters-long-12345";
    process.env.PHONE_ALIAS_HMAC_KEY = "test-phone-alias-key-at-least-32-characters-long-12345";
  });

  afterEach(async () => {
    if (isDbReachable && createdUserEmails.length > 0) {
      try {
        const prisma = getPrisma();
        const users = await prisma.user.findMany({
          where: { email: { in: createdUserEmails } },
          select: { id: true },
        });
        const userIds = users.map((u) => u.id);
        if (userIds.length > 0) {
          await prisma.twoFactor.deleteMany({ where: { userId: { in: userIds } } });
          await prisma.internalRoleAssignment.deleteMany({
            where: { staffMembership: { userId: { in: userIds } } },
          });
          await prisma.internalStaffMembership.deleteMany({ where: { userId: { in: userIds } } });
          await prisma.securityAuditEvent.deleteMany({ where: { actorUserId: { in: userIds } } });
          await prisma.session.deleteMany({ where: { userId: { in: userIds } } });
          await prisma.account.deleteMany({ where: { userId: { in: userIds } } });
          await prisma.user.deleteMany({ where: { id: { in: userIds } } });
        }
      } catch {}
      createdUserEmails.length = 0;
    }
  });

  afterAll(async () => {
    await disconnectDb().catch(() => {});
  });

  function generateStaffData(prefix = "staff") {
    const id = crypto.randomUUID().slice(0, 8);
    const email = `${prefix}_${id}@waffarhacars.com`.toLowerCase();
    createdUserEmails.push(email);
    return {
      email,
      fullName: `Test Staff ${id}`,
      employeeNumber: `EMP-${id.toUpperCase()}`,
      temporaryPassword: "TemporaryPassword123!",
      permanentPassword: "PermanentSecurePassword123!",
    };
  }

  async function ensureBootstrapped() {
    const prisma = getPrisma();
    const count = await prisma.internalStaffMembership.count();
    if (count === 0) {
      const admin = generateStaffData("bootstrap_admin");
      await provisionStaffMember({
        email: admin.email,
        fullName: admin.fullName,
        employeeNumber: admin.employeeNumber,
        department: "ADMIN",
        role: "PLATFORM_ADMIN",
        password: admin.temporaryPassword,
        isBootstrap: true,
      });
    }
  }

  async function provisionAndActivateStaff(params: {
    department: StaffDepartment;
    role?: StaffRole;
    isBootstrap?: boolean;
  }) {
    if (!params.isBootstrap) {
      await ensureBootstrapped();
    }
    const staff = generateStaffData(params.department.toLowerCase());

    // 1. Provision staff member (transactional User + Membership + RoleAssignment + AuditEvent)
    const provisionResult = await provisionStaffMember({
      email: staff.email,
      fullName: staff.fullName,
      employeeNumber: staff.employeeNumber,
      department: params.department,
      role: params.role,
      password: staff.temporaryPassword,
      isBootstrap: params.isBootstrap,
    });

    // 2. Sign in with temporary password
    const signInRes = await postAuthJson("/api/auth/sign-in/email", {
      email: staff.email,
      password: staff.temporaryPassword,
    });
    expect(signInRes.status).toBe(200);
    const initialCookie = extractCookieHeader(signInRes);

    // 3. Change password to permanent
    const changeReq = new NextRequest("http://localhost:3000/api/v1/staff/auth/change-password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
        cookie: initialCookie,
      },
      body: JSON.stringify({
        currentPassword: staff.temporaryPassword,
        newPassword: staff.permanentPassword,
      }),
    });
    const changeRes = await changePasswordHandler(changeReq);
    expect(changeRes.status).toBe(200);
    const pwdCookie = extractCookieHeader(changeRes) || initialCookie;

    // 4. Enable TOTP
    const enableRes = await postAuthJson(
      "/api/auth/two-factor/enable",
      { password: staff.permanentPassword, method: "totp" },
      pwdCookie
    );
    expect(enableRes.status).toBe(200);
    const enableData = await enableRes.json();
    const secret = extractTotpSecret(enableData.totpURI);

    // 5. Verify TOTP to reach ACTIVE state
    const code = await createOTP(secret, { digits: 6, period: 30 }).totp();
    const verifyRes = await postAuthJson("/api/auth/two-factor/verify-totp", { code }, pwdCookie);
    expect(verifyRes.status).toBe(200);
    const activeCookie = extractCookieHeader(verifyRes) || pwdCookie;

    return {
      staff,
      provisionResult,
      activeCookie,
      headers: new Headers({ cookie: activeCookie }),
    };
  }

  it("proves SALES_AGENT role grants maker capabilities and denies checker and admin capabilities", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    expect(provisionResult.role).toBe("SALES_AGENT");

    // Allowed maker capabilities
    const draftCtx = await assertStaffPermission(headers, "offer_draft:create");
    expect(draftCtx.roleAssignment.role).toBe("SALES_AGENT");
    expect(draftCtx.grantedPermission).toBe("offer_draft:create");

    const submitCtx = await assertStaffPermission(headers, "offer_draft:submit");
    expect(submitCtx.grantedPermission).toBe("offer_draft:submit");

    const readCtx = await assertStaffPermission(headers, "staff:read");
    expect(readCtx.grantedPermission).toBe("staff:read");

    // Denied checker capabilities (403 Forbidden)
    await expect(assertStaffPermission(headers, "offer_draft:approve")).rejects.toThrow(
      AuthorizationError
    );
    try {
      await assertStaffPermission(headers, "offer_draft:approve");
    } catch (err) {
      const authErr = err as AuthorizationError;
      expect(authErr.status).toBe(403);
      expect(authErr.code).toBe("FORBIDDEN");
    }

    // Denied admin and settlement capabilities
    await expect(assertStaffPermission(headers, "payout:export")).rejects.toThrow(
      AuthorizationError
    );
    await expect(assertStaffPermission(headers, "staff:manage_roles")).rejects.toThrow(
      AuthorizationError
    );
  });

  it("proves OPS_SUPERVISOR role grants checker capabilities and denies maker draft creation", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "OPERATIONS",
      role: "OPS_SUPERVISOR",
    });

    expect(provisionResult.role).toBe("OPS_SUPERVISOR");

    // Allowed checker capabilities
    const reviewCtx = await assertStaffPermission(headers, "offer_draft:review");
    expect(reviewCtx.roleAssignment.role).toBe("OPS_SUPERVISOR");

    const approveCtx = await assertStaffPermission(headers, "offer_draft:approve");
    expect(approveCtx.grantedPermission).toBe("offer_draft:approve");

    // Denied maker creation (Separation of Duties)
    await expect(assertStaffPermission(headers, "offer_draft:create")).rejects.toThrow(
      AuthorizationError
    );
    await expect(assertStaffPermission(headers, "payout:export")).rejects.toThrow(
      AuthorizationError
    );
  });

  it("proves FINANCE_OFFICER role grants settlement capabilities and denies offer approval", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "FINANCE",
      role: "FINANCE_OFFICER",
    });

    expect(provisionResult.role).toBe("FINANCE_OFFICER");

    // Allowed settlement capabilities
    const payoutCtx = await assertStaffPermission(headers, "payout:view");
    expect(payoutCtx.grantedPermission).toBe("payout:view");

    const exportCtx = await assertStaffPermission(headers, "payout:export");
    expect(exportCtx.grantedPermission).toBe("payout:export");

    // Denied offer checker capabilities
    await expect(assertStaffPermission(headers, "offer_draft:approve")).rejects.toThrow(
      AuthorizationError
    );
  });

  it("proves PLATFORM_ADMIN grants administrative governance and strictly denies offer approval and payouts", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const prisma = getPrisma();
    const count = await prisma.internalStaffMembership.count();
    // Bootstrap must be tested on a disposable database before other suites
    // create immutable provider/fitment history. Never delete unrelated staff
    // and their referentially linked business records to make this test pass.
    expect(count).toBe(0);

    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "ADMIN",
      role: "PLATFORM_ADMIN",
      isBootstrap: true,
    });

    expect(provisionResult.role).toBe("PLATFORM_ADMIN");

    // Allowed administrative capabilities
    const manageCtx = await assertStaffPermission(headers, "staff:manage_roles");
    expect(manageCtx.roleAssignment.role).toBe("PLATFORM_ADMIN");

    const auditCtx = await assertStaffPermission(headers, "audit:read");
    expect(auditCtx.grantedPermission).toBe("audit:read");

    // Strictly denied maker-checker offer actions and payouts (Separation of Duties)
    await expect(assertStaffPermission(headers, "offer_draft:approve")).rejects.toThrow(
      AuthorizationError
    );
    await expect(assertStaffPermission(headers, "payout:export")).rejects.toThrow(
      AuthorizationError
    );
  });

  it("proves roleless staff members have NO permissions and receive 403 NO_ACTIVE_ROLE", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    // Deactivate role assignment in database
    const prisma = getPrisma();
    await prisma.internalRoleAssignment.updateMany({
      where: { staffMembership: { userId: provisionResult.userId } },
      data: { isActive: false },
    });

    try {
      await assertStaffPermission(headers, "staff:read");
      expect.unreachable("Should have thrown 403");
    } catch (err) {
      expect(err).toBeInstanceOf(AuthorizationError);
      const authErr = err as AuthorizationError;
      expect(authErr.status).toBe(403);
      expect(authErr.message).toBe("No active staff role assigned");
    }
  });

  it("proves inconsistent role assignments (> 1 active roles) fails closed with 403 INCONSISTENT_ROLES", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    // Add a conflicting active role assignment
    const prisma = getPrisma();
    const membership = await prisma.internalStaffMembership.findUnique({
      where: { userId: provisionResult.userId },
    });
    await prisma.internalRoleAssignment.create({
      data: {
        staffMembershipId: membership!.id,
        role: "OPS_SUPERVISOR",
        isActive: true,
      },
    });

    try {
      await assertStaffPermission(headers, "staff:read");
      expect.unreachable("Should have thrown 403");
    } catch (err) {
      expect(err).toBeInstanceOf(AuthorizationError);
      const authErr = err as AuthorizationError;
      expect(authErr.status).toBe(403);
      expect(authErr.message).toBe("Inconsistent role assignment state");
    }
  });

  it("proves suspended staff member is denied immediately with 403 FORBIDDEN", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    // Suspend user in database
    const prisma = getPrisma();
    await prisma.user.update({
      where: { id: provisionResult.userId },
      data: { isSuspended: true },
    });

    try {
      await assertStaffPermission(headers, "staff:read");
      expect.unreachable("Should have thrown 403");
    } catch (err) {
      expect(err).toBeInstanceOf(AuthorizationError);
      const authErr = err as AuthorizationError;
      expect(authErr.status).toBe(403);
      expect(authErr.message).toBe("Staff account is suspended or inactive");
    }
  });

  it("proves unknown permissions fail closed with 403 FORBIDDEN", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    try {
      await assertStaffPermission(headers, "arbitrary:malicious_action");
      expect.unreachable("Should have thrown 403");
    } catch (err) {
      expect(err).toBeInstanceOf(AuthorizationError);
      const authErr = err as AuthorizationError;
      expect(authErr.status).toBe(403);
      expect(authErr.message).toBe("Permission denied");
    }
  });

  it("proves assertAuthenticated returns user and session context for active staff", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const { headers, staff } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    const authCtx = await assertAuthenticated(headers);
    expect(authCtx.user.email).toBe(staff.email.toLowerCase());
    expect(authCtx.user.isSuspended).toBe(false);
    expect(authCtx.session.id).toBeDefined();
  });

  it("proves an enrolled employee's session that never passed MFA is denied", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const prisma = getPrisma();
    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });
    const userId = provisionResult.userId;

    // The real password and TOTP flow leaves its proof on the session and grants access.
    const verified = await prisma.session.findFirstOrThrow({ where: { userId } });
    expect(verified.mfaVerifiedAt).not.toBeNull();
    await expect(assertStaffPermission(headers, "staff:read")).resolves.toMatchObject({ userId });

    // The same enrolled user on a session like the one a phone OTP sign-in creates.
    const token = `no-mfa-${crypto.randomUUID()}`;
    await prisma.session.create({
      data: {
        userId,
        token,
        expiresAt: new Date(Date.now() + 86400000),
        lastActivityAt: new Date(),
      },
    });
    const cookie = createSignedSessionCookie(token);
    const unverified = new Headers({ cookie });

    await expect(assertStaffPermission(unverified, "staff:read")).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
    });
    const resolved = await resolveStaffSession(unverified);
    expect(resolved.state).toBe("MFA_VERIFICATION_REQUIRED");
    expect(resolved.canAccessStaffApp).toBe(false);
    const stepUp = await postAuthJson(
      "/api/auth/two-factor/verify-totp",
      { code: "000000" },
      cookie
    );
    expect(stepUp.status).toBe(403);
  });

  it("proves staff sessions end at their idle and absolute limits", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const prisma = getPrisma();
    const { headers, activeCookie, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });
    const session = await prisma.session.findFirstOrThrow({
      where: { userId: provisionResult.userId },
    });
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const age = (data: { createdAt?: Date; lastActivityAt?: Date }) =>
      prisma.session.update({ where: { id: session.id }, data });

    // Inside the limits, a request is allowed and records the activity.
    const staleActivity = minutesAgo(50);
    await age({ lastActivityAt: staleActivity });
    await assertStaffPermission(headers, "staff:read");
    const refreshed = await prisma.session.findUniqueOrThrow({ where: { id: session.id } });
    expect(refreshed.lastActivityAt.getTime()).toBeGreaterThan(staleActivity.getTime());

    for (const expired of [
      { lastActivityAt: minutesAgo(60) },
      { createdAt: minutesAgo(600), lastActivityAt: new Date() },
    ]) {
      await age(expired);
      await expect(assertStaffPermission(headers, "staff:read")).rejects.toMatchObject({
        status: 401,
        code: "UNAUTHENTICATED",
      });
      expect((await resolveStaffSession(headers)).rejectionReason).toBe("SESSION_EXPIRED");
      // Better Auth still considers the session live, so its own endpoints must refuse it too.
      const change = await postAuthJson(
        "/api/auth/change-password",
        { currentPassword: "unused", newPassword: "unused" },
        activeCookie
      );
      expect(change.status).toBe(401);
      expect((await change.json()).message).toBe("Session expired. Please sign in again.");
    }

    expect((await postAuthJson("/api/auth/sign-out", {}, activeCookie)).status).toBe(200);
  });

  it("proves absent session returns 401 UNAUTHENTICATED", async () => {
    try {
      await assertStaffPermission(new Headers(), "staff:read");
      expect.unreachable("Should have thrown 401");
    } catch (err) {
      expect(err).toBeInstanceOf(AuthorizationError);
      const authErr = err as AuthorizationError;
      expect(authErr.status).toBe(401);
      expect(authErr.code).toBe("UNAUTHENTICATED");
    }
  });

  it("proves audit records are written on provisioning and permission denials with domain fingerprint", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const prisma = getPrisma();
    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    // 1. Verify STAFF_PROVISIONED audit record
    const provisionAudit = await prisma.securityAuditEvent.findFirst({
      where: {
        actorUserId: provisionResult.userId,
        eventType: "STAFF_PROVISIONED",
      },
    });
    expect(provisionAudit).toBeDefined();
    expect(provisionAudit?.eventType).toBe("STAFF_PROVISIONED");
    expect((provisionAudit?.metadata as Record<string, unknown>).role).toBe("SALES_AGENT");

    // 2. Trigger permission denial
    try {
      await assertStaffPermission(headers, "payout:export");
    } catch {}

    // 3. Verify STAFF_ACCESS_DENIED audit record
    const denialAudit = await prisma.securityAuditEvent.findFirst({
      where: {
        actorUserId: provisionResult.userId,
        eventType: "STAFF_ACCESS_DENIED",
      },
      orderBy: { timestamp: "desc" },
    });
    expect(denialAudit).toBeDefined();
    expect(denialAudit?.eventType).toBe("STAFF_ACCESS_DENIED");
    expect(denialAudit?.ipFingerprint).toHaveLength(64);
    // Assert zero PII/secrets in metadata
    const metaStr = JSON.stringify(denialAudit?.metadata);
    expect(metaStr).not.toContain("password");
    expect(metaStr).not.toContain("secret");
    expect(metaStr).not.toContain("token");
    expect(metaStr).not.toContain("@");
  });

  it("proves ordinary provisioning attempting PLATFORM_ADMIN rejects with PLATFORM_ADMIN_BOOTSTRAP_ONLY", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("hacker");

    try {
      await provisionStaffMember({
        email: staff.email,
        fullName: staff.fullName,
        employeeNumber: staff.employeeNumber,
        department: "SALES",
        role: "PLATFORM_ADMIN",
        password: staff.temporaryPassword,
        isBootstrap: false,
      });
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as ProvisioningError).code).toBe("PLATFORM_ADMIN_BOOTSTRAP_ONLY");
    }
  });

  it("proves incompatible role-department pairing rejects with INCOMPATIBLE_ROLE_DEPARTMENT", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("mismatch");

    try {
      await provisionStaffMember({
        email: staff.email,
        fullName: staff.fullName,
        employeeNumber: staff.employeeNumber,
        department: "SALES",
        role: "OPS_SUPERVISOR",
        password: staff.temporaryPassword,
        isBootstrap: false,
      });
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as ProvisioningError).code).toBe("INCOMPATIBLE_ROLE_DEPARTMENT");
    }
  });

  it("proves repeated and concurrent anonymous requests produce zero database audit rows even with spoofed IPs", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const prisma = getPrisma();
    const initialCount = await prisma.securityAuditEvent.count();

    // Fire repeated and concurrent unauthenticated requests with varied caller-supplied IPs
    const anonymousRequests = Array.from({ length: 20 }, (_, idx) => {
      const headers = new Headers({
        "x-forwarded-for": `192.168.1.${idx}, 10.0.0.${idx}`,
        "user-agent": `AttackerProbe/${idx}`,
      });
      return assertStaffPermission(headers, "staff:read").catch((err) => err);
    });

    const results = await Promise.all(anonymousRequests);
    for (const res of results) {
      expect(res).toBeInstanceOf(AuthorizationError);
      expect((res as AuthorizationError).status).toBe(401);
      expect((res as AuthorizationError).code).toBe("UNAUTHENTICATED");
    }

    const finalCount = await prisma.securityAuditEvent.count();
    expect(finalCount).toBe(initialCount);
  });

  it("proves repeated and concurrent requests with a real authenticated customer session produce zero database audit rows", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const prisma = getPrisma();

    // 1. Create a real authenticated customer user (no staff membership)
    const customerId = crypto.randomUUID().slice(0, 8);
    const customerEmail = `customer_${customerId}@example.com`.toLowerCase();
    createdUserEmails.push(customerEmail);

    const customerUser = await prisma.user.create({
      data: {
        email: customerEmail,
        name: `Customer ${customerId}`,
        emailVerified: true,
      },
    });

    const sessionToken = crypto.randomUUID();
    await prisma.session.create({
      data: {
        userId: customerUser.id,
        token: sessionToken,
        expiresAt: new Date(Date.now() + 86400000),
        lastActivityAt: new Date(),
      },
    });

    const customerCookie = createSignedSessionCookie(sessionToken);
    const initialCount = await prisma.securityAuditEvent.count();

    // 2. Fire repeated and concurrent requests with this real customer session
    const customerRequests = Array.from({ length: 20 }, (_, idx) => {
      const headers = new Headers({
        cookie: customerCookie,
        "x-forwarded-for": `198.51.100.${idx}`,
        "user-agent": `CustomerFloodTest/${idx}`,
      });
      return assertStaffPermission(headers, "staff:read").catch((err) => err);
    });

    const results = await Promise.all(customerRequests);
    for (const res of results) {
      expect(res).toBeInstanceOf(AuthorizationError);
      expect((res as AuthorizationError).status).toBe(403);
      expect((res as AuthorizationError).code).toBe("FORBIDDEN");
      expect((res as AuthorizationError).message).toBe("Not authorized for staff operations");
    }

    // 3. Assert zero new audit rows persisted for non-staff user
    const finalCount = await prisma.securityAuditEvent.count();
    expect(finalCount).toBe(initialCount);
  });

  it("proves audit log strips embedded PII, credentials, URLs, and malformed targets in persisted PostgreSQL rows", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    const prisma = getPrisma();
    const { headers, provisionResult } = await provisionAndActivateStaff({
      department: "SALES",
      role: "SALES_AGENT",
    });

    // 1. Authenticated denial via DAL
    try {
      await assertStaffPermission(headers, "offer_draft:approve");
    } catch {}

    const denialEvent = await prisma.securityAuditEvent.findFirst({
      where: {
        actorUserId: provisionResult.userId,
        eventType: "STAFF_ACCESS_DENIED",
      },
      orderBy: { timestamp: "desc" },
    });

    const membership = await prisma.internalStaffMembership.findUnique({
      where: { userId: provisionResult.userId },
    });
    expect(denialEvent).toBeDefined();
    expect(denialEvent?.ipFingerprint).toHaveLength(64);
    expect(denialEvent?.targetEntity).toBe(`staff_membership:${membership!.id}`);
    const denialMeta = denialEvent?.metadata as Record<string, unknown>;
    expect(denialMeta.role).toBe("SALES_AGENT");
    expect(denialMeta.reason).toBe("PERMISSION_DENIED");
    expect(denialMeta.requiredPermission).toBe("offer_draft:approve");

    // 2. Direct logAuditEvent with malicious/untrusted payload containing PII, raw passwords, bearer tokens, URLs, unexpected fields, and malformed target
    const eventId = await logAuditEvent({
      actorUserId: provisionResult.userId,
      eventType: "STAFF_LOGIN_FAILED",
      targetEntity: "https://evil.attacker.com/malicious/path?token=secret123", // Malformed target
      ipFingerprint: createAuditFingerprint("203.0.113.195"),
      metadata: {
        reason: "INVALID_CREDENTIALS",
        failureCount: 3,
        // The following are unexpected / sensitive fields that must be dropped by schema:
        password: "SuperSecretPassword123!",
        token: "bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        email: "victim@example.com",
        secret: "sensitive-api-key",
        exception: "Error: connect ECONNREFUSED 10.0.0.1 to http://internal-db:5432",
        url: "https://evil.attacker.com",
      },
    });

    expect(eventId).toBeDefined();

    const persistedRow = await prisma.securityAuditEvent.findUnique({
      where: { id: eventId! },
    });

    expect(persistedRow).toBeDefined();
    // Malformed target must be sanitized to null
    expect(persistedRow?.targetEntity).toBeNull();
    // IP must be hashed domain fingerprint, not raw IP
    expect(persistedRow?.ipFingerprint).toHaveLength(64);
    expect(persistedRow?.ipFingerprint).not.toContain("203.0.113.195");

    // Metadata must contain ONLY allowlisted fields
    const persistedMeta = persistedRow?.metadata as Record<string, unknown>;
    expect(persistedMeta.reason).toBe("INVALID_CREDENTIALS");
    expect(persistedMeta).not.toHaveProperty("failureCount");
    expect(persistedMeta).not.toHaveProperty("password");
    expect(persistedMeta).not.toHaveProperty("token");
    expect(persistedMeta).not.toHaveProperty("email");
    expect(persistedMeta).not.toHaveProperty("secret");
    expect(persistedMeta).not.toHaveProperty("exception");
    expect(persistedMeta).not.toHaveProperty("url");

    const fullSerialized = JSON.stringify(persistedRow);
    expect(fullSerialized).not.toContain("SuperSecretPassword123!");
    expect(fullSerialized).not.toContain("bearer");
    expect(fullSerialized).not.toContain("victim@example.com");
    expect(fullSerialized).not.toContain("sensitive-api-key");
    expect(fullSerialized).not.toContain("ECONNREFUSED");
    expect(fullSerialized).not.toContain("evil.attacker.com");
  });

  it("proves provisioning replay with exactly one matching active role is idempotent", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("replay_match");

    const res1 = await provisionStaffMember({
      email: staff.email,
      fullName: staff.fullName,
      employeeNumber: staff.employeeNumber,
      department: "SALES",
      role: "SALES_AGENT",
      password: staff.temporaryPassword,
    });
    expect(res1.idempotent).toBe(false);

    const res2 = await provisionStaffMember({
      email: staff.email,
      fullName: staff.fullName,
      employeeNumber: staff.employeeNumber,
      department: "SALES",
      role: "SALES_AGENT",
      password: staff.temporaryPassword,
    });
    expect(res2.idempotent).toBe(true);
    expect(res2.userId).toBe(res1.userId);
  });

  it("proves provisioning replay rejects with STAFF_ROLE_RECONCILIATION_REQUIRED when zero active roles exist", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("replay_zero_roles");

    const res = await provisionStaffMember({
      email: staff.email,
      fullName: staff.fullName,
      employeeNumber: staff.employeeNumber,
      department: "OPERATIONS",
      role: "OPS_SUPERVISOR",
      password: staff.temporaryPassword,
    });

    const prisma = getPrisma();
    // Deactivate all roles for this membership
    await prisma.internalRoleAssignment.updateMany({
      where: { staffMembership: { userId: res.userId } },
      data: { isActive: false },
    });

    try {
      await provisionStaffMember({
        email: staff.email,
        fullName: staff.fullName,
        employeeNumber: staff.employeeNumber,
        department: "OPERATIONS",
        role: "OPS_SUPERVISOR",
        password: staff.temporaryPassword,
      });
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as ProvisioningError).code).toBe("STAFF_ROLE_RECONCILIATION_REQUIRED");
    }
  });

  it("proves provisioning replay rejects with STAFF_MULTIPLE_ACTIVE_ROLES when multiple active roles exist", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("replay_multi_roles");

    const res = await provisionStaffMember({
      email: staff.email,
      fullName: staff.fullName,
      employeeNumber: staff.employeeNumber,
      department: "OPERATIONS",
      role: "OPS_SUPERVISOR",
      password: staff.temporaryPassword,
    });

    const prisma = getPrisma();
    const membership = await prisma.internalStaffMembership.findUnique({
      where: { userId: res.userId },
    });
    // Insert an extra active role assignment
    await prisma.internalRoleAssignment.create({
      data: {
        staffMembershipId: membership!.id,
        role: "FINANCE_OFFICER",
        isActive: true,
        assignedBy: "TEST_INJECTION",
      },
    });

    try {
      await provisionStaffMember({
        email: staff.email,
        fullName: staff.fullName,
        employeeNumber: staff.employeeNumber,
        department: "OPERATIONS",
        role: "OPS_SUPERVISOR",
        password: staff.temporaryPassword,
      });
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as ProvisioningError).code).toBe("STAFF_MULTIPLE_ACTIVE_ROLES");
    }
  });

  it("proves provisioning replay rejects with IDENTITY_CONFLICT when single active role differs from requested", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("replay_role_conflict");

    const res = await provisionStaffMember({
      email: staff.email,
      fullName: staff.fullName,
      employeeNumber: staff.employeeNumber,
      department: "OPERATIONS",
      role: "OPS_SUPERVISOR",
      password: staff.temporaryPassword,
    });

    // Directly alter the active role in database to a different role
    const prisma = getPrisma();
    await prisma.internalRoleAssignment.updateMany({
      where: { staffMembership: { userId: res.userId } },
      data: { role: "SALES_AGENT" },
    });

    // Attempt replay with original operational attributes
    try {
      await provisionStaffMember({
        email: staff.email,
        fullName: staff.fullName,
        employeeNumber: staff.employeeNumber,
        department: "OPERATIONS",
        role: "OPS_SUPERVISOR",
        password: staff.temporaryPassword,
      });
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ProvisioningError);
      expect((err as ProvisioningError).code).toBe("IDENTITY_CONFLICT");
    }
  });

  it("proves post-commit response loss reconciles successfully without destroying committed state", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("post_commit_reconcile");

    // Call with _testPostCommitError to simulate network disconnect immediately following transaction commit
    const res = await provisionStaffMember(
      {
        email: staff.email,
        fullName: staff.fullName,
        employeeNumber: staff.employeeNumber,
        department: "SALES",
        role: "SALES_AGENT",
        password: staff.temporaryPassword,
      },
      { _testPostCommitError: true }
    );

    // Must return reconciled success
    expect(res.success).toBe(true);
    expect(res.employeeNumber).toBe(staff.employeeNumber);
    expect(res.role).toBe("SALES_AGENT");

    // Directly assert in PostgreSQL that user, membership, role assignment, and audit records were NOT cascade deleted
    const prisma = getPrisma();
    const user = await prisma.user.findUnique({
      where: { id: res.userId },
    });
    expect(user).toBeDefined();
    expect(user?.email).toBe(staff.email.toLowerCase());

    const membership = await prisma.internalStaffMembership.findUnique({
      where: { userId: res.userId },
    });
    expect(membership).toBeDefined();
    expect(membership?.employeeNumber).toBe(staff.employeeNumber);

    const roles = await prisma.internalRoleAssignment.findMany({
      where: { staffMembershipId: membership!.id, isActive: true },
    });
    expect(roles).toHaveLength(1);
    expect(roles[0].role).toBe("SALES_AGENT");

    const audit = await prisma.securityAuditEvent.findFirst({
      where: { actorUserId: res.userId, eventType: "STAFF_PROVISIONED" },
    });
    expect(audit).toBeDefined();
    expect(audit?.targetEntity).toBe(`staff_membership:${membership!.id}`);
  });

  it("proves in-flight transaction with indeterminate error preserves user without deletion even when initial query finds zero rows", async () => {
    if (!isDbReachable) {
      throw new Error("PostgreSQL integration service is unavailable. Run 'npm run db:test:up'.");
    }

    await ensureBootstrapped();
    const staff = generateStaffData("inflight_preserve");

    let resolvePause: () => void;
    const pausePromise = new Promise<void>((r) => {
      resolvePause = r;
    });

    let resolveReachedPause: () => void;
    const reachedPausePromise = new Promise<void>((r) => {
      resolveReachedPause = r;
    });

    // 1. Launch provisioning with controlled in-flight commit hook
    const provisioningPromise = provisionStaffMember(
      {
        email: staff.email,
        fullName: staff.fullName,
        employeeNumber: staff.employeeNumber,
        department: "OPERATIONS",
        role: "OPS_SUPERVISOR",
        password: staff.temporaryPassword,
      },
      {
        _testInFlightCommit: {
          pauseBeforeCommit: async () => {
            resolveReachedPause();
            await pausePromise;
          },
          waitForPause: async () => {
            await reachedPausePromise;
          },
        },
      }
    );

    // 2. Assert provisionStaffMember throws PROVISIONING_AMBIGUOUS_STATE
    // While transaction was paused uncommitted, reconciliation query saw 0 rows.
    // Because rollback was NOT positively known, automated cleanup did NOT delete the user.
    try {
      await provisioningPromise;
      expect.unreachable("Should have thrown ProvisioningOperationalError");
    } catch (err) {
      expect(err).toBeInstanceOf(ProvisioningOperationalError);
      const opErr = err as ProvisioningOperationalError;
      expect(opErr.code).toBe("PROVISIONING_AMBIGUOUS_STATE");
      // Assert error message is sanitized and opaque with zero database exception details
      expect(opErr.message).not.toContain("Error:");
      expect(opErr.message).not.toContain("Prisma");
      expect(opErr.message).not.toContain("SELECT");
      expect(opErr.message).not.toContain("INDETERMINATE_IN_FLIGHT_TRANSACTION_ERROR");
    }

    // 3. Resume the in-flight transaction to allow it to commit to PostgreSQL
    resolvePause!();

    // Small delay to allow the background transaction commit to complete
    await new Promise((r) => setTimeout(r, 200));

    // 4. Directly inspect final PostgreSQL state:
    // Assert user, membership, role assignment, and audit records exist and were NOT cascade-deleted
    const prisma = getPrisma();
    const user = await prisma.user.findUnique({
      where: { email: staff.email.toLowerCase() },
    });
    expect(user).toBeDefined();

    const membership = await prisma.internalStaffMembership.findUnique({
      where: { userId: user!.id },
    });
    expect(membership).toBeDefined();
    expect(membership?.employeeNumber).toBe(staff.employeeNumber);

    const roles = await prisma.internalRoleAssignment.findMany({
      where: { staffMembershipId: membership!.id, isActive: true },
    });
    expect(roles).toHaveLength(1);
    expect(roles[0].role).toBe("OPS_SUPERVISOR");

    const audit = await prisma.securityAuditEvent.findFirst({
      where: { actorUserId: user!.id, eventType: "STAFF_PROVISIONED" },
    });
    expect(audit).toBeDefined();
    expect(audit?.targetEntity).toBe(`staff_membership:${membership!.id}`);
  });
});
