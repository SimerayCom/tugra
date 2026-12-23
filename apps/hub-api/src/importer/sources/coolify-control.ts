import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { assertAllowedUrl, guardedAgent, guardedLookup } from "./ssrf-guard";
import { AuthPausedError, RateLimitedError, coolifyLimits, retryAfterHeader, type RequestLimits } from "./request-limits";
import { runningCommitOf } from "./coolify-map";

/**
 * The WRITE half of a Coolify instance (P7 lane B): stop / start / read the state of ONE application, service or
 * database through the Coolify REST API. Everything else in `sources/` is read-only (`discover`); this exists only so a
 * guided migration can freeze the source writers (and put them back on abort) when the owner answered "api" to the
 * source-controller question and supplied a token that is allowed to write.
 *
 * Boundary rules (mirrors {@link GuardedHttpGet}):
 *  - the base URL goes through {@link assertAllowedUrl} and every connection through {@link guardedLookup} (SSRF),
 *  - redirects are refused, the response is size-capped and has a hard deadline,
 *  - the token only ever travels in the Authorization header; no error carries a response body, a URL or the token
 *    (a failure is a fixed {@link ControlErrorCode}, which is what the run engine stores and the web localizes),
 *  - it never deletes anything: there is no remove method on purpose.
 *
 * Start/stop semantics (Coolify 4.7.5, verified against its source):
 *  - the verbs are `POST /{applications|services|databases}/{uuid}/{start|stop}`. Older v4 releases exposed them as `GET`;
 *    there a POST answers 405 or (catch-all route) 404, so {@link CoolifyControl} retries as `GET` on either. Only a GET 2xx
 *    counts as success: 4.7.5 answers GET with 405 for every uuid, so POST 404 + GET 405/404 stays `not-found`;
 *  - `POST /applications/{uuid}/start` is `action_deploy`: it QUEUES A DEPLOYMENT (a rebuild), it is not a `docker start`.
 *    For an application the abort path therefore re-deploys the stopped app; databases and services are really started;
 *  - a database or service that is already in the requested state answers 400 "already stopped" / "already running":
 *    that is the desired end state, so it is success here (the start/stop is idempotent for the caller);
 *  - a stop defaults to `docker_cleanup=true`, which runs a docker prune on the SOURCE host after the stop. A migration
 *    must not touch anything else on the source, so every stop sends `docker_cleanup=false`;
 *  - the token needs the literal `deploy` ability (Sanctum matches abilities literally: `write` alone gets a 403).
 *    Reading the state needs `read`.
 */

export const CONTROL_ERROR_CODES = ["forbidden", "unauthorized", "not-found", "unreachable", "rejected", "bad-response", "rate-limited"] as const;
export type ControlErrorCode = (typeof CONTROL_ERROR_CODES)[number];

/** A control failure with a FIXED code. `message` equals the code: nothing from the remote ever lands in it. */
export class ControlError extends Error {
  constructor(readonly code: ControlErrorCode) {
    super(code);
    this.name = "ControlError";
  }
}

export const COOLIFY_RESOURCE_KINDS = ["application", "service", "database"] as const;
export type CoolifyResourceKind = (typeof COOLIFY_RESOURCE_KINDS)[number];

/** What the control plane believes a resource is doing. `unknown` = transitional (starting/restarting/degraded) or unparseable. */
export type ControlState = "running" | "stopped" | "unknown";

export interface ControlTransportResponse {
  status: number;
  body: unknown;
}

/** The transport seam: the real one is the guarded HTTP client below, tests inject a recorder. */
export interface CoolifyControlTransport {
  /** `body` (PATCH or the rollback POST) is a small JSON object of booleans (and a validated commit id) the hub built; it never carries a secret. */
  request(method: "GET" | "POST" | "PATCH", path: string, body?: Record<string, string | boolean>): Promise<ControlTransportResponse>;
}

/** A scheduled task or a scheduled database backup as Coolify lists it: its uuid, a display name and whether it runs. Nothing else is kept. */
export interface CoolifySchedule {
  uuid: string;
  name: string;
  enabled: boolean;
}

const UUID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** The last part of an itemRef: also a Dokploy appName, which may hold a dot. A Coolify API path still takes UUID_RE only. */
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const COMMIT_RE = /^[0-9a-f]{7,64}$/;
const COLLECTION: Record<CoolifyResourceKind, string> = { application: "applications", service: "services", database: "databases" };

