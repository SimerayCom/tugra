import type { PartTransferHandle, PartTransferRequest, PartTransferResult } from "./part-transfer.service";

/**
 * One relayed part with the resilience every carrier shares (the app move's volumes, a project move's volumes, an image): retry with
 * exponential back-off, a time budget that grows with each attempt (a slow hub link needs minutes, not seconds), more attempts for the
 * failures that a wait can heal (a stalled or timed-out transfer) than for the ones it cannot (a checksum or size mismatch), a bounded wait
 * for a busy relay seat, and a named reason when it gives up. The part itself is idempotent (the target overwrites its temp file and moves it
 * into place only after the checksum matched), so the caller resumes from the last part the target confirmed, never from zero.
 */

export const PART_ATTEMPTS = 3;
/** Failures a wait can heal (the link was slow or stalled): they get more tries than a corrupted part. */
export const TRANSIENT_PART_ATTEMPTS = 6;
/** curl --max-time of the first attempt (seconds); it doubles per attempt up to the cap the scripts accept. */
export const BASE_CURL_SEC = 14 * 60;
export const MAX_CURL_SEC = 3600;
const AGENT_MARGIN_MS = 60_000;
/** The shortest curl budget the scripts accept (seconds). */
const MIN_CURL_SEC = 30;
/** How many times one part waits out a dropped agent before it gives up (a link that flaps for ever is not "back"). */
export const MAX_AGENT_DROPS = 5;

export type PartFailureReason = "stalled" | "sha_mismatch" | "size_mismatch" | "transfer_failed" | "agent_offline" | "deadline";

export type PartOutcome =
  | { ok: true; attempts: number }
  | { ok: false; reason: PartFailureReason; detail: string; attempts: number };

export interface PartTransferer {
  transfer(req: PartTransferRequest, onHandle?: (h: PartTransferHandle) => void): Promise<PartTransferResult>;
}

export interface PartRetryOptions {
  /** Waits (tests pass a no-op). */
  sleep: (ms: number) => Promise<void>;
  /** Back-off after a failed attempt: backoffMs * 2^(attempt-1), at most backoffMaxMs. */
  backoffMs: number;
  backoffMaxMs: number;
  /** Wait between polls of a busy relay (doubles up to busyBackoffMaxMs); a seat that never frees fails the part after busyMaxWaitMs. */
  busyBackoffMs: number;
  busyBackoffMaxMs: number;
  busyMaxWaitMs?: number;
  /**
   * An agent dropped while the part was in flight: wait (bounded) for it and return true to send the same part again - the part is
   * idempotent, nothing is lost and no attempt is spent - or false to give up with reason `agent_offline`. Absent = give up at once.
   */
  waitForAgents?: () => Promise<boolean>;
  /**
   * The ABSOLUTE moment (epoch ms) after which nothing may still be running: the writers are frozen for as long as the part takes, so every
   * attempt's time budget (curl and the agent's kill timer) is cut to what is left, and no attempt starts that cannot finish in it.
   */
  deadlineMs?: number;
  /** The most one part may take over all its attempts (default 2 h): retries are for a flaky link, not an unbounded freeze. */
  maxTotalMs?: number;
  /** Called before every attempt: throw to stop (cancel, deadline). */
  beforeAttempt?: () => Promise<void> | void;
  onHandle?: (h: PartTransferHandle) => void;
  /** A failed attempt (for the move's log). */
  onFailure?: (info: { attempt: number; detail: string; stalled: boolean; willRetry: boolean }) => void;
  /** True once the move was cancelled: no further attempt is made. */
  isCancelled?: () => boolean;
}

/** The curl budget of attempt n (1-based), in seconds. */
export function curlSecForAttempt(attempt: number): number {
  return Math.min(MAX_CURL_SEC, BASE_CURL_SEC * 2 ** Math.max(0, attempt - 1));
}

