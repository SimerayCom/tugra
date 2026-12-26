import { isMarkNonce } from "./build-cap";
import { DEPLOY_STEPS, HOST_TIME, STEP_LINE } from "./failure-reason";

/**
 * How long each stage of a deploy took, read from its output while it streams, so a log that is cut later loses none of it.
 *
 * The stages are the deploy script's own signed step markers (`TUGRA_STEP=`, failure-reason.ts) and two more that only tell time
 * (`TUGRA_STAGE=`: they never change which step a failure belongs to). Inside the build, BuildKit's plain progress says which steps came from
 * the cache and how long the others ran. A command's own output always has `#<step> <seconds>` in front, so it cannot pass for those lines.
 */
export const DEPLOY_STAGES = [...DEPLOY_STEPS, "cutover", "soak"] as const;
export type DeployStage = (typeof DEPLOY_STAGES)[number];

export interface StageTimings {
  v: 1;
  /** Milliseconds per stage; a stage that did not run, or whose end is not known, is absent. */
  ms: Partial<Record<DeployStage, number>>;
  /** What BuildKit said about the build; null = nothing was built with it. */
  build: BuildDetail | null;
}

export interface BuildDetail {
  /** Dockerfile steps (RUN, COPY, ADD, WORKDIR) and how many of them came from the cache. */
  steps: number;
  cached: number;
  /** Time in the steps that install packages, and in writing the image. Steps can run side by side, so this is work, not waiting. */
  installMs: number | null;
  exportMs: number | null;
}

/** The script line that starts a stage which is not a step. Nothing without a nonce. */
export function stageMark(nonce: string | null | undefined, stage: "cutover" | "soak"): string[] {
  return isMarkNonce(nonce) ? [`echo "TUGRA_STAGE=${stage}:${nonce}:${HOST_TIME}"`] : [];
}

const STAGE_LINE = /^TUGRA_STAGE=(cutover|soak):([0-9a-f]{16,64})(?::(\d{9,11}(?:[.,]\d{1,9})?)?)?\s*$/;
const BUILD_DONE_LINE = /^TUGRA_BUILD_DONE=([0-9a-f]{16,64})\s*$/;
/** `#7 [api builder 3/6] RUN npm ci`; the steps BuildKit adds itself (`[internal] …`, `[auth] …`) have no `3/6`. */
const VERTEX_LINE = /^#(\d{1,5}) \[(?:[^\]]{0,200} )?\d{1,4}\/\d{1,4}\] (RUN|COPY|ADD|WORKDIR)\b(.*)$/;
const EXPORT_LINE = /^#(\d{1,5}) exporting to /;
const END_LINE = /^#(\d{1,5}) (?:(CACHED)|DONE (\d{1,6}(?:\.\d{1,3})?)s)\s*$/;
const MAX_VERTICES = 2000;

const INSTALL =
  /\b(?:npm (?:ci|install|i)|pnpm (?:install|i|fetch)|yarn(?: install)?(?= *(?:$|&|\||;|--))|bun (?:install|i)|pip3? install|poetry install|pipenv (?:install|sync)|uv (?:sync|pip install)|composer install|bundle install|go mod download|cargo fetch|dotnet restore|mix deps\.get|apt(?:-get)?(?: -\S+)* install|apk(?: -\S+)* add|(?:dnf|yum)(?: -\S+)* install)\b/;
const COMPILE = /\b(?:run|yarn|pnpm|bun|next|vite|cargo|go|mvn|gradlew?|dotnet|mix) (?:run )?(?:build|compile|package|publish)\b/;

interface Vertex {
  kind: "step" | "install" | "export";
  name: string;
  cached: boolean;
  ms: number | null;
}

/** Whose clock says when a stage began: the moment the line reached the hub (a live stream), or the server's time in the marker (a finished text). */
export type StageClockSource = "arrival" | "host";

export class StageClock {
  private readonly ms: Partial<Record<DeployStage, number>> = {};
  private open: { stage: DeployStage; at: number | null } | null = null;
  private readonly live = new Map<string, Vertex>();
  private readonly vertices: Vertex[] = [];
  private seen = false;

  constructor(
    private readonly nonce: string | null | undefined,
    private readonly source: StageClockSource,
  ) {}

  /** One whole line of the deploy's output, and when it arrived. */
  line(text: string, arrivedAt: number): void {
    if (!isMarkNonce(this.nonce)) return;
    if (text.startsWith("TUGRA_")) {
      const m = STEP_LINE.exec(text) ?? STAGE_LINE.exec(text);
      if (m) {
        if (m[2] === this.nonce && (DEPLOY_STAGES as readonly string[]).includes(m[1])) this.begin(m[1] as DeployStage, this.source === "arrival" ? arrivedAt : hostMs(m[3]));
        return;
      }
      // The marker carries no time of its own, so only a live stream can end the build here; a text ends it at the next stage.
      if (this.source === "arrival" && this.open?.stage === "build" && BUILD_DONE_LINE.exec(text)?.[1] === this.nonce) this.close(arrivedAt);
      return;
    }
    if (this.open?.stage === "build" && text.startsWith("#")) this.buildLine(text);
  }

