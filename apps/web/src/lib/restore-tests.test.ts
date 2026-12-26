import { describe, expect, it } from "vitest";
import { testTimeFields, testTimeFrom } from "./restore-tests";

describe("the time of a restore test, in words", () => {
  it.each([
    ["0 3 * * 1", "weekly", "1", "03:00"],
    ["30 14 * * *", "daily", "0", "14:30"],
    ["5 0 1 * *", "monthly", "0", "00:05"],
  ])("%s reads as %s and is written back unchanged", (cron, frequency, weekday, time) => {
    const v = testTimeFrom(cron);
    expect(v).toMatchObject({ frequency, weekday, time });
    expect(testTimeFields(v)).toEqual({ cron });
  });
  it("anything else stays a cron, an interval stays an interval, and nothing set is nothing set", () => {
    for (const cron of ["0 3 1 * 1", "*/5 3 * * *", "0 3 15 * *", "0 25 * * *"]) expect(testTimeFields(testTimeFrom(cron))).toEqual({ cron });
    expect(testTimeFrom("0 3 1 * 1").frequency).toBe("custom");
    expect(testTimeFields(testTimeFrom(null, 48))).toEqual({ cron: null, intervalHours: 48 });
    expect(testTimeFields(testTimeFrom(null))).toEqual({ cron: null });
  });
  it("an unfinished form has nothing to save", () => {
    expect(testTimeFields({ ...testTimeFrom("0 3 * * *"), time: "" })).toBeNull();
    expect(testTimeFields({ ...testTimeFrom(null, 48), hours: "6" })).toBeNull();
    expect(testTimeFields({ ...testTimeFrom(null), frequency: "custom" })).toBeNull();
  });
});
