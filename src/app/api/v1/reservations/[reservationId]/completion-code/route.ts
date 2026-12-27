import type { NextRequest } from "next/server";
import { assertUuidParam, parseBody, withReservationApi } from "@/lib/reservation/http";
import { RevealCompletionCodeSchema, revealCompletionCode } from "@/lib/reservation/service";
import { checkRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Revealing supersedes the previous code, so this is tight: a customer asking again because
 * the counter misheard them is normal, a script minting codes is not.
 */
const REVEAL_LIMIT = 10;
const REVEAL_WINDOW_SECONDS = 3600;

/** Reveals a fresh confirmation code. The plaintext is returned exactly once. */
export async function POST(req: NextRequest, ctx: { params: Promise<{ reservationId: string }> }) {
  const { reservationId } = await ctx.params;
  return withReservationApi(req, async (actor) => {
    const id = assertUuidParam(reservationId);
    const input = await parseBody(req, RevealCompletionCodeSchema);
    const limit = await checkRateLimit(
      `reservation:completion-code:${actor.userId}:${id}`,
      REVEAL_LIMIT,
      REVEAL_WINDOW_SECONDS
    );
    if (!limit.allowed) {
      return Response.json(
        { error: "RATE_LIMITED", message: "Too many code requests. Try again later." },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(limit.retryAfterSeconds ?? REVEAL_WINDOW_SECONDS),
          },
        }
      );
    }
    const result = await revealCompletionCode(actor, id, input);
    return Response.json(
      {
        command: { ...result.command, createdAt: result.command.createdAt.toISOString() },
        reservationId: result.reservationId,
        completionCode: result.completionCode
          ? {
              code: result.completionCode.code,
              expiresAt: result.completionCode.expiresAt.toISOString(),
            }
          : null,
      },
      { status: result.command.httpStatus, headers: { "Cache-Control": "no-store" } }
    );
  });
}
