import { createHash } from "node:crypto";
import type { Kind, RawSample } from "../errors/core/sample";
import { parseStack } from "../errors/core/stack";
import type { Attrs, LogRecord, SpanRecord } from "../observe/otlp";

/**
 * Finds the errors in what an app sends over OpenTelemetry. An error is a log record with `exception.*` attributes, and in the older form an
 * event of a span; an SDK in between sends both, so an error is named by what it says and by its trace, not by where it stood.
 */
export interface Found {
  key: string;
  at: number;
  kind: Kind;
  service: string;
  type: string;
  message: string;
  stack: string;
  release: string;
  commit: string;
  context: Record<string, string>;
  attributes: Attrs;
  /** As the app gave it. Never written anywhere: it becomes a digest before it is kept (personKey). */
  person: string;
  trace: string | null;
}

/** Taken from one request; the rest is only counted as left out. */
export const MAX_FOUND = 500;

interface Origin {
  release: string;
  commit: string;
  context: Record<string, string>;
  person: string;
  /** Tells apart errors without a trace. */
  moment: string;
}
type AnyRecord = SpanRecord | LogRecord;

const said = (a: Attrs | undefined, ...names: string[]): string => {
  for (const n of names) if (a?.[n] !== undefined && a[n] !== "") return String(a[n]);
  return "";
};
const holdsError = (a: Attrs | undefined): boolean => said(a, "exception.type", "exception.message", "exception.stacktrace") !== "";

/** The names OpenTelemetry has for them, and those it had before. */
function originOf(resource: Attrs, own: Attrs | undefined, at: string): Origin {
  const word = (v: string): string => (/^[\w.-]{1,60}$/.test(v) ? v : "");
  return {
    release: said(resource, "service.version"),
    commit: said(resource, "vcs.ref.head.revision", "vcs.repository.ref.revision", "source_commit", "SOURCE_COMMIT"),
    context: { environment: word(said(resource, "deployment.environment.name", "deployment.environment")), platform: word(said(resource, "telemetry.sdk.language")), os: word(said(resource, "os.type")), architecture: word(said(resource, "host.arch")) },
    person: said(own, ...PERSON),
    moment: at,
  };
}

const MAX_OFF_MS = 24 * 3_600_000;
/** What came is only looked at when it is a time: it may be anything. */
const moment = (v: unknown): string => ((typeof v === "string" || typeof v === "number" || typeof v === "bigint") && Number(v) > 0 ? String(v) : "");
/** Who had the error is not an attribute like others: also somebody who allows its name gets a digest only. */
const PERSON = ["user.id", "enduser.id"];

export class ErrorFinder {
  readonly found: Found[] = [];
  /** How many there were beyond MAX_FOUND. */
  left = 0;
  private readonly origins = new Map<AnyRecord, Origin>();
  private readonly keys = new Set<string>();

  constructor(private readonly now: number) {}

  /** For every record as it was read; the resource is not kept with it. */
  span = (r: SpanRecord, resource: Attrs): void => {
    if (r.ev?.some((e) => holdsError(e.a))) this.origins.set(r, originOf(resource, r.a, ""));
  };
  log = (r: LogRecord, resource: Attrs, item: Record<string, unknown>): void => {
    // an error that was handled is logged with a lower level; a logger without levels gives none at all
    const levelled = Boolean(item.severityNumber) || Boolean(item.severityText);
    if (holdsError(r.a) && (!levelled || r.l === "error" || r.l === "fatal")) this.origins.set(r, originOf(resource, r.a, moment(item.timeUnixNano) || moment(item.observedTimeUnixNano) || String(r.t)));
  };

  /** `kept`: the same record as it is stored, with secrets and personal data hidden. Only its texts are used. */
  take(read: AnyRecord, kept: AnyRecord): void {
    const o = this.origins.get(read);
    if (!o) return;
    if ("ev" in kept) {
      for (const e of kept.ev ?? []) {
        if (!holdsError(e.a)) continue;
        this.add(o, kept.s, Math.abs(e.t - kept.t) > MAX_OFF_MS ? kept.t : e.t, "error", e.a!, { ...kept.a, ...e.a }, kept.tr);
      }
    } else if ("l" in kept) this.add(o, kept.s, kept.t, kept.l === "fatal" ? "crash" : "error", kept.a!, kept.a!, kept.tr ?? null);
  }

  private add(o: Origin, service: string, at: number, kind: Kind, error: Attrs, attributes: Attrs, trace: string | null): void {
    const [type, message, stack] = [said(error, "exception.type"), said(error, "exception.message"), said(error, "exception.stacktrace")];
    // one error passes through several spans of a request, and each may tell of it
    const key = createHash("sha256").update(JSON.stringify([trace ?? o.moment, service, type, message, stack])).digest("base64url").slice(0, 27);
    if (this.keys.has(key)) return;
    this.keys.add(key);
    if (this.found.length >= MAX_FOUND) return void this.left++;
    const { release, commit, context, person } = o;
    this.found.push({ key, at: Math.min(at, this.now), kind, service, type, message, stack, release, commit, context, attributes: Object.fromEntries(Object.entries(attributes).filter(([k]) => !PERSON.includes(k))), person, trace });
  }
}

export function toRaw(f: Found): RawSample {
  const [first, ...causes] = parseStack(f.stack);
  return {
    at: f.at,
    kind: f.kind,
    release: f.release,
    // some put the commit where the version belongs
    commit: f.commit || (/^[0-9a-f]{40}$/i.test(f.release) ? f.release : null),
    // what the SDK says about the error itself is more certain than what was read from a text that may be cut
    thrown: [{ type: f.type || first?.type || "", message: f.message || first?.message || "", frames: first?.frames ?? [] }, ...causes],
    context: { ...f.context, service: f.service },
    keys: f.attributes,
    person: f.person,
    trace: f.trace,
  };
}
