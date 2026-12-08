import { judgeProbe, type CheckReason } from "./inplace-plan";
import type { ProbeResult } from "./inplace-scripts";

/**
 * The comparison of a new copy with the live site, done only once the new copy is ready (the dark test before the switch, the check right
 * after it). A copy that has just started answers 502 or a half-rendered page for a few seconds; judging it then calls a site "different"
 * that is identical a minute later. So a domain goes through two stages, host by host, and "differs" is decided only at the end of the second:
 *
 *  1. READY: the address of the new copy answers, and not with a server error (an app that already fails at the live site only has to answer).
 *     Polled every {@link DARK_READY_INTERVAL_MS}, at most {@link DARK_READY_POLLS} times. A host that never gets there is `not_ready`, never `differs`.
 *  2. COMPARE: the first answer after ready is compared with the live site. A mismatch is not final: it is tested again after a short pause
 *     (5 s, then 10 s) and `differs` only after {@link DARK_MISMATCH_ATTEMPTS} mismatches in a row. One match ends it as `same`.
 *
 * A genuinely different answer fails every attempt and so still fails; the comparison itself ({@link judgeProbe}) is not loosened.
 */

/** How long the new copy is given to answer (not with a server error) before the comparison starts: 90 s. A host that does not is `not_ready`. */
export const DARK_READY_BUDGET_MS = 90_000;
/** The pause between two looks at a copy that does not answer yet. */
export const DARK_READY_INTERVAL_MS = 5_000;
/** The looks that fit the budget. */
export const DARK_READY_POLLS = Math.ceil(DARK_READY_BUDGET_MS / DARK_READY_INTERVAL_MS) + 1;
/** Mismatches in a row before a domain is said to differ (the first one right after start is never a verdict). */
export const DARK_MISMATCH_ATTEMPTS = 3;
/** The pause before the second look at a mismatch; it doubles for each next one (5 s, 10 s). */
export const DARK_MISMATCH_GAP_MS = 5_000;
/** Looks in a row that the host could not read at all (the probe output was cut or garbled) before the test gives up with a failure of its own. */
export const DARK_UNREADABLE_ATTEMPTS = 3;

export type DarkFail = "noproxy" | "nocurl" | "unreadable";
export type ProbeBatch = { hosts: Record<string, ProbeResult> } | { fail: DarkFail };

/** What the comparison needs from the world: two looks (the new copy and the live site) and a clock. Faked in the tests. */
export interface DarkProber {
  /** What the new copy answers now, on its temporary address. */
  candidate(hosts: readonly string[]): Promise<ProbeBatch>;
  /** What the live site answers now (the yardstick). */
  baseline(hosts: readonly string[]): Promise<ProbeBatch>;
  sleep(ms: number): Promise<void>;
}

export interface DarkHostOutcome {
  /** `same`: the answers match. `differs`: they did not on {@link DARK_MISMATCH_ATTEMPTS} looks in a row. `not_ready`: the copy never answered properly. */
  state: "same" | "differs" | "not_ready";
  /** Looks that went into the verdict: comparisons for `same` and `differs`, looks at the copy for `not_ready`. */
  attempts: number;
  /** Why it did not pass: the reason of the last mismatch (`not_ready` for a copy that never answered); `ok` or the note of a pass. */
  reason: CheckReason;
  /** The last answer of each side, as far as it was read. */
  baseline?: ProbeResult;
  candidate?: ProbeResult;
}

export type DarkResult = { hosts: Record<string, DarkHostOutcome> } | { fail: DarkFail };

/** Does the copy answer: some status, and not a server error (unless the live site fails the same way: then it only has to answer). */
export function isReady(baseline: ProbeResult | undefined, candidate: ProbeResult | undefined): boolean {
  if (!candidate || candidate.status === null) return false;
  if (candidate.status < 500) return true;
  const baseBroken = !baseline || baseline.status === null || baseline.status >= 500;
  return baseBroken;
}

