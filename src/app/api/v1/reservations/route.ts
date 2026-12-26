import type { NextRequest } from "next/server";
import { commandResponse, json, parseBody, withReservationApi } from "@/lib/reservation/http";
import {
  CreateReservationSchema,
  createReservation,
  listReservations,
} from "@/lib/reservation/service";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/** Reservation attempts allowed per customer per hour, successes and rejections alike. */
const CREATE_LIMIT = 20;
const CREATE_WINDOW_SECONDS = 3600;

export async function POST(req: NextRequest) {
  return withReservationApi(req, async (actor) => {
    const input = await parseBody(req, CreateReservationSchema);
    // Keyed on the customer, not the IP: the caller is authenticated, and shared mobile
    // networks in Cairo put many genuine customers behind one address.
    const limit = await checkRateLimit(
      `reservation:create:${actor.userId}`,
      CREATE_LIMIT,
      CREATE_WINDOW_SECONDS
    );
    if (!limit.allowed) {
      return Response.json(
        { error: "RATE_LIMITED", message: "Too many reservation attempts. Try again later." },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(limit.retryAfterSeconds ?? CREATE_WINDOW_SECONDS),
          },
        }
      );
    }
    void getClientIp(req);
    return commandResponse(await createReservation(actor, input));
  });
}

export async function GET(req: NextRequest) {
  return withReservationApi(req, async (actor) => json({ data: await listReservations(actor) }));
}