function reasonOf(r: Extract<PartTransferResult, { ok: false }>): PartFailureReason {
  if (r.stalled) return "stalled";
  if (r.recvExit === 66) return "sha_mismatch";
  if (r.recvExit === 65) return "size_mismatch";
  return "transfer_failed";
}

export async function transferPartResilient(transfers: PartTransferer, req: Omit<PartTransferRequest, "maxTimeSec" | "timeoutMs">, o: PartRetryOptions): Promise<PartOutcome> {
  let attempt = 0; // every failed attempt: drives the growing time budget
  // Three separate budgets: a link that stalls and a part that arrives corrupt are different failures and must not spend each other's tries.
  const spent = { transient: 0, integrity: 0, plain: 0 };
  let busyWait = o.busyBackoffMs;
  let busyWaited = 0;
  let drops = 0;
  const busyBound = o.busyMaxWaitMs ?? 30 * 60_000;
  const startedAt = Date.now();
  const maxTotal = o.maxTotalMs ?? 2 * 3600_000;
  let lastReason: PartFailureReason = "transfer_failed";
  let lastDetail = "";
  for (;;) {
    await o.beforeAttempt?.();
    // What is left: the move's absolute freeze deadline and this part's own total budget.
    const now = Date.now();
    const leftMs = Math.min(o.deadlineMs !== undefined ? o.deadlineMs - now : Infinity, maxTotal - (now - startedAt));
    let maxTimeSec = curlSecForAttempt(attempt + 1);
    if (Number.isFinite(leftMs)) {
      const cap = Math.floor((leftMs - AGENT_MARGIN_MS) / 1000);
      if (cap < MIN_CURL_SEC) {
        const byDeadline = o.deadlineMs !== undefined && o.deadlineMs - now <= maxTotal - (now - startedAt);
        return { ok: false, reason: byDeadline ? "deadline" : lastReason, detail: byDeadline ? "no time is left before the deadline" : lastDetail, attempts: attempt };
      }
      maxTimeSec = Math.min(maxTimeSec, cap);
    }
    // the first attempt runs on the defaults unless the time left is shorter; a retry gets a bigger budget (a slow link needs minutes)
    const budget = attempt === 0 && maxTimeSec === curlSecForAttempt(1) ? {} : { maxTimeSec, timeoutMs: maxTimeSec * 1000 + AGENT_MARGIN_MS };
    const r = await (o.onHandle ? transfers.transfer({ ...req, ...budget }, o.onHandle) : transfers.transfer({ ...req, ...budget }));
    if (r.ok) return { ok: true, attempts: attempt + 1 };
    if (r.busy) {
      if (busyWaited >= busyBound) return { ok: false, reason: "transfer_failed", detail: "the relay stayed busy for too long", attempts: attempt };
      await o.sleep(busyWait);
      busyWaited += busyWait;
      busyWait = Math.min(busyWait * 2, o.busyBackoffMaxMs);
      continue;
    }
    if (r.agentOffline) {
      drops += 1;
      if (drops <= MAX_AGENT_DROPS && (await o.waitForAgents?.())) continue;
      return { ok: false, reason: "agent_offline", detail: r.detail, attempts: attempt };
    }
    attempt += 1;
    const reason = reasonOf(r);
    lastReason = reason;
    lastDetail = r.detail;
    const bucket = reason === "stalled" || r.timedOut === true ? "transient" : reason === "sha_mismatch" || reason === "size_mismatch" ? "integrity" : "plain";
    spent[bucket] += 1;
    const limit = bucket === "transient" ? TRANSIENT_PART_ATTEMPTS : PART_ATTEMPTS;
    const willRetry = spent[bucket] < limit && !o.isCancelled?.();
    o.onFailure?.({ attempt, detail: r.detail, stalled: reason === "stalled", willRetry });
    if (!willRetry) return { ok: false, reason, detail: r.detail, attempts: attempt };
    await o.sleep(Math.min(o.backoffMaxMs, o.backoffMs * 2 ** (attempt - 1)));
  }
}
