/** Severity of an advisory from its CVSS vector. v3.0/3.1 use the published base score formula; a v4-only record gets a careful level. */
export type Severity = "critical" | "high" | "medium" | "low" | "unknown";

const AV: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 };
const AC: Record<string, number> = { L: 0.77, H: 0.44 };
const PR_U: Record<string, number> = { N: 0.85, L: 0.62, H: 0.27 };
const PR_C: Record<string, number> = { N: 0.85, L: 0.68, H: 0.5 };
const UI: Record<string, number> = { N: 0.85, R: 0.62 };
const CIA: Record<string, number> = { H: 0.56, L: 0.22, N: 0 };

function metrics(vector: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of vector.split("/").slice(1)) {
    const [k, v] = part.split(":");
    if (k && v) out[k] = v;
  }
  return out;
}

/** CVSS 3.1 "round up" to one decimal, on integers so that 4.02 and 4.000001 do not depend on floating point. */
function roundUp(n: number): number {
  const i = Math.round(n * 100_000);
  return i % 10_000 === 0 ? i / 100_000 : (Math.floor(i / 10_000) + 1) / 10;
}

/** The base score (0 to 10) of a CVSS v3.0 or v3.1 vector; null when a base metric is missing or unknown. */
export function cvss3Score(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null;
  const m = metrics(vector);
  const changed = m.S === "C";
  if (!changed && m.S !== "U") return null;
  const av = AV[m.AV ?? ""];
  const ac = AC[m.AC ?? ""];
  const pr = (changed ? PR_C : PR_U)[m.PR ?? ""];
  const ui = UI[m.UI ?? ""];
  const c = CIA[m.C ?? ""];
  const i = CIA[m.I ?? ""];
  const a = CIA[m.A ?? ""];
  if (av === undefined || ac === undefined || pr === undefined || ui === undefined || c === undefined || i === undefined || a === undefined) return null;
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * pr * ui;
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + exploitability), 10));
}

export function severityOfScore(score: number): Severity {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  return "low";
}

/**
 * The level of a v4 vector without its lookup table: what the attack needs and what it breaks. It rounds up rather than down (a
 * person reads "estimated" next to it), and is only used when the record has no v3 vector.
 */
function v4Level(vector: string): Severity {
  const m = metrics(vector);
  const impact = [m.VC, m.VI, m.VA];
  if (impact.some((x) => x !== "H" && x !== "L" && x !== "N")) return "unknown";
  const open = m.AV === "N" && m.AC === "L" && m.PR === "N" && m.UI === "N";
  const high = impact.filter((x) => x === "H").length;
  if (open && high >= 2) return "critical";
  if (high > 0) return "high";
  return impact.includes("L") ? "medium" : "low";
}

export interface Rating {
  severity: Severity;
  score: number | null;
  estimated: boolean;
}

/** The rating of an OSV record's `severity` list. */
export function rate(list: unknown): Rating {
  const rows = Array.isArray(list) ? (list as Array<{ type?: unknown; score?: unknown }>) : [];
  const of = (type: string) => rows.find((r) => r?.type === type && typeof r.score === "string")?.score as string | undefined;
  const v3 = of("CVSS_V3");
  const score = v3 ? cvss3Score(v3) : null;
  if (score !== null) return { severity: severityOfScore(score), score, estimated: false };
  const v4 = of("CVSS_V4");
  if (v4 && /^CVSS:4\.0\//.test(v4)) {
    const severity = v4Level(v4);
    return { severity, score: null, estimated: severity !== "unknown" };
  }
  return { severity: "unknown", score: null, estimated: false };
}
