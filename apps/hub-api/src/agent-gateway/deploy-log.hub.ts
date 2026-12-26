import { Injectable } from "@nestjs/common";
import { Observable, Subject } from "rxjs";
import { FAILURE_EVIDENCE, FAILURE_REASONS, IMAGE_ENGINE_RE, isMarkNonce, type FailureEvidence, type FailureReason } from "../deploy/build-cap";
import { AGENT_CUT_MARK, parseStepLine, type DeployStep } from "../deploy/failure-reason";
import { StageClock, type StageTimings } from "../deploy/stage-timings";
import { parseUsedImageLine, type UsedImage } from "../deploy/private-images";
import { HEALTH_ANSWER_RE, type HealthAnswer } from "../deploy/health-answer";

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
  appId: string;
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
  /** The step the deploy is in (`TUGRA_STEP=<step>:<nonce>`) and the last whole lines of the stream, newest last. */
  step: DeployStep | null;
  last: { step: DeployStep | null; text: string }[];
  lastChars: number;
  /** This deploy's marker nonce: a `TUGRA_FAILURE=` line counts only with it (build output cannot know it). */
  nonce: string | null;
  /** Images the deploy said it used (`TUGRA_USED_IMAGE=`), so far. */
  usedImages: number;
  /** How long each stage of the deploy takes. */
  clock: StageClock;
}

/** What the build guard measured during a deploy (null = not seen). */
export interface DeployBuildMarks {
  buildPeakBytes: number | null;
  imageBytes: number | null;
  /** The image's packed size and the Docker that measured it (build-cap.ts imageMeasureSteps). */
  imageContentBytes?: number | null;
  imageEngine?: string | null;
  /** Why the build failed, when the host said so (`TUGRA_FAILURE=<reason>`, a known reason only). */
  failureReason?: FailureReason | null;
  /** What the host observed during a failed build without proving it is why it failed (same nonce rule). */
  failureEvidence?: FailureEvidence | null;
  /** The deploy's image build is over (`TUGRA_BUILD_DONE=<nonce>`): it no longer holds its host's build slot. */
  buildDone?: boolean;
  /** The LAST `TUGRA_ROLLOUT: <state>` line of the live stream (the agent's own result keeps only the head of a long output). */
  rolloutState?: string | null;
  /** What the health check of an older app got (`TUGRA_HEALTH=`, same nonce rule). */
  healthAnswer?: HealthAnswer | null;
}

const TRUNCATED_NOTE = `\n${AGENT_CUT_MARK}`;
/** A line that is too long ends at a space: a secret has none, so a cut never leaves the first half of one that masking then cannot know. */
const shortLine = (l: string): string => (l.length <= LAST_LINE_MAX ? l : `${l.slice(0, Math.max(0, l.lastIndexOf(" ", LAST_LINE_MAX)))} …`);
const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;

