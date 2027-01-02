import { z } from "zod";
import type { ComplaintCategory } from "@/lib/dispute/queue-contract";

/**
 * Browser client for the signed-in customer's cars and bookings.
 *
 * Every change carries a command ID chosen by the caller. When an answer is lost, sending the
 * same ID again returns the recorded result instead of acting twice; `isUncertain` says when.
 */

const uuid = z.string().uuid();
const cursor = uuid.nullable();
const namedEntry = z.object({ nameEn: z.string().min(1), nameAr: z.string().min(1) });

const VehicleSchema = z.object({
  id: uuid,
  modelYear: z.number().int(),
  version: z.number().int().positive(),
  archivedAt: z.string().nullable(),
  make: namedEntry,
  model: namedEntry,
  catalogAvailable: z.boolean(),
});
export type CustomerVehicle = z.infer<typeof VehicleSchema>;
export const VehiclePageSchema = z.object({ items: z.array(VehicleSchema), nextCursor: cursor });

const CatalogEntrySchema = namedEntry.extend({ id: uuid });
export type CatalogEntry = z.infer<typeof CatalogEntrySchema>;
export const CatalogPageSchema = z.object({
  items: z.array(CatalogEntrySchema),
  nextCursor: cursor,
});

export const VehicleReceiptSchema = z.object({
  receipt: z.object({ resourceId: uuid, outcome: z.literal("APPLIED") }),
});
export const OfferMatchSchema = z.object({
  offerId: uuid,
  vehicleId: uuid,
  status: z.enum(["MATCH", "NO_MATCH", "UNKNOWN"]),
});
export type OfferMatchStatus = z.infer<typeof OfferMatchSchema>["status"];
// The arrival pass is deliberately not read here: My bookings issues one when it is needed.
export const BookingResultSchema = z.object({ reservationId: uuid });

export class AccountRequestError extends Error {
  constructor(
    /** The HTTP status, or 0 when no answer arrived. */
    readonly status: number,
    readonly code: string
  ) {
    super(code);
    this.name = "AccountRequestError";
  }
}

/** True when the change may have been made although no usable answer came back. */
export function isUncertain(error: unknown): boolean {
  return !(error instanceof AccountRequestError) || error.status === 0 || error.status >= 500;
}

const TIMEOUT_MS = 20_000;

async function call<T>(
  path: string,
  schema: z.ZodType<T>,
  init: { method?: "POST" | "DELETE"; body?: unknown } = {}
): Promise<T> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(path, {
      method: init.method ?? "GET",
      cache: "no-store",
      redirect: "error",
      headers: init.body === undefined ? undefined : { "Content-Type": "application/json" },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await response.json().catch(() => null);
  } catch {
    throw new AccountRequestError(0, "NO_ANSWER");
  }
  if (!response.ok) {
    const code = z.object({ error: z.string() }).safeParse(body);
    throw new AccountRequestError(response.status, code.success ? code.data.error : "UNKNOWN");
  }
  const parsed = schema.safeParse(body);
  // A success we cannot read is still a success on the server, so it counts as uncertain.
  if (!parsed.success) throw new AccountRequestError(0, "INVALID_RESPONSE");
  return parsed.data;
}

/** Reads every page, refusing to loop for ever on a cursor that never ends. */
async function readAll<T>(
  path: string,
  schema: z.ZodType<{ items: T[]; nextCursor: string | null }>
): Promise<T[]> {
  const items: T[] = [];
  let next: string | null = null;
  for (let page = 0; page < 40; page += 1) {
    const query: string = next ? `&cursor=${next}` : "";
    const result = await call(`${path}limit=50${query}`, schema);
    items.push(...result.items);
    next = result.nextCursor;
    if (!next) return items;
  }
  throw new AccountRequestError(0, "INVALID_RESPONSE");
}

/** The customer's cars, newest first. Removed cars stay in the API's list and are left out. */
export async function loadVehicles(): Promise<CustomerVehicle[]> {
  const all = await readAll("/api/v1/garage?", VehiclePageSchema);
  return all.filter((vehicle) => vehicle.archivedAt === null);
}

export const loadMakes = () => readAll("/api/v1/vehicles/catalog?", CatalogPageSchema);
export const loadModels = (makeId: string) =>
  readAll(`/api/v1/vehicles/catalog?makeId=${makeId}&`, CatalogPageSchema);

export async function addVehicle(input: {
  commandId: string;
  makeId: string;
  modelId: string;
  modelYear: number;
}): Promise<string> {
  const result = await call("/api/v1/garage", VehicleReceiptSchema, {
    method: "POST",
    body: input,
  });
  return result.receipt.resourceId;
}

export async function removeVehicle(
  vehicleId: string,
  input: { commandId: string; expectedVersion: number }
): Promise<void> {
  await call(`/api/v1/garage/${vehicleId}`, VehicleReceiptSchema, {
    method: "DELETE",
    body: input,
  });
}

export async function loadOfferMatch(
  vehicleId: string,
  offerId: string
): Promise<OfferMatchStatus> {
  const match = await call(
    `/api/v1/garage/${vehicleId}/offer-matches/${offerId}`,
    OfferMatchSchema
  );
  if (match.vehicleId !== vehicleId) throw new AccountRequestError(0, "INVALID_RESPONSE");
  return match.status;
}

export async function createBooking(input: {
  commandId: string;
  offerId: string;
  customerVehicleId: string;
  scheduledStartAt: string;
}): Promise<string> {
  const result = await call("/api/v1/reservations", BookingResultSchema, {
    method: "POST",
    body: input,
  });
  return result.reservationId;
}

export async function cancelBooking(
  reservationId: string,
  input: { commandId: string; expectedVersion: number }
): Promise<void> {
  await call(`/api/v1/reservations/${reservationId}/cancel`, BookingResultSchema, {
    method: "POST",
    body: input,
  });
}

/** Reports a problem to operations. It decides nothing about the booking. */
export async function fileComplaint(
  reservationId: string,
  input: { commandId: string; category: ComplaintCategory; description: string }
): Promise<void> {
  await call(
    `/api/v1/reservations/${reservationId}/complaints`,
    z.object({ filed: z.literal(true) }),
    { method: "POST", body: { ...input, reservationId } }
  );
}

export async function signOut(): Promise<void> {
  await call("/api/v1/auth/logout", z.object({ success: z.literal(true) }), { method: "POST" });
}
