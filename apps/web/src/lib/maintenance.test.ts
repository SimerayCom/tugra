import { describe, expect, it } from "vitest";
import { WEEKDAYS, minutesBetween, weekdayName } from "./maintenance";

describe("maintenance times", () => {
  it("goes past midnight, and a time to itself is a whole day", () => {
    expect(minutesBetween("02:00", "04:30")).toBe(150);
    expect(minutesBetween("23:00", "01:00")).toBe(120);
    expect(minutesBetween("00:00", "00:00")).toBe(1440);
  });
  it("counts the week from Monday", () => {
    const names = WEEKDAYS.map(weekdayName);
    expect(new Set(names).size).toBe(7);
    expect([names[0], names[6]]).toEqual(["Mon", "Sun"]);
  });
});