/** The Coolify uuid of an importer itemRef (`app:<serverRef|_>:<uuid>`, `service:...`, `database:...`), or null. */
export function coolifyRefOf(itemRef: string): { kind: CoolifyResourceKind; uuid: string } | null {
  const parts = itemRef.split(":");
  if (parts.length !== 3) return null;
  const kind = parts[0] === "app" ? "application" : parts[0] === "service" ? "service" : parts[0] === "database" ? "database" : null;
  if (!kind || !REF_RE.test(parts[2])) return null;
  return { kind, uuid: parts[2] };
}

/** Map a Coolify `status` string (`running:healthy`, `exited:unhealthy`, `stopped`, `degraded:unhealthy`...) to a {@link ControlState}. */
export function parseCoolifyStatus(raw: unknown): ControlState {
  if (typeof raw !== "string") return "unknown";
  const s = raw.trim().toLowerCase();
  if (s.startsWith("running")) return "running";
  if (s.startsWith("exited") || s.startsWith("stopped")) return "stopped";
  return "unknown";
}

export class CoolifyControl {
  constructor(private readonly transport: CoolifyControlTransport) {}

  /** The real, SSRF-guarded client for one instance. */
  static http(baseUrl: string, token: string): CoolifyControl {
    return new CoolifyControl(new GuardedHttpTransport(baseUrl, token));
  }

  private path(kind: CoolifyResourceKind, uuid: string, suffix = ""): string {
    if (!(COOLIFY_RESOURCE_KINDS as readonly string[]).includes(kind) || !UUID_RE.test(uuid)) throw new ControlError("rejected");
    return `/${COLLECTION[kind]}/${uuid}${suffix}`;
  }

  /** Read the current state (`GET /<collection>/<uuid>`). */
  async state(kind: CoolifyResourceKind, uuid: string): Promise<ControlState> {
    const res = await this.transport.request("GET", this.path(kind, uuid));
    this.assertOk(res.status);
    const body = res.body;
    if (!body || typeof body !== "object") throw new ControlError("bad-response");
    return parseCoolifyStatus((body as { status?: unknown }).status);
  }

  /** Stop one resource (no docker cleanup on the source host). Idempotent. Resolves once Coolify ACCEPTED the request; the caller confirms with {@link state}. */
  async stop(kind: CoolifyResourceKind, uuid: string): Promise<void> {
    await this.act(kind, uuid, "stop");
  }

  /**
   * R39: the commit of an application's last finished deployment, which is what runs now (null when Coolify does not say). Read before
   * the freeze stops it, so an abort can start it again at that commit instead of the branch head.
   */
  async runningCommit(uuid: string): Promise<string | null> {
    if (!UUID_RE.test(uuid)) throw new ControlError("rejected");
    const res = await this.transport.request("GET", `/deployments/applications/${uuid}?skip=0&take=20`);
    this.assertOk(res.status);
    return runningCommitOf(res.body);
  }

  /**
   * R39: start a stopped application again AT `commit` (`POST /applications/{uuid}/rollback`): Coolify deploys the image it already has
   * for that commit and builds that commit only when the image is gone, so the source runs the code it ran. A Coolify without the endpoint
   * answers 404/405: `not-found`, and the caller falls back to {@link start}.
   */
  async rollback(uuid: string, commit: string): Promise<void> {
    if (!COMMIT_RE.test(commit)) throw new ControlError("rejected");
    const res = await this.transport.request("POST", this.path("application", uuid, "/rollback"), { commit });
    if (res.status === 404 || res.status === 405) throw new ControlError("not-found");
    this.assertOk(res.status);
  }

  /** Start one resource again (the abort path). Idempotent. For an application this queues a deploy (see the file header). */
  async start(kind: CoolifyResourceKind, uuid: string): Promise<void> {
    await this.act(kind, uuid, "start");
  }

  // ─────────── the settings an in-place takeover switches off for a moved resource (and gives back) ───────────
  //
  // Verified against Coolify's source: a git push (GitHub, GitHub App, GitLab, Gitea, Bitbucket webhooks) deploys only when the
  // application's `settings.is_auto_deploy_enabled` is on (`Application::isDeployable`); `PATCH /applications/{uuid}` takes the flag
  // alone and changes nothing else (no deploy unless `instant_deploy`). A scheduled task runs only while `enabled`
  // (`PATCH /{applications|services}/{uuid}/scheduled-tasks/{task}`), a scheduled database backup likewise
  // (`PATCH /databases/{uuid}/backups/{backup}`). Writing needs the token's `write` ability (a `deploy`-only token gets a 403:
  // `forbidden`). A Coolify too old to have the endpoint answers 404: `not-found`, which the caller reads as "nothing of that kind".

