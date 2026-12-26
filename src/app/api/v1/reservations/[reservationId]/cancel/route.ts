import type { NextRequest } from "next/server";
import {
  assertUuidParam,
  commandResponse,
  parseBody,
  withReservationApi,
} from "@/lib/reservation/http";
import { CancelReservationSchema, cancelReservation } from "@/lib/reservation/service";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ reservationId: string }> }) {
  const { reservationId } = await ctx.params;
  return withReservationApi(req, async (actor) => {
    const input = await parseBody(req, CancelReservationSchema);
    return commandResponse(await cancelReservation(actor, assertUuidParam(reservationId), input));
  });
}
