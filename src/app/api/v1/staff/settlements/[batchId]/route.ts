import { NextRequest } from "next/server";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { getServerEnv } from "@/lib/env";
import { assertUuidParam } from "@/lib/reservation/http";
import { ReservationError } from "@/lib/reservation/service";
import { SettlementError } from "@/lib/settlement/error";
import { getBatch } from "@/lib/settlement/queries";

export const dynamic = "force-dynamic";

/** One statement with its line items and every payment recorded against it. */
export async function GET(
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
    await assertStaffPermission(req.headers, "ledger:read");
    const { batchId } = await context.params;
    return Response.json(await getBatch(assertUuidParam(batchId)), {
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    if (
      error instanceof AuthorizationError ||
      error instanceof SettlementError ||
      error instanceof ReservationError
    ) {
      return error.toResponse();
    }
    console.error(
      `[SettlementDetail] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
