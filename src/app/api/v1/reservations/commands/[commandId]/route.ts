import type { NextRequest } from "next/server";
import { assertUuidParam, json, withReservationApi } from "@/lib/reservation/http";
import { getReservationCommand } from "@/lib/reservation/service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ commandId: string }> }) {
  const { commandId } = await ctx.params;
  return withReservationApi(req, async (actor) =>
    json({ data: await getReservationCommand(actor, assertUuidParam(commandId)) })
  );
}
