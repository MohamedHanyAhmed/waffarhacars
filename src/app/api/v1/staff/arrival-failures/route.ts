import { NextRequest } from "next/server";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { getServerEnv } from "@/lib/env";
import { listArrivalFailures } from "@/lib/reservation/no-show-resolution";

export const dynamic = "force-dynamic";

/** The operations queue of reported missed arrivals awaiting a decision. */
export async function GET(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    await assertStaffPermission(req.headers, "reservation:read");
    return Response.json(
      { data: await listArrivalFailures() },
      { headers: { "Cache-Control": "no-store, private" } }
    );
  } catch (error) {
    if (error instanceof AuthorizationError) return error.toResponse();
    console.error(
      `[ArrivalFailures] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
