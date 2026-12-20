import { judgeProbe, pairOk, type CheckReason } from "./inplace-plan";
import type { ProbeResult } from "./inplace-scripts";

/**
 * The comparison of a new copy with the live site, done only once the new copy is ready (the dark test before the switch, the check right
 * after it). A copy that has just started answers 502 or a half-rendered page for a few seconds; judging it then calls a site "different"
 * that is identical a minute later. So a domain goes through two stages, host by host, and "differs" is decided only at the end of the second:
 *
 *  1. READY: the address of the new copy answers, and not with a server error (an app that already fails at the live site only has to answer).
 *     Looked at every {@link DARK_READY_INTERVAL_MS} while the call's budget lasts. A host that never gets there is `not_ready`, never `differs`.
 *  2. COMPARE: the first answer after ready is compared with the live site. A mismatch is not final: it is tested again after a short pause
 *     (5 s, then 10 s) and `differs` only after {@link DARK_MISMATCH_ATTEMPTS} mismatches in a row. One match ends it as `same`.
 *
 * The whole call has ONE deadline on the world clock, probe time and pauses included, for all hosts together: the caller holds the takeover's
 * exclusive lock meanwhile, so a give-back must never wait minutes behind it. What is not finished when the time is over is `not_ready` (the copy
 * never answered) or `pending` (it answered but fewer than {@link DARK_MISMATCH_ATTEMPTS} looks were made): never `differs`.
 *
 * A genuinely different answer fails every attempt and so still fails; the comparison itself ({@link judgeProbe}) is not loosened. The yardstick
 * (the live site's answer) is only ever replaced by a HEALTHY answer: a live site that times out or errors in the middle of the test is not a
 * reason to accept the copy.
 */

/** The whole dark test of one call, before the switch: every look and pause of every host, 90 s on the world clock. A host that does not answer inside it is `not_ready`. */
export const DARK_READY_BUDGET_MS = 90_000;
/** The same right after the switch (the takeover's lock is held, and Tugra's proxy already owns the ports): what is left is picked up by the next verify pass. */
export const DARK_FINAL_BUDGET_MS = 60_000;
/** A later verify pass over a copy that has been serving: only a mismatch is repeated, so a site that is really down costs seconds. */
export const DARK_VERIFY_BUDGET_MS = 30_000;
/** No new look is started with less than this left: a look needs a few seconds to be worth anything. */
export const DARK_MIN_LOOK_MS = 3_000;
/** The pause between two looks at a copy that does not answer yet. */
export const DARK_READY_INTERVAL_MS = 5_000;
/** Mismatches in a row before a domain is said to differ (the first one right after start is never a verdict). */
export const DARK_MISMATCH_ATTEMPTS = 3;
/** The pause before the second look at a mismatch; it doubles for each next one (5 s, 10 s). */
export const DARK_MISMATCH_GAP_MS = 5_000;
/** Looks in a row that the host could not read at all (the probe output was cut or garbled) before the test gives up with a failure of its own. */
export const DARK_UNREADABLE_ATTEMPTS = 3;

export type DarkFail = "noproxy" | "nocurl" | "nottugra" | "unreadable";
export type ProbeBatch = { hosts: Record<string, ProbeResult> } | { fail: DarkFail };

/** What the comparison needs from the world: two looks (the new copy and the live site), a clock and a pause. Faked in the tests. */
export interface DarkProber {
  /** The world clock (ms): the one deadline of a call is measured on it, probes included. */
  now(): number;
  /** What the new copy answers now, on its temporary address. The look takes at most `limitMs`. */
  candidate(hosts: readonly string[], limitMs: number): Promise<ProbeBatch>;
  /** What the live site answers now (the yardstick). The look takes at most `limitMs`. */
  baseline(hosts: readonly string[], limitMs: number): Promise<ProbeBatch>;
  sleep(ms: number): Promise<void>;
}

/** What a verdict rests on, over the looks since the domain last passed (in its own phase: before the switch, or after it). */
export interface DarkChecks {
  /** Looks that found the copy not answering yet (or with a server error) while it was waited for. */
  readyPolls: number;
  /** Looks at the copy that were compared with the live site. */
  comparisons: number;
}

export interface DarkHostOutcome {
  /**
   * `same`: the answers match. `differs`: they did not on {@link DARK_MISMATCH_ATTEMPTS} comparisons in a row. `not_ready`: the copy never answered
   * properly in the time. `pending`: not decided in the time (some mismatches, fewer than needed, or no yardstick to compare with).
   */
  state: "same" | "differs" | "not_ready" | "pending";
  checks: DarkChecks;
  /** Why it did not pass: the reason of the last mismatch (`not_ready` for a copy that never answered); `ok` or the note of a pass. */
  reason: CheckReason;
  /** The yardstick the verdict used and the last answer of the copy, as far as they were read. */
  baseline?: ProbeResult;
  candidate?: ProbeResult;
}

