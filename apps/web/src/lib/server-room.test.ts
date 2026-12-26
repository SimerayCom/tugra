import { describe, expect, it } from "vitest";
import { alertChanged, alertChanges, alertInput, buildChanged, buildLimitInput, diskMonitorOf, draftError, draftOf, forecastOf, levelOf, roomOf, swapOf } from "./server-room";
import servers from "../i18n/locales/en/servers.json";
import type { DashboardDiskForecastRow, MetricsSample, Monitor } from "./types";

const mon = (o: object) => ({ id: "m", serverId: "s1", metric: "DISK", auto: false, thresholdPct: 90, warnPct: 80, channelIds: [], ...o }) as unknown as Monitor;

describe("the disk and memory card's numbers", () => {
  it("edits the monitor Tugra made for the server, else the first on its disk, never another server's", () => {
    expect(diskMonitorOf([mon({ id: "a" }), mon({ id: "b", auto: true }), mon({ id: "c", serverId: "s2", auto: true })], "s1")?.id).toBe("b");
    expect(diskMonitorOf([mon({ id: "a", metric: "CPU" }), mon({ id: "b" })], "s1")?.id).toBe("b");
    expect(diskMonitorOf([mon({ serverId: "s2" })], "s1")).toBeNull();
  });
  it("a reading that is missing is not zero", () => {
    expect(roomOf(30, 40)).toEqual({ used: 30, free: 10, pct: 75 });
    expect(roomOf(undefined, 40)).toBeNull();
    expect(roomOf(0, 0)).toBeNull();
    const s = (o: object) => ({ ...o }) as MetricsSample;
    expect(swapOf(s({}))).toBe("unknown");
    expect(swapOf(s({ swapUsed: 0, swapTotal: 0 }))).toBe("none");
    expect(swapOf(s({ swapUsed: 1, swapTotal: 4 }))).toEqual({ used: 1, free: 3, pct: 25 });
  });
  it("takes its level from the person's own numbers", () => {
    expect([levelOf(79, 80, 90), levelOf(80, 80, 90), levelOf(90, 80, 90), levelOf(85, null, 90)]).toEqual(["ok", "warn", "crit", "ok"]);
  });
  it("a forecast is days, not filling up, still collecting, or nothing at all", () => {
    const row = (o: object) => [{ serverId: "s1", serverName: "", usedPct: 1, freeBytes: 1, growthBytesPerDay: 5, daysToFull: null, ...o }] as DashboardDiskForecastRow[];
    expect(forecastOf(row({ daysToFull: 12.9 }), "s1")).toEqual({ kind: "days", days: 12 });
    expect(forecastOf(row({}), "s1")).toEqual({ kind: "steady" });
    expect(forecastOf(row({ growthBytesPerDay: null }), "s1")).toEqual({ kind: "collecting" });
    expect(forecastOf(row({}), "s2")).toBeNull();
    expect(forecastOf(undefined, "s1")).toBeNull();
  });
});

describe("the disk and memory card's draft", () => {
  const d = draftOf(mon({ channelIds: ["c1", "c2"] }), 2560);
  it("reads what is saved, and sends it back the same", () => {
    expect(d).toEqual({ warn: "80", critical: "90", channelIds: ["c1", "c2"], buildMode: "fixed", buildGb: "2.5" });
    expect(alertInput(d)).toEqual({ warnPct: 80, thresholdPct: 90, channelIds: ["c1", "c2"] });
    expect(buildLimitInput(d)).toBe(2560);
    expect(draftOf(null, null)).toEqual({ warn: "80", critical: "90", channelIds: [], buildMode: "auto", buildGb: "" });
    expect(draftOf(mon({ warnPct: null }), undefined).warn).toBe("");
    expect(alertInput({ ...d, warn: "" }).warnPct).toBeNull();
    expect(buildLimitInput({ ...d, buildMode: "auto" })).toBeNull();
  });
  it("a change is a change of value, not of order", () => {
    expect(alertChanged({ ...d, channelIds: ["c2", "c1"] }, d)).toBe(false);
    expect(alertChanged({ ...d, channelIds: ["c1"] }, d)).toBe(true);
    expect(buildChanged({ ...d, buildGb: "2.50" }, d)).toBe(false);
    expect(buildChanged({ ...d, buildMode: "auto" }, d)).toBe(true);
  });
  it("says what is wrong first", () => {
    const e = (o: object) => draftError({ ...d, ...o });
    expect([e({}), e({ warn: "" }), e({ warn: "90" }), e({ warn: "0" }), e({ warn: "8.5" }), e({ critical: "" }), e({ critical: "101" }), e({ buildGb: "0.5" }), e({ buildGb: "" }), e({ buildMode: "auto", buildGb: "" })]).toEqual([
      null, null, "warnBelow", "warnRange", "warnRange", "criticalRange", "criticalRange", "buildMin", "buildMin", null,
    ]);
  });
  it("saves only what was changed, so another person's edit of the rest stays", () => {
    const saved = draftOf(mon({ channelIds: ["c1"] }), null);
    expect(alertChanges(saved, saved)).toEqual({});
    expect(alertChanges({ ...saved, warn: "70" }, saved)).toEqual({ warnPct: 70, thresholdPct: 90 });
    expect(alertChanges({ ...saved, channelIds: ["c1", "c2"] }, saved)).toEqual({ channelIds: ["c1", "c2"] });
  });
  it("has a text for every level, event and error it can name", () => {
    const room = servers.room as Record<string, string>;
    const named = [...["ok", "warn", "crit"].map((l) => `level_${l}`), ...["memory", "disk"].flatMap((k) => [`event_${k}`, `event_${k}_maybe`]), ...["warnRange", "warnBelow", "criticalRange", "buildMin"].map((e) => `err_${e}`)];
    expect(named.filter((k) => !room[k])).toEqual([]);
  });
});
