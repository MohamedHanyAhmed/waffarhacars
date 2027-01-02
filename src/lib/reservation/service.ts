import "server-only";
import crypto from "node:crypto";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import type { ReservationStatus } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { OperatingHoursSchema } from "@/lib/provider/validation";
import { discoveryEnabled, eligibleRowsQuery } from "@/lib/publication/discovery";
import {
  CURRENCY_EGP,
  commissionBasisAmountMinor,
  commissionMinor,
  discountMinor,
} from "@/lib/money";
import { issuePassCredentials } from "./pass";
import { issueCompletionCredential } from "./completion-pin";
import { MAX_UPCOMING_BOOKINGS, MINIMUM_BOOKING_LEAD_MINUTES } from "./booking-window";
import { isWithinOpeningHours } from "./opening-hours";
import { RESERVATION_REVISION, canTransitionNow } from "./transitions";

/**
 * Reservation commands.
 *
 * Follows the command idiom established by `executePublicationCommand`
 * (src/lib/publication/service.ts): the client supplies a `commandId`, every outcome —
 * including a business rejection — is recorded against it, and a replay returns the
 * recorded outcome rather than acting twice.
 *
 * Error bodies are `{ error, message }`, matching the garage, offer and staff APIs. The
 * `application/problem+json` shape is used only by the auth routes.
 */

export class ReservationError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 425 | 429 | 503,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ReservationError";
  }

  toResponse(): Response {
    return Response.json(
      { error: this.code, message: this.message },
      { status: this.status, headers: { "Cache-Control": "no-store" } }
    );
  }
}

function unavailable(): ReservationError {
  return new ReservationError(503, "SERVICE_UNAVAILABLE", "Reservations are unavailable.");
}

const uuid = z.string().uuid();

