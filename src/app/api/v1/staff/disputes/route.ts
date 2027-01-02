import { NextRequest } from "next/server";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { getServerEnv } from "@/lib/env";
import { listDisputes } from "@/lib/dispute/resolve";
import { serialize } from "@/lib/reservation/http";

export const dynamic = "force-dynamic";

/** The operations queue: complaints awaiting a case, and cases awaiting a decision. */
export async function GET(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    await assertStaffPermission(req.headers, "dispute:read");
    return Response.json(serialize(await listDisputes()), {
      headers: { "Cache-Control": "no-store, private" },
    });
  } catch (error) {
    if (error instanceof AuthorizationError) return error.toResponse();
    console.error(
      `[Disputes] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