export type DarkResult = { hosts: Record<string, DarkHostOutcome> } | { fail: DarkFail };

/**
 * Is this a live answer a copy can be held against: some status, not a server error, and (when the site was fetched twice) the same status both
 * times? A pair of one good fetch and one error or timeout is not a reading of the page, so it never replaces a yardstick and never shows that
 * the page varies.
 */
export const isHealthy = (p: ProbeResult | undefined): boolean => !!p && p.status !== null && p.status < 500 && pairOk(p);

/** Does the copy answer: some status, and not a server error (unless the live site fails the same way: then it only has to answer). */
export function isReady(baseline: ProbeResult | undefined, candidate: ProbeResult | undefined): boolean {
  if (!candidate || candidate.status === null) return false;
  if (candidate.status < 500) return true;
  return !isHealthy(baseline);
}

interface HostState {
  ready: boolean;
  /** Looks that found the copy not ready. */
  waits: number;
  /** Looks compared with the yardstick; `mismatches` of them in a row did not match. */
  comparisons: number;
  mismatches: number;
  /** Looks that carried no row for the host: not a comparison and not a mismatch, only a look that told nothing. */
  missing: number;
  baseline?: ProbeResult;
  candidate?: ProbeResult;
  reason: CheckReason;
  done?: DarkHostOutcome;
}

export interface CompareOptions {
  /** The first stage (default true); false goes straight to comparing, for a copy that has been serving for a while. */
  waitReady?: boolean;
  /** The one deadline of the call, probes and pauses included (default {@link DARK_READY_BUDGET_MS}). */
  budgetMs?: number;
  /** A host with no yardstick at all cannot be judged: it is read once, and when it still has none it stays `pending` (default false: a record from an older hub is judged by its answer). */
  requireBaseline?: boolean;
}

/**
 * Compare these hosts with the live site, waiting for each copy to be ready first. `baseline` is what the live site answered before; it is read
 * again before every new look at a mismatch (so a page that changed at the live site meanwhile is not held against the copy), and again before the
 * first comparison of a copy that was waited for, but it is replaced only by a healthy answer.
 */
