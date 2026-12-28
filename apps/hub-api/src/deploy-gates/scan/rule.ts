import { z } from "zod";
import type { CheckedFinding, CheckGap, ImageCheck } from "../../image-scan/image-check.service";

/** Worst first. A finding nobody has rated is below all of them: it stops nothing. */
export const SCAN_LEVELS = ["critical", "high", "medium", "low"] as const;
export const MAX_IGNORED = 100;

/** Known vulnerabilities in the image: what stops a deployment. */
export const ScanRuleSchema = z.object({
  /** The least severe finding that stops it. */
  from: z.enum(SCAN_LEVELS).default("critical"),
  /** Only what a newer version of the package fixes. */
  onlyFixable: z.boolean().default(false),
  /** What happens when the image, or a part of it, could not be judged. */
  whenUnknown: z.enum(["stop", "pass"]).default("stop"),
  /** Advisories that stop nothing until then. */
  ignore: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/, "use the id of the advisory, such as CVE-2026-1234"), until: z.string().datetime() })).max(MAX_IGNORED).default([]),
});
export type ScanRule = z.infer<typeof ScanRuleSchema>;

export type ScanStopCode = "vulnerable" | "not_scanned";

export interface ScanJudgement {
  stop: ScanStopCode | null;
  /** What counts against the image, worst first. */
  blocking: CheckedFinding[];
  /** What would, if it were not ignored for now. */
  ignored: number;
  gaps: CheckGap[];
}

/** PURE: may an image with these findings start? What was found stops it also when another part of it could not be judged. */
export function judgeScan(rule: ScanRule, check: ImageCheck, now: Date): ScanJudgement {
  const ignore = new Set(rule.ignore.filter((i) => Date.parse(i.until) > now.getTime()).map((i) => i.id.toLowerCase()));
  const least = SCAN_LEVELS.indexOf(rule.from);
  const counts = check.findings.filter((f) => {
    const level = (SCAN_LEVELS as readonly string[]).indexOf(f.severity);
    return level >= 0 && level <= least && (!rule.onlyFixable || f.fixed !== null);
  });
  const blocking = counts.filter((f) => !ignore.has(f.id.toLowerCase()));
  return {
    stop: blocking.length ? "vulnerable" : check.gaps.length && rule.whenUnknown === "stop" ? "not_scanned" : null,
    blocking,
    ignored: counts.length - blocking.length,
    gaps: check.gaps,
  };
}

const GAP_LOGS: Record<CheckGap, string> = {
  off: "scanning is turned off on this instance",
  unsupported: "a compose stack and an app on a cluster are not read before they start",
  unreadable: "the packages in the image could not be read",
  uncovered: "there is no public list of vulnerabilities for this distribution or release",
  no_list: "the public list of vulnerabilities is missing or too old",
  too_many: "the image holds more libraries than can be read",
  no_packages: "the image names no packages",
};
const SHOWN = 20;

/** The lines of the deployment's log. Every value in them was checked when it was read (packages.ts, libraries.ts, osv.ts). */
export function scanLog(rule: ScanRule, j: ScanJudgement): string[] {
  const out = j.gaps.map((g) => `TUGRA: not judged: ${GAP_LOGS[g]}`);
  if (j.ignored) out.push(`TUGRA: ${j.ignored} known ${j.ignored === 1 ? "vulnerability is" : "vulnerabilities are"} ignored for now by the settings of the app`);
  if (j.stop === "vulnerable") {
    out.push(`TUGRA: not started: ${j.blocking.length} known ${j.blocking.length === 1 ? "vulnerability" : "vulnerabilities"} of level ${rule.from} or worse in the image`);
    for (const f of j.blocking.slice(0, SHOWN)) out.push(`TUGRA:   ${f.severity} ${f.id} in ${f.pkg} ${f.version}${f.fixed ? `, fixed in ${f.fixed}` : ""}`);
    if (j.blocking.length > SHOWN) out.push(`TUGRA:   and ${j.blocking.length - SHOWN} more`);
  } else if (j.stop) out.push("TUGRA: not started: the image could not be judged");
  else out.push(j.gaps.length ? "TUGRA: nothing that stops it was found in what could be judged" : "TUGRA: no known vulnerability that stops it");
  return out;
}

const Finding = z.object({ id: z.string(), severity: z.enum([...SCAN_LEVELS, "unknown"]), pkg: z.string(), version: z.string(), fixed: z.string().nullable() });
/** What is kept of a stopped deployment (DeploymentGate.scan), and shown. */
export const StoredScanSchema = z.object({ total: z.number().int(), findings: z.array(Finding), gaps: z.array(z.string()) });
export type StoredScan = z.infer<typeof StoredScanSchema>;
const KEPT = 50;

export const storedScan = (j: ScanJudgement): StoredScan => ({ total: j.blocking.length, findings: j.blocking.slice(0, KEPT).map(({ id, severity, pkg, version, fixed }) => ({ id, severity, pkg, version, fixed })), gaps: [...j.gaps] });
export function readStoredScan(v: unknown): StoredScan | null {
  const read = StoredScanSchema.safeParse(v);
  return read.success ? read.data : null;
}
