import "server-only";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { AuthorizationError } from "@/lib/dal";
import { getServerEnv } from "@/lib/env";
import { validateRequestOrigin } from "@/lib/security/origin";
import { VehicleError, customerActor } from "@/lib/vehicle/service";
import { ReservationError } from "./service";

const uuidParam = z.string().uuid();

export function assertUuidParam(value: string): string {
  if (!uuidParam.safeParse(value).success) {
    throw new ReservationError(400, "INVALID_PAYLOAD", "Invalid resource identifier.");
  }
  return value;
}

/**
 * Recursively prepares a value for JSON: BigInt money becomes a decimal string and Date
 * becomes ISO-8601, matching the convention in src/lib/offer/service.ts. Money is never
 * sent as a JSON number, which cannot hold every 64-bit integer exactly.
 */
export function serialize<T>(value: T): T {
  if (typeof value === "bigint") return value.toString() as T;
  if (value instanceof Date) return value.toISOString() as T;
  if (Array.isArray(value)) return value.map(serialize) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, serialize(item)])
    ) as T;
  }
  return value;
}

export function json(body: unknown, status = 200): Response {
  return Response.json(serialize(body), {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

/**
 * An unexpected error used to reach the client as a bare 500 and leave no trace at all,
 * which makes a production fault undiagnosable. `src/lib/db.ts` deliberately redacts Prisma
 * payloads, so this logs only identifiers that cannot carry provider or customer data: the
 * error class, Prisma's own error code, and the PostgreSQL SQLSTATE. Under the test profile
 * it adds the message, where the only data in the database is seeded fixtures; that branch
 * cannot widen what production logs.
 */
function reportUnexpected(error: unknown): void {
  const name = error instanceof Error ? error.constructor.name : typeof error;
  const code = (error as { code?: unknown })?.code;
  const sqlState = (error as { meta?: { code?: unknown } })?.meta?.code;
  const parts = [`class=${name}`];
  if (typeof code === "string") parts.push(`code=${code}`);
  if (typeof sqlState === "string") parts.push(`sqlstate=${sqlState}`);
  if (process.env.NODE_ENV === "test" && error instanceof Error) {
    parts.push(`message=${error.message.replace(/\s+/g, " ")}`);
  }
  console.error(`[Reservation] Unexpected failure. ${parts.join(" ")}`);
}

/**
 * Customer-authenticated wrapper. Reuses `customerActor`, which additionally enforces a
 * verified phone, a live session and session-age limits.
 */
export async function withReservationApi(
  req: NextRequest,
  handler: (actor: { userId: string; profileId: string }) => Promise<Response>
): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      throw new ReservationError(503, "SERVICE_UNAVAILABLE", "Reservations are unavailable.");
    }
    if (req.method !== "GET" && !validateRequestOrigin(req).valid) {
      throw new ReservationError(403, "ORIGIN_DENIED", "Request origin is not allowed.");
    }
    return await handler(await customerActor(req));
  } catch (error) {
    if (
      error instanceof ReservationError ||
      error instanceof VehicleError ||
      error instanceof AuthorizationError
    ) {
      return error.toResponse();
    }
    reportUnexpected(error);
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/** Reads and validates a JSON body, capped so an oversized payload is refused early. */
export async function parseBody<T>(req: NextRequest, schema: z.ZodType<T>): Promise<T> {
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    throw new ReservationError(400, "INVALID_PAYLOAD", "Request body could not be read.");
  }
  if (raw.length === 0 || raw.length > 4096) {
    throw new ReservationError(400, "INVALID_PAYLOAD", "Request body is missing or too large.");
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ReservationError(400, "INVALID_PAYLOAD", "Request body is not valid JSON.");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ReservationError(400, "INVALID_PAYLOAD", "Request body failed validation.");
  }
  return parsed.data;
}

/**
 * Renders a command outcome. A rejection recorded against the command id is returned with
 * the status it was recorded under, so a replay answers exactly as the first attempt did.
 */
export function commandResponse(result: {
  command: { outcome: string; httpStatus: number; errorCode: string | null };
  reservationId: string | null;
  pass: unknown;
}): Response {
  if (result.command.outcome === "REJECTED") {
    return Response.json(
      {
        error: result.command.errorCode,
        message: "The reservation command was rejected.",
        command: serialize(result.command),
      },
      { status: result.command.httpStatus, headers: { "Cache-Control": "no-store" } }
    );
  }
  return json(
    { command: result.command, reservationId: result.reservationId, pass: result.pass },
    result.command.httpStatus
  );
}