export const CreateReservationSchema = z
  .object({
    commandId: uuid,
    offerId: uuid,
    customerVehicleId: uuid,
    // Appointment start. The end is derived from the offer's own duration and is never
    // accepted from the client.
    scheduledStartAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type CreateReservationInput = z.infer<typeof CreateReservationSchema>;

export const CancelReservationSchema = z
  .object({
    commandId: uuid,
    expectedVersion: z.number().int().min(1),
    reason: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();
export type CancelReservationInput = z.infer<typeof CancelReservationSchema>;

export const IssuePassSchema = z.object({ commandId: uuid }).strict();
export type IssuePassInput = z.infer<typeof IssuePassSchema>;

export const RevealCompletionCodeSchema = z.object({ commandId: uuid }).strict();
export type RevealCompletionCodeInput = z.infer<typeof RevealCompletionCodeSchema>;

export function fingerprintOf(actorUserId: string, action: string, payload: unknown): string {
  return crypto
    .createHash("sha256")
    .update(`reservation-command:v1\0${action}\0${actorUserId}\0${JSON.stringify(payload)}`)
    .digest("hex");
}

export type CommandReceipt = {
  commandId: string;
  action: string;
  reservationId: string | null;
  outcome: "APPLIED" | "REJECTED";
  httpStatus: number;
  errorCode: string | null;
  resultVersion: number | null;
  resultStatus: ReservationStatus | null;
  createdAt: Date;
};

export type CommandRow = {
  commandId: string;
  action: string;
  reservationId: string | null;
  outcome: "APPLIED" | "REJECTED";
  httpStatus: number;
  errorCode: string | null;
  resultVersion: number | null;
  resultStatus: ReservationStatus | null;
  createdAt: Date;
};

export function receipt(row: CommandRow): CommandReceipt {
  return {
    commandId: row.commandId,
    action: row.action,
    reservationId: row.reservationId,
    outcome: row.outcome,
    httpStatus: row.httpStatus,
    errorCode: row.errorCode,
    resultVersion: row.resultVersion,
    resultStatus: row.resultStatus,
    createdAt: row.createdAt,
  };
}

/** Plaintext pass credentials. Returned once, at issue, and never recoverable after. */
export type PassPlaintext = { payload: string; fallbackCode: string; validUntil: Date };

export type ReservationCommandResult = {
  command: CommandReceipt;
  reservationId: string | null;
  /**
   * Present only on the call that actually issued the credentials. A replayed command
   * cannot return them: only their digests are stored, by design.
   */
  pass: PassPlaintext | null;
};

type VisibleOfferRow = {
  offerId: string;
  revisionId: string;
  providerId: string;
  branchId: string;
  branchNameEn: string;
  branchNameAr: string;
  streetAddressEn: string;
  streetAddressAr: string;
  categoryCode: string;
  categoryNameEn: string;
  categoryNameAr: string;
  serviceCode: string;
  serviceNameEn: string;
  serviceNameAr: string;
  serviceScopeEn: string;
  serviceScopeAr: string;
  titleEn: string;
  titleAr: string;
  includedLaborEn: string;
  includedLaborAr: string;
  includedPartsEn: string;
  includedPartsAr: string;
  excludedLaborEn: string;
  excludedLaborAr: string;
  excludedPartsEn: string;
  excludedPartsAr: string;
  bookingRule: "APPOINTMENT_REQUIRED" | "WALK_IN_ALLOWED" | "CONTACT_TO_BOOK";
  durationMinutes: number;
  validFrom: Date;
  validUntil: Date;
  normalPriceMinor: bigint;
  customerPriceMinor: bigint;
};

type TxClient = Parameters<Parameters<ReturnType<typeof getPrisma>["$transaction"]>[0]>[0];

/**
 * Serialize a branch's capacity check with its insert.
 *
 * Counting overlapping reservations and then inserting is not safe under READ COMMITTED:
 * two concurrent bookings both see `capacity - 1` free and both commit. The conflicting row
 * does not exist yet, so `FOR UPDATE` has nothing to lock, and an exclusion constraint
 * cannot express "at most N" for N > 1. The lock covers the whole branch rather than a
 * branch-and-day key so that an appointment spanning midnight cannot slip between two keys.
 */
async function lockBranchCapacity(tx: TxClient, branchId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`reservation:branch:${branchId}`}, 0))`;
}

/**
 * Serialize one customer's duplicate and upcoming-booking checks.
 *
 * Keyed by customer alone: two bookings for different cars must still wait for each other, or
 * both could count the same bookings and pass the limit together.
 *
 * `$executeRaw`, not `$queryRaw`: `pg_advisory_xact_lock` returns `void`, and Prisma cannot
 * deserialize a void column, so the lock is taken and the call then fails on the way back
 * with P2010. `src/lib/otp/challenge-service.ts` takes its lock the same way; the fitment
 * services instead coerce the result with `IS NULL AS locked`.
 */
async function lockCustomerBooking(tx: TxClient, customerUserId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`reservation:customer:${customerUserId}`}, 0))`;
}

export async function priorCommand(
  tx: TxClient,
  commandId: string,
  actorUserId: string,
  action: string,
  fingerprint: string
): Promise<CommandReceipt | null> {
  const prior = await tx.reservationCommand.findUnique({ where: { commandId } });
  if (!prior) return null;
  // A command id belongs to the actor that first used it. Anyone else asking is told the
  // command does not exist, rather than that it belongs to someone else.
  if (prior.actorUserId !== actorUserId) {
    throw new ReservationError(404, "COMMAND_NOT_FOUND", "Command not found.");
  }
  if (prior.action !== action || prior.fingerprint !== fingerprint) {
    throw new ReservationError(
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "This command id was already used for a different request."
    );
  }
  return receipt(prior);
}

export async function createReservation(
  actor: { userId: string },
  input: CreateReservationInput
): Promise<ReservationCommandResult> {
  if (!discoveryEnabled()) throw unavailable();
  const prisma = getPrisma();
  const action = "CREATE";
  const fingerprint = fingerprintOf(actor.userId, action, {
    offerId: input.offerId,
    customerVehicleId: input.customerVehicleId,
    scheduledStartAt: input.scheduledStartAt,
  });
  const scheduledStartAt = new Date(input.scheduledStartAt);
  if (Number.isNaN(scheduledStartAt.getTime())) {
    throw new ReservationError(400, "INVALID_PAYLOAD", "scheduledStartAt is not a valid instant.");
  }

  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('lock_timeout', '3000ms', true)`;

      const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
      if (replay) {
        return { command: replay, reservationId: replay.reservationId, pass: null };
      }

      // The vehicle must be the caller's. A vehicle that is not theirs, or is archived, is
      // reported as absent so the endpoint cannot be used to probe other people's garages.
      const [vehicle] = await tx.$queryRaw<
        Array<{ id: string; makeId: string; modelId: string; modelYear: number }>
      >`
        SELECT id, "makeId", "modelId", "modelYear" FROM customer_vehicles
        WHERE id = ${input.customerVehicleId}::uuid AND "ownerUserId" = ${actor.userId}::uuid
          AND "archivedAt" IS NULL
        FOR UPDATE
      `;
      if (!vehicle) {
        throw new ReservationError(404, "VEHICLE_NOT_FOUND", "Vehicle not found.");
      }

      const offerExists = await tx.offer.findUnique({
        where: { id: input.offerId },
        select: { id: true },
      });
      if (!offerExists) {
        throw new ReservationError(404, "OFFER_NOT_FOUND", "Offer not found.");
      }

      let errorCode: string | null = null;
      let httpStatus = 201;
      const reject = (code: string, status: 409 | 422) => {
        if (errorCode) return;
        errorCode = code;
        httpStatus = status;
      };

      // Everything the snapshot needs, gated by the same visibility rules customer
      // discovery uses: published, approved, active provider and branch, vetted, attested
      // fitment, inside the revision's validity window.
      const visible = await tx.$queryRaw<VisibleOfferRow[]>(
        Prisma.sql`WITH visible AS (${eligibleRowsQuery({ offerId: input.offerId, limit: 1 })})
          SELECT * FROM visible`
      );
      const offer = visible[0];
      if (!offer) reject("OFFER_NOT_BOOKABLE", 409);

      let scheduledEndAt: Date | null = null;
      let capacity = 0;

      if (offer) {
        // Fixed lock order — provider, then branch — matching the publication service, so
        // the two cannot deadlock against each other.
        await tx.$queryRaw`SELECT id FROM provider_organizations WHERE id = ${offer.providerId}::uuid FOR UPDATE`;
        const [branch] = await tx.$queryRaw<
          Array<{
            id: string;
            status: string;
            concurrentCapacity: number;
            contactPhone: string;
            operatingHours: unknown;
          }>
        >`
          SELECT id, status, "concurrentCapacity", "contactPhone", "operatingHours"
          FROM provider_branches
          WHERE id = ${offer.branchId}::uuid AND "providerOrganizationId" = ${offer.providerId}::uuid
          FOR UPDATE
        `;
        if (!branch || branch.status !== "ACTIVE") {
          reject("BRANCH_UNAVAILABLE", 409);
        } else {
          capacity = branch.concurrentCapacity;
        }

        if (offer.bookingRule === "CONTACT_TO_BOOK") {
          // The provider agreed to take these by phone only; the platform must not commit
          // them to an appointment it never promised.
          reject("BOOKING_NOT_SUPPORTED", 422);
        }

        scheduledEndAt = new Date(scheduledStartAt.getTime() + offer.durationMinutes * 60_000);
        const earliest = new Date(Date.now() + MINIMUM_BOOKING_LEAD_MINUTES * 60_000);
        if (
          scheduledStartAt < earliest ||
          scheduledStartAt < offer.validFrom ||
          scheduledStartAt >= offer.validUntil
        ) {
          reject("SCHEDULE_OUT_OF_RANGE", 422);
        }

        // Hours that cannot be read count as closed: promising a visit nobody can confirm the
        // branch is open for is worse than refusing it.
        const hours = OperatingHoursSchema.safeParse(branch?.operatingHours);
        if (!hours.success || !isWithinOpeningHours(hours.data, scheduledStartAt, scheduledEndAt)) {
          reject("OUTSIDE_OPENING_HOURS", 422);
        }

        // Verified fitment: the vehicle's make, model and year must sit inside both the
        // offer's coverage and the branch's attested capability for that category.
        const [match] = await tx.$queryRaw<Array<{ covered: boolean }>>`
          SELECT EXISTS (
            SELECT 1
            FROM offers o
            JOIN service_definitions sd ON sd.id = o."serviceDefinitionId"
            JOIN branch_capability_current bc ON bc."branchId" = o."branchId" AND bc."categoryId" = sd."categoryId"
            JOIN branch_capability_versions cv ON cv.id = bc."activeVersionId"
              AND cv.status = 'ACTIVE'::"BranchCapabilityStatus" AND cv.attested = true
            JOIN offer_fitment_coverage ofc ON ofc."revisionId" = ${offer.revisionId}::uuid
              AND ofc."makeId" = ${vehicle.makeId}::uuid AND ofc."modelId" = ${vehicle.modelId}::uuid
              AND ofc."yearFrom" <= ${vehicle.modelYear} AND ${vehicle.modelYear} <= ofc."yearTo"
            JOIN branch_capability_coverage bcc ON bcc."versionId" = cv.id
              AND bcc."makeId" = ${vehicle.makeId}::uuid AND bcc."modelId" = ${vehicle.modelId}::uuid
              AND bcc."yearFrom" <= ${vehicle.modelYear} AND ${vehicle.modelYear} <= bcc."yearTo"
            JOIN vehicle_makes vm ON vm.id = ${vehicle.makeId}::uuid AND vm."isActive" = true
            JOIN vehicle_models vmo ON vmo.id = ${vehicle.modelId}::uuid AND vmo."isActive" = true
            WHERE o.id = ${input.offerId}::uuid
          ) AS covered
        `;
        if (!match?.covered) reject("VEHICLE_NOT_COMPATIBLE", 422);
      }

      if (!errorCode && offer && scheduledEndAt) {
        await lockCustomerBooking(tx, actor.userId);
        const [duplicate] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM reservations
          WHERE "customerUserId" = ${actor.userId}::uuid AND "offerId" = ${input.offerId}::uuid
            AND "customerVehicleId" = ${input.customerVehicleId}::uuid
            AND status IN ('CONFIRMED','CHECKED_IN')
          LIMIT 1
        `;
        if (duplicate) {
          reject("DUPLICATE_RESERVATION", 409);
        }

        // One car cannot be at two workshops. The vehicle row locked above makes two bookings
        // for the same car wait for each other, so both cannot find the time free.
        const [clash] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM reservations
          WHERE "customerVehicleId" = ${input.customerVehicleId}::uuid
            AND status IN ('CONFIRMED','CHECKED_IN')
            AND tsrange("scheduledStartAt", "scheduledEndAt")
                && tsrange(${scheduledStartAt}::timestamp, ${scheduledEndAt}::timestamp)
          LIMIT 1
        `;
        if (clash) reject("VEHICLE_ALREADY_BOOKED", 409);

        // Visits whose time has passed hold no place, so one nobody has closed yet does not
        // count against the customer.
        const upcoming = await tx.reservation.count({
          where: {
            customerUserId: actor.userId,
            status: "CONFIRMED",
            scheduledEndAt: { gt: new Date() },
          },
        });
        if (upcoming >= MAX_UPCOMING_BOOKINGS) reject("TOO_MANY_UPCOMING_BOOKINGS", 409);

        if (!errorCode) {
          await lockBranchCapacity(tx, offer.branchId);
          const [occupancy] = await tx.$queryRaw<Array<{ taken: bigint }>>`
            SELECT count(*)::bigint AS taken FROM reservations
            WHERE "branchId" = ${offer.branchId}::uuid
              AND status IN ('CONFIRMED','CHECKED_IN')
              AND tsrange("scheduledStartAt", "scheduledEndAt")
                  && tsrange(${scheduledStartAt}::timestamp, ${scheduledEndAt}::timestamp)
          `;
          if (Number(occupancy?.taken ?? 0n) >= capacity) {
            reject("CAPACITY_EXHAUSTED", 409);
          }
        }
      }

      let reservationId: string | null = null;
      let pass: PassPlaintext | null = null;
      let resultStatus: ReservationStatus | null = null;
      let resultVersion: number | null = null;

      if (!errorCode && offer && scheduledEndAt) {
        if (!canTransitionNow("DRAFT", "CONFIRMED")) {
          // Unreachable while the flow table allows DRAFT -> CONFIRMED; present so that
          // narrowing the table cannot silently leave this path writing an illegal state.
          throw unavailable();
        }
        const now = new Date();
        const created = await tx.reservation.create({
          data: {
            customerUserId: actor.userId,
            customerVehicleId: input.customerVehicleId,
            offerId: offer.offerId,
            offerRevisionId: offer.revisionId,
            providerOrganizationId: offer.providerId,
            branchId: offer.branchId,
            status: "CONFIRMED",
            revision: RESERVATION_REVISION.CONFIRMED,
            version: 1,
            scheduledStartAt,
            scheduledEndAt,
            confirmedAt: now,
          },
          select: { id: true, version: true, status: true },
        });
        reservationId = created.id;
        resultStatus = created.status;
        resultVersion = created.version;

        const [{ contactPhone }] = await tx.$queryRaw<Array<{ contactPhone: string }>>`
          SELECT "contactPhone" FROM provider_branches WHERE id = ${offer.branchId}::uuid
        `;
        const discount = discountMinor(offer.normalPriceMinor, offer.customerPriceMinor);
        const [revisionTerms] = await tx.$queryRaw<
          Array<{ commissionBasis: "DISCOUNTED_CUSTOMER_PRICE"; commissionRateBps: number }>
        >`
          SELECT "commissionBasis", "commissionRateBps" FROM offer_revisions
          WHERE id = ${offer.revisionId}::uuid AND "offerId" = ${offer.offerId}::uuid
        `;
        const basisAmount = commissionBasisAmountMinor(revisionTerms.commissionBasis, {
          normalPriceMinor: offer.normalPriceMinor,
          customerPriceMinor: offer.customerPriceMinor,
        });

        await tx.reservationSnapshot.create({
          data: {
            reservationId: created.id,
            categoryCode: offer.categoryCode,
            categoryNameEn: offer.categoryNameEn,
            categoryNameAr: offer.categoryNameAr,
            serviceCode: offer.serviceCode,
            serviceNameEn: offer.serviceNameEn,
            serviceNameAr: offer.serviceNameAr,
            titleEn: offer.titleEn,
            titleAr: offer.titleAr,
            serviceScopeEn: offer.serviceScopeEn,
            serviceScopeAr: offer.serviceScopeAr,
            includedLaborEn: offer.includedLaborEn,
            includedLaborAr: offer.includedLaborAr,
            includedPartsEn: offer.includedPartsEn,
            includedPartsAr: offer.includedPartsAr,
            excludedLaborEn: offer.excludedLaborEn,
            excludedLaborAr: offer.excludedLaborAr,
            excludedPartsEn: offer.excludedPartsEn,
            excludedPartsAr: offer.excludedPartsAr,
            bookingRule: offer.bookingRule,
            durationMinutes: offer.durationMinutes,
            currency: CURRENCY_EGP,
            normalPriceMinor: offer.normalPriceMinor,
            customerPriceMinor: offer.customerPriceMinor,
            discountMinor: discount,
            commissionBasis: revisionTerms.commissionBasis,
            commissionRateBps: revisionTerms.commissionRateBps,
            commissionAmountMinor: commissionMinor(basisAmount, revisionTerms.commissionRateBps),
            branchNameEn: offer.branchNameEn,
            branchNameAr: offer.branchNameAr,
            branchStreetAddressEn: offer.streetAddressEn,
            branchStreetAddressAr: offer.streetAddressAr,
            branchContactPhone: contactPhone,
          },
        });

        const credentials = issuePassCredentials({
          reservationId: created.id,
          branchId: offer.branchId,
          scheduledStartAt,
          scheduledEndAt,
        });
        await tx.discountCheckInPass.create({
          data: { reservationId: created.id, branchId: offer.branchId, ...credentials.persisted },
        });
        pass = {
          payload: credentials.plaintext.payload,
          fallbackCode: credentials.plaintext.fallbackCode,
          validUntil: credentials.persisted.validUntil,
        };
      }

      const recorded = await tx.reservationCommand.create({
        data: {
          commandId: input.commandId,
          actorUserId: actor.userId,
          action,
          reservationId,
          fingerprint,
          outcome: errorCode ? "REJECTED" : "APPLIED",
          httpStatus: errorCode ? httpStatus : 201,
          errorCode,
          resultVersion,
          resultStatus,
        },
      });

      return { command: receipt(recorded), reservationId, pass };
    },
    { timeout: 15_000 }
  );
}

export async function cancelReservation(
  actor: { userId: string },
  reservationId: string,
  input: CancelReservationInput
): Promise<ReservationCommandResult> {
  const prisma = getPrisma();
  const action = "CANCEL";
  const fingerprint = fingerprintOf(actor.userId, action, {
    reservationId,
    expectedVersion: input.expectedVersion,
    reason: input.reason ?? null,
  });

  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('lock_timeout', '3000ms', true)`;
      const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
      if (replay) {
        return { command: replay, reservationId: replay.reservationId, pass: null };
      }

      const [current] = await tx.$queryRaw<
        Array<{ id: string; status: ReservationStatus; version: number }>
      >`
        SELECT id, status, version FROM reservations
        WHERE id = ${reservationId}::uuid AND "customerUserId" = ${actor.userId}::uuid
        FOR UPDATE
      `;
      if (!current) {
        throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }

      let errorCode: string | null = null;
      let httpStatus = 200;
      if (input.expectedVersion !== current.version) {
        errorCode = "CONCURRENT_MODIFICATION";
        httpStatus = 409;
      } else if (
        // The lifecycle also allows CHECKED_IN -> CANCELLED, but only by agreement with the
        // workshop (docs/13 section 5). Alone, a customer could use it to have the work done and
        // leave no commission; after arrival they raise a complaint instead.
        current.status !== "CONFIRMED" ||
        !canTransitionNow(current.status, "CANCELLED")
      ) {
        errorCode = "TRANSITION_NOT_ALLOWED";
        httpStatus = 409;
      }

      let resultStatus = current.status;
      let resultVersion = current.version;

      if (!errorCode) {
        const now = new Date();
        const updated = await tx.reservation.update({
          where: { id: current.id },
          data: {
            status: "CANCELLED",
            revision: RESERVATION_REVISION.CANCELLED,
            version: { increment: 1 },
            cancelledAt: now,
            cancelledByUserId: actor.userId,
            cancellationReason: input.reason ?? null,
          },
          select: { status: true, version: true },
        });
        resultStatus = updated.status;
        resultVersion = updated.version;
        // The slot is released and the pass must stop working with it.
        await tx.discountCheckInPass.updateMany({
          where: { reservationId: current.id, status: "ACTIVE" },
          data: { status: "REVOKED", supersededAt: now },
        });
      }

      const recorded = await tx.reservationCommand.create({
        data: {
          commandId: input.commandId,
          actorUserId: actor.userId,
          action,
          reservationId: current.id,
          fingerprint,
          outcome: errorCode ? "REJECTED" : "APPLIED",
          httpStatus,
          errorCode,
          resultVersion,
          resultStatus,
        },
      });
      return { command: receipt(recorded), reservationId: current.id, pass: null };
    },
    { timeout: 15_000 }
  );
}

