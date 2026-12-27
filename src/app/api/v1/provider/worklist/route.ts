import { NextRequest } from "next/server";
import { AuthorizationError } from "@/lib/dal";
import { getServerEnv } from "@/lib/env";
import { providerStaffActor } from "@/lib/provider/actor";
import { branchWorklist } from "@/lib/provider/worklist";

export const dynamic = "force-dynamic";

/**
 * The terminal's screen: who the employee is, the branches they may act for, and the cars
 * expected or present at those branches. One call, because the page is useless without all
 * three and a reception screen should not flicker through three loading states.
 */
export async function GET(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "The terminal is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    const actor = await providerStaffActor(req);
    const worklist = await branchWorklist(actor);
    return Response.json(
      {
        staff: {
          role: actor.role,
          providerOrganizationId: actor.providerOrganizationId,
        },
        ...worklist,
      },
      // Never cached, anywhere: this is a shared screen in a public workshop, and one
      // employee's worklist must not be served to the next person to sign in.
      { status: 200, headers: { "Cache-Control": "no-store, private" } }
    );
  } catch (error) {
    if (error instanceof AuthorizationError) return error.toResponse();
    console.error(
      `[Terminal] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
