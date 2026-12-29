import { NextRequest } from "next/server";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { assertUuidParam } from "@/lib/reservation/http";
import { ReservationError } from "@/lib/reservation/service";
import { validateRequestOrigin } from "@/lib/security/origin";
import { SettlementError } from "@/lib/settlement/error";
import { RecordPaymentSchema, recordPayment } from "@/lib/settlement/payment";

export const dynamic = "force-dynamic";

/** Records money that arrived against a statement. Append-only: there is no edit. */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ batchId: string }> }
): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    const actor = await assertStaffPermission(req.headers, "settlement:record_payment");
    if (!validateRequestOrigin(req).valid) {
      return Response.json(
        { error: "ORIGIN_DENIED", message: "Request origin is not allowed." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const { batchId } = await context.params;
    const id = assertUuidParam(batchId);
    const parsed = RecordPaymentSchema.safeParse(await req.json().catch(() => null));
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

    return Response.json(
      await recordPayment(
        { userId: actor.userId },
        id,
        parsed.data,
        new Date(),
        clientIp ? createAuditFingerprint(clientIp) : undefined
      ),
      { status: 201, headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    if (
      error instanceof AuthorizationError ||
      error instanceof SettlementError ||
      error instanceof ReservationError
    ) {
      return error.toResponse();
    }
    console.error(
      `[SettlementPayment] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