/**
 * Issue a pass, replacing any active one.
 *
 * Only digests are stored, so a pass cannot be shown twice; asking to see it mints a fresh
 * token and retires the previous one. A partial unique index keeps at most one ACTIVE pass
 * per reservation, so the provider terminal can never match two live tokens.
 */
export async function issueReservationPass(
  actor: { userId: string },
  reservationId: string,
  input: IssuePassInput
): Promise<ReservationCommandResult> {
  const prisma = getPrisma();
  const action = "ISSUE_PASS";
  const fingerprint = fingerprintOf(actor.userId, action, { reservationId });

  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT set_config('lock_timeout', '3000ms', true)`;
      const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
      if (replay) {
        return { command: replay, reservationId: replay.reservationId, pass: null };
      }

      const [current] = await tx.$queryRaw<
        Array<{
          id: string;
          status: ReservationStatus;
          version: number;
          branchId: string;
          scheduledStartAt: Date;
          scheduledEndAt: Date;
        }>
      >`
        SELECT id, status, version, "branchId", "scheduledStartAt", "scheduledEndAt"
        FROM reservations
        WHERE id = ${reservationId}::uuid AND "customerUserId" = ${actor.userId}::uuid
        FOR UPDATE
      `;
      if (!current) {
        throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }

      let errorCode: string | null = null;
      let httpStatus = 201;
      // A pass is only meaningful while the visit is still ahead or under way.
      if (current.status !== "CONFIRMED") {
        errorCode = "PASS_NOT_AVAILABLE";
        httpStatus = 409;
      }

      let pass: PassPlaintext | null = null;
      if (!errorCode) {
        const now = new Date();
        await tx.discountCheckInPass.updateMany({
          where: { reservationId: current.id, status: "ACTIVE" },
          data: { status: "REVOKED", supersededAt: now },
        });
        const credentials = issuePassCredentials({
          reservationId: current.id,
          branchId: current.branchId,
          scheduledStartAt: current.scheduledStartAt,
          scheduledEndAt: current.scheduledEndAt,
        });
        await tx.discountCheckInPass.create({
          data: {
            reservationId: current.id,
            branchId: current.branchId,
            ...credentials.persisted,
          },
        });
        pass = {
          payload: credentials.plaintext.payload,
          fallbackCode: credentials.plaintext.fallbackCode,
          validUntil: credentials.persisted.validUntil,
        };
      }

      const recorded = await tx.reservationCommand.create({
        data: {
          commandId: input.commandId,
          actorUserId: actor.userId,
          action,
          reservationId: current.id,
          fingerprint,
          outcome: errorCode ? "REJECTED" : "APPLIED",
          httpStatus,
          errorCode,
          resultVersion: current.version,
          resultStatus: current.status,
        },
      });
      return { command: receipt(recorded), reservationId: current.id, pass };
    },
    { timeout: 15_000 }
  );
}

/**
 * Reveals the customer's half of the mutual completion handshake.
 *
 * Only available once the car is actually in the workshop: before check-in there is nothing
 * to confirm, and a code revealed early could be read off a phone and used to close a job
 * that never happened.
 *
 * Each reveal supersedes the previous code rather than returning it, because only a keyed
 * digest is stored. A replayed command therefore returns the receipt with no code at all —
 * the same honest answer `issueReservationPass` gives, since the plaintext cannot be
 * recovered and inventing a fresh one would break the replay contract.
 */
export async function revealCompletionCode(
  actor: { userId: string },
  reservationId: string,
  input: RevealCompletionCodeInput
): Promise<CompletionCodeResult> {
  const prisma = getPrisma();
  const action = "REVEAL_COMPLETION_CODE";
  const fingerprint = fingerprintOf(actor.userId, action, { reservationId });

  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('lock_timeout', '3000ms', true)`;
      const replay = await priorCommand(tx, input.commandId, actor.userId, action, fingerprint);
      if (replay) {
        return { command: replay, reservationId: replay.reservationId, completionCode: null };
      }

      const [current] = await tx.$queryRaw<
        Array<{ id: string; status: ReservationStatus; version: number }>
      >`
        SELECT id, status, version
        FROM reservations
        WHERE id = ${reservationId}::uuid AND "customerUserId" = ${actor.userId}::uuid
        FOR UPDATE
      `;
      if (!current) {
        throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
      }

      let errorCode: string | null = null;
      let httpStatus = 201;
      if (current.status !== "CHECKED_IN") {
        errorCode = "COMPLETION_CODE_NOT_AVAILABLE";
        httpStatus = 409;
      }

      let completionCode: { code: string; expiresAt: Date } | null = null;
      if (!errorCode) {
        const now = new Date();
        await tx.completionCredential.updateMany({
          where: { reservationId: current.id, status: "ACTIVE" },
          data: { status: "SUPERSEDED", supersededAt: now },
        });
        const credential = issueCompletionCredential({ reservationId: current.id, now });
        await tx.completionCredential.create({
          data: { reservationId: current.id, ...credential.persisted },
        });
        completionCode = {
          code: credential.plaintext.code,
          expiresAt: credential.persisted.expiresAt,
        };
      }

      const recorded = await tx.reservationCommand.create({
        data: {
          commandId: input.commandId,
          actorUserId: actor.userId,
          action,
          reservationId: current.id,
          fingerprint,
          outcome: errorCode ? "REJECTED" : "APPLIED",
          httpStatus,
          errorCode,
          resultVersion: current.version,
          resultStatus: current.status,
        },
      });
      return { command: receipt(recorded), reservationId: current.id, completionCode };
    },
    { timeout: 15_000 }
  );
}

