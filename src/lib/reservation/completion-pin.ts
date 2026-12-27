import "server-only";
import crypto from "node:crypto";
import { getServerEnv } from "@/lib/env";

/**
 * Mutual completion confirmation codes (docs/13 section 7).
 *
 * Completion is the moment money becomes owed, so neither side may declare it alone. The
 * customer reveals a six-digit code on their phone and reads it to the workshop, which types
 * it in. The workshop cannot complete a job the customer has not confirmed, and the customer
 * cannot be charged commission on work that was never claimed as done.
 *
 * Only a keyed digest is stored. The plaintext is returned exactly once, at reveal.
 */

/** Minutes a revealed code stays usable. Short, because it is read aloud at the counter. */
export const COMPLETION_CODE_TTL_MINUTES = 15;
/** Failed entries permitted before the credential locks. */
export const MAX_COMPLETION_ATTEMPTS = 3;
/** Stamped on newly issued credentials so the secret can be rotated. */
export const CURRENT_COMPLETION_KEY_VERSION = 1;
export const COMPLETION_CODE_LENGTH = 6;

export class CompletionPinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CompletionPinError";
  }
}

/**
 * A secret of its own rather than PASS_HMAC_SECRET. The pass secret is exercised by every
 * scanner on every arrival; this one guards the step that creates a receivable. Keeping them
 * apart means compromising the busier credential does not also forge completions.
 */
function pinSecret(): string {
  const secret = getServerEnv().PIN_HMAC_SECRET;
  if (!secret) {
    throw new CompletionPinError(
      "Configuration error: PIN_HMAC_SECRET is required to issue completion codes."
    );
  }
  return secret;
}

/**
 * Six uniformly random digits, including leading zeros.
 *
 * `randomInt` is rejection-sampled, so every code from 000000 to 999999 is equally likely —
 * which matters because a modulo-biased generator would make some codes markedly more
 * guessable than others. A million possibilities is only safe alongside the three-attempt
 * limit and the short validity window; neither is optional.
 */
export function generateCompletionCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(COMPLETION_CODE_LENGTH, "0");
}

/**
 * Keyed digest of a completion code, bound to the reservation so a code overheard at one
 * counter cannot complete a different job, and domain-separated from every other HMAC here.
 */
export function hashCompletionCode(args: {
  code: string;
  reservationId: string;
  keyVersion?: number;
  secret?: string;
}): string {
  const keyVersion = args.keyVersion ?? CURRENT_COMPLETION_KEY_VERSION;
  const secret = args.secret || pinSecret();
  return crypto
    .createHmac("sha256", secret)
    .update(`completion-code:v${keyVersion}\0${args.reservationId}\0${args.code}`)
    .digest("hex");
}

/**
 * Keyed digest of a presented code for use in a command fingerprint.
 *
 * A stored fingerprint must not be invertible, and six digits is only a million guesses —
 * an unkeyed digest would fall instantly. Keyed, it still differs for every distinct code,
 * so two wrong guesses remain two attempts rather than one replay. Unlike
 * `hashCompletionCode` this is not bound to a key version: it identifies an attempt, it
 * never authenticates one.
 */
export function fingerprintCompletionCode(args: {
  reservationId: string;
  code: string;
  secret?: string;
}): string {
  const secret = args.secret || pinSecret();
  return crypto
    .createHmac("sha256", secret)
    .update(`completion-fingerprint:v1\0${args.reservationId}\0${args.code}`)
    .digest("hex");
}

/** Everything needed to persist a freshly revealed credential, plus the plaintext. */
export function issueCompletionCredential(args: { reservationId: string; now?: Date }) {
  const code = generateCompletionCode();
  const now = args.now ?? new Date();
  return {
    plaintext: { code },
    persisted: {
      codeHash: hashCompletionCode({ code, reservationId: args.reservationId }),
      codeKeyVersion: CURRENT_COMPLETION_KEY_VERSION,
      issuedAt: now,
      expiresAt: new Date(now.getTime() + COMPLETION_CODE_TTL_MINUTES * 60_000),
    },
  };
}
