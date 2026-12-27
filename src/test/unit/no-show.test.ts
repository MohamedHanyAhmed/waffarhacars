import { describe, expect, it } from "vitest";
import {
  NO_SHOW_GRACE_MINUTES,
  canReportArrivalFailure,
  isNoShowEligible,
  noShowEligibleAt,
  secondsUntilEligible,
} from "@/lib/reservation/no-show";

const END = new Date("2026-12-27T12:00:00.000Z");

describe("The no-show grace period", () => {
  it("is the hour the spec promises, and is not a tuning knob", () => {
    // Pinned deliberately. This is the allowance given to a customer stuck in Cairo traffic,
    // so shortening it is a product decision and should have to be made here, in the open.
    expect(NO_SHOW_GRACE_MINUTES).toBe(60);
    expect(noShowEligibleAt(END).toISOString()).toBe("2026-12-27T13:00:00.000Z");
  });

  it("still protects the customer at the exact boundary", () => {
    // At 13:00:00 the hour has been reached but not exceeded. A customer walking in on the
    // last second has arrived, so the comparison must be exclusive.
    expect(isNoShowEligible(END, new Date("2026-12-27T12:59:59.999Z"))).toBe(false);
    expect(isNoShowEligible(END, new Date("2026-12-27T13:00:00.000Z"))).toBe(false);
    expect(isNoShowEligible(END, new Date("2026-12-27T13:00:00.001Z"))).toBe(true);
  });

  it("is not eligible merely because the appointment has ended", () => {
    expect(isNoShowEligible(END, new Date("2026-12-27T12:00:01.000Z"))).toBe(false);
    expect(isNoShowEligible(END, new Date("2026-12-27T12:59:00.000Z"))).toBe(false);
  });

  it("counts down to the moment operations may act", () => {
    expect(secondsUntilEligible(END, new Date("2026-12-27T12:00:00.000Z"))).toBe(3600);
    expect(secondsUntilEligible(END, new Date("2026-12-27T12:30:00.000Z"))).toBe(1800);
    expect(secondsUntilEligible(END, new Date("2026-12-27T13:00:00.000Z"))).toBe(0);
    // Never negative: an ops queue showing "-42 seconds" would be a bug on screen.
    expect(secondsUntilEligible(END, new Date("2026-12-28T00:00:00.000Z"))).toBe(0);
  });
});

describe("When a workshop may report a missed arrival", () => {
  const start = new Date("2026-12-27T11:00:00.000Z");

  it("refuses before the appointment window opens", () => {
    // A customer who is not there ten minutes early is not late. Allowing this would turn the
    // report into a way of dropping a booking the workshop no longer wants.
    expect(canReportArrivalFailure(start, new Date("2026-12-27T10:50:00.000Z"))).toBe(false);
    expect(canReportArrivalFailure(start, new Date("2026-12-27T10:59:59.999Z"))).toBe(false);
  });

  it("allows it from the moment the window opens", () => {
    expect(canReportArrivalFailure(start, new Date("2026-12-27T11:00:00.000Z"))).toBe(true);
    expect(canReportArrivalFailure(start, new Date("2026-12-27T11:30:00.000Z"))).toBe(true);
  });

  it("lets the workshop report long before operations may finalise", () => {
    // The two gates are deliberately different. The workshop records what it sees as soon as
    // the customer is late; operations cannot act on it for another hour past the window.
    const reportAt = new Date("2026-12-27T11:05:00.000Z");
    expect(canReportArrivalFailure(start, reportAt)).toBe(true);
    expect(isNoShowEligible(END, reportAt)).toBe(false);
  });

  it("treats a window that has long passed as reportable", () => {
    expect(canReportArrivalFailure(start, new Date("2026-12-28T09:00:00.000Z"))).toBe(true);
  });
});
