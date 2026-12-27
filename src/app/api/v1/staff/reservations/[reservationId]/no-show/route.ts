import { NextRequest } from "next/server";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { validateRequestOrigin } from "@/lib/security/origin";
import { assertUuidParam } from "@/lib/reservation/http";
import { ReservationError } from "@/lib/reservation/service";
import {
  ResolveArrivalFailureSchema,
  resolveArrivalFailure,
} from "@/lib/reservation/no-show-resolution";

export const dynamic = "force-dynamic";

/**
 * Operations decides a reported missed arrival. The only path that can write NO_SHOW, and it
 * refuses before the customer's grace period has run out.
 */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ reservationId: string }> }
): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    const actor = await assertStaffPermission(req.headers, "reservation:resolve");
    if (!validateRequestOrigin(req).valid) {
      return Response.json(
        { error: "ORIGIN_DENIED", message: "Request origin is not allowed." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const { reservationId } = await context.params;
    const id = assertUuidParam(reservationId);
    const parsed = ResolveArrivalFailureSchema.safeParse(await req.json().catch(() => null));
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

    const result = await resolveArrivalFailure(
      { userId: actor.userId },
      id,
      parsed.data,
      clientIp ? createAuditFingerprint(clientIp) : undefined
    );
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof ReservationError) {
      return error.toResponse();
    }
    console.error(
      `[NoShow] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
