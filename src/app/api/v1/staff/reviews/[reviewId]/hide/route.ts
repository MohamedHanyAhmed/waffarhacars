import { NextRequest } from "next/server";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { assertUuidParam } from "@/lib/reservation/http";
import { ReservationError } from "@/lib/reservation/service";
import { HideReviewSchema, hideResponse, hideReview } from "@/lib/review/moderate";
import { validateRequestOrigin } from "@/lib/security/origin";

export const dynamic = "force-dynamic";

/** Hides an abusive review from the published summary. It is never edited or deleted. */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ reviewId: string }> }
): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") {
      return Response.json(
        { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
        { status: 503, headers: { "Cache-Control": "no-store" } }
      );
    }
    const actor = await assertStaffPermission(req.headers, "review:moderate");
    if (!validateRequestOrigin(req).valid) {
      return Response.json(
        { error: "ORIGIN_DENIED", message: "Request origin is not allowed." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const { reviewId } = await context.params;
    const id = assertUuidParam(reviewId);
    const parsed = HideReviewSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(
        { error: "INVALID_PAYLOAD", message: "A reason is required to hide a review." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      undefined;

    return hideResponse(
      await hideReview(
        { userId: actor.userId },
        id,
        parsed.data,
        new Date(),
        clientIp ? createAuditFingerprint(clientIp) : undefined
      )
    );
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof ReservationError) {
      return error.toResponse();
    }
    console.error(
      `[ReviewHide] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
