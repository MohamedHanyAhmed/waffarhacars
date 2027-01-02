import crypto from "node:crypto";
import { getPrisma } from "../db";
import { getServerEnv } from "../env";
import { checkRateLimit, peekRateLimit } from "../rate-limit";
import { getSmsAdapter } from "../sms/factory";
import { OtpPurpose, OtpChallengeStatus, type OtpChallenge } from "@/generated/prisma/client";

export const OTP_VALIDITY_SECONDS = 180;
export const OTP_COOLDOWN_SECONDS = 60;
export const OTP_MAX_ATTEMPTS = 3;
export const OTP_LOCKOUT_SECONDS = 900; // 15 minutes bounded lockout
export const OTP_SMS_BUDGET_WINDOW_SECONDS = 86400; // rolling 24h spend window

/** Rate-limit bucket key for the per-number daily SMS budget. */
export function phoneSmsBudgetKey(phoneLookupHash: string): string {
  return `sms:phone:24h:${phoneLookupHash}`;
}

/**
 * Rate-limit bucket key for the platform-wide daily SMS budget.
 * A single shared key is deliberate: it bounds total aggregator spend when an
 * attacker rotates through numbers, which per-number limits cannot do.
 */
export const GLOBAL_SMS_BUDGET_KEY = "sms:global:24h";

/** Rate-limit bucket key for one address's daily SMS budget, for all numbers or just one. */
export function ipSmsBudgetKey(hashedIp: string, phoneLookupHash?: string): string {
  return phoneLookupHash ? `sms:ip:24h:${hashedIp}:${phoneLookupHash}` : `sms:ip:24h:${hashedIp}`;
}

/**
 * Codes one address may cause for one number per day. Below the number's own daily cap, so a
 * stranger working from a single address cannot use up the owner's whole allowance.
 */
export const MAX_DAILY_CODES_PER_IP_AND_PHONE = 6;

export function getOtpDispatchTimeoutMs(): number {
  return getServerEnv().OTP_DISPATCH_TIMEOUT_MS;
}

export class ControlledCasLostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlledCasLostError";
  }
}

export type RequestOtpResult =
  | { success: true; cooldownSeconds: number }
  | { success: false; error: "COOLDOWN_ACTIVE"; retryAfterSeconds: number }
  | { success: false; error: "PHONE_LOCKED"; retryAfterSeconds: number }
  | { success: false; error: "SMS_DELIVERY_FAILED"; errorCategory?: string }
  | { success: false; error: "DISPATCH_SUPERSEDED" }
  | { success: false; error: "DISPATCH_LOST_RACE" }
  | { success: false; error: "DISPATCH_DISABLED" }
  | { success: false; error: "PHONE_DAILY_CAP_REACHED"; retryAfterSeconds: number }
  | { success: false; error: "IP_DAILY_CAP_REACHED"; retryAfterSeconds: number }
  | { success: false; error: "GLOBAL_DAILY_CAP_REACHED"; retryAfterSeconds: number };

export type VerifyOtpResult =
  | { success: true }
  | {
      success: false;
      error: "NO_ACTIVE_CHALLENGE" | "CHALLENGE_EXPIRED" | "ATTEMPTS_EXHAUSTED" | "INVALID_CODE";
      remainingAttempts?: number;
      lockoutSeconds?: number;
    };

/**
 * Acquires a 64-bit transaction-scoped advisory lock for the given phone lookup hash.
 * Uses hashtextextended(..., 0) to produce a 64-bit bigint, preventing 32-bit hashtext collisions.
 */
