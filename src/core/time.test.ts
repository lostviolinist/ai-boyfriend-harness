import { describe, expect, it } from "vitest";
import { isQuietHour, zonedDateTimeToUtc, zonedParts } from "./time.js";

describe("companion time policy", () => {
  it("enforces overnight quiet hours", () => {
    expect(isQuietHour(22, 22, 9)).toBe(true);
    expect(isQuietHour(8, 22, 9)).toBe(true);
    expect(isQuietHour(9, 22, 9)).toBe(false);
    expect(isQuietHour(17, 22, 9)).toBe(false);
  });

  it("schedules Pacific wall time correctly on both sides of DST", () => {
    const winter = zonedDateTimeToUtc({ year: 2026, month: 1, day: 15, hour: 11, minute: 0 }, "America/Los_Angeles");
    const summer = zonedDateTimeToUtc({ year: 2026, month: 7, day: 15, hour: 11, minute: 0 }, "America/Los_Angeles");
    expect(winter.toISOString()).toBe("2026-01-15T19:00:00.000Z");
    expect(summer.toISOString()).toBe("2026-07-15T18:00:00.000Z");
    expect(zonedParts(summer, "America/Los_Angeles").hour).toBe(11);
  });
});
