import type { NextRequest } from "next/server";
import { assertUuidParam, parseBody, withReservationApi } from "@/lib/reservation/http";
import { checkRateLimit } from "@/lib/rate-limit";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { FileComplaintSchema, complaintResponse, fileComplaint } from "@/lib/dispute/complain";

export const dynamic = "force-dynamic";

/** One complaint per visit is the rule; this only stops a script hammering the endpoint. */
const COMPLAINT_LIMIT = 10;
const COMPLAINT_WINDOW_SECONDS = 3600;

/**
 * The customer's account of a visit that went wrong. Files a complaint and nothing more: only
 * operations can open the formal dispute.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ reservationId: string }> }) {
  const { reservationId } = await ctx.params;
  return withReservationApi(req, async (actor) => {
    const id = assertUuidParam(reservationId);
    const input = await parseBody(req, FileComplaintSchema);
    const limit = await checkRateLimit(
      `reservation:complaint:${actor.userId}`,
      COMPLAINT_LIMIT,
      COMPLAINT_WINDOW_SECONDS
    );
    if (!limit.allowed) {
      return Response.json(
        { error: "RATE_LIMITED", message: "Too many complaints. Try again later." },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(limit.retryAfterSeconds ?? COMPLAINT_WINDOW_SECONDS),
          },
        }
      );
    }

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      undefined;

    return complaintResponse(
      await fileComplaint(
        { kind: "CUSTOMER", userId: actor.userId },
        // The path is the authority on which booking this is about, so a body naming a
        // different one is refused rather than quietly preferred either way.
        { ...input, reservationId: id },
        clientIp ? createAuditFingerprint(clientIp) : undefined
      )
    );
  });
}
