/**
 * What a restore test did, step by step. The backup is fetched, decrypted and restored in ONE stream, so these are one step here: a time of its own
 * for each would be made up. The script prints a marker with the host's clock where a step begins, and the hub reads the durations from them.
 */
export type DrillStepKey = "start" | "restore" | "check" | "remove";
/** `unknown`: the run ended without telling (its output was cut, or the server went away). `none`: there was no such step (nothing to compare with). */
export type DrillStepState = "done" | "failed" | "running" | "pending" | "unknown" | "none";
export interface DrillStep {
  key: DrillStepKey;
  state: DrillStepState;
  ms: number | null;
}

export interface CheckSummary {
  /** The copy was compared with the live database (tables and rows), not only restored without an error. */
  compared: boolean;
  databases: number | null;
  tables: number | null;
}

const MARK = "TUGRA_DRILL_STEP";
export const drillMark = (name: "restore" | "check" | "end"): string => `echo "${MARK} ${name} $(date +%s)"`;

export function startedSteps(startMs: number): DrillStep[] {
  return [
    { key: "start", state: "done", ms: startMs },
    { key: "restore", state: "running", ms: null },
    { key: "check", state: "pending", ms: null },
    { key: "remove", state: "pending", ms: null },
  ];
}

/** `exitCode` null = the command never came back. */
export function finishedSteps(output: string, exitCode: number | null, startMs: number): DrillStep[] {
  const at = (name: string): number | null => {
    const m = new RegExp(`^${MARK} ${name} (\\d{9,12})$`, "m").exec(output);
    return m ? Number(m[1]) : null;
  };
  const [restore, check, end] = [at("restore"), at("check"), at("end")];
  const span = (a: number | null, b: number | null): number | null => (a !== null && b !== null && b >= a ? (b - a) * 1000 : null);
  const ok = exitCode === 0;
  // the check mark comes before the live server is read; a live server that could not be read leaves the copy uncompared
  const compares = check !== null;
  const compared = checkSummary(output).compared;
  const steps: DrillStep[] = [{ key: "start", state: "done", ms: startMs }];
  if (ok) {
    steps.push({ key: "restore", state: "done", ms: span(restore, check ?? end) });
    // the comparison is missing on an engine without one, on a live server that is not running or could not be read, and on a run whose output was cut before it: only the end marker tells them apart
    steps.push({ key: "check", state: compared ? "done" : end !== null ? "none" : "unknown", ms: compared ? span(check, end) : null });
  } else if (exitCode === null) {
    steps.push({ key: "restore", state: "unknown", ms: null }, { key: "check", state: "unknown", ms: null });
  } else {
    steps.push({ key: "restore", state: compares ? "done" : "failed", ms: span(restore, check) });
    steps.push({ key: "check", state: compares ? "failed" : "pending", ms: null });
  }
  steps.push({ key: "remove", state: "running", ms: null });
  return steps;
}

/** The comparison's own list of the copy: one line per database, `<name> <tables> <rows>`. */
export function checkSummary(output: string): CheckSummary {
  const from = output.split(/^TUGRA_VERIFY copy:$/m)[1];
  if (from === undefined) return { compared: false, databases: null, tables: null };
  const rows: number[] = [];
  for (const line of from.replace(/^\n/, "").split("\n")) {
    const m = /^\S+ (\d+) \d+$/.exec(line.trim());
    if (!m) break;
    rows.push(Number(m[1]));
  }
  return { compared: true, databases: rows.length, tables: rows.reduce((a, b) => a + b, 0) };
}

/** The steps as they were stored; anything else reads as "nothing recorded" (a run from before steps were kept). */
export function readSteps(v: unknown): DrillStep[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is DrillStep => !!s && typeof s === "object" && typeof (s as DrillStep).key === "string" && typeof (s as DrillStep).state === "string");
}

export function withStep(steps: DrillStep[], key: DrillStepKey, state: DrillStepState, ms: number | null): DrillStep[] {
  return steps.map((s) => (s.key === key ? { ...s, state, ms } : s));
}
