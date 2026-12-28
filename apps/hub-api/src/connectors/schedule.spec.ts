import { CONNECTOR_ERRORS } from "../errors/connector";
import { EVERY_MS, pause, spread, windowStart } from "./schedule";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-28T12:34:56Z");
const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

describe("windowStart", () => {
  it("reads a month at first and at the first read of a day, else yesterday and today", () => {
    expect(windowStart(null, NOW, 90)).toBe(day("2026-11-28"));
    expect(windowStart(Date.parse("2026-12-27T23:59:59Z"), NOW, 90)).toBe(day("2026-11-28"));
    expect(windowStart(day("2026-12-28"), NOW, 90)).toBe(day("2026-12-27"));
    expect(windowStart(Date.parse("2026-06-01T00:00:00Z"), NOW, 90)).toBe(day("2026-11-28"));
  });
  it("never asks for more than the service has", () => {
    expect(windowStart(null, NOW, 7)).toBe(day("2026-12-22"));
    expect(windowStart(NOW, NOW, 1)).toBe(day("2026-12-28"));
  });
});

describe("pause", () => {
  it("waits longer each time, up to six hours for a service that is away", () => {
    expect([1, 2, 3, 4, 9, 999].map((n) => pause("network", n, null) / HOUR)).toEqual([0.25, 0.5, 1, 2, 6, 6]);
  });
  it("waits up to a day where somebody has to do something", () => expect(pause("permission", 99, null)).toBe(24 * HOUR));
  it("waits as long as the service asked for, within a day", () => {
    expect([null, 60_000, 5 * HOUR, 99 * HOUR].map((ms) => pause("quota", 1, ms) / HOUR)).toEqual([1, 1, 5, 24]);
  });
  it.each(CONNECTOR_ERRORS)("never asks at once again: %s", (code) => expect(pause(code, 0, null)).toBeGreaterThanOrEqual(EVERY_MS));
  it("spreads by a tenth at most", () => expect([spread(1_000, 0), spread(1_000, 1)]).toEqual([1_000, 1_100]));
});