  /** Is git-push auto-deploy on for this application? `null` when Coolify did not say. */
  async autoDeploy(uuid: string): Promise<boolean | null> {
    const res = await this.transport.request("GET", this.path("application", uuid));
    this.assertOk(res.status);
    const st = res.body && typeof res.body === "object" ? (res.body as { settings?: { is_auto_deploy_enabled?: unknown } }).settings?.is_auto_deploy_enabled : undefined;
    return typeof st === "boolean" ? st : st === 1 ? true : st === 0 ? false : null;
  }

  async setAutoDeploy(uuid: string, on: boolean): Promise<void> {
    const res = await this.transport.request("PATCH", this.path("application", uuid), { is_auto_deploy_enabled: on });
    this.assertOk(res.status);
  }

  /** The scheduled tasks of an application or a service. */
  async scheduledTasks(kind: "application" | "service", uuid: string): Promise<CoolifySchedule[]> {
    const res = await this.transport.request("GET", this.path(kind, uuid, "/scheduled-tasks"));
    this.assertOk(res.status);
    return schedules(res.body);
  }

  async setScheduledTask(kind: "application" | "service", uuid: string, taskUuid: string, enabled: boolean): Promise<void> {
    if (!UUID_RE.test(taskUuid)) throw new ControlError("rejected");
    const res = await this.transport.request("PATCH", this.path(kind, uuid, `/scheduled-tasks/${taskUuid}`), { enabled });
    this.assertOk(res.status);
  }

  /** The scheduled backups of a database. */
  async databaseBackups(uuid: string): Promise<CoolifySchedule[]> {
    const res = await this.transport.request("GET", this.path("database", uuid, "/backups"));
    this.assertOk(res.status);
    return schedules(res.body);
  }

  async setDatabaseBackup(uuid: string, backupUuid: string, enabled: boolean): Promise<void> {
    if (!UUID_RE.test(backupUuid)) throw new ControlError("rejected");
    const res = await this.transport.request("PATCH", this.path("database", uuid, `/backups/${backupUuid}`), { enabled });
    this.assertOk(res.status);
  }

  private async act(kind: CoolifyResourceKind, uuid: string, verb: "stop" | "start"): Promise<void> {
    // docker_cleanup=false on a stop: Coolify's default runs a docker prune on the source host after the stop.
    const p = this.path(kind, uuid, `/${verb}`) + (verb === "stop" ? "?docker_cleanup=false" : "");
    let res = await this.transport.request("POST", p);
    if (res.status === 404 || res.status === 405) {
      // An older Coolify (4.1.2 .. 4.6) exposes start/stop as GET only, and its catch-all route answers a wrong-verb POST with
      // 404 "Not found." (some builds 405). So both retry as GET. On 4.7.5 a GET start/stop is ALWAYS a 405 (it points at the
      // POST), which means: POST 404 + GET 405 (or 404) is a resource that does not exist, never a success.
      const postStatus = res.status;
      res = await this.transport.request("GET", p);
      if (res.status === 404 || (res.status === 405 && postStatus === 404)) throw new ControlError("not-found");
    }
    if (res.status === 400 && alreadyInState(verb, res.body)) return; // "Database is already stopped" / "Service is already running": the wanted state
    this.assertOk(res.status);
  }

  private assertOk(status: number): void {
    if (status >= 200 && status < 300) return;
    if (status === 401) throw new ControlError("unauthorized");
    if (status === 403) throw new ControlError("forbidden");
    if (status === 404) throw new ControlError("not-found");
    if (status === 429) throw new ControlError("rate-limited"); // retryable: the limit lifts on its own
    if (status >= 500 || status === 0) throw new ControlError("unreachable");
    throw new ControlError("rejected");
  }
}

/** The schedules of a list answer: uuid, a short display name (a task's name, a backup's frequency), enabled. A row that cannot be read is dropped. */
function schedules(body: unknown): CoolifySchedule[] {
  if (!Array.isArray(body)) throw new ControlError("bad-response");
  const out: CoolifySchedule[] = [];
  for (const r of body.slice(0, 200)) {
    if (!r || typeof r !== "object") continue;
    const x = r as { uuid?: unknown; name?: unknown; frequency?: unknown; enabled?: unknown };
    if (typeof x.uuid !== "string" || !UUID_RE.test(x.uuid)) continue;
    const label = typeof x.name === "string" && x.name ? x.name : typeof x.frequency === "string" ? x.frequency : "";
    const enabled = x.enabled === true || x.enabled === 1;
    out.push({ uuid: x.uuid, name: label.replace(/[^\x20-\x7e]/g, "").slice(0, 80), enabled });
  }
  return out;
}

