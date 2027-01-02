import { NextRequest } from "next/server";
import { AuthorizationError } from "@/lib/dal";
import { getServerEnv } from "@/lib/env";
import { providerStaffActor } from "@/lib/provider/actor";
import { assertUuidParam } from "@/lib/reservation/http";
import { ReservationError } from "@/lib/reservation/service";
import { SettlementError } from "@/lib/settlement/error";
import { getBatch, listOwnStatements } from "@/lib/settlement/queries";

export const dynamic = "force-dynamic";

/**
 * What this workshop has been billed and has paid.
 *
 * The organization comes from the caller's own membership and is never read from the request:
 * a workshop able to name another's id and read its statements would be the worst leak this
 * system can produce. `?batchId=` narrows to one statement, still scoped the same way, so a
 * foreign id reads as absent rather than forbidden.
 */
export async function GET(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    const actor = await providerStaffActor(req);
    const batchId = new URL(req.url).searchParams.get("batchId");

    const body = batchId
      ? await getBatch(assertUuidParam(batchId), actor.providerOrganizationId)
      : await listOwnStatements(actor.providerOrganizationId);

    return Response.json(body, { headers: { "Cache-Control": "no-store, private" } });
  } catch (error) {
    if (
      error instanceof AuthorizationError ||
      error instanceof SettlementError ||
      error instanceof ReservationError
    ) {
      return error.toResponse();
    }
    console.error(
      `[ProviderStatements] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
