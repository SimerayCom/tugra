import { hideHome, hidePersonal, personKey } from "./privacy";
import type { Frame, Thrown } from "./stack";

/**
 * One example of an error as it is kept. Only what is listed here is taken over: a field that a source adds one day stays out until somebody
 * puts it on the list, because what a crash report carries often says who had the crash.
 */
export const KINDS = ["error", "crash", "freeze"] as const;
export type Kind = (typeof KINDS)[number];

export const CONTEXT = ["service", "environment", "platform", "os", "device", "deviceType", "architecture", "orientation", "processState", "track", "signal", "thread"] as const;
export type ContextField = (typeof CONTEXT)[number];

export interface Sample {
  at: number;
  kind: Kind;
  release: string | null;
  /** The source commit it was built from, when the source says so. */
  commit: string | null;
  thrown: Thrown[];
  context: Partial<Record<ContextField, string>>;
  /** Values the app attached, only those whose names were allowed. */
  keys: Record<string, string>;
  /** What happened before: names only, never what was in them. */
  steps: { at: number; name: string }[];
  /** See personKey. */
  person: string | null;
  /** The request this belongs to, where the source has traces. */
  trace: string | null;
}

export interface RawSample {
  at: number;
  kind?: Kind;
  release?: string | null;
  commit?: string | null;
  thrown: readonly Thrown[];
  context?: Readonly<Record<string, unknown>>;
  keys?: Readonly<Record<string, unknown>>;
  steps?: readonly { at: number; name: string }[];
  /** Who had it, as the source says it. Never kept. */
  person?: string | null;
  trace?: string | null;
}

export interface CleanOptions {
  /** The key of the source for personKey. */
  secret: string;
  allowedKeys: readonly string[];
  /** Hides what the caller knows to be secret; personal data is hidden here in any case. */
  hide?: (text: string) => string;
}

const MAX_FRAMES = 50;
const MAX_TEXT = 1_000;
const MAX_READ = 16_000;
const MAX_VALUE = 200;
const MAX_KEYS = 32;
const MAX_STEPS = 30;

const cut = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max).replace(/[\ud800-\udbff]$/, "")}…`);

export function cleanSample(raw: RawSample, o: CleanOptions): Sample {
  const hide = o.hide ?? ((s: string) => s);
  // a secret is only recognised whole, so it goes before the cut; hidePersonal knows what a cut leaves behind
  const text = (v: unknown, max: number): string => {
    const s = cut(typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "", MAX_READ);
    return hidePersonal(hideHome(cut(hide(s), max)));
  };
  const unlessSecret = (s: string | null): string | null => (s !== null && hide(s) === s ? s : null);
  const frame = (f: Frame): Frame => ({ fn: text(f.fn, MAX_VALUE), file: text(f.file, MAX_VALUE), ...(f.line === undefined ? {} : { line: f.line }), app: f.app });
  const allowed = new Set(o.allowedKeys);
  return {
    at: raw.at,
    kind: raw.kind ?? "error",
    release: unlessSecret(releaseName(raw.release)),
    commit: unlessSecret(commitId(raw.commit)),
    thrown: raw.thrown.slice(0, 5).map((t) => ({ type: text(t.type, MAX_VALUE), message: text(t.message, MAX_TEXT), frames: t.frames.slice(0, MAX_FRAMES).map(frame) })),
    context: Object.fromEntries(CONTEXT.map((k) => [k, text(raw.context?.[k], MAX_VALUE)] as const).filter(([, v]) => v !== "")),
    keys: Object.fromEntries(
      Object.entries(raw.keys ?? {})
        .filter(([k]) => allowed.has(k))
        .slice(0, MAX_KEYS)
        .map(([k, v]) => [k, text(v, MAX_VALUE)]),
    ),
    steps: (raw.steps ?? []).slice(-MAX_STEPS).map((s) => ({ at: s.at, name: text(s.name, MAX_VALUE) })),
    person: raw.person?.trim() ? personKey(o.secret, raw.person) : null,
    trace: raw.trace && /^[0-9a-f]{32}$/.test(raw.trace) ? raw.trace : null,
  };
}

/** A release is compared and shown as it is, so it is not masked: what does not look like the name of one is dropped instead. */
export function releaseName(v: string | null | undefined): string | null {
  const s = v?.trim() ?? "";
  return /^[\w.+-]{1,80}(?: ?\(\d{1,15}\))?$/.test(s) ? s : null;
}
export function commitId(v: string | null | undefined): string | null {
  const s = v?.trim().toLowerCase() ?? "";
  // more digits than a short commit has, and no letter among them: some other number
  return /^[0-9a-f]{7,64}$/.test(s) && !/^\d{9,39}$/.test(s) ? s : null;
}
