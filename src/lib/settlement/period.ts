/**
 * Calendar months in Cairo, as UTC instants.
 *
 * Every other window in this codebase is relative to `now` precisely so that "today" never
 * depends on where the server runs -- `src/lib/provider/worklist.ts` says as much. A monthly
 * statement cannot dodge the question: a job completed at 00:30 on 1 December in Cairo is
 * 22:30 on 30 November in UTC, and billing it in the wrong month is the kind of error a
 * workshop finds before we do.
 *
 * Egypt runs UTC+2 in winter and UTC+3 in summer, switching in late April and late October, so
 * the offset at a month boundary is not a constant and must not be written as one.
 */

export const SETTLEMENT_TIME_ZONE = "Africa/Cairo";

const PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: SETTLEMENT_TIME_ZONE,
  hour12: false,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

export type CairoMonth = { year: number; month: number };
export type PeriodBounds = { startAt: Date; endAt: Date };

function wallClockParts(instant: Date): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = PARTS.formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((part) => part.type === type);
    if (!found) throw new Error(`MISSING_DATE_PART: ${type}`);
    return Number(found.value);
  };
  // Midnight formats as hour 24 in some ICU versions rather than 00.
  const hour = read("hour") % 24;
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour,
    minute: read("minute"),
    second: read("second"),
  };
}

/** How far Cairo is ahead of UTC at a given instant, in milliseconds. */
function offsetMsAt(instant: Date): number {
  const wall = wallClockParts(instant);
  const asIfUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second
  );
  // Seconds resolution is enough: no zone offset has ever had sub-second precision, and the
  // instant's own milliseconds cancel out of the difference.
  return asIfUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * The UTC instant at which a Cairo wall-clock moment occurs.
 *
 * Two passes, because the offset has to be read at an instant and the instant is what is being
 * solved for: the first guess may land on the wrong side of a transition, so the offset is read
 * again at the answer and the answer recomputed if it moved.
 */
function cairoWallToInstant(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0
): Date {
  const asIfUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstOffset = offsetMsAt(new Date(asIfUtc));
  const firstGuess = asIfUtc - firstOffset;
  const secondOffset = offsetMsAt(new Date(firstGuess));
  return new Date(secondOffset === firstOffset ? firstGuess : asIfUtc - secondOffset);
}

export function assertValidMonth(year: number, month: number): void {
  if (!Number.isInteger(year) || year < 2020 || year > 2100) {
    throw new Error(`INVALID_PERIOD_YEAR: ${year}`);
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error(`INVALID_PERIOD_MONTH: ${month}`);
  }
}

/**
 * The half-open window `[startAt, endAt)` of a Cairo calendar month.
 *
 * Half-open on purpose: one month's end is the next month's start, so no instant belongs to
 * two statements and none belongs to none. That property is what the tests assert, because it
 * is the one that actually guarantees a job is billed exactly once.
 */
export function cairoMonthBounds(year: number, month: number): PeriodBounds {
  assertValidMonth(year, month);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    startAt: cairoWallToInstant(year, month, 1),
    endAt: cairoWallToInstant(nextYear, nextMonth, 1),
  };
}

/** The Cairo calendar month an instant falls in. */
export function monthOf(instant: Date): CairoMonth {
  const wall = wallClockParts(instant);
  return { year: wall.year, month: wall.month };
}

/** The stored period key, e.g. "2026-11". Sorts lexically in chronological order. */
export function periodLabel(year: number, month: number): string {
  assertValidMonth(year, month);
  return `${year}-${String(month).padStart(2, "0")}`;
}

/**
 * Whether a month has finished, so its statement can be final.
 *
 * Billing a month still running would send a workshop a statement that is wrong before it
 * arrives, and then need a correction nobody asked for.
 */
export function isPeriodClosed(year: number, month: number, now: Date): boolean {
  return now.getTime() >= cairoMonthBounds(year, month).endAt.getTime();
}

/** The most recent month that has finished, which is the one finance usually wants. */
export function lastClosedMonth(now: Date): CairoMonth {
  const { year, month } = monthOf(now);
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
}
