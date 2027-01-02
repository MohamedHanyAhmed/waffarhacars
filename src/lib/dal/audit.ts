import "server-only";
import crypto from "node:crypto";
import { z } from "zod";
import { getPrisma } from "@/lib/db";
import { getServerEnv } from "@/lib/env";
import type { Prisma } from "@/generated/prisma/client";

/**
 * Strictly allowlisted domain security audit event types.
 */
export const SECURITY_AUDIT_EVENT_TYPES = [
  "STAFF_PROVISIONED",
  "STAFF_ROLE_ASSIGNED",
  "STAFF_LOGIN_SUCCEEDED",
  "STAFF_LOGIN_FAILED",
  "STAFF_ACCESS_DENIED",
  "STAFF_PASSWORD_ROTATED",
  "STAFF_MFA_ENROLLED",
  "STAFF_SESSION_REVOKED",

  // Provider Organization Audit Events
  "PROVIDER_DRAFT_CREATED",
  "PROVIDER_DRAFT_UPDATED",
  "PROVIDER_SUBMITTED_FOR_REVIEW",
  "PROVIDER_ACTIVATED",
  "PROVIDER_REJECTED",
  "PROVIDER_PAUSED",
  "PROVIDER_RESUMED",

  // Provider Branch Audit Events
  "BRANCH_DRAFT_CREATED",
  "BRANCH_DRAFT_UPDATED",
  "BRANCH_ACTIVATED",
  "BRANCH_REJECTED",
  "BRANCH_PAUSED",
  "BRANCH_RESUMED",
  "BRANCH_CAPACITY_CHANGED",

  // Controlled service catalogue and Sales/Operations offer lifecycle
  "SERVICE_DEFINITION_CREATED",
  "SERVICE_DEFINITION_UPDATED",
  "OFFER_DRAFT_CREATED",
  "OFFER_DRAFT_UPDATED",
  "OFFER_REVISION_CREATED",
  "OFFER_SUBMITTED_FOR_REVIEW",
  "OFFER_APPROVED",
  "OFFER_REJECTED",
  "OFFER_PUBLISHED",
  "OFFER_PUBLICATION_REPLACED",
  "OFFER_UNPUBLISHED",
  "VEHICLE_MAKE_CREATED",
  "VEHICLE_MAKE_UPDATED",
  "VEHICLE_MODEL_CREATED",
  "VEHICLE_MODEL_UPDATED",
  "CUSTOMER_VEHICLE_CREATED",
  "CUSTOMER_VEHICLE_UPDATED",
  "CUSTOMER_VEHICLE_ARCHIVED",
  "OFFER_FITMENT_UPDATED",
  "BRANCH_CAPABILITY_DRAFT_CREATED",
  "BRANCH_CAPABILITY_DRAFT_UPDATED",
  "BRANCH_CAPABILITY_SUBMITTED",
  "BRANCH_CAPABILITY_APPROVED",
  "BRANCH_CAPABILITY_REJECTED",
  "BRANCH_CAPABILITY_WITHDRAWN",

  // Workshop staff and arrivals
  "PROVIDER_STAFF_PROVISIONED",
  "RESERVATION_CHECKED_IN",
  "CHECK_IN_REJECTED",
  "RESERVATION_COMPLETED",
  "COMPLETION_REJECTED",
  "ARRIVAL_FAILURE_REPORTED",
  "ARRIVAL_FAILURE_RESOLVED",
  "DISPUTE_COMPLAINT_FILED",
  "DISPUTE_COMPLAINTS_DISMISSED",
  "DISPUTE_OPENED",
  "DISPUTE_RESOLVED",
  "SETTLEMENT_BATCH_GENERATED",
  "SETTLEMENT_PAYMENT_RECORDED",
  "REVIEW_SUBMITTED",
  "REVIEW_HIDDEN",
] as const;

export type SecurityAuditEventType = (typeof SECURITY_AUDIT_EVENT_TYPES)[number];

export function isSecurityAuditEventType(type: unknown): type is SecurityAuditEventType {
  return (
    typeof type === "string" && (SECURITY_AUDIT_EVENT_TYPES as readonly string[]).includes(type)
  );
}

