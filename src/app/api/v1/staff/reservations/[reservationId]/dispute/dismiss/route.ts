import { NextRequest } from "next/server";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { resolveClientIpFromHeaders } from "@/lib/rate-limit";
import { getServerEnv } from "@/lib/env";
import { validateRequestOrigin } from "@/lib/security/origin";
import { assertUuidParam } from "@/lib/reservation/http";
import { ReservationError } from "@/lib/reservation/service";
import { DismissComplaintsSchema, dismissComplaints } from "@/lib/dispute/resolve";

export const dynamic = "force-dynamic";

/** Operations closes a visit's pending complaints without opening a dispute. */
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
    const actor = await assertStaffPermission(req.headers, "dispute:resolve");
    if (!validateRequestOrigin(req).valid) {
      return Response.json(
        { error: "ORIGIN_DENIED", message: "Request origin is not allowed." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const { reservationId } = await context.params;
    const id = assertUuidParam(reservationId);
    const parsed = DismissComplaintsSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(
        { error: "INVALID_PAYLOAD", message: "Request body failed validation." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    return Response.json(
      await dismissComplaints(
        { userId: actor.userId },
        id,
        parsed.data,
        createAuditFingerprint(resolveClientIpFromHeaders(req.headers))
      ),
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof ReservationError) {
      return error.toResponse();
    }
    console.error(
      `[ComplaintDismiss] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
