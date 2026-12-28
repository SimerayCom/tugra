import { ConnectorError, type Account, type Connector, type ConnectorSession, type ExternalGroup } from "../../errors/connector";
import type { Kind, RawSample } from "../../errors/core/sample";
import type { Frame, Thrown } from "../../errors/core/stack";
import type { Status } from "../../errors/core/state";
import { accessToken, readServiceAccount, writeServiceAccount, type ServiceAccount } from "./account";
import { API, APP_ID, count, EVENT_NAME, eventsPath, list, obj, str, time, topIssuesPath, type Obj } from "./crashlytics-api";
import { ask } from "./http";

/** Reads the crashes that Firebase Crashlytics collected for a mobile app, with the key of a service account that may only read. */
export class Crashlytics implements Connector {
  readonly kind = "crashlytics";
  readonly historyDays = API.historyDays;
  /** Only a test gives other addresses. */
  constructor(private readonly at: { base: string; token: string } = API) {}

  account(typed: Account): Account {
    const app = typed.app.trim();
    if (!APP_ID.test(app)) throw new ConnectorError("config", "the app id must look like 1:1234567890:android:0a1b2c3d4e5f");
    return { app, key: writeServiceAccount(readServiceAccount(typed.key)) };
  }

  open(account: Account, maxCalls: number): ConnectorSession {
    return new Session(this.at, account.app, readServiceAccount(account.key), maxCalls);
  }
}

class Session implements ConnectorSession {
  calls = 0;
  // really private: a session that is logged or written as JSON does not show them
  readonly #key: ServiceAccount;
  #token: Promise<string> | null = null;
  constructor(
    private readonly at: { base: string; token: string },
    private readonly app: string,
    key: ServiceAccount,
    private readonly maxCalls: number,
  ) {
    this.#key = key;
  }