/**
 * Domain-separated HMAC-SHA256 fingerprint for client identifiers (e.g. IP addresses).
 * Uses validated server configuration. Raw IP addresses and PII are NEVER stored in the database.
 */
export function createAuditFingerprint(rawIdentifier: string): string {
  const env = getServerEnv();
  const hmacKey = env.STAFF_LOGIN_HMAC_KEY || env.BETTER_AUTH_SECRET;
  if (!hmacKey) {
    throw new Error(
      "Configuration error: Validated server key (STAFF_LOGIN_HMAC_KEY or BETTER_AUTH_SECRET) is required for audit fingerprinting."
    );
  }

  return crypto
    .createHmac("sha256", hmacKey)
    .update(`audit-fingerprint:v1\0${rawIdentifier.trim().toLowerCase()}`)
    .digest("hex");
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PERMISSION_REGEX = /^[a-z_]{2,32}:[a-z_]{2,32}$/;

/**
 * Validates target identifiers to ensure only strongly typed, expected domain formats are recorded.
 * Supported target schemas:
 * - staff_membership:<uuid>
 * - user:<uuid>
 * - role_assignment:<uuid>
 * - permission:<domain>:<action>
 *
 * Any malformed, arbitrary, or unexpected string resolves to null.
 */
export function validateTargetIdentifier(target: unknown): string | null {
  if (typeof target !== "string" || !target.trim()) {
    return null;
  }
  const trimmed = target.trim();
  const firstColon = trimmed.indexOf(":");
  if (firstColon <= 0) {
    return null;
  }
  const prefix = trimmed.slice(0, firstColon);
  const identifier = trimmed.slice(firstColon + 1);

  if (prefix === "permission") {
    if (PERMISSION_REGEX.test(identifier)) {
      return `permission:${identifier}`;
    }
    return null;
  }

  if (
    prefix === "staff_membership" ||
    prefix === "user" ||
    prefix === "role_assignment" ||
    prefix === "provider" ||
    prefix === "provider_branch" ||
    prefix === "service_definition" ||
    prefix === "offer" ||
    prefix === "offer_revision" ||
    prefix === "vehicle_make" ||
    prefix === "vehicle_model" ||
    prefix === "customer_vehicle" ||
    prefix === "branch_capability" ||
    prefix === "reservation" ||
    prefix === "provider_staff_membership"
  ) {
    if (UUID_REGEX.test(identifier)) {
      return `${prefix}:${identifier.toLowerCase()}`;
    }
    return null;
  }

  return null;
}

// Event-Specific Allowlisted Metadata Schemas
const StaffProvisionedMetadataSchema = z.object({
  action: z.literal("PROVISION_STAFF"),
  department: z.enum(["SALES", "OPERATIONS", "FINANCE", "ADMIN"]),
  role: z.enum(["SALES_AGENT", "OPS_SUPERVISOR", "FINANCE_OFFICER", "PLATFORM_ADMIN"]),
  isBootstrap: z.boolean(),
});

const StaffRoleAssignedMetadataSchema = z.object({
  action: z.literal("ASSIGN_ROLE"),
  role: z.enum(["SALES_AGENT", "OPS_SUPERVISOR", "FINANCE_OFFICER", "PLATFORM_ADMIN"]),
  previousRole: z
    .enum(["SALES_AGENT", "OPS_SUPERVISOR", "FINANCE_OFFICER", "PLATFORM_ADMIN"])
    .optional(),
  assignedBy: z
    .string()
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});

const StaffAccessDeniedMetadataSchema = z.object({
  reason: z.enum([
    "NOT_STAFF",
    "SUSPENDED",
    "PASSWORD_CHANGE_REQUIRED",
    "MFA_REQUIRED",
    "NO_ACTIVE_ROLE",
    "INCONSISTENT_ROLES",
    "UNKNOWN_PERMISSION",
    "PERMISSION_DENIED",
  ]),
  role: z.enum(["SALES_AGENT", "OPS_SUPERVISOR", "FINANCE_OFFICER", "PLATFORM_ADMIN"]).optional(),
  requiredPermission: z
    .string()
    .regex(/^[a-z_]{2,32}:[a-z_]{2,32}$/)
    .max(64)
    .optional(),
  roleCount: z.number().int().min(0).max(10).optional(),
});

const StaffPasswordRotatedMetadataSchema = z.object({
  action: z.literal("PASSWORD_ROTATED"),
});

const StaffMfaEnrolledMetadataSchema = z.object({
  action: z.literal("MFA_ENROLLED"),
  method: z.literal("totp"),
});

const StaffLoginSucceededMetadataSchema = z.object({
  authMethod: z.enum(["email_password", "totp"]),
});

const StaffLoginFailedMetadataSchema = z.object({
  reason: z.enum(["INVALID_CREDENTIALS", "RATE_LIMITED", "MFA_FAILED"]),
});

const StaffSessionRevokedMetadataSchema = z.object({
  action: z.literal("REVOKE_SESSION"),
  reason: z.enum(["USER_SIGNOUT", "PASSWORD_CHANGED", "ADMIN_ACTION"]),
});

// Provider & Branch Metadata Schemas
const CairoClusterEnum = z.enum(["NASR_CITY_HELIOPOLIS", "NEW_CAIRO", "MAADI", "OCTOBER_ZAYED"]);

const ProviderDraftCreatedMetadataSchema = z.object({
  action: z.literal("CREATE_PROVIDER_DRAFT"),
  providerId: z.string().uuid(),
  cluster: CairoClusterEnum,
});

const ProviderDraftUpdatedMetadataSchema = z.object({
  action: z.literal("UPDATE_PROVIDER_DRAFT"),
  providerId: z.string().uuid(),
  version: z.number().int().positive(),
});

const ProviderSubmittedMetadataSchema = z.object({
  action: z.literal("SUBMIT_PROVIDER"),
  providerId: z.string().uuid(),
  cluster: CairoClusterEnum,
  branchCount: z.number().int().nonnegative(),
  version: z.number().int().positive(),
});

const ProviderActivatedMetadataSchema = z.object({
  action: z.literal("ACTIVATE_PROVIDER"),
  providerId: z.string().uuid(),
  cluster: CairoClusterEnum,
  branchCount: z.number().int().nonnegative(),
  submittedByUserId: z.string().uuid().optional(),
});

export const PROVIDER_REJECTION_REASON_CODES = [
  "INCOMPLETE_DOCUMENTATION",
  "INVALID_TAX_OR_CR",
  "UNVERIFIED_LOCATION",
  "CONTACT_UNREACHABLE",
  "COMPLIANCE_HOLD",
  "DUPLICATE_ENTITY",
  "OTHER",
] as const;
export type ProviderRejectionReasonCode = (typeof PROVIDER_REJECTION_REASON_CODES)[number];

export const PROVIDER_PAUSE_REASON_CODES = [
  "OPERATIONAL_HOLD",
  "COMPLIANCE_REVIEW",
  "MAINTENANCE_OR_RENOVATION",
  "PAYMENT_DISPUTE",
  "LEGAL_DISPUTE",
  "OTHER",
] as const;
export type ProviderPauseReasonCode = (typeof PROVIDER_PAUSE_REASON_CODES)[number];

const ProviderRejectedMetadataSchema = z.object({
  action: z.literal("REJECT_PROVIDER"),
  providerId: z.string().uuid(),
  returnToDraft: z.boolean(),
  reasonCode: z.enum(PROVIDER_REJECTION_REASON_CODES),
});

const ProviderPausedMetadataSchema = z.object({
  action: z.literal("PAUSE_PROVIDER"),
  providerId: z.string().uuid(),
  reasonCode: z.enum(PROVIDER_PAUSE_REASON_CODES),
});

const ProviderResumedMetadataSchema = z.object({
  action: z.literal("RESUME_PROVIDER"),
  providerId: z.string().uuid(),
});

const BranchDraftCreatedMetadataSchema = z.object({
  action: z.literal("CREATE_BRANCH_DRAFT"),
  branchId: z.string().uuid(),
  providerId: z.string().uuid(),
  branchCode: z.string().max(32),
  cluster: CairoClusterEnum,
});

const BranchDraftUpdatedMetadataSchema = z.object({
  action: z.literal("UPDATE_BRANCH_DRAFT"),
  branchId: z.string().uuid(),
  version: z.number().int().positive(),
});

const BranchActivatedMetadataSchema = z.object({
  action: z.literal("ACTIVATE_BRANCH"),
  branchId: z.string().uuid(),
  providerId: z.string().uuid(),
  cluster: CairoClusterEnum,
});

const BranchRejectedMetadataSchema = z.object({
  action: z.literal("REJECT_BRANCH"),
  branchId: z.string().uuid(),
  providerId: z.string().uuid(),
  returnToDraft: z.boolean(),
  reasonCode: z.enum(PROVIDER_REJECTION_REASON_CODES),
});

const BranchPausedMetadataSchema = z.object({
  action: z.literal("PAUSE_BRANCH"),
  branchId: z.string().uuid(),
  reasonCode: z.enum(PROVIDER_PAUSE_REASON_CODES),
});

const BranchCapacityChangedMetadataSchema = z.object({
  action: z.literal("SET_BRANCH_CAPACITY"),
  branchId: z.string().uuid(),
  previousCapacity: z.number().int(),
  newCapacity: z.number().int(),
});

const BranchResumedMetadataSchema = z.object({
  action: z.literal("RESUME_BRANCH"),
  branchId: z.string().uuid(),
});

const ServiceDefinitionCreatedMetadataSchema = z.object({
  action: z.literal("CREATE_SERVICE_DEFINITION"),
  serviceDefinitionId: z.string().uuid(),
  categoryId: z.string().uuid(),
  pricingMode: z.enum(["FIXED_SCOPE", "QUOTE_REQUIRED"]),
});

const ServiceDefinitionUpdatedMetadataSchema = z.object({
  action: z.literal("UPDATE_SERVICE_DEFINITION"),
  serviceDefinitionId: z.string().uuid(),
  version: z.number().int().positive(),
  isActive: z.boolean(),
});

const OfferDraftMetadataSchema = z.object({
  action: z.enum(["CREATE_OFFER_DRAFT", "UPDATE_OFFER_DRAFT"]),
  offerId: z.string().uuid(),
  revisionId: z.string().uuid(),
  revisionNumber: z.number().int().positive(),
  version: z.number().int().positive(),
});

const OfferRevisionCreatedMetadataSchema = z.object({
  action: z.literal("CREATE_OFFER_REVISION"),
  offerId: z.string().uuid(),
  revisionId: z.string().uuid(),
  revisionNumber: z.number().int().positive(),
});

const OfferSubmittedMetadataSchema = z.object({
  action: z.literal("SUBMIT_OFFER_FOR_REVIEW"),
  offerId: z.string().uuid(),
  revisionId: z.string().uuid(),
  revisionNumber: z.number().int().positive(),
  version: z.number().int().positive(),
});

const OfferApprovedMetadataSchema = z.object({
  action: z.literal("APPROVE_OFFER"),
  offerId: z.string().uuid(),
  revisionId: z.string().uuid(),
  revisionNumber: z.number().int().positive(),
  evidenceInspected: z.literal(true),
  priceVerified: z.literal(true),
  scopeVerified: z.literal(true),
  providerConsentVerified: z.literal(true),
  fitmentAllVariantsAttested: z.literal(true).optional(),
  fitmentScopePriceAttested: z.literal(true).optional(),
});

const OfferRejectedMetadataSchema = z.object({
  action: z.literal("REJECT_OFFER"),
  offerId: z.string().uuid(),
  revisionId: z.string().uuid(),
  revisionNumber: z.number().int().positive(),
  reasonCode: z.enum([
    "PRICE_EVIDENCE_UNAVAILABLE",
    "PRICE_NOT_VERIFIED",
    "SCOPE_INCOMPLETE",
    "PROVIDER_CONSENT_UNVERIFIED",
    "COMMERCIAL_TERMS_INCOMPLETE",
    "OTHER",
  ]),
});

const OfferPublicationMetadataSchema = z.object({
  action: z.enum(["PUBLISH", "REPLACE", "UNPUBLISH"]),
  commandId: z.string().uuid(),
  offerId: z.string().uuid(),
  revisionId: z.string().uuid().nullable(),
  version: z.number().int().positive(),
});

const VehicleMutationMetadataSchema = z.object({
  action: z.enum([
    "CREATE_MAKE",
    "UPDATE_MAKE",
    "CREATE_MODEL",
    "UPDATE_MODEL",
    "CREATE",
    "EDIT",
    "ARCHIVE",
  ]),
  commandId: z.string().uuid(),
  version: z.number().int().positive(),
});

const FitmentMetadataSchema = z.object({
  action: z.literal("UPDATE_OFFER_FITMENT"),
  commandId: z.string().uuid(),
  offerId: z.string().uuid(),
  revisionId: z.string().uuid(),
  version: z.number().int().positive(),
});

const ProviderStaffProvisionedMetadataSchema = z.object({
  commandId: z.string().uuid(),
  providerOrganizationId: z.string().uuid(),
  membershipId: z.string().uuid(),
  role: z.enum(["BRANCH_ATTENDANT", "BRANCH_MANAGER"]),
  branchCount: z.number().int().min(1),
  userAlreadyExisted: z.boolean(),
});

const CheckInMetadataSchema = z.object({
  commandId: z.string().uuid(),
  reservationId: z.string().uuid(),
  branchId: z.string().uuid(),
  method: z.enum(["SCANNED_TOKEN", "FALLBACK_CODE"]),
});

/**
 * A refused check-in. `scannedBranchId` is the branch the staff member was acting for, which
 * differs from the pass's branch exactly in the case the caller is deliberately not told
 * about: a pass presented at the wrong workshop reads as unrecognised to the scanner, and
 * only this record lets operations see that it was in fact a branch mismatch.
 */
const CheckInRejectedMetadataSchema = z.object({
  commandId: z.string().uuid(),
  reason: z.enum([
    "PASS_NOT_RECOGNISED",
    "BRANCH_MISMATCH",
    "BRANCH_NOT_ASSIGNED",
    "PASS_NOT_ACTIVE",
    "PASS_OUT_OF_WINDOW",
    "PASS_LOCKED",
    "FALLBACK_CODE_INVALID",
    "RESERVATION_NOT_CHECKABLE",
    "VERSION_CONFLICT",
  ]),
  reservationId: z.string().uuid().nullable(),
  scannedBranchId: z.string().uuid().nullable(),
  fallbackAttemptCount: z.number().int().min(0).max(3).nullable(),
});

const BranchCapabilityMetadataSchema = z.object({
  action: z.enum([
    "CREATE_CAPABILITY",
    "EDIT_CAPABILITY",
    "SUBMIT_CAPABILITY",
    "APPROVE_CAPABILITY",
    "REJECT_CAPABILITY",
    "WITHDRAW_CAPABILITY",
  ]),
  commandId: z.string().uuid(),
  branchId: z.string().uuid(),
  categoryId: z.string().uuid(),
  policyId: z.string().uuid(),
  version: z.number().int().positive(),
});

export const CompletionMetadataSchema = z.object({
  commandId: z.string().uuid(),
  reservationId: z.string().uuid(),
  branchId: z.string().uuid(),
  // The money is recorded as a string: the ledger figure is a BigInt of piastres and must
  // not pass through a float on its way into the audit trail.
  commissionAmountMinor: z.string().regex(/^\d{1,19}$/),
  currency: z.string().length(3),
});

const CompletionRejectedMetadataSchema = z.object({
  commandId: z.string().uuid(),
  reason: z.enum([
    "BRANCH_NOT_ASSIGNED",
    "RESERVATION_NOT_COMPLETABLE",
    "VERSION_CONFLICT",
    "NO_COMPLETION_CODE",
    "COMPLETION_CODE_EXPIRED",
    "COMPLETION_CODE_LOCKED",
    "COMPLETION_CODE_INVALID",
  ]),
  reservationId: z.string().uuid(),
  attemptCount: z.number().int().min(0).max(3).nullable(),
});

const ArrivalFailureReportedMetadataSchema = z.object({
  commandId: z.string().uuid(),
  reservationId: z.string().uuid(),
  branchId: z.string().uuid(),
});

const ArrivalFailureResolvedMetadataSchema = z.object({
  reservationId: z.string().uuid(),
  // Which way operations decided, and therefore whether a customer now carries a no-show.
  outcome: z.enum(["CONFIRMED_NO_SHOW", "DISMISSED"]),
  reportedByUserId: z.string().min(1).max(64),
});

const DisputeComplaintFiledMetadataSchema = z.object({
  commandId: z.string().uuid(),
  reservationId: z.string().uuid(),
  raisedBy: z.enum(["CUSTOMER", "PROVIDER_STAFF"]),
  category: z.enum(["SERVICE_NOT_PERFORMED", "QUALITY", "OVERCHARGE", "VEHICLE_DAMAGE", "OTHER"]),
});

const DisputeOpenedMetadataSchema = z.object({
  reservationId: z.string().uuid(),
  // How many accounts operations had in front of it when it opened the case.
  complaintCount: z.number().int().min(1),
});

const DisputeComplaintsDismissedMetadataSchema = z.object({
  reservationId: z.string().uuid(),
  complaintCount: z.number().int().min(1),
});

const DisputeResolvedMetadataSchema = z.object({
  reservationId: z.string().uuid(),
  outcome: z.enum(["RESOLVED_COMPLETED", "RESOLVED_CANCELLED"]),
  // Present only when money moved, and then stated exactly, so the ledger consequence of a
  // decision can be read from the audit trail without joining to the ledger itself.
  commissionAmountMinor: z.string().optional(),
  reversalAmountMinor: z.string().optional(),
});

const SettlementBatchGeneratedMetadataSchema = z.object({
  settlementBatchId: z.string().uuid(),
  providerOrganizationId: z.string().uuid(),
  periodLabel: z.string().regex(/^\d{4}-\d{2}$/),
  lineItemCount: z.number().int().min(1),
  netAmountMinor: z.string(),
});

const SettlementPaymentRecordedMetadataSchema = z.object({
  settlementBatchId: z.string().uuid(),
  amountMinor: z.string(),
  // What the statement became, so the collection history reads from the audit trail alone.
  resultingStatus: z.enum(["PARTIALLY_PAID", "SETTLED"]),
  outstandingMinor: z.string(),
});

const ReviewSubmittedMetadataSchema = z.object({
  verifiedReviewId: z.string().uuid(),
  reservationId: z.string().uuid(),
  branchId: z.string().uuid(),
  rating: z.number().int().min(1).max(5),
  priceHonored: z.boolean(),
  scopeHonored: z.boolean(),
  // Whether anything was written, never what was written: the audit trail is not a second
  // copy of a customer's words.
  hasComment: z.boolean(),
});

const ReviewHiddenMetadataSchema = z.object({
  verifiedReviewId: z.string().uuid(),
  branchId: z.string().uuid(),
  reason: z.string().min(1).max(500),
});

const AUDIT_METADATA_SCHEMAS: Record<SecurityAuditEventType, z.ZodTypeAny> = {
  STAFF_PROVISIONED: StaffProvisionedMetadataSchema,
  STAFF_ROLE_ASSIGNED: StaffRoleAssignedMetadataSchema,
  STAFF_ACCESS_DENIED: StaffAccessDeniedMetadataSchema,
  STAFF_PASSWORD_ROTATED: StaffPasswordRotatedMetadataSchema,
  STAFF_MFA_ENROLLED: StaffMfaEnrolledMetadataSchema,
  STAFF_LOGIN_SUCCEEDED: StaffLoginSucceededMetadataSchema,
  STAFF_LOGIN_FAILED: StaffLoginFailedMetadataSchema,
  STAFF_SESSION_REVOKED: StaffSessionRevokedMetadataSchema,

  // Provider Organization
  PROVIDER_DRAFT_CREATED: ProviderDraftCreatedMetadataSchema,
  PROVIDER_DRAFT_UPDATED: ProviderDraftUpdatedMetadataSchema,
  PROVIDER_SUBMITTED_FOR_REVIEW: ProviderSubmittedMetadataSchema,
  PROVIDER_ACTIVATED: ProviderActivatedMetadataSchema,
  PROVIDER_REJECTED: ProviderRejectedMetadataSchema,
  PROVIDER_PAUSED: ProviderPausedMetadataSchema,
  PROVIDER_RESUMED: ProviderResumedMetadataSchema,

  // Provider Branch
  BRANCH_DRAFT_CREATED: BranchDraftCreatedMetadataSchema,
  BRANCH_DRAFT_UPDATED: BranchDraftUpdatedMetadataSchema,
  BRANCH_ACTIVATED: BranchActivatedMetadataSchema,
  BRANCH_REJECTED: BranchRejectedMetadataSchema,
  BRANCH_PAUSED: BranchPausedMetadataSchema,
  BRANCH_RESUMED: BranchResumedMetadataSchema,
  BRANCH_CAPACITY_CHANGED: BranchCapacityChangedMetadataSchema,

  SERVICE_DEFINITION_CREATED: ServiceDefinitionCreatedMetadataSchema,
  SERVICE_DEFINITION_UPDATED: ServiceDefinitionUpdatedMetadataSchema,
  OFFER_DRAFT_CREATED: OfferDraftMetadataSchema,
  OFFER_DRAFT_UPDATED: OfferDraftMetadataSchema,
  OFFER_REVISION_CREATED: OfferRevisionCreatedMetadataSchema,
  OFFER_SUBMITTED_FOR_REVIEW: OfferSubmittedMetadataSchema,
  OFFER_APPROVED: OfferApprovedMetadataSchema,
  OFFER_REJECTED: OfferRejectedMetadataSchema,
  OFFER_PUBLISHED: OfferPublicationMetadataSchema,
  OFFER_PUBLICATION_REPLACED: OfferPublicationMetadataSchema,
  OFFER_UNPUBLISHED: OfferPublicationMetadataSchema,
  VEHICLE_MAKE_CREATED: VehicleMutationMetadataSchema,
  VEHICLE_MAKE_UPDATED: VehicleMutationMetadataSchema,
  VEHICLE_MODEL_CREATED: VehicleMutationMetadataSchema,
  VEHICLE_MODEL_UPDATED: VehicleMutationMetadataSchema,
  CUSTOMER_VEHICLE_CREATED: VehicleMutationMetadataSchema,
  CUSTOMER_VEHICLE_UPDATED: VehicleMutationMetadataSchema,
  CUSTOMER_VEHICLE_ARCHIVED: VehicleMutationMetadataSchema,
  OFFER_FITMENT_UPDATED: FitmentMetadataSchema,
  BRANCH_CAPABILITY_DRAFT_CREATED: BranchCapabilityMetadataSchema,
  BRANCH_CAPABILITY_DRAFT_UPDATED: BranchCapabilityMetadataSchema,
  BRANCH_CAPABILITY_SUBMITTED: BranchCapabilityMetadataSchema,
  BRANCH_CAPABILITY_APPROVED: BranchCapabilityMetadataSchema,
  BRANCH_CAPABILITY_REJECTED: BranchCapabilityMetadataSchema,
  BRANCH_CAPABILITY_WITHDRAWN: BranchCapabilityMetadataSchema,

  // Workshop staff and arrivals
  PROVIDER_STAFF_PROVISIONED: ProviderStaffProvisionedMetadataSchema,
  RESERVATION_CHECKED_IN: CheckInMetadataSchema,
  CHECK_IN_REJECTED: CheckInRejectedMetadataSchema,
  RESERVATION_COMPLETED: CompletionMetadataSchema,
  COMPLETION_REJECTED: CompletionRejectedMetadataSchema,
  ARRIVAL_FAILURE_REPORTED: ArrivalFailureReportedMetadataSchema,
  ARRIVAL_FAILURE_RESOLVED: ArrivalFailureResolvedMetadataSchema,

  // Disputes
  DISPUTE_COMPLAINT_FILED: DisputeComplaintFiledMetadataSchema,
  DISPUTE_COMPLAINTS_DISMISSED: DisputeComplaintsDismissedMetadataSchema,
  DISPUTE_OPENED: DisputeOpenedMetadataSchema,
  DISPUTE_RESOLVED: DisputeResolvedMetadataSchema,

  // Settlements
  SETTLEMENT_BATCH_GENERATED: SettlementBatchGeneratedMetadataSchema,
  SETTLEMENT_PAYMENT_RECORDED: SettlementPaymentRecordedMetadataSchema,

  // Reviews
  REVIEW_SUBMITTED: ReviewSubmittedMetadataSchema,
  REVIEW_HIDDEN: ReviewHiddenMetadataSchema,
};

/**
 * Sanitizes audit metadata using event-specific allowlists:
 * - Only recognized scalar/enum fields defined for that event type are retained.
 * - Unexpected keys, free-form sentences, credentials, and URLs are stripped.
 * - String values are checked against embedded PII/URL patterns and truncated to 128 chars.
 */
export function sanitizeAuditMetadata(
  eventType: SecurityAuditEventType,
  rawMetadata?: Record<string, unknown> | null
): Prisma.InputJsonObject {
  if (!rawMetadata || typeof rawMetadata !== "object") {
    return {};
  }

  const schema = AUDIT_METADATA_SCHEMAS[eventType];
  if (!schema) {
    return {};
  }

  const parsed = schema.safeParse(rawMetadata);
  if (!parsed.success) {
    return {};
  }

  // Defensive value scrubbing on allowlisted fields
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(parsed.data as Record<string, unknown>)) {
    if (value === null || typeof value === "boolean" || typeof value === "number") {
      result[key] = value;
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (
        trimmed.includes("@") ||
        trimmed.includes("://") ||
        /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(trimmed)
      ) {
        continue;
      }
      result[key] = trimmed.slice(0, 128);
    }
  }

  return result as Prisma.InputJsonObject;
}