const ALREADY_STOPPED_RE = /\balready\s+(stopped|exited)\b/i;
const ALREADY_RUNNING_RE = /\balready\s+(running|started)\b/i;

/** Whether a 400 body is Coolify saying the resource is ALREADY in the state this verb asks for. The message is only matched, never returned. */
function alreadyInState(verb: "stop" | "start", body: unknown): boolean {
  const msg = body && typeof body === "object" ? (body as { message?: unknown }).message : undefined;
  if (typeof msg !== "string") return false;
  return (verb === "stop" ? ALREADY_STOPPED_RE : ALREADY_RUNNING_RE).test(msg);
}

// ───────────────────────────── guarded transport ─────────────────────────────

const TIMEOUT_MS = 15_000;
const DEADLINE_MS = 30_000;
const MAX_BYTES = 1024 * 1024;

export class GuardedHttpTransport implements CoolifyControlTransport {
  private readonly base: URL;

  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly limits?: RequestLimits,
  ) {
    this.base = assertAllowedUrl(baseUrl);
    this.limits ??= coolifyLimits.for(baseUrl, token);
  }

  /** Paced under Coolify's per-user limit; a 429 honours a bounded Retry-After; a token that keeps failing authorization is paused. */
  async request(method: "GET" | "POST" | "PATCH", path: string, body?: Record<string, string | boolean>): Promise<ControlTransportResponse> {
    try {
      const res = await this.limits!.run(() => this.once(method, path, body));
      return { status: res.status, body: res.body };
    } catch (e) {
      if (e instanceof RateLimitedError) return { status: 429, body: null };
      // The pause is a local, transient timer (not Coolify's answer): report it as the retryable rate-limited code, never as a
      // forbidden/unauthorized verdict on a token that may be fine (a discover's optional 403s share this token's breaker).
      if (e instanceof AuthPausedError) return { status: 429, body: null };
      throw e;
    }
  }

  private once(method: "GET" | "POST" | "PATCH", path: string, payload?: Record<string, string | boolean>): Promise<ControlTransportResponse & { retryAfter: string | null }> {
    // only booleans (and a commit id the hub validated) the hub built: nothing the remote said and no secret ever reaches the body
    const sent = payload ? JSON.stringify(Object.fromEntries(Object.entries(payload).filter(([k, v]) => /^[a-z_]{1,40}$/.test(k) && (typeof v === "boolean" || (typeof v === "string" && /^[0-9a-f]{7,64}$/.test(v)))))) : null;
    const url = new URL(`/api/v1${path}`, this.base);
    if (url.origin !== this.base.origin) return Promise.reject(new ControlError("rejected")); // defence in depth
    const doRequest = url.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        fn();
      };
      const req = doRequest(
        url,
        {
          method,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${this.token}`,
            ...(sent !== null ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(sent)) } : method === "POST" || method === "PATCH" ? { "Content-Length": "0" } : {}),
          },
          lookup: guardedLookup,
          agent: guardedAgent(url),
          timeout: TIMEOUT_MS,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            return done(() => reject(new ControlError("rejected"))); // a redirect is a known SSRF pivot
          }
          const chunks: Buffer[] = [];
          let len = 0;
          res.on("data", (c: Buffer) => {
            len += c.length;
            if (len > MAX_BYTES) {
              req.destroy();
              done(() => reject(new ControlError("bad-response")));
              return;
            }
            chunks.push(c);
          });
          const ra = retryAfterHeader(res.headers);
          res.on("aborted", () => done(() => reject(new ControlError("unreachable"))));
          res.on("end", () =>
            done(() => {
              let body: unknown = null;
              try {
                body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              } catch {
                /* a non-JSON body only matters to `state`, which then reports bad-response */
              }
              resolve({ status, body, retryAfter: ra });
            }),
          );
        },
      );
      const deadline = setTimeout(() => req.destroy(new Error("deadline")), DEADLINE_MS);
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", () => done(() => reject(new ControlError("unreachable"))));
      req.end(sent ?? undefined);
    });
  }
}