  private left = (): number => this.maxCalls - this.calls - (this.#token ? 0 : 1);

  private async get(path: string): Promise<Obj> {
    if (!this.#token) {
      this.calls++;
      this.#token = accessToken(this.#key, API.scope, API.token, new URL(this.at.token));
    }
    this.calls++;
    const { status, body, waitMs } = await ask(new URL(path, this.at.base), "GET", { authorization: `Bearer ${await this.#token}` });
    if (status === 200 && body !== null && typeof body === "object" && !Array.isArray(body)) return body as Obj;
    throw refused(status, body, waitMs);
  }

  async *groups(from: number, to: number): AsyncGenerator<{ groups: ExternalGroup[]; more: boolean }> {
    const seen = new Set<string>();
    for (let page: string | null = null; ; ) {
      if (this.left() < 1) return void (yield { groups: [], more: true });
      const report: Obj = await this.get(topIssuesPath(this.app, from, to, page));
      const rows = list(report.groups, "groups");
      const groups = rows.map((r) => toGroup(r, this.app, from, to)).filter((g): g is ExternalGroup => g !== null);
      if (rows.length && !groups.length) throw new ConnectorError("format", "the service answered in a form that is not known");
      yield { groups, more: false };
      const next = str(report.nextPageToken);
      if (!next || seen.has(next)) return;
      seen.add(next);
      page = next;
    }
  }

  async samples(refs: readonly string[]): Promise<Map<string, RawSample | null>> {
    const out = new Map<string, RawSample | null>();
    const names = [...new Set(refs)].filter((r) => EVENT_NAME.test(r));
    for (const r of refs) if (!EVENT_NAME.test(r)) out.set(r, null);
    const batches: string[][] = [];
    for (let i = 0; i < names.length; i += API.eventsPerRequest) batches.push(names.slice(i, i + API.eventsPerRequest));
    while (batches.length && this.left() >= 1) {
      const asked = batches.shift()!;
      let answer: Obj = {};
      try {
        answer = await this.get(eventsPath(this.app, asked));
      } catch (e) {
        // these ten cannot be read this time; the others may
        if (e instanceof ConnectorError && e.code === "format") continue;
        if (!(e instanceof ConnectorError && e.code === "notFound")) throw e;
        // one that is gone may refuse all ten: they are asked for again in halves, behind those that wait
        if (asked.length > 1) {
          const half = Math.ceil(asked.length / 2);
          // the last requests go to one half: spread over both they could end before anything is read
          if (this.left() < asked.length) batches.unshift(asked.slice(0, half));
          else batches.push(asked.slice(0, half), asked.slice(half));
          continue;
        }
      }
      for (const name of asked) out.set(name, null);
      for (const event of list(answer.events, "events")) {
        const sample = toSample(event);
        // asked for under one name of the project, it may answer with the other: the id at the end is the same
        const id = lastPart(str(event.name)) || str(event.eventId);
        const ref = names.find((n) => lastPart(n) === id);
        if (ref && sample) out.set(ref, sample);
      }
    }
    return out;
  }
}
const lastPart = (name: string): string => name.slice(name.lastIndexOf("/") + 1);

function refused(status: number, body: unknown, waitMs: number | null): ConnectorError {
  // of the answer only these fixed words are looked at
  const error = obj(obj(body).error);
  const reasons = [str(error.status), ...list(error.details, "details").map((d) => str(d.reason))];
  if (status === 429 || (status >= 500 && waitMs !== null) || reasons.includes("RESOURCE_EXHAUSTED") || reasons.includes("RATE_LIMIT_EXCEEDED")) return new ConnectorError("quota", "the service asked to wait before the next request", waitMs);
  if (status === 401) return new ConnectorError("auth", "the service no longer accepts the key");
  if (status === 403 && reasons.includes("SERVICE_DISABLED")) return new ConnectorError("disabled", "the Crashlytics API is not enabled in the Google Cloud project");
  if (status === 403) return new ConnectorError("permission", "the service account may not read this app; it needs the role Firebase Crashlytics Viewer");
  if (status === 404) return new ConnectorError("notFound", "the service does not know this app");
  if (status >= 500) return new ConnectorError("network", "the service does not work right now");
  return new ConnectorError("format", "the service answered in a form that is not known");
}

// ---- from its form to ours ----

const KIND = new Map<string, Kind>([["FATAL", "crash"], ["ANR", "freeze"], ["NON_FATAL", "error"]]);
const STATE = new Map<string, Status>([["OPEN", "open"], ["CLOSED", "resolved"], ["MUTED", "ignored"]]);
const HOUR_MS = 3_600_000;
const orNull = (s: string): string | null => s || null;

/** `1.4.2 (381)`, from whatever there is of it. */
function release(v: unknown): string | null {
  if (typeof v === "string") return orNull(v.trim());
  const { displayVersion, buildVersion, displayName } = obj(v);
  if (str(displayVersion)) return str(buildVersion) ? `${str(displayVersion)} (${str(buildVersion)})` : str(displayVersion);
  return orNull(str(displayName) || str(buildVersion));
}

/**
 * Which day the numbers from `start` to `end` belong to. A day in the time zone of the service may begin on the evening before in ours, so the
 * middle of it is what tells; the first and the last one can be cut by the time that was asked for.
 */
function dayOf(start: number, end: number | null, from: number, to: number): string {
  const whole = end === null || end <= start || end - start > 26 * HOUR_MS;
  const middle = whole ? start : start > from ? start + 12 * HOUR_MS : end >= to ? (start + end) / 2 : end - 12 * HOUR_MS;
  return new Date(middle).toISOString().slice(0, 10);
}

function toGroup(row: Obj, app: string, from: number, to: number): ExternalGroup | null {
  const issue = obj(row.issue);
  const id = str(issue.id) || lastPart(str(issue.name));
  if (!/^[\w-]{1,100}$/.test(id)) return null;
  const days = new Map<string, { day: string; count: number; people: number }>();
  for (const m of list(row.metrics, "metrics")) {
    const start = time(m.startTime);
    const n = count(m.eventsCount);
    if (start === null || n === 0) continue;
    const day = dayOf(start, time(m.endTime), from, to);
    const same = days.get(day);
    days.set(day, { day, count: (same?.count ?? 0) + n, people: (same?.people ?? 0) + count(m.impactedUsersCount) });
  }
  const link = str(issue.uri);
  const sample = str(issue.sampleEvent);
  return {
    id,
    kind: KIND.get(str(issue.errorType)) ?? "error",
    title: str(issue.title),
    detail: str(issue.subtitle),
    state: STATE.get(str(issue.state)) ?? "open",
    link: /^https:\/\/console\.firebase\.google\.com\/[^\s"'<>]{1,1000}$/.test(link) ? link : null,
    firstAt: time(issue.firstSeenTime),
    lastAt: time(issue.lastSeenTime),
    firstRelease: release(issue.firstSeenVersion),
    lastRelease: release(issue.lastSeenVersion),
    days: [...days.values()],
    sample: EVENT_NAME.test(sample) ? sample : /^[\w-]{1,200}$/.test(sample) ? `projects/${APP_ID.exec(app)?.[1]}/apps/${app}/events/${sample}` : null,
  };
}

function toFrame(f: Obj): Frame {
  const line = count(f.line);
  return { fn: str(f.symbol), file: str(f.file) || str(f.library), ...(line ? { line } : {}), app: str(f.owner) === "DEVELOPER" };
}
const frames = (v: Obj): Frame[] => list(v.frames, "frames").map(toFrame);

/** Android gives exceptions, the last thrown first, as we do; Apple errors, or for a crash only the thread it happened on. */
function thrownIn(event: Obj): Thrown[] {
  const exceptions = list(event.exceptions, "exceptions");
  if (exceptions.length) return exceptions.map((e) => ({ type: str(e.type) || str(e.title), message: str(e.exceptionMessage) || str(e.subtitle), frames: frames(e) }));
  const errors = list(event.errors, "errors");
  if (errors.length) return errors.map((e) => ({ type: str(e.title), message: str(e.subtitle), frames: frames(e) }));
  const threads = list(event.threads, "threads");
  const thread = threads.find((t) => t.crashed === true) ?? threads.find((t) => t.blamed === true);
  return thread ? [{ type: str(thread.signal) || str(event.issueTitle), message: [str(thread.signalCode), str(event.issueSubtitle)].filter(Boolean).join(" "), frames: frames(thread) }] : [];
}

/** Android writes the state of the repository the way Gradle does; others only the commit. */
function commitIn(stamp: string): string | null {
  return /\brevision\W{1,4}([0-9a-f]{40})\b/i.exec(stamp)?.[1] ?? (/^[0-9a-f]{7,64}$/i.test(stamp) ? stamp : null);
}

function toSample(event: Obj): RawSample | null {
  const at = time(event.eventTime) ?? time(event.receivedTime);
  const thrown = thrownIn(event);
  if (at === null || !thrown.length) return null;
  const device = obj(event.device);
  const system = obj(event.operatingSystem);
  const thread = list(event.threads, "threads").find((t) => t.crashed === true || t.blamed === true) ?? {};
  return {
    at,
    kind: KIND.get(str(obj(event.issue).errorType)) ?? "error",
    release: release(event.version),
    commit: commitIn(str(event.buildStamp)),
    thrown,
    context: {
      platform: str(event.platform),
      os: str(system.displayName) || [str(system.os), str(system.displayVersion)].filter(Boolean).join(" "),
      device: str(device.displayName) || str(device.marketingName) || [str(device.manufacturer), str(device.model)].filter(Boolean).join(" "),
      deviceType: str(device.formFactor),
      architecture: str(device.architecture),
      orientation: str(event.deviceOrientation),
      processState: str(event.processState),
      signal: str(thread.signal),
      thread: str(thread.name) || str(thread.title),
    },
    keys: obj(event.customKeys),
    steps: list(event.breadcrumbs, "breadcrumbs").flatMap((b) => (str(b.title) ? [{ at: time(b.eventTime) ?? at, name: str(b.title) }] : [])),
    person: orNull(str(obj(event.user).id) || str(event.installationUuid)),
  };
}
