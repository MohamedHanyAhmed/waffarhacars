import { NextRequest } from "next/server";
import { AuthorizationError } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { checkRateLimit } from "@/lib/rate-limit";
import { validateRequestOrigin } from "@/lib/security/origin";
import { providerStaffActor } from "@/lib/provider/actor";
import {
  ReportArrivalFailureSchema,
  arrivalFailureResponse,
  reportArrivalFailure,
} from "@/lib/provider/arrival-failure";
import { ReservationError } from "@/lib/reservation/service";

export const dynamic = "force-dynamic";

/** A report is cheap to file and consequential to the customer, so it is capped per employee. */
const REPORT_LIMIT = { limit: 30, windowSeconds: 3600 };

/**
 * Logs that a customer did not arrive. It does not decide anything: the reservation stays
 * CONFIRMED until operations finalises, which is the rule in section 5 of docs/13.
 */
export async function POST(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (!validateRequestOrigin(req).valid) {
      return Response.json(
        { error: "ORIGIN_DENIED", message: "Request origin is not allowed." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const actor = await providerStaffActor(req);
    const limited = await checkRateLimit(
      `provider-arrival-failure:${actor.userId}`,
      REPORT_LIMIT.limit,
      REPORT_LIMIT.windowSeconds
    );
    if (!limited.allowed) {
      return Response.json(
        { error: "RATE_LIMITED", message: "Too many reports; try again later." },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      );
    }

    const raw = await req.text().catch(() => "");
    if (raw.length === 0 || raw.length > 4096) {
      return Response.json(
        { error: "INVALID_PAYLOAD", message: "Request body is missing or too large." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return Response.json(
        { error: "INVALID_PAYLOAD", message: "Request body is not valid JSON." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    const parsed = ReportArrivalFailureSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: "INVALID_PAYLOAD", message: "Request body failed validation." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      undefined;

    return arrivalFailureResponse(
      await reportArrivalFailure(
        actor,
        parsed.data,
        clientIp ? createAuditFingerprint(clientIp) : undefined
      )
    );
  } catch (error) {
    if (error instanceof AuthorizationError) return error.toResponse();
    // Inherited from the shared reservation command helpers, as the completion route learned.
    if (error instanceof ReservationError) return error.toResponse();
    console.error(
      `[ArrivalFailure] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