  /** What is known so far. `now` ends the stage that is still open; without it that stage is left out. null = no stage was seen. */
  timings(now: number | null): StageTimings | null {
    if (!this.seen) return null;
    const ms = { ...this.ms };
    if (now !== null && this.open && this.open.at !== null) add(ms, this.open.stage, now - this.open.at);
    return { v: 1, ms, build: this.detail() };
  }

  private begin(stage: DeployStage, at: number | null): void {
    this.seen = true;
    this.close(at);
    this.open = { stage, at };
    this.live.clear(); // every build numbers its steps from 1
  }

  private close(at: number | null): void {
    if (this.open && this.open.at !== null && at !== null) add(this.ms, this.open.stage, at - this.open.at);
    this.open = null;
  }

  private buildLine(text: string): void {
    const end = END_LINE.exec(text);
    if (end) {
      const v = this.live.get(end[1]);
      if (!v) return;
      if (end[2]) v.cached = true;
      else v.ms = Math.max(v.ms ?? 0, Math.round(Number(end[3]) * 1000));
      return;
    }
    const step = VERTEX_LINE.exec(text);
    const id = step?.[1] ?? EXPORT_LINE.exec(text)?.[1];
    if (!id) return;
    const known = this.live.get(id);
    if (known && known.name === text) return; // BuildKit repeats the name when it comes back to a step
    if (this.vertices.length >= MAX_VERTICES) return;
    const command = step ? step[3] : "";
    const kind = !step ? "export" : step[2] === "RUN" && INSTALL.test(command) && !COMPILE.test(command) ? "install" : "step";
    const v: Vertex = { kind, name: text, cached: false, ms: null };
    this.live.set(id, v);
    this.vertices.push(v);
  }

  private detail(): BuildDetail | null {
    if (!this.vertices.length) return null;
    const steps = this.vertices.filter((v) => v.kind !== "export");
    const sum = (kind: Vertex["kind"]): number | null => {
      const timed = this.vertices.filter((v) => v.kind === kind && v.ms !== null);
      return timed.length ? timed.reduce((n, v) => n + v.ms!, 0) : null;
    };
    return { steps: steps.length, cached: steps.filter((v) => v.cached).length, installMs: sum("install"), exportMs: sum("export") };
  }
}

function add(ms: Partial<Record<DeployStage, number>>, stage: DeployStage, more: number): void {
  ms[stage] = (ms[stage] ?? 0) + Math.max(0, Math.round(more));
}

/** `1766780000.123456` (some locales write a comma) in milliseconds. */
function hostMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.replace(",", "."));
  return Number.isFinite(n) ? n * 1000 : null;
}

/**
 * The timings of a deploy that nobody followed to its end (the hub restarted), from the texts its commands left. Each text is one command on
 * one server, so two clocks are never compared; the stage a text ends in, or is cut in, has no known end and is left out.
 */
export function stageTimingsOf(texts: readonly (string | null | undefined)[], nonce: string | null | undefined): StageTimings | null {
  let all: StageTimings | null = null;
  for (const text of texts) {
    if (!text) continue;
    const clock = new StageClock(nonce, "host");
    for (const l of text.split("\n")) clock.line(l.replace(/\r$/, ""), 0);
    const one = clock.timings(null);
    if (!one) continue;
    if (!all) {
      all = one;
      continue;
    }
    for (const [stage, ms] of Object.entries(one.ms)) add(all.ms, stage as DeployStage, ms);
    all.build ??= one.build;
  }
  return all;
}

const count = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** The stored column, checked: null for an older row or a shape this version does not know. */
export function asStageTimings(v: unknown): StageTimings | null {
  const o = v as Partial<StageTimings> | null | undefined;
  if (!o || typeof o !== "object" || o.v !== 1 || !o.ms || typeof o.ms !== "object") return null;
  const ms: StageTimings["ms"] = {};
  for (const s of DEPLOY_STAGES) if (count(o.ms[s])) ms[s] = o.ms[s];
  const b = o.build;
  const build = b && count(b.steps) && count(b.cached) ? { steps: b.steps, cached: b.cached, installMs: count(b.installMs) ? b.installMs : null, exportMs: count(b.exportMs) ? b.exportMs : null } : null;
  return { v: 1, ms, build };
}
