-- Records that this exact session passed a second factor, not merely that its user enrolled one.
-- Deliberately not backfilled: nothing proves which existing sessions completed MFA, so staff
-- signed in when this is deployed must sign in again.
-- AlterTable
ALTER TABLE "session" ADD COLUMN     "mfaVerifiedAt" TIMESTAMP(3);