export async function acquirePhoneOtpAdvisoryLock(
  tx: { $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> },
  phoneLookupHash: string
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`waffarhacars_otp:${phoneLookupHash}`}, 0));`;
}

/**
 * Computes HMAC-SHA-256 digest of an OTP code using dedicated OTP pepper secret.
 */
export function computeCodeHash(code: string, secret?: string): string {
  const pepper = secret || getServerEnv().OTP_PEPPER_SECRET;
  if (!pepper) {
    throw new Error("Configuration error: OTP_PEPPER_SECRET is required.");
  }
  return crypto.createHmac("sha256", pepper).update(`otp-code:v1\0${code}`).digest("hex");
}

/**
 * Computes non-reversible HMAC-SHA-256 digest of canonical E.164 phone for indexed lookup.
 */
export function computePhoneLookupHash(canonicalE164: string, secret?: string): string {
  const key = secret || getServerEnv().PHONE_LOOKUP_HMAC_KEY;
  if (!key) {
    throw new Error("Configuration error: PHONE_LOOKUP_HMAC_KEY is required.");
  }
  return crypto.createHmac("sha256", key).update(`phone-lookup:v1\0${canonicalE164}`).digest("hex");
}

/**
 * Generates deterministic placeholder email address with reserved .invalid domain (RFC 2606).
 */
export function generatePlaceholderEmail(canonicalE164: string, secret?: string): string {
  const key = secret || getServerEnv().PHONE_ALIAS_HMAC_KEY;
  if (!key) {
    throw new Error("Configuration error: PHONE_ALIAS_HMAC_KEY is required.");
  }
  const digest = crypto
    .createHmac("sha256", key)
    .update(`phone-alias:v1\0${canonicalE164}`)
    .digest("hex")
    .slice(0, 32);
  return `phone_${digest}@phone.waffarhacars.invalid`;
}

/**
 * Generates a cryptographically secure 6-digit decimal string.
 */
export function generateOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

/**
 * Requests and dispatches an OTP challenge synchronously.
 *
 * Concurrency & Safety Guarantees:
 * 1. Acquires a PostgreSQL transaction-scoped 64-bit advisory lock on hashtextextended('waffarhacars_otp:' || phoneLookupHash, 0).
 * 2. Checks for locked challenges (bounded 15m lockout) and active cooldown.
 * 3. Never mutates the existing ACTIVE challenge during preparation or dispatch.
 * 4. Verification of the prior ACTIVE challenge remains fully available while replacement send is in flight.
 * 5. Recovers stale PENDING challenges before creating a new PENDING row.
 * 6. Dispatches SMS synchronously with AbortSignal, AbortController, and timeout cleanup.
 * 7. On confirmed delivery -> atomically supersedes previous ACTIVE and promotes PENDING to ACTIVE.
 * 8. On confirmed failure -> marks PENDING as DELIVERY_FAILED; previous ACTIVE remains untouched.
 * 9. On timeout/unknown -> marks PENDING as DELIVERY_UNKNOWN; previous ACTIVE remains untouched.
 */
export async function requestOtpChallenge(
  canonicalE164: string,
  purpose: OtpPurpose = OtpPurpose.CUSTOMER_AUTH,
  options?: { timeoutMs?: number; hashedIp?: string }
): Promise<RequestOtpResult> {
  const prisma = getPrisma();
  const env = getServerEnv();
  const phoneLookupHash = computePhoneLookupHash(canonicalE164);
  const now = new Date();
  const dispatchTimeoutMs = options?.timeoutMs ?? getOtpDispatchTimeoutMs();

  // Operational kill switch: stop all dispatch without a redeploy.
  if (!env.OTP_SMS_DISPATCH_ENABLED) {
    return { success: false, error: "DISPATCH_DISABLED" };
  }

  // Phase 0: SMS spend budgets, read-only.
  //
  // These are checked before a challenge row is allocated so that a capped request
  // neither burns a challenge slot nor starts a cooldown, and they are only charged
  // later, immediately before the aggregator call (Phase 1b). Requests rejected in
  // between for cooldown or lockout therefore cost no budget.
  const globalBudget = await peekRateLimit(GLOBAL_SMS_BUDGET_KEY, env.OTP_SMS_GLOBAL_DAILY_CAP);
  if (!globalBudget.allowed) {
    console.error(
      JSON.stringify({
        event: "otp_global_sms_cap_reached",
        cap: env.OTP_SMS_GLOBAL_DAILY_CAP,
        retryAfterSeconds: globalBudget.retryAfterSeconds,
        timestamp: new Date().toISOString(),
      })
    );
    return {
      success: false,
      error: "GLOBAL_DAILY_CAP_REACHED",
      retryAfterSeconds: globalBudget.retryAfterSeconds,
    };
  }

  const phoneBudget = await peekRateLimit(
    phoneSmsBudgetKey(phoneLookupHash),
    env.OTP_SMS_DAILY_CAP_PER_PHONE
  );
  if (!phoneBudget.allowed) {
    return {
      success: false,
      error: "PHONE_DAILY_CAP_REACHED",
      retryAfterSeconds: phoneBudget.retryAfterSeconds,
    };
  }

  const ipBudgets = options?.hashedIp
    ? [
        {
          key: ipSmsBudgetKey(options.hashedIp, phoneLookupHash),
          cap: MAX_DAILY_CODES_PER_IP_AND_PHONE,
        },
        { key: ipSmsBudgetKey(options.hashedIp), cap: env.OTP_SMS_DAILY_CAP_PER_IP },
      ]
    : [];
  for (const { key, cap } of ipBudgets) {
    const budget = await peekRateLimit(key, cap);
    if (!budget.allowed) {
      return {
        success: false,
        error: "IP_DAILY_CAP_REACHED",
        retryAfterSeconds: budget.retryAfterSeconds,
      };
    }
  }

  const code = generateOtpCode();
  const codeHash = computeCodeHash(code);

  // Phase 1: Allocate challenge in PENDING state under transaction advisory lock
  type PreparationResult =
    | { action: "REJECT"; result: RequestOtpResult }
    | {
        action: "PROCEED";
        pendingId: string;
        dispatchId: string;
        previousActiveId: string | null;
        message: string;
      };

  const prep = await prisma.$transaction(async (tx): Promise<PreparationResult> => {
    // 1. Transaction-scoped 64-bit advisory lock on phone hash
    await acquirePhoneOtpAdvisoryLock(tx, phoneLookupHash);

    // 2. Check for active lockout
    const lockedRecords = await tx.$queryRaw<OtpChallenge[]>`
      SELECT * FROM "otp_challenge"
      WHERE "phoneLookupHash" = ${phoneLookupHash}
        AND "purpose" = ${purpose}::"OtpPurpose"
        AND "status" = ${OtpChallengeStatus.LOCKED}::"OtpChallengeStatus"
        AND "lockoutUntil" > ${now}
      ORDER BY "lockoutUntil" DESC
      LIMIT 1
    `;

    if (lockedRecords.length > 0 && lockedRecords[0].lockoutUntil) {
      const remainingMs = lockedRecords[0].lockoutUntil.getTime() - now.getTime();
      return {
        action: "REJECT",
        result: {
          success: false,
          error: "PHONE_LOCKED",
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
        },
      };
    }

    // 3. Stale-PENDING recovery: Recover any PENDING challenges whose dispatch lease expired
    await tx.otpChallenge.updateMany({
      where: {
        phoneLookupHash,
        purpose,
        status: OtpChallengeStatus.PENDING,
        dispatchLeaseExpiresAt: { lte: now },
      },
      data: {
        status: OtpChallengeStatus.DELIVERY_UNKNOWN,
        dispatchLeaseExpiresAt: null,
        updatedAt: now,
      },
    });

    // 4. Check for active (in-flight) PENDING challenge
    const pendingRecords = await tx.$queryRaw<OtpChallenge[]>`
      SELECT * FROM "otp_challenge"
      WHERE "phoneLookupHash" = ${phoneLookupHash}
        AND "purpose" = ${purpose}::"OtpPurpose"
        AND "status" = ${OtpChallengeStatus.PENDING}::"OtpChallengeStatus"
        AND ("dispatchLeaseExpiresAt" IS NULL OR "dispatchLeaseExpiresAt" > ${now})
      LIMIT 1
      FOR UPDATE
    `;

    if (pendingRecords.length > 0) {
      const remainingMs = Math.max(
        1000,
        (pendingRecords[0].dispatchLeaseExpiresAt?.getTime() ?? now.getTime() + 5000) -
          now.getTime()
      );
      return {
        action: "REJECT",
        result: {
          success: false,
          error: "COOLDOWN_ACTIVE",
          retryAfterSeconds: Math.ceil(remainingMs / 1000),
        },
      };
    }

    // 5. Query existing ACTIVE challenge (separate query from PENDING)
    const activeRecords = await tx.$queryRaw<OtpChallenge[]>`
      SELECT * FROM "otp_challenge"
      WHERE "phoneLookupHash" = ${phoneLookupHash}
        AND "purpose" = ${purpose}::"OtpPurpose"
        AND "status" = ${OtpChallengeStatus.ACTIVE}::"OtpChallengeStatus"
        AND "expiresAt" > ${now}
      ORDER BY "createdAt" DESC
      LIMIT 1
      FOR UPDATE
    `;

    const existingActive = activeRecords[0];

    let previousAttemptCount = 0;
    let sendCount = 1;
    let previousActiveId: string | null = null;

    if (existingActive) {
      // Check cooldown
      if (existingActive.cooldownUntil > now) {
        const remainingMs = existingActive.cooldownUntil.getTime() - now.getTime();
        return {
          action: "REJECT",
          result: {
            success: false,
            error: "COOLDOWN_ACTIVE",
            retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
          },
        };
      }

      previousAttemptCount = existingActive.failedAttemptCount;
      sendCount = existingActive.sendCount + 1;
      previousActiveId = existingActive.id;
    }

    // Stable dispatchId derived from lookup hash and sequence
    const dispatchId = crypto
      .createHmac("sha256", phoneLookupHash)
      .update(`dispatch:${now.getTime()}:${sendCount}`)
      .digest("hex")
      .slice(0, 32);

    const message = `رمز التحقق الخاص بك في وفّرها كارز هو: ${code}. صالح لمدة 3 دقائق. لا تشاركه مع أحد.`;
    const dispatchLeaseExpiresAt = new Date(now.getTime() + dispatchTimeoutMs + 2000);

    // Create separate PENDING challenge record.
    // NOTE: The existing ACTIVE challenge is deliberately NOT modified here.
    // Its verification remains active while SMS dispatch is in-flight.
    const created = await tx.otpChallenge.create({
      data: {
        phoneLookupHash,
        purpose,
        status: OtpChallengeStatus.PENDING,
        codeHash,
        dispatchId,
        expiresAt: new Date(now.getTime() + OTP_VALIDITY_SECONDS * 1000),
        cooldownUntil: new Date(now.getTime() + OTP_COOLDOWN_SECONDS * 1000),
        dispatchLeaseExpiresAt,
        failedAttemptCount: previousAttemptCount, // Preserve failure budget across resends
        sendCount,
      },
    });

    return {
      action: "PROCEED",
      pendingId: created.id,
      dispatchId,
      previousActiveId,
      message,
    };
  });

  if (prep.action === "REJECT") {
    return prep.result;
  }

  // Phase 1b: Charge the SMS budgets now that a dispatch is certain.
  //
  // This is the atomic consume that settles races against the Phase 0 peek. On
  // rejection the allocated PENDING challenge is retired as SUPERSEDED so it does
  // not hold the unique constraint slot or block the next request; the previous
  // ACTIVE challenge is deliberately left untouched and stays verifiable.
  const retirePendingForBudget = async (): Promise<void> => {
    await prisma.otpChallenge.updateMany({
      where: {
        id: prep.pendingId,
        dispatchId: prep.dispatchId,
        status: OtpChallengeStatus.PENDING,
      },
      data: {
        status: OtpChallengeStatus.SUPERSEDED,
        dispatchLeaseExpiresAt: null,
        updatedAt: new Date(),
      },
    });
  };

  // The address's own budgets first, so a refused address costs the shared ones nothing.
  for (const { key, cap } of ipBudgets) {
    const charge = await checkRateLimit(key, cap, OTP_SMS_BUDGET_WINDOW_SECONDS);
    if (!charge.allowed) {
      await retirePendingForBudget();
      return {
        success: false,
        error: "IP_DAILY_CAP_REACHED",
        retryAfterSeconds: charge.retryAfterSeconds,
      };
    }
  }

  const globalCharge = await checkRateLimit(
    GLOBAL_SMS_BUDGET_KEY,
    env.OTP_SMS_GLOBAL_DAILY_CAP,
    OTP_SMS_BUDGET_WINDOW_SECONDS
  );
  if (!globalCharge.allowed) {
    await retirePendingForBudget();
    console.error(
      JSON.stringify({
        event: "otp_global_sms_cap_reached",
        cap: env.OTP_SMS_GLOBAL_DAILY_CAP,
        retryAfterSeconds: globalCharge.retryAfterSeconds,
        timestamp: new Date().toISOString(),
      })
    );
    return {
      success: false,
      error: "GLOBAL_DAILY_CAP_REACHED",
      retryAfterSeconds: globalCharge.retryAfterSeconds,
    };
  }

  const phoneCharge = await checkRateLimit(
    phoneSmsBudgetKey(phoneLookupHash),
    env.OTP_SMS_DAILY_CAP_PER_PHONE,
    OTP_SMS_BUDGET_WINDOW_SECONDS
  );
  if (!phoneCharge.allowed) {
    await retirePendingForBudget();
    return {
      success: false,
      error: "PHONE_DAILY_CAP_REACHED",
      retryAfterSeconds: phoneCharge.retryAfterSeconds,
    };
  }

  // Phase 2: Synchronous SMS Delivery with AbortController, timeout, and signal cancellation
  const adapter = getSmsAdapter();
  const abortController = new AbortController();
  let timeoutHandle: NodeJS.Timeout | undefined;
  let outcome:
    | { type: "SUCCESS" }
    | { type: "FAILURE"; errorCategory?: string }
    | { type: "UNKNOWN"; errorCategory: "GATEWAY_TIMEOUT" | "NETWORK_ERROR" };

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        abortController.abort();
        reject(new Error("SMS Gateway timeout"));
      }, dispatchTimeoutMs);
    });

    const sendPromise = adapter.send({
      toCanonicalE164: canonicalE164,
      message: prep.message,
      idempotencyKey: prep.dispatchId,
      timeoutMs: dispatchTimeoutMs,
      signal: abortController.signal,
    });

    const sendResult = await Promise.race([sendPromise, timeoutPromise]);
    if (sendResult && sendResult.success) {
      outcome = { type: "SUCCESS" };
    } else {
      outcome = {
        type: "FAILURE",
        errorCategory: sendResult?.errorCategory || "PROVIDER_UNAVAILABLE",
      };
    }
  } catch (err: unknown) {
    const isTimeout =
      abortController.signal.aborted ||
      ((err as Error)?.message?.toLowerCase().includes("timeout") ?? false);
    if (isTimeout) {
      outcome = { type: "UNKNOWN", errorCategory: "GATEWAY_TIMEOUT" };
    } else {
      outcome = { type: "UNKNOWN", errorCategory: "NETWORK_ERROR" };
    }
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }

  // Phase 3: Transition state based on synchronous delivery result under 64-bit advisory lock
  try {
    return await prisma.$transaction(async (tx): Promise<RequestOtpResult> => {
      await acquirePhoneOtpAdvisoryLock(tx, phoneLookupHash);

      if (outcome.type === "SUCCESS") {
        // 1. Confirm ownership of PENDING challenge using SELECT ... FOR UPDATE
        const pendingRecords = await tx.$queryRaw<OtpChallenge[]>`
          SELECT * FROM "otp_challenge"
          WHERE "id" = ${prep.pendingId}::uuid
            AND "dispatchId" = ${prep.dispatchId}
            AND "status" = ${OtpChallengeStatus.PENDING}::"OtpChallengeStatus"
          LIMIT 1
          FOR UPDATE
        `;

        const pendingRecord = pendingRecords[0];
        if (!pendingRecord) {
          // Ownership lost (e.g. lease expired and recovered by another worker)
          // Do not mutate previous ACTIVE challenge or DB state
          return {
            success: false,
            error: "DISPATCH_LOST_RACE",
          };
        }

        // 2. Re-read and evaluate previous challenge under the advisory lock
        let finalFailedAttemptCount = pendingRecord.failedAttemptCount;

        if (prep.previousActiveId) {
          const prevRecords = await tx.$queryRaw<OtpChallenge[]>`
            SELECT * FROM "otp_challenge"
            WHERE "id" = ${prep.previousActiveId}::uuid
            LIMIT 1
            FOR UPDATE
          `;
          const prev = prevRecords[0];

          if (!prev) {
            // Previous challenge missing (e.g. purged)
          } else if (prev.status === OtpChallengeStatus.LOCKED) {
            // Previous challenge reached maximum attempts and became LOCKED while replacement was in-flight.
            // Terminally invalidate pending challenge and preserve phone lockout.
            await tx.otpChallenge.update({
              where: { id: prep.pendingId },
              data: {
                status: OtpChallengeStatus.SUPERSEDED,
                dispatchLeaseExpiresAt: null,
                updatedAt: new Date(),
              },
            });

            const remainingMs = Math.max(
              1000,
              (prev.lockoutUntil?.getTime() ?? Date.now() + OTP_LOCKOUT_SECONDS * 1000) - Date.now()
            );
            return {
              success: false,
              error: "PHONE_LOCKED",
              retryAfterSeconds: Math.ceil(remainingMs / 1000),
            };
          } else if (prev.status === OtpChallengeStatus.CONSUMED) {
            // Previous challenge was consumed while replacement was in flight.
            // Terminally mark pending as SUPERSEDED.
            await tx.otpChallenge.update({
              where: { id: prep.pendingId },
              data: {
                status: OtpChallengeStatus.SUPERSEDED,
                dispatchLeaseExpiresAt: null,
                updatedAt: new Date(),
              },
            });
            return {
              success: false,
              error: "DISPATCH_SUPERSEDED",
            };
          } else if (prev.status === OtpChallengeStatus.SUPERSEDED) {
            // Previous challenge was superseded by another dispatch.
            await tx.otpChallenge.update({
              where: { id: prep.pendingId },
              data: {
                status: OtpChallengeStatus.SUPERSEDED,
                dispatchLeaseExpiresAt: null,
                updatedAt: new Date(),
              },
            });
            return {
              success: false,
              error: "DISPATCH_SUPERSEDED",
            };
          } else if (prev.status === OtpChallengeStatus.ACTIVE) {
            // Previous challenge is still ACTIVE.
            // Inherit current failedAttemptCount using maximum value so attempt budget is never reduced.
            finalFailedAttemptCount = Math.max(
              prev.failedAttemptCount,
              pendingRecord.failedAttemptCount
            );

            // Atomically supersede previous ACTIVE challenge to free unique constraint slot
            await tx.otpChallenge.update({
              where: { id: prev.id },
              data: {
                status: OtpChallengeStatus.SUPERSEDED,
                updatedAt: new Date(),
              },
            });
          } else if (prev.status === OtpChallengeStatus.EXPIRED) {
            // Previous challenge expired while replacement was in flight.
            finalFailedAttemptCount = Math.max(
              prev.failedAttemptCount,
              pendingRecord.failedAttemptCount
            );
          } else {
            // Any other terminal state
            finalFailedAttemptCount = Math.max(
              prev.failedAttemptCount,
              pendingRecord.failedAttemptCount
            );
          }
        }

        // 3. Compare-and-set promote PENDING to ACTIVE
        const cas = await tx.otpChallenge.updateMany({
          where: {
            id: prep.pendingId,
            dispatchId: prep.dispatchId,
            status: OtpChallengeStatus.PENDING,
          },
          data: {
            status: OtpChallengeStatus.ACTIVE,
            failedAttemptCount: finalFailedAttemptCount,
            dispatchLeaseExpiresAt: null,
            updatedAt: new Date(),
          },
        });

        if (cas.count === 0) {
          // Controlled transaction error: causes PostgreSQL to rollback all transaction mutations,
          // including the superseding of previousActiveId!
          throw new ControlledCasLostError("CAS promotion failed to update pending challenge");
        }

        return {
          success: true,
          cooldownSeconds: OTP_COOLDOWN_SECONDS,
        };
      }

      if (outcome.type === "FAILURE") {
        // Confirmed provider rejection: mark only PENDING as DELIVERY_FAILED via CAS
        const cas = await tx.otpChallenge.updateMany({
          where: {
            id: prep.pendingId,
            dispatchId: prep.dispatchId,
            status: OtpChallengeStatus.PENDING,
          },
          data: {
            status: OtpChallengeStatus.DELIVERY_FAILED,
            dispatchLeaseExpiresAt: null,
            updatedAt: new Date(),
          },
        });

        if (cas.count === 0) {
          return {
            success: false,
            error: "DISPATCH_LOST_RACE",
          };
        }

        return {
          success: false,
          error: "SMS_DELIVERY_FAILED",
          errorCategory: outcome.errorCategory,
        };
      }

      // Outcome is UNKNOWN (e.g. timeout or network error where provider state cannot be proven)
      // Mark PENDING as DELIVERY_UNKNOWN via CAS. Previous ACTIVE remains untouched!
      const cas = await tx.otpChallenge.updateMany({
        where: {
          id: prep.pendingId,
          dispatchId: prep.dispatchId,
          status: OtpChallengeStatus.PENDING,
        },
        data: {
          status: OtpChallengeStatus.DELIVERY_UNKNOWN,
          dispatchLeaseExpiresAt: null,
          updatedAt: new Date(),
        },
      });

      if (cas.count === 0) {
        return {
          success: false,
          error: "DISPATCH_LOST_RACE",
        };
      }

      return {
        success: false,
        error: "SMS_DELIVERY_FAILED",
        errorCategory: outcome.errorCategory,
      };
    });
  } catch (err: unknown) {
    if (err instanceof ControlledCasLostError) {
      return {
        success: false,
        error: "DISPATCH_LOST_RACE",
      };
    }
    throw err;
  }
}

/**
 * Atomically verifies and consumes an OTP challenge.
 *
 * Concurrency & Safety Guarantees:
 * 1. 64-bit transaction-scoped advisory lock prevents races against simultaneous requests or resends.
 * 2. SELECT ... FOR UPDATE locks the active challenge row.
 * 3. Timing-safe hash comparison prevents timing side channels.
 * 4. Increments attempt counter on failure; exhausts at 3 attempts and locks for 15 minutes.
 * 5. Consumes challenge atomically on success (status: CONSUMED, consumedAt: now).
 */
export async function verifyAndConsumeOtpChallenge(
  canonicalE164: string,
  candidateCode: string,
  purpose: OtpPurpose = OtpPurpose.CUSTOMER_AUTH
): Promise<VerifyOtpResult> {
  const prisma = getPrisma();
  const phoneLookupHash = computePhoneLookupHash(canonicalE164);
  const candidateHash = computeCodeHash(candidateCode);
  const candidateHashBuf = Buffer.from(candidateHash, "hex");
  const now = new Date();

  return await prisma.$transaction(async (tx): Promise<VerifyOtpResult> => {
    // 1. Transaction-scoped 64-bit advisory lock using shared helper
    await acquirePhoneOtpAdvisoryLock(tx, phoneLookupHash);

    // 2. Lock the active challenge row
    const activeChallenges = await tx.$queryRaw<OtpChallenge[]>`
      SELECT * FROM "otp_challenge"
      WHERE "phoneLookupHash" = ${phoneLookupHash}
        AND "purpose" = ${purpose}::"OtpPurpose"
        AND "status" = ${OtpChallengeStatus.ACTIVE}::"OtpChallengeStatus"
      ORDER BY "createdAt" DESC
      LIMIT 1
      FOR UPDATE
    `;

    const challenge = activeChallenges[0];

    // Challenge does not exist or is not in ACTIVE state
    if (!challenge) {
      return {
        success: false,
        error: "NO_ACTIVE_CHALLENGE",
      };
    }

    // Challenge has expired
    if (challenge.expiresAt <= now) {
      await tx.otpChallenge.update({
        where: { id: challenge.id },
        data: {
          status: OtpChallengeStatus.EXPIRED,
          updatedAt: now,
        },
      });
      return {
        success: false,
        error: "CHALLENGE_EXPIRED",
      };
    }

    // Check if failure budget already exhausted
    if (challenge.failedAttemptCount >= OTP_MAX_ATTEMPTS) {
      await tx.otpChallenge.update({
        where: { id: challenge.id },
        data: {
          status: OtpChallengeStatus.LOCKED,
          lockoutUntil: new Date(now.getTime() + OTP_LOCKOUT_SECONDS * 1000),
          updatedAt: now,
        },
      });
      return {
        success: false,
        error: "ATTEMPTS_EXHAUSTED",
        lockoutSeconds: OTP_LOCKOUT_SECONDS,
      };
    }

    const storedHashBuf = Buffer.from(challenge.codeHash, "hex");

    // Timing-safe comparison of code hashes
    const isMatch =
      storedHashBuf.length === candidateHashBuf.length &&
      crypto.timingSafeEqual(storedHashBuf, candidateHashBuf);

    if (!isMatch) {
      const newAttempts = challenge.failedAttemptCount + 1;

      if (newAttempts >= OTP_MAX_ATTEMPTS) {
        await tx.otpChallenge.update({
          where: { id: challenge.id },
          data: {
            failedAttemptCount: newAttempts,
            status: OtpChallengeStatus.LOCKED,
            lockoutUntil: new Date(now.getTime() + OTP_LOCKOUT_SECONDS * 1000),
            updatedAt: now,
          },
        });
        return {
          success: false,
          error: "ATTEMPTS_EXHAUSTED",
          remainingAttempts: 0,
          lockoutSeconds: OTP_LOCKOUT_SECONDS,
        };
      }

      await tx.otpChallenge.update({
        where: { id: challenge.id },
        data: {
          failedAttemptCount: newAttempts,
          updatedAt: now,
        },
      });

      return {
        success: false,
        error: "INVALID_CODE",
        remainingAttempts: OTP_MAX_ATTEMPTS - newAttempts,
      };
    }

    // Correct code: atomically consume the challenge
    await tx.otpChallenge.update({
      where: { id: challenge.id },
      data: {
        status: OtpChallengeStatus.CONSUMED,
        consumedAt: now,
        updatedAt: now,
      },
    });

    return { success: true };
  });
}

/**
 * Retention cleanup: Purges expired/consumed OTP challenges older than 24h
 * and expired rate-limit buckets older than 1h.
 */
export async function purgeExpiredAuthRecords(prismaInstance = getPrisma()): Promise<{
  deletedChallenges: number;
  deletedRateLimits: number;
}> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rateLimitCutoff = new Date(Date.now() - 60 * 60 * 1000);

  const [chRes, rlRes] = await prismaInstance.$transaction([
    prismaInstance.otpChallenge.deleteMany({
      where: {
        OR: [
          { consumedAt: { lte: cutoff } },
          { expiresAt: { lte: cutoff } },
          {
            status: {
              in: [
                OtpChallengeStatus.CONSUMED,
                OtpChallengeStatus.EXPIRED,
                OtpChallengeStatus.LOCKED,
                OtpChallengeStatus.SUPERSEDED,
                OtpChallengeStatus.DELIVERY_FAILED,
                OtpChallengeStatus.DELIVERY_UNKNOWN,
              ],
            },
            createdAt: { lte: cutoff },
          },
        ],
      },
    }),
    prismaInstance.rateLimitBucket.deleteMany({
      where: {
        expireAt: { lte: rateLimitCutoff },
      },
    }),
  ]);

  return {
    deletedChallenges: chRes.count,
    deletedRateLimits: rlRes.count,
  };
}
