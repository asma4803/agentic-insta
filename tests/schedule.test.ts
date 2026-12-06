import { describe, expect, it } from "vitest";

import { buildSlots, localDay, localTime, localToUtc } from "@/lib/planner/schedule";

describe("time zones", () => {
  it("converts local times across a daylight-saving change", () => {
    // New York moves to daylight time on 8 March 2026.
    expect(localToUtc("2026-03-07", "13:00", "America/New_York").toISOString()).toBe("2026-03-07T18:00:00.000Z");
    expect(localToUtc("2026-03-09", "13:00", "America/New_York").toISOString()).toBe("2026-03-09T17:00:00.000Z");
    expect(localToUtc("2026-12-07", "19:30", "Asia/Karachi").toISOString()).toBe("2026-12-07T14:30:00.000Z");
  });

  it("round-trips an instant to its local day and time", () => {
    const instant = new Date("2026-12-07T20:30:00.000Z");
    expect(localDay(instant, "Asia/Karachi")).toBe("2026-12-08");
    expect(localTime(instant, "Asia/Karachi")).toBe("01:30");
  });
});

describe("buildSlots", () => {
  const windows = { weekday: ["13:00", "19:30"], weekend: ["11:00"] };

  it("offers each window time per day, in the page's time zone", () => {
    const slots = buildSlots({ startDate: "2026-03-06", days: 3, timeZone: "America/New_York", windows, now: new Date("2026-01-01T00:00:00Z") });
    // Fri 6 (weekday x2), Sat 7 and Sun 8 (weekend x1).
    expect(slots.map((slot) => slot.id)).toEqual(["2026-03-06T13:00", "2026-03-06T19:30", "2026-03-07T11:00", "2026-03-08T11:00"]);
    expect(slots.at(-1)!.at).toBe("2026-03-08T15:00:00.000Z");
    expect(slots[0]!.label).toBe("Fri 6 Mar, 13:00");
  });

  it("skips slots less than an hour away", () => {
    const now = localToUtc("2026-12-07", "12:30", "Asia/Karachi");
    const slots = buildSlots({ startDate: "2026-12-07", days: 1, timeZone: "Asia/Karachi", windows, now });
    expect(slots.map((slot) => slot.id)).toEqual(["2026-12-07T19:30"]);
  });
});