interface HostState {
  ready: boolean;
  /** Looks at the copy so far (readiness polls and comparisons). */
  looks: number;
  /** Polls spent waiting for the copy to answer. */
  waits: number;
  mismatches: number;
  baseline?: ProbeResult;
  candidate?: ProbeResult;
  reason: CheckReason;
  done?: DarkHostOutcome;
}

/**
 * Compare these hosts with the live site, waiting for each copy to be ready first. `baseline` is what the live site answered before (it is
 * read again before every new look at a mismatch, so a page that changed at the live site meanwhile is not held against the copy).
 */
export async function compareWhenReady(prober: DarkProber, hosts: readonly string[], baseline: Readonly<Record<string, ProbeResult>>, opts: { waitReady?: boolean } = {}): Promise<DarkResult> {
  const st = new Map<string, HostState>();
  // `waitReady: false` (a later pass over a copy that has been serving for a while) skips the first stage: it only repeats a mismatch
  for (const h of hosts) st.set(h, { ready: opts.waitReady === false, looks: 0, waits: 0, mismatches: 0, ...(baseline[h] ? { baseline: baseline[h] } : {}), reason: "not_ready" });
  const open = (): string[] => hosts.filter((h) => !st.get(h)!.done);
  let unreadable = 0;
  let refresh = false;
  while (open().length > 0) {
    const todo = open();
    if (refresh) {
      const again = await prober.baseline(todo.filter((h) => st.get(h)!.mismatches > 0));
      if ("fail" in again) {
        if (again.fail !== "unreadable") return { fail: again.fail };
      } else for (const h of Object.keys(again.hosts)) st.get(h)!.baseline = again.hosts[h];
      refresh = false;
    }
    const look = await prober.candidate(todo);
    if ("fail" in look) {
      // a look that could not be read at all is tried again; a missing proxy or curl will not get better by waiting
      if (look.fail !== "unreadable" || ++unreadable >= DARK_UNREADABLE_ATTEMPTS) return { fail: look.fail };
      await prober.sleep(DARK_READY_INTERVAL_MS);
      continue;
    }
    unreadable = 0;
    for (const h of todo) {
      const s = st.get(h)!;
      const answer = look.hosts[h];
      s.looks += 1;
      if (answer) s.candidate = answer;
      if (!s.ready) {
        if (!isReady(s.baseline, answer)) {
          s.waits += 1;
          s.reason = "not_ready";
          if (s.waits >= DARK_READY_POLLS) s.done = { state: "not_ready", attempts: s.looks, reason: "not_ready", ...(s.baseline ? { baseline: s.baseline } : {}), ...(s.candidate ? { candidate: s.candidate } : {}) };
          continue;
        }
        s.ready = true;
      }
      const v = judgeProbe(s.baseline, answer);
      if (v.ok) {
        s.done = { state: "same", attempts: s.mismatches + 1, reason: v.reason, ...(s.baseline ? { baseline: s.baseline } : {}), ...(s.candidate ? { candidate: s.candidate } : {}) };
        continue;
      }
      s.mismatches += 1;
      s.reason = v.reason;
      if (s.mismatches >= DARK_MISMATCH_ATTEMPTS) s.done = { state: "differs", attempts: s.mismatches, reason: v.reason, ...(s.baseline ? { baseline: s.baseline } : {}), ...(s.candidate ? { candidate: s.candidate } : {}) };
    }
    const left = open().map((h) => st.get(h)!);
    if (left.length === 0) break;
    if (left.some((s) => !s.ready)) await prober.sleep(DARK_READY_INTERVAL_MS);
    else {
      const worst = Math.max(...left.map((s) => s.mismatches));
      await prober.sleep(DARK_MISMATCH_GAP_MS * 2 ** Math.max(0, worst - 1));
    }
    refresh = left.some((s) => s.mismatches > 0);
  }
  const out: Record<string, DarkHostOutcome> = {};
  for (const h of hosts) out[h] = st.get(h)!.done as DarkHostOutcome;
  return { hosts: out };
}
