import { Injectable } from "@nestjs/common";
import { Observable, Subject } from "rxjs";
import { FAILURE_EVIDENCE, FAILURE_REASONS, isMarkNonce, type FailureEvidence, type FailureReason } from "../deploy/build-cap";

/** A live build-log event for a deployment. */
export type DeployLogEvent =
  | { type: "chunk"; data: string }
  | {
      type: "done";
      status: "SUCCESS" | "FAILED";
      exitCode: number;
      deploymentId: string;
    };

const MAX_BUFFER = 64 * 1024;
const CLEANUP_MS = 30_000;

interface DeployStream {
  buffer: string[];
  bufferBytes: number;
  capped: boolean;
  subject: Subject<DeployLogEvent>;
  done: boolean;
  doneEvent?: Extract<DeployLogEvent, { type: "done" }>;
  cleanupTimer?: NodeJS.Timeout;
  /** The unfinished last line of the stream so far (markers can be split across chunks). */
  tail: string;
  /** The build guard's measurements (build-cap.ts), from the LAST marker line seen in the live stream: the agent's own result keeps
   *  only the head of a long build's output, the stream has all of it. */
  marks: DeployBuildMarks;
  /** This deploy's marker nonce: a `TUGRA_FAILURE=` line counts only with it (build output cannot know it). */
  nonce: string | null;
}

/** What the build guard measured during a deploy (null = not seen). */
export interface DeployBuildMarks {
  buildPeakBytes: number | null;
  imageBytes: number | null;
  /** Why the build failed, when the host said so (`TUGRA_FAILURE=<reason>`, a known reason only). */
  failureReason?: FailureReason | null;
  /** What the host observed during a failed build without proving it is why it failed (same nonce rule). */
  failureEvidence?: FailureEvidence | null;
}

const MARK_RE = /^TUGRA_(BUILD_PEAK|IMAGE_BYTES)=(\d{1,15})\s*$/;
const FAILURE_RE = /^TUGRA_(FAILURE|EVIDENCE)=([a-z_]{1,32}):([0-9a-f]{16,64})\s*$/;
const TAIL_MAX = 256;

/**
 * In-memory pub/sub for live deployment logs, keyed by appId (one active deploy
 * per app — deploys are serialized). Agent command_log chunks are pushed here;
 * SSE subscribers replay the buffer-so-far then follow live until the deploy
 * finishes. Entries self-clean a short while after completion. The full log is
 * still persisted to the DB by the deploy path (history + fallback).
 */
@Injectable()
export class DeployLogHub {
  private readonly streams = new Map<string, DeployStream>();

  /** Start (or restart) a stream for an app's deploy. `nonce` is the deploy's marker nonce (without one no failure reason is read). */
  begin(appId: string, nonce?: string | null): void {
    this.dispose(appId);
    this.streams.set(appId, {
      buffer: [],
      bufferBytes: 0,
      capped: false,
      subject: new Subject<DeployLogEvent>(),
      done: false,
      tail: "",
      marks: { buildPeakBytes: null, imageBytes: null },
      nonce: isMarkNonce(nonce) ? nonce : null,
    });
  }

  /** The build guard's measurements seen so far in an app's live deploy stream. */
  marks(appId: string): DeployBuildMarks {
    const s = this.streams.get(appId);
    return s ? { ...s.marks } : { buildPeakBytes: null, imageBytes: null };
  }

  private tap(s: DeployStream, chunk: string): void {
    const lines = (s.tail + chunk).split("\n");
    const rest = lines.pop() ?? "";
    s.tail = rest.length > TAIL_MAX ? "" : rest; // a marker line is short; anything longer is build output
    for (const line of lines) {
      const clean = line.replace(/\r$/, "");
      const f = FAILURE_RE.exec(clean);
      if (f) {
        if (s.nonce !== null && f[3] === s.nonce) {
          if (f[1] === "FAILURE" && (FAILURE_REASONS as readonly string[]).includes(f[2])) s.marks.failureReason = f[2] as FailureReason;
          if (f[1] === "EVIDENCE" && (FAILURE_EVIDENCE as readonly string[]).includes(f[2])) s.marks.failureEvidence = f[2] as FailureEvidence;
        }
        continue;
      }
      const m = MARK_RE.exec(clean);
      if (!m) continue;
      const n = Number(m[2]);
      if (!Number.isSafeInteger(n) || n <= 0) continue;
      if (m[1] === "BUILD_PEAK") s.marks.buildPeakBytes = n;
      else s.marks.imageBytes = n;
    }
  }

  /** Append a live chunk: buffered (capped) for replay + emitted live (uncapped). */
  push(appId: string, chunk: string): void {
    const s = this.streams.get(appId);
    if (!s || s.done) return;
    this.tap(s, chunk);
    if (s.bufferBytes < MAX_BUFFER) {
      const room = MAX_BUFFER - s.bufferBytes;
      if (chunk.length <= room) {
        s.buffer.push(chunk);
        s.bufferBytes += chunk.length;
      } else {
        s.buffer.push(chunk.slice(0, room));
        s.bufferBytes = MAX_BUFFER;
      }
    } else if (!s.capped) {
      s.capped = true;
      s.buffer.push("\n…(truncated)");
    }
    s.subject.next({ type: "chunk", data: chunk });
  }

  /** Mark the deploy finished, notify subscribers, and schedule cleanup. */
  finish(
    appId: string,
    result: { status: "SUCCESS" | "FAILED"; exitCode: number; deploymentId: string },
  ): void {
    const s = this.streams.get(appId);
    if (!s || s.done) return;
    s.done = true;
    s.doneEvent = { type: "done", ...result };
    s.subject.next(s.doneEvent);
    s.subject.complete();
    s.cleanupTimer = setTimeout(() => this.streams.delete(appId), CLEANUP_MS);
  }

  /**
   * Subscribe to an app's live deploy stream. Returns null when there is no
   * active or recently-finished stream (caller falls back to the persisted log).
   * `replay` is everything emitted so far; `live` follows new events.
   */
  subscribe(
    appId: string,
  ): { replay: DeployLogEvent[]; live: Observable<DeployLogEvent> } | null {
    const s = this.streams.get(appId);
    if (!s) return null;
    const replay: DeployLogEvent[] = s.buffer.map((data) => ({ type: "chunk", data }));
    if (s.doneEvent) replay.push(s.doneEvent);
    return { replay, live: s.subject.asObservable() };
  }

  private dispose(appId: string): void {
    const s = this.streams.get(appId);
    if (!s) return;
    if (s.cleanupTimer) clearTimeout(s.cleanupTimer);
    if (!s.done) s.subject.complete();
    this.streams.delete(appId);
  }
}
