import { isIP } from "node:net";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { getPrisma } from "./db";
import { getServerEnv } from "./env";

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

const MAX_FORWARDED_HEADER_LENGTH = 512;
const MAX_FORWARDED_ENTRIES = 20;

/**
 * Resolves the client IP address safely according to TRUSTED_PROXY_HOPS.
 *
 * Security Invariants:
 * - When TRUSTED_PROXY_HOPS === 0 (direct/untrusted ingress):
 *   Both X-Forwarded-For and X-Real-IP are strictly IGNORED and NEVER returned.
 *   Returns safe fallback "127.0.0.1".
 * - When TRUSTED_PROXY_HOPS > 0:
 *   Bounds header length (<= 512) and entry count (<= 20).
 *   Picks the IP at `entries.length - trustedHops` from the right boundary.
 *   Validates address strictly with node:net `isIP`.
 *   Falls back to "127.0.0.1" if unparseable, invalid, or shorter than trustedHops.
 *
 * This is the ONLY approved client-IP resolver. Never read X-Forwarded-For or
 * X-Real-IP directly: doing so ignores TRUSTED_PROXY_HOPS and accepts a spoofed
 * value from any caller.
 */
export function resolveClientIpFromHeaders(headers: Headers): string {
  const env = getServerEnv();
  const trustedHops = env.TRUSTED_PROXY_HOPS;

  // In untrusted/direct mode, strictly ignore both X-Forwarded-For and X-Real-IP
  if (trustedHops <= 0) {
    return "127.0.0.1";
  }

  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    if (forwarded.length > MAX_FORWARDED_HEADER_LENGTH) {
      return "127.0.0.1";
    }

    const parts = forwarded
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (parts.length > MAX_FORWARDED_ENTRIES || parts.length === 0) {
      return "127.0.0.1";
    }

    // Fewer entries than trusted hops means the chain is shorter than the proxy
    // topology promises: the leftmost entry is then attacker-supplied rather than
    // appended by a trusted proxy, so refuse it instead of falling back to it.
    if (parts.length < trustedHops) {
      return "127.0.0.1";
    }

    const candidate = parts[parts.length - trustedHops];

    if (candidate && isIP(candidate) !== 0) {
      return candidate;
    }
    return "127.0.0.1";
  }

  const realIp = headers.get("x-real-ip");
  if (realIp) {
    const trimmed = realIp.trim();
    if (trimmed.length <= 45 && isIP(trimmed) !== 0) {
      return trimmed;
    }
  }

  return "127.0.0.1";
}

/**
 * Request-scoped convenience wrapper over `resolveClientIpFromHeaders`.
 */
export function getClientIp(req: NextRequest): string {
  return resolveClientIpFromHeaders(req.headers);
}

/**
 * The part of an address that identifies one connection, for use as a limit key.
 *
 * An IPv6 customer is handed a whole /64 and can use any address in it, so counting single
 * addresses would let one machine reset its own limits. IPv4 addresses, including ones
 * written in IPv6 form, are returned as they are.
 */
function limitScopeForIp(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  let canonical: string;
  try {
    canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip;
  }
  const [head, tail] = canonical.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") return ip;
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * Hashes a normalized IP address to produce a safe, fixed-length rate-limit key token.
 */
export function hashIpAddress(ip: string): string {
  return crypto
    .createHash("sha256")
    .update(`ip:v1:${limitScopeForIp(ip.trim().toLowerCase())}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Hashes a normalized email address using HMAC-SHA256 to produce a non-reversible,
 * domain-separated lookup token for account-level rate limiting without logging or
 * persisting plaintext email addresses.
 */
export function hashEmailIdentifier(email: string, secretKey: string): string {
  const normalized = email.trim().toLowerCase();
  return crypto
    .createHmac("sha256", secretKey)
    .update(`staff-email-rate-limit:v1\0${normalized}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * PostgreSQL atomic fixed-window rate limiter.
 *
 * Utilizes atomic INSERT ... ON CONFLICT ("key") DO UPDATE RETURNING points, expireAt.
 * The columns hold UTC without a zone, so the clock is converted explicitly: comparing a bare NOW()
 * would use the database session's time zone and, in Cairo's, treat every window as expired.
 * Guaranteed zero read-modify-write race conditions even under extreme concurrency.
 */
export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number
): Promise<RateLimitResult> {
  const prisma = getPrisma();
  const now = new Date();
  const nextExpireAt = new Date(now.getTime() + windowSeconds * 1000);

  // Atomic PostgreSQL upsert returning exact serialized counter
  const result = await prisma.$queryRaw<Array<{ points: number; expireAt: Date }>>`
    INSERT INTO "rate_limit_bucket" ("key", "points", "expireAt", "createdAt", "updatedAt")
    VALUES (${key}, 1, ${nextExpireAt}, (NOW() AT TIME ZONE 'UTC'), (NOW() AT TIME ZONE 'UTC'))
    ON CONFLICT ("key") DO UPDATE
    SET "points" = CASE
        WHEN "rate_limit_bucket"."expireAt" <= (NOW() AT TIME ZONE 'UTC') THEN 1
        ELSE "rate_limit_bucket"."points" + 1
    END,
    "expireAt" = CASE
        WHEN "rate_limit_bucket"."expireAt" <= (NOW() AT TIME ZONE 'UTC') THEN ${nextExpireAt}
        ELSE "rate_limit_bucket"."expireAt"
    END,
    "updatedAt" = (NOW() AT TIME ZONE 'UTC')
    RETURNING "points", "expireAt";
  `;

  if (!result || result.length === 0) {
    // Failsafe fallback
    return { allowed: false, retryAfterSeconds: windowSeconds };
  }

  const { points, expireAt } = result[0];

  if (points <= limit) {
    return {
      allowed: true,
      retryAfterSeconds: 0,
    };
  }

  const remainingMs = Math.max(0, new Date(expireAt).getTime() - Date.now());
  const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));

  return {
    allowed: false,
    retryAfterSeconds,
  };
}

/**
 * Reads a fixed-window counter WITHOUT consuming from it.
 *
 * For budgets that must only be charged when the metered action actually happens
 * (an SMS dispatch, say), so that requests rejected earlier in the pipeline do not
 * silently eat the allowance. Pair it with `checkRateLimit` at the point of the
 * action itself, which performs the atomic consume and settles any race.
 *
 * An expired or absent bucket reports the full budget as available.
 */
export async function peekRateLimit(key: string, limit: number): Promise<RateLimitResult> {
  const prisma = getPrisma();

  const rows = await prisma.$queryRaw<Array<{ points: number; expireAt: Date }>>`
    SELECT "points", "expireAt" FROM "rate_limit_bucket"
    WHERE "key" = ${key} AND "expireAt" > (NOW() AT TIME ZONE 'UTC')
    LIMIT 1
  `;

  if (!rows || rows.length === 0) {
    return { allowed: true, retryAfterSeconds: 0 };
  }

  const { points, expireAt } = rows[0];

  if (points < limit) {
    return { allowed: true, retryAfterSeconds: 0 };
  }

  const remainingMs = Math.max(0, new Date(expireAt).getTime() - Date.now());
  return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
}
