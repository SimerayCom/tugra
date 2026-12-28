import type { CheckedFinding, ImageCheck } from "../../image-scan/image-check.service";
import { judgeScan, readStoredScan, scanLog, ScanRuleSchema, storedScan, type ScanRule } from "./rule";

const NOW = new Date("2026-12-28T12:00:00Z");
const rule = (over: Partial<ScanRule> = {}): ScanRule => ScanRuleSchema.parse(over);
const finding = (id: string, severity: CheckedFinding["severity"], fixed: string | null = "2.0"): CheckedFinding => ({ id, severity, pkg: "openssl", version: "1.0", fixed });
const check = (findings: CheckedFinding[], gaps: ImageCheck["gaps"] = []): ImageCheck => ({ findings, gaps });
const ids = (r: ScanRule, c: ImageCheck) => judgeScan(r, c, NOW).blocking.map((f) => f.id);

describe("judging an image", () => {
  const all = [finding("CVE-1", "critical"), finding("CVE-2", "high"), finding("CVE-3", "medium", null), finding("CVE-4", "low"), finding("CVE-5", "unknown")];

  it.each<[ScanRule["from"], string[]]>([
    ["critical", ["CVE-1"]],
    ["high", ["CVE-1", "CVE-2"]],
    ["medium", ["CVE-1", "CVE-2", "CVE-3"]],
    ["low", ["CVE-1", "CVE-2", "CVE-3", "CVE-4"]],
  ])("from %s on", (from, expected) => {
    expect(ids(rule({ from }), check(all))).toEqual(expected);
  });

  it("only what can be fixed, when that is asked for", () => {
    expect(ids(rule({ from: "medium", onlyFixable: true }), check(all))).toEqual(["CVE-1", "CVE-2"]);
  });

  it("an advisory is ignored until its day, and stops again after it", () => {
    const until = (d: string) => rule({ ignore: [{ id: "cve-1", until: d }] });
    expect(judgeScan(until("2026-12-28T12:00:01Z"), check(all), NOW)).toMatchObject({ stop: null, ignored: 1 });
    expect(judgeScan(until("2026-12-28T12:00:00Z"), check(all), NOW)).toMatchObject({ stop: "vulnerable", ignored: 0 });
  });

  it("what could not be judged stops it unless the app says otherwise, and never hides what was found", () => {
    expect(judgeScan(rule(), check([], ["no_list"]), NOW).stop).toBe("not_scanned");
    expect(judgeScan(rule({ whenUnknown: "pass" }), check([], ["no_list"]), NOW).stop).toBeNull();
    expect(judgeScan(rule({ whenUnknown: "pass" }), check([all[0]!], ["unreadable"]), NOW).stop).toBe("vulnerable");
    expect(judgeScan(rule(), check([]), NOW).stop).toBeNull();
  });
});

describe("what is said and kept", () => {
  it("names the findings, and does not call clean what was not judged", () => {
    const bad = judgeScan(rule(), check([finding("CVE-1", "critical")]), NOW);
    expect(scanLog(rule(), bad)).toEqual(["TUGRA: not started: 1 known vulnerability of level critical or worse in the image", "TUGRA:   critical CVE-1 in openssl 1.0, fixed in 2.0"]);
    const partly = rule({ whenUnknown: "pass" });
    expect(scanLog(partly, judgeScan(partly, check([], ["off"]), NOW)).join("\n")).not.toContain("no known vulnerability");
  });

  it("keeps the worst 50 with the number of all, and reads back only its own shape", () => {
    const many = judgeScan(rule(), check(Array.from({ length: 80 }, (_, i) => finding(`CVE-${i}`, "critical"))), NOW);
    const kept = storedScan(many);
    expect([kept.total, kept.findings.length]).toEqual([80, 50]);
    expect(readStoredScan(JSON.parse(JSON.stringify(kept)))).toEqual(kept);
    for (const v of [null, {}, { total: 1, findings: "x", gaps: [] }]) expect(readStoredScan(v)).toBeNull();
  });
});

it("an id that is no advisory, and a day that is none, are refused", () => {
  for (const ignore of [[{ id: "a b", until: "2027-01-01T00:00:00Z" }], [{ id: "CVE-1", until: "soon" }], [{ id: "CVE-1" }]]) expect(ScanRuleSchema.safeParse({ ignore }).success).toBe(false);
});
