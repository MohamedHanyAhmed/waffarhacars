import { NextRequest } from "next/server";
import { AuthorizationError } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { checkRateLimit } from "@/lib/rate-limit";
import { validateRequestOrigin } from "@/lib/security/origin";
import { providerStaffActor } from "@/lib/provider/actor";
import { ReservationError } from "@/lib/reservation/service";
import {
  CheckInError,
  CheckInSchema,
  checkInResponse,
  executeCheckIn,
} from "@/lib/provider/check-in";

export const dynamic = "force-dynamic";

/** Caps brute force across reservations from one terminal session. */
const CHECK_IN_LIMIT = { limit: 60, windowSeconds: 3600 };

export async function POST(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      throw new CheckInError(503, "SERVICE_UNAVAILABLE", "Check-in is unavailable.");
    }
    if (!validateRequestOrigin(req).valid) {
      throw new CheckInError(403, "ORIGIN_DENIED", "Request origin is not allowed.");
    }

    const actor = await providerStaffActor(req);

    // Per staff identity, not per reservation: a stolen terminal session must not be able to
    // grind the fallback space by moving from one reservation to the next.
    const limited = await checkRateLimit(
      `provider-check-in:${actor.userId}`,
      CHECK_IN_LIMIT.limit,
      CHECK_IN_LIMIT.windowSeconds
    );
    if (!limited.allowed) {
      throw new CheckInError(429, "RATE_LIMITED", "Too many check-in attempts; try again later.");
    }

    const raw = await req.text().catch(() => "");
    if (raw.length === 0 || raw.length > 4096) {
      throw new CheckInError(400, "INVALID_PAYLOAD", "Request body is missing or too large.");
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new CheckInError(400, "INVALID_PAYLOAD", "Request body is not valid JSON.");
    }
    const parsed = CheckInSchema.safeParse(body);
    if (!parsed.success) {
      throw new CheckInError(400, "INVALID_PAYLOAD", "Request body failed validation.");
    }

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      undefined;

    return checkInResponse(
      await executeCheckIn(
        actor,
        parsed.data,
        clientIp ? createAuditFingerprint(clientIp) : undefined
      )
    );
  } catch (error) {
    if (error instanceof CheckInError) return error.toResponse();
    if (error instanceof AuthorizationError) return error.toResponse();
    // Check-in shares the reservation command helpers, so it also inherits their errors —
    // IDEMPOTENCY_KEY_REUSED comes from priorCommand, not from anything in this module.
    if (error instanceof ReservationError) return error.toResponse();
    reportUnexpected(error);
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/**
 * Same redaction policy as the reservation API: the error class, Prisma's code and the
 * PostgreSQL SQLSTATE cannot carry provider or customer data, and the message is added only
 * under the test profile, where the database holds nothing but seeded fixtures.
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
  console.error(`[CheckIn] Unexpected failure. ${parts.join(" ")}`);
}
