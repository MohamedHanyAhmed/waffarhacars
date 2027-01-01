import type { OperatingHoursEntry } from "@/lib/provider/validation";

/**
 * Whether an appointment falls inside a branch's opening hours.
 *
 * Opening hours are written on the workshop's wall, so they are compared with Cairo's clock,
 * never the server's or the customer's. Egypt changes its offset twice a year; each instant is
 * converted on its own rather than by adding a fixed number of hours.
 */

const DAY_MINUTES = 1440;

const PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "Africa/Cairo",
  hour12: false,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** Minutes on Cairo's wall clock, counted from the Unix epoch's calendar day. */
function cairoWallMinutes(instant: Date): number {
  const parts = PARTS.formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  // Midnight formats as hour 24 in some ICU versions rather than 00.
  const hour = read("hour") % 24;
  return Date.UTC(read("year"), read("month") - 1, read("day"), hour, read("minute")) / 60_000;
}

function clockMinutes(time: string): number {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

type Interval = { opensAt: number; closesAt: number };

/** The opening periods around one calendar day, with back-to-back ones joined. */
function openIntervals(hours: readonly OperatingHoursEntry[], dayNumber: number): Interval[] {
  const intervals: Interval[] = [];
  // The day before, because it may stay open past midnight; two after, for a day-long job.
  for (let day = dayNumber - 1; day <= dayNumber + 2; day += 1) {
    // 1 January 1970 was a Thursday, and dayOfWeek counts from Sunday.
    const dayOfWeek = (day + 4) % 7;
    for (const entry of hours) {
      if (entry.isClosed || entry.dayOfWeek !== dayOfWeek) continue;
      const opens = clockMinutes(entry.openTime);
      let closes = clockMinutes(entry.closeTime);
      // 23:59 is the latest closing time the form accepts, so it means the end of the day.
      if (closes === DAY_MINUTES - 1) closes = DAY_MINUTES;
      // 18:00 to 02:00 closes the next morning.
      if (closes <= opens) closes += DAY_MINUTES;
      intervals.push({
        opensAt: day * DAY_MINUTES + opens,
        closesAt: day * DAY_MINUTES + closes,
      });
    }
  }

  intervals.sort((a, b) => a.opensAt - b.opensAt);
  const joined: Interval[] = [];
  for (const interval of intervals) {
    const last = joined.at(-1);
    if (last && interval.opensAt <= last.closesAt) {
      last.closesAt = Math.max(last.closesAt, interval.closesAt);
    } else {
      joined.push({ ...interval });
    }
  }
  return joined;
}

/**
 * The car must arrive while the branch is open, and the work must finish before it closes.
 *
 * The exception is a job longer than the whole opening period, which could never finish the
 * same day: the car stays overnight, so only its arrival has to be inside opening hours.
 * A day with no entry is a day the branch is closed.
 */
export function isWithinOpeningHours(
  hours: readonly OperatingHoursEntry[],
  startAt: Date,
  endAt: Date
): boolean {
  const start = cairoWallMinutes(startAt);
  const end = cairoWallMinutes(endAt);
  const open = openIntervals(hours, Math.floor(start / DAY_MINUTES)).find(
    (interval) => interval.opensAt <= start && start < interval.closesAt
  );
  if (!open) return false;
  return end <= open.closesAt || end - start > open.closesAt - open.opensAt;
}
