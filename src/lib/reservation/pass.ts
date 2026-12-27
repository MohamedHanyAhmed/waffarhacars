import "server-only";
import crypto from "node:crypto";
import { getServerEnv } from "@/lib/env";

/**
 * Discount check-in pass credentials (docs/13 section 6).
 *
 * Two independent credentials are issued per pass:
 *
 *  - an opaque 128-bit token the provider terminal scans, stored only as `sha256(token)`;
 *  - a short human fallback code for when scanning fails, stored only as a keyed HMAC
 *    bound to the reservation and branch.
 *
 * Neither plaintext is ever persisted. Both are returned exactly once, at issue.
 */

/** Minutes before the scheduled start that a pass becomes usable. */
export const PASS_VALID_FROM_OFFSET_MINUTES = 30;
/** Minutes after the scheduled end that a pass stops being usable. */
export const PASS_VALID_UNTIL_OFFSET_MINUTES = 60;

/**
 * Fallback-code alphabet with 0/O and 1/I removed: the code is read aloud or copied from a
 * phone screen by a workshop employee, and those pairs are the ones that get transcribed
 * wrongly. 32 symbols over 6 places is about 30 bits, which is only safe alongside the
 * attempt limit, validity window and branch binding enforced at verification time.
 */
export const FALLBACK_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const FALLBACK_CODE_LENGTH = 6;
/** Failed fallback entries permitted before the credential locks permanently. */
export const MAX_FALLBACK_ATTEMPTS = 3;

/**
 * Key version stamped on newly issued passes. Verification accepts the current and the
 * immediately preceding version so a secret can be rotated without invalidating passes
 * already in customers' hands.
 */
export const CURRENT_PASS_KEY_VERSION = 1;

/** Versioned, non-URL QR payload. A bearer token in a URL leaks into access logs. */
export const PASS_PAYLOAD_PREFIX = "wcpass:v1:";

export class PassError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PassError";
  }
}

function passSecret(): string {
  const secret = getServerEnv().PASS_HMAC_SECRET;
  if (!secret) {
    throw new PassError("Configuration error: PASS_HMAC_SECRET is required to issue passes.");
  }
  return secret;
}

/** A fresh 128-bit URL-safe token. Returned once; only its digest is stored. */
export function generatePassToken(): string {
  return crypto.randomBytes(16).toString("base64url");
}

/**
 * Unkeyed SHA-256, per spec. The token is full-entropy random, so there is no dictionary
 * to attack and no pepper is needed; an unkeyed digest also means a leaked secret cannot
 * retroactively unmask stored passes.
 */
export function hashPassToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function passPayload(token: string): string {
  return `${PASS_PAYLOAD_PREFIX}${token}`;
}

/** Extracts the token from a scanned payload, or null if it is not a v1 pass payload. */
export function parsePassPayload(payload: string): string | null {
  if (!payload.startsWith(PASS_PAYLOAD_PREFIX)) return null;
  const token = payload.slice(PASS_PAYLOAD_PREFIX.length);
  return token.length > 0 ? token : null;
}

/** Uniformly random code over the reduced alphabet. `randomInt` is rejection-sampled. */
export function generateFallbackCode(): string {
  let code = "";
  for (let i = 0; i < FALLBACK_CODE_LENGTH; i += 1) {
    code += FALLBACK_CODE_ALPHABET[crypto.randomInt(FALLBACK_CODE_ALPHABET.length)];
  }
  return code;
}

/**
 * Keyed digest of a fallback code, bound to the reservation and branch so a code observed
 * at one workshop cannot be replayed at another, and domain-separated from every other
 * HMAC in the system.
 */
export function hashFallbackCode(args: {
  code: string;
  reservationId: string;
  branchId: string;
  keyVersion?: number;
  secret?: string;
}): string {
  const keyVersion = args.keyVersion ?? CURRENT_PASS_KEY_VERSION;
  const secret = args.secret || passSecret();
  return crypto
    .createHmac("sha256", secret)
    .update(
      `checkin-fallback:v${keyVersion}\0${args.reservationId}\0${args.branchId}\0${args.code.toUpperCase()}`
    )
    .digest("hex");
}

/**
 * A keyed digest of a presented credential, for use in a command fingerprint.
 *
 * A command fingerprint is stored in the clear, so it must not be something an attacker with
 * read access could invert. A 128-bit token's sha256 is safe to use directly, but a
 * six-character fallback code spans only about 10^9 possibilities and would fall to an
 * offline search in seconds. This keys the digest with PASS_HMAC_SECRET so it cannot be
 * reproduced without the secret, while still differing for every distinct code — which is
 * what keeps two different wrong guesses two separate attempts rather than one replay.
 *
 * Unlike `hashFallbackCode` this is deliberately not bound to a branch or key version: it
 * identifies an attempt, it never authenticates one.
 */
export function fingerprintCredential(args: {
  reservationId: string | null;
  credential: string;
  secret?: string;
}): string {
  const secret = args.secret || passSecret();
  return crypto
    .createHmac("sha256", secret)
    .update(
      `checkin-fingerprint:v1\0${args.reservationId ?? "unknown"}\0${args.credential.toUpperCase()}`
    )
    .digest("hex");
}

/** Constant-time comparison of two hex digests of equal length. */
export function digestsMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/**
 * The window a pass may be presented in: from `PASS_VALID_FROM_OFFSET_MINUTES` before the
 * appointment starts until `PASS_VALID_UNTIL_OFFSET_MINUTES` after it ends.
 */
export function passValidityWindow(scheduledStartAt: Date, scheduledEndAt: Date) {
  return {
    validFrom: new Date(scheduledStartAt.getTime() - PASS_VALID_FROM_OFFSET_MINUTES * 60_000),
    validUntil: new Date(scheduledEndAt.getTime() + PASS_VALID_UNTIL_OFFSET_MINUTES * 60_000),
  };
}

/** Everything needed to persist a new pass, plus the plaintext to return once. */
export function issuePassCredentials(args: {
  reservationId: string;
  branchId: string;
  scheduledStartAt: Date;
  scheduledEndAt: Date;
}) {
  const token = generatePassToken();
  const fallbackCode = generateFallbackCode();
  const { validFrom, validUntil } = passValidityWindow(args.scheduledStartAt, args.scheduledEndAt);
  return {
    plaintext: { token, payload: passPayload(token), fallbackCode },
    persisted: {
      tokenHash: hashPassToken(token),
      fallbackCodeHash: hashFallbackCode({
        code: fallbackCode,
        reservationId: args.reservationId,
        branchId: args.branchId,
      }),
      fallbackCodeKeyVersion: CURRENT_PASS_KEY_VERSION,
      validFrom,
      validUntil,
    },
  };
}
