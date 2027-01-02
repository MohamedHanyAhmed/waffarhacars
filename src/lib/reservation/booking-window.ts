import type { OperatingHoursEntry } from "@/lib/provider/validation";
import { isWithinOpeningHours } from "./opening-hours";

/**
 * The times a customer may ask for, shared by the booking service and the booking screen.
 *
 * Pure module with no server-only imports. The server still decides: a time offered here can be
 * full, or the offer can change, before the booking arrives.
 */

/**
 * How long before the appointment a booking must be made. Blocks a reservation created
 * for a moment that has effectively already arrived, which the branch cannot honour.
 */
export const MINIMUM_BOOKING_LEAD_MINUTES = 30;

/**
 * How many visits one customer may have ahead of them. Booking is free, so without a limit one
 * account could hold a small branch's whole calendar and never arrive.
 */
export const MAX_UPCOMING_BOOKINGS = 5;

/** How far ahead the screen offers times. The server's only later limit is the offer's validity. */
export const BOOKING_HORIZON_DAYS = 14;

const STEP_MS = 15 * 60_000;
/** Time to fill in the form, so the first time shown is still allowed when it is sent. */
const FORM_MARGIN_MS = 10 * 60_000;

const CAIRO_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "Africa/Cairo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The calendar day in Cairo, as YYYY-MM-DD. */
function cairoDate(instant: Date): string {
  const parts = CAIRO_DATE.formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${read("year")}-${read("month")}-${read("day")}`;
}

export type BookingDay = { date: string; startTimes: string[] };

/** Start times inside opening hours and the offer's validity, grouped by Cairo calendar day. */
export function listBookingDays(
  offer: {
    validFrom: string;
    validUntil: string;
    durationMinutes: number;
    operatingHours: readonly OperatingHoursEntry[];
  },
  now: Date
): BookingDay[] {
  const earliest = Math.max(
    now.getTime() + MINIMUM_BOOKING_LEAD_MINUTES * 60_000 + FORM_MARGIN_MS,
    new Date(offer.validFrom).getTime()
  );
  const end = Math.min(
    now.getTime() + BOOKING_HORIZON_DAYS * 86_400_000,
    new Date(offer.validUntil).getTime()
  );
  const days: BookingDay[] = [];
  for (let at = Math.ceil(earliest / STEP_MS) * STEP_MS; at < end; at += STEP_MS) {
    const start = new Date(at);
    const finish = new Date(at + offer.durationMinutes * 60_000);
    if (!isWithinOpeningHours(offer.operatingHours, start, finish)) continue;
    const date = cairoDate(start);
    const last = days.at(-1);
    if (last?.date === date) last.startTimes.push(start.toISOString());
    else days.push({ date, startTimes: [start.toISOString()] });
  }
  return days;
}