const ROLLOUT_RE = /^TUGRA_ROLLOUT:\s*([a-z_]{1,32})\s*$/;
const MARK_RE = /^TUGRA_(BUILD_PEAK|IMAGE_BYTES|IMAGE_CONTENT_BYTES)=(\d{1,15})\s*$/;
const BUILD_DONE_RE = /^TUGRA_BUILD_DONE=([0-9a-f]{16,64})\s*$/;
const FAILURE_RE = /^TUGRA_(FAILURE|EVIDENCE)=([a-z_]{1,32}):([0-9a-f]{16,64})\s*$/;
/** An unfinished line keeps this much of its beginning: enough for a marker and for the start of any error line. */
const TAIL_MAX = 4096;
const USED_IMAGES_MAX = 100;
/** The end of the stream that is kept for a failed deploy: this many lines, this many characters, a longer line cut. */
const LAST_LINES = 200;
const LAST_CHARS = 16 * 1024;
const LAST_LINE_MAX = 2000;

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
  private readonly buildDoneListeners: ((appId: string) => void)[] = [];
  private readonly usedImageListeners: ((appId: string, used: UsedImage) => void)[] = [];

  /** Be told when a deploy's image build is over (the deploy's own nonce-signed marker), once per deploy. */
  onBuildDone(listener: (appId: string) => void): void {
    this.buildDoneListeners.push(listener);
  }

  /** Be told of every image a deploy says it used with the app's registry login (nonce-signed, see usedImageSteps). */
  onUsedImage(listener: (appId: string, used: UsedImage) => void): void {
    this.usedImageListeners.push(listener);
  }

  /** Start (or restart) a stream for an app's deploy. `nonce` is the deploy's marker nonce (without one no failure reason is read). */
  begin(appId: string, nonce?: string | null): void {
    this.dispose(appId);
    this.streams.set(appId, {
      appId,
      buffer: [],
      bufferBytes: 0,
      capped: false,
      subject: new Subject<DeployLogEvent>(),
      done: false,
      tail: "",
      marks: { buildPeakBytes: null, imageBytes: null },
      step: null,
      last: [],
      lastChars: 0,
      nonce: isMarkNonce(nonce) ? nonce : null,
      usedImages: 0,
      clock: new StageClock(nonce, "arrival"),
    });
  }

  /** The build guard's measurements seen so far in an app's live deploy stream. */
  marks(appId: string): DeployBuildMarks {
    const s = this.streams.get(appId);
    return s ? { ...s.marks } : { buildPeakBytes: null, imageBytes: null };
  }

  /** How long each stage of an app's live deploy took, the one it is in counted up to now; null = the stream named no stage. */
  stages(appId: string): StageTimings | null {
    return this.streams.get(appId)?.clock.timings(Date.now()) ?? null;
  }

  /**
   * The end of an app's live deploy stream: the step it is in, the lines of that step and the last lines of all. The agent's own result keeps
   * only the head of a long output, and a failure is at its end. null when no stream was started for the app.
   */
  tail(appId: string): { step: DeployStep | null; lines: string[]; last: string[] } | null {
    const s = this.streams.get(appId);
    if (!s) return null;
    const last = s.tail ? [...s.last, { step: s.step, text: shortLine(s.tail) }] : s.last;
    let from = last.length;
    while (from > 0 && last[from - 1].step === s.step) from -= 1;
    return { step: s.step, lines: last.slice(from).map((l) => l.text), last: last.map((l) => l.text) };
  }

  private keep(s: DeployStream, line: string): void {
    const text = shortLine(line);
    s.last.push({ step: s.step, text });
    s.lastChars += text.length + 1;
    while (s.last.length > 1 && (s.last.length > LAST_LINES || s.lastChars > LAST_CHARS)) s.lastChars -= s.last.shift()!.text.length + 1;
  }

  private tap(s: DeployStream, chunk: string): void {
    const lines = (s.tail + chunk).split("\n");
    const rest = lines.pop() ?? "";
    const now = Date.now();
    s.tail = rest.slice(0, TAIL_MAX); // the beginning is kept, so the end of an overlong line is never read as a line of its own
    for (const line of lines) {
      const clean = line.replace(/\r$/, "");
      s.step = parseStepLine(clean, s.nonce) ?? s.step;
      this.keep(s, clean);
      s.clock.line(clean, now);
      const f = FAILURE_RE.exec(clean);
      if (f) {
        if (s.nonce !== null && f[3] === s.nonce) {
          if (f[1] === "FAILURE" && (FAILURE_REASONS as readonly string[]).includes(f[2])) s.marks.failureReason = f[2] as FailureReason;
          if (f[1] === "EVIDENCE" && (FAILURE_EVIDENCE as readonly string[]).includes(f[2])) s.marks.failureEvidence = f[2] as FailureEvidence;
        }
        continue;
      }
      const done = BUILD_DONE_RE.exec(clean);
      if (done) {
        if (s.nonce !== null && done[1] === s.nonce && !s.marks.buildDone) {
          s.marks.buildDone = true;
          for (const l of this.buildDoneListeners) {
            try {
              l(s.appId);
            } catch {
              /* a listener never breaks the stream */
            }
          }
        }
        continue;
      }
      const used = parseUsedImageLine(clean, s.nonce);
      if (used) {
        if (s.usedImages++ < USED_IMAGES_MAX) {
          for (const l of this.usedImageListeners) {
            try {
              l(s.appId, used);
            } catch {
              /* a listener never breaks the stream */
            }
          }
        }
        continue;
      }
      const ha = HEALTH_ANSWER_RE.exec(clean);
      if (ha) {
        if (s.nonce !== null && ha[2] === s.nonce) s.marks.healthAnswer = ha[1] as HealthAnswer;
        continue;
      }
      const ro = ROLLOUT_RE.exec(clean);
      if (ro) {
        s.marks.rolloutState = ro[1];
        continue;
      }
      const engine = IMAGE_ENGINE_RE.exec(clean);
      if (engine) {
        s.marks.imageEngine = engine[1];
        continue;
      }
      const m = MARK_RE.exec(clean);
      if (!m) continue;
      const n = Number(m[2]);
      if (!Number.isSafeInteger(n) || n <= 0) continue;
      if (m[1] === "BUILD_PEAK") s.marks.buildPeakBytes = n;
      else if (m[1] === "IMAGE_BYTES") s.marks.imageBytes = n;
      else s.marks.imageContentBytes = n;
    }
  }

  /** Append a live chunk: buffered (capped) for replay + emitted live (uncapped). */
  push(appId: string, chunk: string): void {
    const s = this.streams.get(appId);
    if (!s || s.done) return;
    this.tap(s, chunk);
    // The cap counts UTF-16 units. A chunk that does not fit is cut at the cap (never between the two halves of one character) and
    // the cut is marked AT ONCE: a late subscriber of a deploy whose LAST chunk overflowed must still see that the replay is incomplete.
    if (s.bufferBytes < MAX_BUFFER) {
      const room = MAX_BUFFER - s.bufferBytes;
      if (chunk.length <= room) {
        s.buffer.push(chunk);
        s.bufferBytes += chunk.length;
      } else {
        let end = room;
        if (end > 0 && isHighSurrogate(chunk.charCodeAt(end - 1))) end -= 1;
        if (end > 0) s.buffer.push(chunk.slice(0, end));
        s.bufferBytes = MAX_BUFFER;
        s.capped = true;
        s.buffer.push(TRUNCATED_NOTE);
      }
    } else if (!s.capped) {
      s.capped = true;
      s.buffer.push(TRUNCATED_NOTE);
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
    const seen = s.buffer.length;
    const replay: DeployLogEvent[] = s.buffer.map((data) => ({ type: "chunk", data }));
    const doneSeen = !!s.doneEvent;
    if (s.doneEvent) replay.push(s.doneEvent);
    // The caller subscribes to `live` only after it has sent `replay` (often after an await): whatever was buffered in between, and
    // the end of the deploy when it came in between, is handed over first, so the two halves join without a gap. (Past the buffer cap
    // only the truncation note is kept, as for any late subscriber.)
    const live = new Observable<DeployLogEvent>((sink) => {
      if (doneSeen) {
        sink.complete();
        return;
      }
      for (const data of s.buffer.slice(seen)) sink.next({ type: "chunk", data });
      if (s.doneEvent) {
        sink.next(s.doneEvent);
        sink.complete();
        return;
      }
      const sub = s.subject.subscribe(sink);
      return () => sub.unsubscribe();
    });
    return { replay, live };
  }

  private dispose(appId: string): void {
    const s = this.streams.get(appId);
    if (!s) return;
    if (s.cleanupTimer) clearTimeout(s.cleanupTimer);
    if (!s.done) s.subject.complete();
    this.streams.delete(appId);
  }
}
