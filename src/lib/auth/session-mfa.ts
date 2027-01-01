/** Better Auth endpoints that only create a session once a second factor has been checked. */
const MFA_VERIFICATION_PATHS: readonly string[] = [
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
];

const PASSWORD_CHANGE_PATH = "/change-password";

/**
 * Decides the MFA proof stored on a session being created.
 *
 * The proof belongs to one session. Phone OTP, a password alone, or the user merely having
 * enrolled a factor never earns it. The one carry-over is a password change, which replaces
 * the caller's own session after checking their password.
 */
export function mfaVerifiedAtForNewSession(
  path: string | undefined,
  currentSession: Record<string, unknown> | null | undefined,
  now: Date = new Date()
): Date | null {
  if (path && MFA_VERIFICATION_PATHS.includes(path)) return now;
  if (path === PASSWORD_CHANGE_PATH && currentSession?.mfaVerifiedAt instanceof Date) {
    return currentSession.mfaVerifiedAt;
  }
  return null;
}
