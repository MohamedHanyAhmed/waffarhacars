import { describe, expect, it } from "vitest";
import { isWithinOpeningHours } from "@/lib/reservation/opening-hours";

const MONDAY = 1;
const day = (dayOfWeek: number, openTime: string, closeTime: string, isClosed = false) => ({
  dayOfWeek,
  openTime,
  closeTime,
  isClosed,
});
/** An appointment from a UTC instant, lasting the given minutes. */
const visit = (startUtc: string, minutes: number) => {
  const start = new Date(startUtc);
  return [start, new Date(start.getTime() + minutes * 60_000)] as const;
};

describe("Opening hours", () => {
  const weekday = [day(MONDAY, "09:00", "17:00"), day(2, "09:00", "17:00", true)];

  it("reads the hours on Cairo's clock in winter and in summer", () => {
    // Monday 4 January 2027, UTC+2: 07:00 UTC is 09:00 in Cairo.
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-04T07:00:00Z", 60))).toBe(true);
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-04T06:59:00Z", 60))).toBe(false);
    // Monday 5 July 2027, UTC+3: 06:00 UTC is 09:00 in Cairo.
    expect(isWithinOpeningHours(weekday, ...visit("2027-07-05T06:00:00Z", 60))).toBe(true);
    expect(isWithinOpeningHours(weekday, ...visit("2027-07-05T05:59:00Z", 60))).toBe(false);
  });

  it("requires the work to finish by closing time", () => {
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-04T13:30:00Z", 90))).toBe(true);
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-04T13:31:00Z", 90))).toBe(false);
  });

  it("refuses a closed day, an unlisted day and the middle of the night", () => {
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-05T09:00:00Z", 60))).toBe(false);
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-06T09:00:00Z", 60))).toBe(false);
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-04T01:00:00Z", 60))).toBe(false);
    expect(isWithinOpeningHours([], ...visit("2027-01-04T09:00:00Z", 60))).toBe(false);
  });

  it("asks only for a daytime arrival when the job outlasts the whole opening period", () => {
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-04T08:00:00Z", 1440))).toBe(true);
    expect(isWithinOpeningHours(weekday, ...visit("2027-01-04T01:00:00Z", 1440))).toBe(false);
  });

  it("follows hours that run past midnight", () => {
    const late = [day(MONDAY, "18:00", "02:00")];
    // 01:00 on Tuesday in Cairo still belongs to Monday evening.
    expect(isWithinOpeningHours(late, ...visit("2027-01-04T23:00:00Z", 60))).toBe(true);
    expect(isWithinOpeningHours(late, ...visit("2027-01-04T23:30:00Z", 60))).toBe(false);
    expect(isWithinOpeningHours(late, ...visit("2027-01-03T23:00:00Z", 60))).toBe(false);
  });

  it("treats a branch open all day every day as never closing", () => {
    const always = Array.from({ length: 7 }, (_, index) => day(index, "00:00", "23:59"));
    expect(isWithinOpeningHours(always, ...visit("2027-01-04T21:30:00Z", 90))).toBe(true);
    expect(isWithinOpeningHours(always, ...visit("2027-01-04T21:30:00Z", 1440))).toBe(true);
  });
});
