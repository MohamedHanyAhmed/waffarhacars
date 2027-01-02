import { describe, expect, it } from "vitest";
import { listBookingDays } from "@/lib/reservation/booking-window";

const hours = (dayOfWeek: number, openTime: string, closeTime: string) => ({
  dayOfWeek,
  openTime,
  closeTime,
  isClosed: false,
});
const offer = {
  validFrom: "2027-01-01T00:00:00Z",
  validUntil: "2027-03-01T00:00:00Z",
  durationMinutes: 60,
  operatingHours: [hours(1, "09:00", "11:00")],
};

describe("Times offered for booking", () => {
  it("offers only times that finish before closing, on Cairo's clock", () => {
    // Sunday 3 January 2027. Cairo is UTC+2, so 09:00 on Monday is 07:00 UTC.
    const days = listBookingDays(offer, new Date("2027-01-03T12:00:00Z"));
    expect(days.map((day) => day.date)).toEqual(["2027-01-04", "2027-01-11"]);
    expect(days[0].startTimes).toEqual([
      "2027-01-04T07:00:00.000Z",
      "2027-01-04T07:15:00.000Z",
      "2027-01-04T07:30:00.000Z",
      "2027-01-04T07:45:00.000Z",
      "2027-01-04T08:00:00.000Z",
    ]);
  });

  it("leaves out times too close to now, with room to fill in the form", () => {
    const days = listBookingDays(offer, new Date("2027-01-04T07:00:00Z"));
    expect(days[0].startTimes).toEqual(["2027-01-04T07:45:00.000Z", "2027-01-04T08:00:00.000Z"]);
  });

  it("never offers a time outside the offer's validity", () => {
    const now = new Date("2027-01-03T12:00:00Z");
    const ending = listBookingDays({ ...offer, validUntil: "2027-01-04T07:30:00Z" }, now);
    expect(ending.flatMap((day) => day.startTimes)).toEqual([
      "2027-01-04T07:00:00.000Z",
      "2027-01-04T07:15:00.000Z",
    ]);
    const later = listBookingDays({ ...offer, validFrom: "2027-01-05T00:00:00Z" }, now);
    expect(later.map((day) => day.date)).toEqual(["2027-01-11"]);
  });

  it("puts a time after midnight under its own Cairo day", () => {
    const night = { ...offer, operatingHours: [hours(1, "23:00", "02:00")] };
    const days = listBookingDays(night, new Date("2027-01-04T12:00:00Z"));
    expect(days.slice(0, 2).map((day) => day.date)).toEqual(["2027-01-04", "2027-01-05"]);
  });

  it("offers nothing when no hours are listed", () => {
    expect(
      listBookingDays({ ...offer, operatingHours: [] }, new Date("2027-01-03T12:00:00Z"))
    ).toEqual([]);
  });
});