export type CompletionCodeResult = {
  command: CommandReceipt;
  reservationId: string | null;
  completionCode: { code: string; expiresAt: Date } | null;
};

const reservationSelect = {
  id: true,
  status: true,
  revision: true,
  version: true,
  scheduledStartAt: true,
  scheduledEndAt: true,
  confirmedAt: true,
  cancelledAt: true,
  cancellationReason: true,
  offerId: true,
  offerRevisionId: true,
  branchId: true,
  customerVehicleId: true,
  createdAt: true,
  snapshot: true,
  // The customer has to know which door to walk through. The snapshot freezes the commercial
  // terms, not the address, so the branch is read live: if a workshop corrects its street or
  // phone, the person standing outside should get the corrected one.
  branch: {
    select: {
      id: true,
      nameEn: true,
      nameAr: true,
      streetAddressEn: true,
      streetAddressAr: true,
      contactPhone: true,
    },
  },
  checkInPasses: {
    where: { status: "ACTIVE" as const },
    select: { id: true, status: true, validFrom: true, validUntil: true, issuedAt: true },
  },
  // Only the customer's own report. The workshop's account is for operations, not for them.
  disputeComplaints: {
    where: { raisedBy: "CUSTOMER" as const },
    select: { id: true, status: true, filedAt: true },
  },
} satisfies Prisma.ReservationSelect;

export async function listReservations(actor: { userId: string }) {
  return getPrisma().reservation.findMany({
    where: { customerUserId: actor.userId },
    select: reservationSelect,
    orderBy: [{ scheduledStartAt: "desc" }, { id: "desc" }],
    take: 50,
  });
}

export async function getReservation(actor: { userId: string }, reservationId: string) {
  const found = await getPrisma().reservation.findFirst({
    where: { id: reservationId, customerUserId: actor.userId },
    select: reservationSelect,
  });
  if (!found) throw new ReservationError(404, "RESERVATION_NOT_FOUND", "Reservation not found.");
  return found;
}

export async function getReservationCommand(actor: { userId: string }, commandId: string) {
  const found = await getPrisma().reservationCommand.findFirst({
    where: { commandId, actorUserId: actor.userId },
  });
  if (!found) throw new ReservationError(404, "COMMAND_NOT_FOUND", "Command not found.");
  return receipt(found);
}
