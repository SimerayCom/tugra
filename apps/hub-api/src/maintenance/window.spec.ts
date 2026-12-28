import { instantOf, nextSpan, spanAt, type WindowTimes } from "./window";

const once = (from: string, to: string): WindowTimes => ({ startsAt: new Date(from), endsAt: new Date(to), weekdays: [], startTime: null, durationMin: null, timezone: null });
const weekly = (o: Partial<WindowTimes>): WindowTimes => ({ startsAt: new Date("2026-01-01T00:00:00Z"), endsAt: null, weekdays: [7], startTime: "02:00", durationMin: 60, timezone: "UTC", ...o });
const at = (s: string) => new Date(s);
const iso = (s: { start: Date; end: Date } | null) => s && [s.start.toISOString(), s.end.toISOString()];

describe("a window that happens once", () => {
  const w = once("2026-12-28T10:00:00Z", "2026-12-28T11:00:00Z");
  it("is on from its first moment and off at its last", () => {
    expect(spanAt(w, at("2026-12-28T09:59:59.999Z"))).toBeNull();
    expect(spanAt(w, at("2026-12-28T10:00:00Z"))).not.toBeNull();
    expect(spanAt(w, at("2026-12-28T10:59:59.999Z"))).not.toBeNull();
    expect(spanAt(w, at("2026-12-28T11:00:00Z"))).toBeNull();
  });
  it("is next only before it began", () => {
    expect(iso(nextSpan(w, at("2026-12-27T00:00:00Z")))).toEqual(["2026-12-28T10:00:00.000Z", "2026-12-28T11:00:00.000Z"]);
    expect(nextSpan(w, at("2026-12-28T10:00:00Z"))).toBeNull();
  });
});

describe("a weekly window", () => {
  it("follows the clock of its zone, not the hub's", () => {
    const w = weekly({ timezone: "Europe/Istanbul", weekdays: [1], startTime: "01:30" }); // Monday 01:30 there is Sunday 22:30 UTC
    expect(iso(spanAt(w, at("2026-12-27T22:30:00Z")))).toEqual(["2026-12-27T22:30:00.000Z", "2026-12-27T23:30:00.000Z"]);
    expect(spanAt(w, at("2026-12-28T01:30:00Z"))).toBeNull();
  });

  it("stays at the same hour when the clocks change", () => {
    const w = weekly({ timezone: "Europe/Berlin", weekdays: [1, 2, 3, 4, 5, 6, 7], startTime: "22:00" });
    expect(iso(nextSpan(w, at("2026-10-24T12:00:00Z")))![0]).toBe("2026-10-24T20:00:00.000Z"); // summer time
    expect(iso(nextSpan(w, at("2026-10-25T12:00:00Z")))![0]).toBe("2026-10-25T21:00:00.000Z"); // the day it ends
  });

  it("a time the clocks skip begins when they skip it, one that comes twice begins the first time", () => {
    const berlin = (mo: number, d: number) => new Date(instantOf({ y: 2026, mo, d, h: 2, mi: 30 }, "Europe/Berlin")).toISOString();
    expect(berlin(3, 29)).toBe("2026-03-29T01:30:00.000Z"); // 02:30 does not exist: 03:30 summer time
    expect(berlin(10, 25)).toBe("2026-10-25T00:30:00.000Z");
  });

  it("goes past midnight and into the next day of the week", () => {
    const w = weekly({ weekdays: [7], startTime: "23:30", durationMin: 120 }); // Sunday
    expect(iso(spanAt(w, at("2026-12-28T01:29:59Z")))).toEqual(["2026-12-27T23:30:00.000Z", "2026-12-28T01:30:00.000Z"]);
    expect(spanAt(w, at("2026-12-28T01:30:00Z"))).toBeNull();
  });

  it("days that touch are one span, so nothing is sent in between", () => {
    const w = weekly({ weekdays: [6, 7], startTime: "00:00", durationMin: 24 * 60 });
    expect(iso(spanAt(w, at("2026-12-26T12:00:00Z")))).toEqual(["2026-12-26T00:00:00.000Z", "2026-12-28T00:00:00.000Z"]);
  });

  it("does not happen before its first or after its last day", () => {
    const w = weekly({ weekdays: [1], startTime: "10:00", startsAt: at("2026-12-21T00:00:00Z"), endsAt: at("2026-12-28T00:00:00Z") });
    expect(spanAt(w, at("2026-12-14T10:30:00Z"))).toBeNull();
    expect(spanAt(w, at("2026-12-21T10:30:00Z"))).not.toBeNull();
    expect(spanAt(w, at("2026-12-28T10:30:00Z"))).toBeNull();
    expect(iso(nextSpan(w, at("2026-11-01T00:00:00Z")))![0]).toBe("2026-12-21T10:00:00.000Z");
    expect(nextSpan(w, at("2026-12-22T00:00:00Z"))).toBeNull();
  });
});
