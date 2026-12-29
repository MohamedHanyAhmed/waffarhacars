import { describe, expect, it } from "vitest";
import {
  cairoMonthBounds,
  isPeriodClosed,
  lastClosedMonth,
  monthOf,
  periodLabel,
} from "@/lib/settlement/period";

describe("Cairo calendar months as UTC instants", () => {
  it("starts a winter month at 22:00 UTC the previous day", () => {
    // Cairo is UTC+2 in winter, so midnight on 1 December is 22:00 on 30 November in UTC.
    // A job completed in that gap belongs to December, and billing it in November is exactly
    // the error this module exists to prevent.
    const { startAt } = cairoMonthBounds(2026, 12);
    expect(startAt.toISOString()).toBe("2026-11-30T22:00:00.000Z");
  });

  it("starts a summer month at 21:00 UTC the previous day", () => {
    // UTC+3 once DST is in force. Writing the offset as a constant would put every summer
    // month's first hour in the wrong statement.
    const { startAt } = cairoMonthBounds(2026, 7);
    expect(startAt.toISOString()).toBe("2026-06-30T21:00:00.000Z");
  });

  it("handles the month DST begins", () => {
    // April starts at +2 and ends at +3, so its two boundaries have different offsets.
    const april = cairoMonthBounds(2026, 4);
    expect(april.startAt.toISOString()).toBe("2026-03-31T22:00:00.000Z");
    expect(april.endAt.toISOString()).toBe("2026-04-30T21:00:00.000Z");
  });

  it("handles the month DST ends", () => {
    const october = cairoMonthBounds(2026, 10);
    expect(october.startAt.toISOString()).toBe("2026-09-30T21:00:00.000Z");
    expect(october.endAt.toISOString()).toBe("2026-10-31T22:00:00.000Z");
  });

  it("crosses the year boundary", () => {
    const december = cairoMonthBounds(2026, 12);
    const january = cairoMonthBounds(2027, 1);
    expect(december.endAt.toISOString()).toBe("2026-12-31T22:00:00.000Z");
    expect(january.startAt.getTime()).toBe(december.endAt.getTime());
  });

  it("gets February right in a leap year and a common year", () => {
    const common = cairoMonthBounds(2026, 2);
    const leap = cairoMonthBounds(2028, 2);
    expect(common.endAt.toISOString()).toBe("2026-02-28T22:00:00.000Z");
    expect(leap.endAt.toISOString()).toBe("2028-02-29T22:00:00.000Z");
  });

  it("leaves no instant in two months and none in none", () => {
    // The property that actually guarantees a job is billed exactly once. Asserted across four
    // years so both transitions are crossed repeatedly, rather than trusting two hand-picked
    // dates to be representative.
    for (let year = 2025; year <= 2028; year += 1) {
      for (let month = 1; month <= 12; month += 1) {
        const bounds = cairoMonthBounds(year, month);
        const nextYear = month === 12 ? year + 1 : year;
        const nextMonth = month === 12 ? 1 : month + 1;
        const next = cairoMonthBounds(nextYear, nextMonth);
        expect(bounds.endAt.getTime()).toBe(next.startAt.getTime());
        expect(bounds.endAt.getTime()).toBeGreaterThan(bounds.startAt.getTime());
      }
    }
  });

  it("agrees with monthOf at both edges of every month", () => {
    // The inverse check: the first instant of a month must read as that month, and the instant
    // before it as the previous one. If these ever disagree, a job at the boundary lands in a
    // statement whose window does not contain it.
    for (let year = 2025; year <= 2028; year += 1) {
      for (let month = 1; month <= 12; month += 1) {
        const { startAt, endAt } = cairoMonthBounds(year, month);
        expect(monthOf(startAt)).toEqual({ year, month });
        expect(monthOf(new Date(startAt.getTime() - 1))).not.toEqual({ year, month });
        expect(monthOf(new Date(endAt.getTime() - 1))).toEqual({ year, month });
        expect(monthOf(endAt)).not.toEqual({ year, month });
      }
    }
  });

  it("rejects a month that is not a month", () => {
    expect(() => cairoMonthBounds(2026, 0)).toThrow(/INVALID_PERIOD_MONTH/);
    expect(() => cairoMonthBounds(2026, 13)).toThrow(/INVALID_PERIOD_MONTH/);
    expect(() => cairoMonthBounds(2026, 1.5)).toThrow(/INVALID_PERIOD_MONTH/);
    expect(() => cairoMonthBounds(1999, 6)).toThrow(/INVALID_PERIOD_YEAR/);
  });
});

describe("Period labels", () => {
  it("pads the month so labels sort chronologically", () => {
    // Stored as a key and shown to people. Unpadded, "2026-9" sorts after "2026-10".
    expect(periodLabel(2026, 9)).toBe("2026-09");
    expect(periodLabel(2026, 11)).toBe("2026-11");
    expect([periodLabel(2026, 11), periodLabel(2026, 9)].sort()).toEqual(["2026-09", "2026-11"]);
  });
});

describe("Whether a month can be billed yet", () => {
  it("refuses a month still running, to the last millisecond", () => {
    const { endAt } = cairoMonthBounds(2026, 11);
    expect(isPeriodClosed(2026, 11, new Date(endAt.getTime() - 1))).toBe(false);
    expect(isPeriodClosed(2026, 11, endAt)).toBe(true);
  });

  it("accepts a month long finished", () => {
    expect(isPeriodClosed(2026, 1, new Date("2026-06-01T00:00:00Z"))).toBe(true);
  });

  it("names the previous month as the last closed one, across a year boundary", () => {
    expect(lastClosedMonth(new Date("2026-12-15T12:00:00Z"))).toEqual({ year: 2026, month: 11 });
    // Mid-January in Cairo, which is still 2027 in UTC too.
    expect(lastClosedMonth(new Date("2027-01-15T12:00:00Z"))).toEqual({ year: 2026, month: 12 });
  });

  it("reads the clock in Cairo, not in UTC, when naming the last closed month", () => {
    // 1 January 00:30 Cairo is 31 December 22:30 UTC. A server reading UTC would call the last
    // closed month November and quietly skip December altogether.
    const justAfterNewYearInCairo = new Date("2026-12-31T22:30:00Z");
    expect(monthOf(justAfterNewYearInCairo)).toEqual({ year: 2027, month: 1 });
    expect(lastClosedMonth(justAfterNewYearInCairo)).toEqual({ year: 2026, month: 12 });
  });
});
