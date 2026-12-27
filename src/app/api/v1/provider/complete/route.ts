import { NextRequest } from "next/server";
import { AuthorizationError } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { checkRateLimit } from "@/lib/rate-limit";
import { validateRequestOrigin } from "@/lib/security/origin";
import { providerStaffActor } from "@/lib/provider/actor";
import {
  CompleteReservationSchema,
  CompletionError,
  completeReservation,
  completionResponse,
} from "@/lib/provider/complete";
import { ReservationError } from "@/lib/reservation/service";

export const dynamic = "force-dynamic";

/** Caps code guessing across reservations from one terminal session. */
const COMPLETE_LIMIT = { limit: 60, windowSeconds: 3600 };

export async function POST(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      throw new CompletionError(503, "SERVICE_UNAVAILABLE", "Completion is unavailable.");
    }
    if (!validateRequestOrigin(req).valid) {
      throw new CompletionError(403, "ORIGIN_DENIED", "Request origin is not allowed.");
    }

    const actor = await providerStaffActor(req);

    // Per staff identity, not per reservation: a stolen terminal session must not be able
    // to grind six-digit codes by moving from one reservation to the next.
    const limited = await checkRateLimit(
      `provider-complete:${actor.userId}`,
      COMPLETE_LIMIT.limit,
      COMPLETE_LIMIT.windowSeconds
    );
    if (!limited.allowed) {
      throw new CompletionError(429, "RATE_LIMITED", "Too many attempts; try again later.");
    }

    const raw = await req.text().catch(() => "");
    if (raw.length === 0 || raw.length > 4096) {
      throw new CompletionError(400, "INVALID_PAYLOAD", "Request body is missing or too large.");
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new CompletionError(400, "INVALID_PAYLOAD", "Request body is not valid JSON.");
    }
    const parsed = CompleteReservationSchema.safeParse(body);
    if (!parsed.success) {
      throw new CompletionError(400, "INVALID_PAYLOAD", "Request body failed validation.");
    }

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      undefined;

    return completionResponse(
      await completeReservation(
        actor,
        parsed.data,
        clientIp ? createAuditFingerprint(clientIp) : undefined
      )
    );
  } catch (error) {
    if (error instanceof CompletionError) return error.toResponse();
    if (error instanceof AuthorizationError) return error.toResponse();
    // Completion shares the reservation command helpers, so it inherits their errors too.
    if (error instanceof ReservationError) return error.toResponse();
    reportUnexpected(error);
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/**
 * A 500 that logs nothing costs a round trip through CI to diagnose. The error class,
 * Prisma's code and the SQLSTATE cannot carry provider or customer data; the message is
 * added only under the test profile, where the database holds seeded fixtures only.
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
  console.error(`[Completion] Unexpected failure. ${parts.join(" ")}`);
}
