import { afterEach, describe, expect, it } from "vitest";
import {
  browserTimeZone,
  currentTimeZone,
  fromZonedInputValue,
  isValidTimeZone,
  listTimeZones,
  resolveTimeZone,
  setCurrentTimeZone,
  toZonedInputValue,
} from "./time-zone";

afterEach(() => setCurrentTimeZone(null));

describe("isValidTimeZone", () => {
  it("accepts IANA names and rejects junk, offsets and non-strings", () => {
    expect(isValidTimeZone("Europe/Istanbul")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    for (const bad of ["", "  ", "Mars/Base", "+03:00", null, undefined, 5]) expect(isValidTimeZone(bad)).toBe(false);
  });
});

describe("resolveTimeZone", () => {
  it("prefers the user's zone, then the hub's, then the browser's", () => {
    expect(resolveTimeZone("Asia/Tokyo", "Europe/Istanbul", "America/New_York")).toBe("Asia/Tokyo");
    expect(resolveTimeZone(null, "Europe/Istanbul", "America/New_York")).toBe("Europe/Istanbul");
    expect(resolveTimeZone(undefined, undefined, "America/New_York")).toBe("America/New_York");
  });
  it("skips an unusable zone and ends at UTC", () => {
    expect(resolveTimeZone("Not/AZone", "Europe/Istanbul", "UTC")).toBe("Europe/Istanbul");
    expect(resolveTimeZone("Not/AZone", "Also/Bad", "Nope")).toBe("UTC");
  });
});

describe("current zone", () => {
  it("falls back to the browser's zone until one is set, and ignores an invalid one", () => {
    expect(currentTimeZone()).toBe(browserTimeZone());
    setCurrentTimeZone("Asia/Tokyo");
    expect(currentTimeZone()).toBe("Asia/Tokyo");
    setCurrentTimeZone("Not/AZone");
    expect(currentTimeZone()).toBe(browserTimeZone());
  });
});

describe("listTimeZones", () => {
  it("lists zones with UTC always present and Istanbul reachable", () => {
    const zones = listTimeZones();
    expect(zones).toContain("UTC");
    expect(zones).toContain("Europe/Istanbul");
    expect(zones.every((z) => isValidTimeZone(z))).toBe(true);
  });
});

describe("datetime-local conversion in a zone", () => {
  it("reads an instant on the zone's clock", () => {
    const d = new Date("2026-11-27T12:30:00Z");
    expect(toZonedInputValue(d, "UTC")).toBe("2026-11-27T12:30");
    expect(toZonedInputValue(d, "Europe/Istanbul")).toBe("2026-11-27T15:30"); // UTC+3
    expect(toZonedInputValue(d, "Asia/Tokyo", { seconds: true })).toBe("2026-11-27T21:30:00");
    expect(toZonedInputValue(d, "America/New_York")).toBe("2026-11-27T07:30"); // UTC-5
  });
  it("turns a wall-clock value in the zone back into the instant, across DST", () => {
    expect(fromZonedInputValue("2026-11-27T15:30", "Europe/Istanbul")?.toISOString()).toBe("2026-11-27T12:30:00.000Z");
    expect(fromZonedInputValue("2026-07-01T09:00", "America/New_York")?.toISOString()).toBe("2026-07-01T13:00:00.000Z"); // EDT
    expect(fromZonedInputValue("2026-01-01T09:00", "America/New_York")?.toISOString()).toBe("2026-01-01T14:00:00.000Z"); // EST
    expect(fromZonedInputValue("2026-11-27T21:30:15", "Asia/Tokyo")?.toISOString()).toBe("2026-11-27T12:30:15.000Z");
  });
  it("round-trips and rejects non-dates", () => {
    const iso = fromZonedInputValue("2026-03-29T04:15", "Europe/London")!;
    expect(toZonedInputValue(iso, "Europe/London")).toBe("2026-03-29T04:15");
    for (const bad of ["", "tomorrow", "2026-11-27", "2026-13-45T99:99", "2026-02-30T10:00"]) expect(fromZonedInputValue(bad, "UTC"), bad).toBeNull();
  });
  it("defaults to the current zone", () => {
    setCurrentTimeZone("Asia/Tokyo");
    expect(toZonedInputValue(new Date("2026-11-27T12:30:00Z"))).toBe("2026-11-27T21:30");
    expect(fromZonedInputValue("2026-11-27T21:30")?.toISOString()).toBe("2026-11-27T12:30:00.000Z");
  });
});
