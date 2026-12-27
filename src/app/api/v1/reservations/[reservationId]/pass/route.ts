import type { NextRequest } from "next/server";
import {
  assertUuidParam,
  commandResponse,
  json,
  parseBody,
  withReservationApi,
} from "@/lib/reservation/http";
import { IssuePassSchema, getReservation, issueReservationPass } from "@/lib/reservation/service";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Issuing rotates the token, so this is deliberately tight: a customer re-opening their
 * pass a few times is normal, a script minting hundreds is not.
 */
const ISSUE_LIMIT = 10;
const ISSUE_WINDOW_SECONDS = 3600;

/** Pass metadata only. The token and fallback code are never returned by a read. */
export async function GET(req: NextRequest, ctx: { params: Promise<{ reservationId: string }> }) {
  const { reservationId } = await ctx.params;
  return withReservationApi(req, async (actor) => {
    const reservation = await getReservation(actor, assertUuidParam(reservationId));
    return json({ data: reservation.checkInPasses[0] ?? null });
  });
}

/** Issues a fresh pass and retires any active one. Plaintext is returned exactly once. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ reservationId: string }> }) {
  const { reservationId } = await ctx.params;
  return withReservationApi(req, async (actor) => {
    const id = assertUuidParam(reservationId);
    const input = await parseBody(req, IssuePassSchema);
    const limit = await checkRateLimit(
      `reservation:pass:${actor.userId}:${id}`,
      ISSUE_LIMIT,
      ISSUE_WINDOW_SECONDS
    );
    if (!limit.allowed) {
      return Response.json(
        { error: "RATE_LIMITED", message: "Too many pass requests. Try again later." },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(limit.retryAfterSeconds ?? ISSUE_WINDOW_SECONDS),
          },
        }
      );
    }
    return commandResponse(await issueReservationPass(actor, id, input));
  });
}
