import type { NextRequest } from "next/server";
import { assertUuidParam, json, withReservationApi } from "@/lib/reservation/http";
import { getReservation } from "@/lib/reservation/service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ reservationId: string }> }) {
  const { reservationId } = await ctx.params;
  return withReservationApi(req, async (actor) =>
    json({ data: await getReservation(actor, assertUuidParam(reservationId)) })
  );
}
