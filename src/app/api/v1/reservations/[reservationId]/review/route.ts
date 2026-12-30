import { NextRequest } from "next/server";
import { AuthorizationError, assertAuthenticated } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { assertUuidParam } from "@/lib/reservation/http";
import { ReservationError } from "@/lib/reservation/service";
import {
  SubmitReviewSchema,
  readOwnReview,
  reviewResponse,
  submitReview,
} from "@/lib/review/submit";
import { validateRequestOrigin } from "@/lib/security/origin";

export const dynamic = "force-dynamic";

function unavailable(): Response {
  return Response.json(
    { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
    { status: 503, headers: { "Cache-Control": "no-store" } }
  );
}

function failed(scope: string, error: unknown): Response {
  if (error instanceof AuthorizationError || error instanceof ReservationError) {
    return error.toResponse();
  }
  console.error(
    `[${scope}] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
  );
  return Response.json(
    { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
    { status: 500, headers: { "Cache-Control": "no-store" } }
  );
}

/** What this customer said about this visit, and whether they may still say it. */
export async function GET(
  req: NextRequest,
  context: { params: Promise<{ reservationId: string }> }
): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") return unavailable();
    const session = await assertAuthenticated(req.headers);
    const { reservationId } = await context.params;
    const result = await readOwnReview({ userId: session.user.id }, assertUuidParam(reservationId));

    // A booking that is not theirs reads as absent, so an id cannot be probed.
    if (!result) {
      return Response.json(
        { error: "NOT_FOUND", message: "Booking not found." },
        { status: 404, headers: { "Cache-Control": "no-store" } }
      );
    }
    return Response.json(result, { headers: { "Cache-Control": "no-store, private" } });
  } catch (error) {
    return failed("ReviewRead", error);
  }
}

/** Records a review of a completed visit. */
export async function POST(
  req: NextRequest,
  context: { params: Promise<{ reservationId: string }> }
): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") return unavailable();
    const session = await assertAuthenticated(req.headers);
    if (!validateRequestOrigin(req).valid) {
      return Response.json(
        { error: "ORIGIN_DENIED", message: "Request origin is not allowed." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const { reservationId } = await context.params;
    const id = assertUuidParam(reservationId);
    const parsed = SubmitReviewSchema.safeParse(await req.json().catch(() => null));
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

    return reviewResponse(
      await submitReview(
        { userId: session.user.id },
        id,
        parsed.data,
        new Date(),
        clientIp ? createAuditFingerprint(clientIp) : undefined
      )
    );
  } catch (error) {
    return failed("ReviewSubmit", error);
  }
}