export async function compareWhenReady(prober: DarkProber, hosts: readonly string[], baseline: Readonly<Record<string, ProbeResult>>, opts: CompareOptions = {}): Promise<DarkResult> {
  const deadline = prober.now() + (opts.budgetMs ?? DARK_READY_BUDGET_MS);
  const remaining = (): number => deadline - prober.now();
  const st = new Map<string, HostState>();
  for (const h of hosts) st.set(h, { ready: opts.waitReady === false, waits: 0, comparisons: 0, mismatches: 0, missing: 0, ...(baseline[h] ? { baseline: baseline[h] } : {}), reason: "not_ready" });
  const open = (): string[] => hosts.filter((h) => !st.get(h)!.done);
  const outcome = (s: HostState, state: DarkHostOutcome["state"], reason: CheckReason): DarkHostOutcome => ({
    state,
    checks: { readyPolls: s.waits, comparisons: s.comparisons },
    reason,
    ...(s.baseline ? { baseline: s.baseline } : {}),
    ...(s.candidate ? { candidate: s.candidate } : {}),
  });
  let overdue = false;
  /** Read the live site again for these hosts; only a healthy answer replaces the yardstick (one missing altogether takes any answer that has a status). */
  const refreshBaseline = async (list: string[]): Promise<DarkFail | null> => {
    if (list.length === 0 || remaining() < DARK_MIN_LOOK_MS) return null;
    const again = await prober.baseline(list, remaining());
    // a read that came after the deadline is not used: a yardstick that arrives late must not turn a mismatch into a pass
    if (remaining() < 0) {
      overdue = true;
      return null;
    }
    if ("fail" in again) return again.fail === "unreadable" ? null : again.fail;
    for (const h of list) {
      const s = st.get(h)!;
      const a = again.hosts[h];
      if (a && (isHealthy(a) || (!s.baseline && a.status !== null))) s.baseline = a;
    }
    return null;
  };
  /** Time is over (or nearly): what is not decided is `not_ready` when the copy never answered, `pending` otherwise: never `differs`. */
  const finish = (): void => {
    for (const h of open()) {
      const s = st.get(h)!;
      // a copy that was never looked at (no time) or whose looks told nothing is not "not ready": nothing was seen
      s.done = s.ready ? outcome(s, "pending", s.mismatches > 0 ? s.reason : "no_answer") : s.waits > 0 ? outcome(s, "not_ready", "not_ready") : outcome(s, "pending", "no_answer");
    }
  };

  if (opts.requireBaseline) {
    const missing = hosts.filter((h) => !st.get(h)!.baseline);
    const fail = await refreshBaseline([...missing]);
    if (fail) return { fail };
    if (overdue) {
      finish();
      return { hosts: Object.fromEntries(hosts.map((h) => [h, st.get(h)!.done as DarkHostOutcome])) };
    }
    for (const h of missing) {
      const s = st.get(h)!;
      if (!s.baseline) s.done = outcome(s, "pending", "no_answer");
    }
  }

  /** A yardstick the copy can be compared with: read, and its two fetches agree. */
  const usable = (s: HostState): boolean => !!s.baseline && pairOk(s.baseline);

  let unreadable = 0;
  let refresh = hosts.some((h) => !!st.get(h)!.baseline && !pairOk(st.get(h)!.baseline));
  while (open().length > 0) {
    if (remaining() < DARK_MIN_LOOK_MS) break;
    const todo = open();
    if (refresh) {
      const fail = await refreshBaseline(todo.filter((h) => st.get(h)!.mismatches > 0 || !usable(st.get(h)!)));
      if (fail) return { fail };
      refresh = false;
      if (overdue || remaining() < DARK_MIN_LOOK_MS) break;
    }
    const look = await prober.candidate(todo, remaining());
    // a verdict that comes after the deadline is not taken: the lock was held long enough, and what is left is picked up by the next call
    if (remaining() < 0) break;
    if ("fail" in look) {
      // a look that could not be read at all is tried again; a missing proxy or curl will not get better by waiting
      if (look.fail !== "unreadable" || ++unreadable >= DARK_UNREADABLE_ATTEMPTS) return { fail: look.fail };
      await prober.sleep(Math.min(DARK_READY_INTERVAL_MS, Math.max(0, remaining())));
      continue;
    }
    unreadable = 0;
    // who is ready now; a copy that had to be waited for is compared with the live site as it is NOW, not as it was before the wait
    const justReady: string[] = [];
    for (const h of todo) {
      const s = st.get(h)!;
      const answer = look.hosts[h];
      // the host's row did not come: that tells nothing (not "not ready", not a mismatch) and counts for neither
      if (!answer) {
        s.missing += 1;
        continue;
      }
      s.candidate = answer;
      if (s.ready) continue;
      if (isReady(s.baseline, answer)) {
        s.ready = true;
        if (s.waits > 0) justReady.push(h);
      } else {
        s.waits += 1;
        s.reason = "not_ready";
      }
    }
    const fail = await refreshBaseline(justReady);
    if (fail) return { fail };
    if (overdue) break;
    for (const h of todo) {
      const s = st.get(h)!;
      if (!s.ready || !look.hosts[h] || !usable(s)) continue;
      s.comparisons += 1;
      const v = judgeProbe(s.baseline, look.hosts[h]);
      if (v.ok) {
        s.done = outcome(s, "same", v.reason);
        continue;
      }
      s.mismatches += 1;
      s.reason = v.reason;
      if (s.mismatches >= DARK_MISMATCH_ATTEMPTS) s.done = outcome(s, "differs", v.reason);
    }
    const left = open().map((h) => st.get(h)!);
    if (left.length === 0) break;
    const pause = left.some((s) => !s.ready) ? DARK_READY_INTERVAL_MS : DARK_MISMATCH_GAP_MS * 2 ** Math.max(0, Math.max(...left.map((s) => s.mismatches)) - 1);
    // a pause that would leave no time for a look ends the call now instead
    if (remaining() - pause < DARK_MIN_LOOK_MS) break;
    await prober.sleep(pause);
    refresh = left.some((s) => s.mismatches > 0 || (s.ready && !usable(s)));
  }
  finish();
  const out: Record<string, DarkHostOutcome> = {};
  for (const h of hosts) out[h] = st.get(h)!.done as DarkHostOutcome;
  return { hosts: out };
}

/** The counts of a verdict, added to what the earlier calls of the same phase counted since the domain last passed. */
export const sumChecks = (before: DarkChecks | undefined, now: DarkChecks): DarkChecks => ({ readyPolls: (before?.readyPolls ?? 0) + now.readyPolls, comparisons: (before?.comparisons ?? 0) + now.comparisons });

/**
 * Is a domain that did not pass settled as failed? `differs` and `not_ready` are. `pending` (out of time) is not, until the comparisons of the calls
 * since it last passed add up to {@link DARK_MISMATCH_ATTEMPTS} mismatches (a reason of a mismatch, not "no answer").
 */
export const conclusive = (o: Pick<DarkHostOutcome, "state" | "reason">, total: DarkChecks): boolean =>
  o.state === "differs" || o.state === "not_ready" || (o.state === "pending" && o.reason !== "no_answer" && total.comparisons >= DARK_MISMATCH_ATTEMPTS);