export interface LogAuditEventParams {
  actorUserId?: string | null;
  eventType: SecurityAuditEventType;
  targetEntity?: string | null;
  ipFingerprint?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Persists an allowlisted security audit event to the append-oriented audit ledger.
 *
 * Requirements & Invariants:
 * 1. Strictly allowlisted event types.
 * 2. Event-specific allowlisted metadata schemas; free-form fields, PII, and credentials are eliminated.
 * 3. Validated target entity identifiers only.
 * 4. MVP Invariant: Unauthenticated requests do NOT persist database audit events, completely
 *    eliminating storage exhaustion vulnerabilities from unauthenticated callers.
 * 5. When tx is provided, persistence failure throws (rolling back outer transaction, e.g. provisioning).
 * 6. When tx is omitted (standalone denial logging), failure does NOT throw to ensure fail-closed denial.
 */
export async function logAuditEvent(
  params: LogAuditEventParams,
  tx?: Prisma.TransactionClient
): Promise<string | null> {
  const { actorUserId, eventType, targetEntity, ipFingerprint, metadata } = params;

  if (!isSecurityAuditEventType(eventType)) {
    throw new Error(`INVALID_AUDIT_EVENT_TYPE: ${eventType}`);
  }

  // MVP Invariant: Do not persist database audit events for unauthenticated/anonymous requests.
  if (!actorUserId) {
    return null;
  }

  const validatedTarget = targetEntity ? validateTargetIdentifier(targetEntity) : null;
  const sanitizedMeta = sanitizeAuditMetadata(eventType, metadata);

  try {
    const client = tx || getPrisma();

    const record = await client.securityAuditEvent.create({
      data: {
        actorUserId,
        eventType,
        targetEntity: validatedTarget,
        ipFingerprint: ipFingerprint || null,
        metadata: sanitizedMeta,
      },
      select: { id: true },
    });

    return record.id;
  } catch (err) {
    if (tx) {
      // In transaction: must throw so outer transaction rolls back (e.g. provisioning)
      throw err;
    }
    // Standalone: log warning to stderr, do not crash caller so authorization denial still proceeds
    console.error("[SecurityAudit] Failed to persist audit event:", eventType);
    return null;
  }
}
