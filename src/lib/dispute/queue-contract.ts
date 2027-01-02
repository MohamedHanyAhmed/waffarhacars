import { z } from "zod";

/**
 * What the operations queue sends its screen.
 *
 * Pure module, so the screen and the tests against real PostgreSQL check the same shape.
 */

export const COMPLAINT_CATEGORIES = [
  "SERVICE_NOT_PERFORMED",
  "QUALITY",
  "OVERCHARGE",
  "VEHICLE_DAMAGE",
  "OTHER",
] as const;
export type ComplaintCategory = (typeof COMPLAINT_CATEGORIES)[number];

/** Shortest and longest text the server accepts for an account or a decision. */
export const DISPUTE_TEXT_MIN = 10;
export const DISPUTE_TEXT_MAX = 2000;

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });

const AccountSchema = z.object({
  id: uuid,
  raisedBy: z.enum(["CUSTOMER", "PROVIDER_STAFF"]),
  category: z.enum(COMPLAINT_CATEGORIES),
  description: z.string(),
  filedAt: timestamp,
});
export type ComplaintAccount = z.infer<typeof AccountSchema>;

const VisitSchema = z.object({
  status: z.string(),
  version: z.number().int().positive(),
  scheduledStartAt: timestamp,
  // The terms frozen at booking: what was promised is what a dispute is about.
  snapshot: z
    .object({
      titleEn: z.string(),
      titleAr: z.string(),
      currency: z.string(),
      customerPriceMinor: z.string().regex(/^\d+$/),
      branchNameEn: z.string(),
      branchNameAr: z.string(),
      branchContactPhone: z.string(),
    })
    .nullable(),
});
export type DisputedVisit = z.infer<typeof VisitSchema>;

export const DisputeQueueSchema = z.object({
  pendingComplaints: z.array(
    AccountSchema.extend({ reservationId: uuid, reservation: VisitSchema })
  ),
  openCases: z.array(
    z.object({
      id: uuid,
      reservationId: uuid,
      openedAt: timestamp,
      reservation: VisitSchema.extend({ disputeComplaints: z.array(AccountSchema) }),
    })
  ),
});
export type DisputeQueue = z.infer<typeof DisputeQueueSchema>;
