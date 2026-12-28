import { GuardedHttpGet, UpstreamHttpError, type RawTransport } from "../../importer/sources/guarded-get";
import { parseRetryAfterMs } from "../../importer/sources/request-limits";

/** The names of the commit statuses this hub writes start with it, so that "deploy only when the checks pass" can leave them out. */
export const STATUS_PREFIX = "tugra/";

export type ReportState = "pending" | "success" | "failure" | "cancelled";

export interface CommitStatus {
  sha: string;
  state: ReportState;
  /** Which app it is about: `tugra/<environment>/<app>`. */
  context: string;
  description: string;
  /** The deployment in the panel; null when the panel has no address others can open. */
  url: string | null;
}

export type ReportProblem = "no_permission" | "not_found" | "rate_limited" | "refused" | "unreachable";

/** Why the host did not take it. Fixed text only: nothing the host answered and no part of the request is in it. */
export class ReportError extends Error {
  constructor(
    readonly problem: ReportProblem,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(status ? `${problem} (HTTP ${status})` : problem);
    this.name = "ReportError";
  }
}

/** One repository on its host. Every method throws only {@link ReportError}. */
export interface GitReporter {
  setStatus(status: CommitStatus): Promise<void>;
  /** The new comment's id. */
  createComment(prNumber: number, body: string): Promise<string>;
  updateComment(prNumber: number, commentId: string, body: string): Promise<void>;
  /** The id of the comment that contains `mark` and was written after `since`; null when there is none. */
  findComment(prNumber: number, mark: string, since: Date): Promise<string | null>;
}

export type Method = "GET" | "POST" | "PUT" | "PATCH";
/** Sends one request to the host's API and answers with the parsed body; throws a {@link ReportError}. */
export type Send = (method: Method, path: string, payload?: unknown) => Promise<unknown>;

const DESCRIPTION_MAX = 140; // GitHub's limit, the smallest of the three
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const enc = encodeURIComponent;

function idOf(answer: unknown): string {
  const id = (answer as { id?: unknown } | null)?.id;
  if (typeof id === "number" || (typeof id === "string" && /^\d+$/.test(id))) return String(id);
  throw new ReportError("refused");
}

function withMark(rows: unknown, mark: string): string | null {
  if (!Array.isArray(rows)) return null;
  const hit = rows.find((r: { body?: unknown } | null) => typeof r?.body === "string" && r.body.includes(mark));
  return hit ? idOf(hit) : null;
}

/** GitHub: paths are relative to the repository's API address. */
export function githubReporter(send: Send): GitReporter {
  const states: Record<ReportState, string> = { pending: "pending", success: "success", failure: "failure", cancelled: "error" };
  return {
    async setStatus(s) {
      await send("POST", `/statuses/${enc(s.sha)}`, { state: states[s.state], context: s.context, description: cut(s.description, DESCRIPTION_MAX), ...(s.url ? { target_url: s.url } : {}) });
    },
    createComment: async (pr, body) => idOf(await send("POST", `/issues/${pr}/comments`, { body })),
    async updateComment(_pr, id, body) {
      await send("PATCH", `/issues/comments/${enc(id)}`, { body });
    },
    findComment: async (pr, mark, since) => withMark(await send("GET", `/issues/${pr}/comments?per_page=100&since=${enc(since.toISOString())}`), mark),
  };
}

/** Gitea, Forgejo and Codeberg. */
export function giteaReporter(send: Send, owner: string, repo: string): GitReporter {
  const base = `/repos/${enc(owner)}/${enc(repo)}`;
  const states: Record<ReportState, string> = { pending: "pending", success: "success", failure: "failure", cancelled: "error" };
  return {
    async setStatus(s) {
      await send("POST", `${base}/statuses/${enc(s.sha)}`, { state: states[s.state], context: s.context, description: cut(s.description, DESCRIPTION_MAX), ...(s.url ? { target_url: s.url } : {}) });
    },
    createComment: async (pr, body) => idOf(await send("POST", `${base}/issues/${pr}/comments`, { body })),
    async updateComment(_pr, id, body) {
      await send("PATCH", `${base}/issues/comments/${enc(id)}`, { body });
    },
    findComment: async (pr, mark, since) => withMark(await send("GET", `${base}/issues/${pr}/comments?since=${enc(since.toISOString())}`), mark),
  };
}

/** GitLab: `project` is the whole path, groups included. */
export function gitlabReporter(send: Send, project: string): GitReporter {
  const base = `/projects/${enc(project)}`;
  const states: Record<ReportState, string> = { pending: "pending", success: "success", failure: "failed", cancelled: "canceled" };
  return {
    async setStatus(s) {
      try {
        await send("POST", `${base}/statuses/${enc(s.sha)}`, { state: states[s.state], name: s.context, description: cut(s.description, DESCRIPTION_MAX), ...(s.url ? { target_url: s.url } : {}) });
      } catch (e) {
        // GitLab answers 400 to a state the commit already has under this name: that is what was wanted. Any other 400 is a refusal.
        if (!(e instanceof ReportError && e.status === 400)) throw e;
        const now = await send("GET", `${base}/repository/commits/${enc(s.sha)}/statuses?name=${enc(s.context)}&per_page=100`);
        if (!Array.isArray(now) || !now.some((x: { status?: unknown; name?: unknown } | null) => x?.name === s.context && x.status === states[s.state])) throw e;
      }
    },
    createComment: async (pr, body) => idOf(await send("POST", `${base}/merge_requests/${pr}/notes`, { body })),
    async updateComment(pr, id, body) {
      await send("PUT", `${base}/merge_requests/${pr}/notes/${enc(id)}`, { body });
    },
    findComment: async (pr, mark) => withMark(await send("GET", `${base}/merge_requests/${pr}/notes?per_page=100&order_by=created_at&sort=desc`), mark),
  };
}

/** What an error status of a host means here. GitHub answers 403 both to a missing permission and to a spent limit; the headers tell which. */
export function reportErrorOf(status: number, retryAfter: string | null, limitReset: string | null = null): ReportError {
  const now = Date.now();
  const wait = parseRetryAfterMs(retryAfter, now) ?? (limitReset && /^\d+$/.test(limitReset) ? Math.max(1_000, Number(limitReset) * 1_000 - now) : null);
  if (status === 429 || (status === 403 && wait !== null)) return new ReportError("rate_limited", status, wait);
  if (status === 401 || status === 403) return new ReportError("no_permission", status);
  if (status === 404 || status === 410) return new ReportError("not_found", status);
  if (status >= 500 || status === 408) return new ReportError("unreachable", status, wait);
  return new ReportError("refused", status);
}

const GH_API = "https://api.github.com";

/** Requests to one github.com repository; `url` is always under api.github.com. Without a token only a public one can be read. */
export function githubSend(url: string, token: string | null): Send {
  if (!url.startsWith(`${GH_API}/repos/`)) throw new ReportError("refused");
  return async (method, path, payload) => {
    const ask = (address: string) =>
      fetch(address, {
        method,
        // followed by hand: fetch would turn a POST into a GET, and the answer would look like a success
        redirect: "manual",
        headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(15_000),
      });
    let res: Response;
    try {
      res = await ask(`${url}${path}`);
      const moved = [301, 302, 307, 308].includes(res.status) ? res.headers.get("location") : null; // the repository was renamed
      if (moved?.startsWith(`${GH_API}/`)) res = await ask(moved);
    } catch {
      throw new ReportError("unreachable");
    }
    if (!res.ok) {
      const spent = res.headers.get("x-ratelimit-remaining") === "0" ? res.headers.get("x-ratelimit-reset") : null;
      let wait = res.headers.get("retry-after");
      // the limit on bursts can come without a header; only the text tells it from a missing permission
      if (res.status === 403 && !wait && !spent && /rate limit/i.test((await res.text().catch(() => "")).slice(0, 2_000))) wait = "60";
      throw reportErrorOf(res.status, wait, spent);
    }
    try {
      return await res.json();
    } catch {
      throw new ReportError("unreachable");
    }
  };
}

/** Requests to a server whose address somebody typed: https only, pinned to an allowed address, no redirects. */
export function guardedSend(baseUrl: string, apiPrefix: string, headers: Record<string, string>, transport?: RawTransport): Send {
  if (!baseUrl.startsWith("https://")) throw new ReportError("refused");
  const http = new GuardedHttpGet(baseUrl, { apiPrefix, label: "git", headers: () => headers, ...(transport ? { transport } : {}) });
  return async (method, path, payload) => {
    try {
      return method === "GET" ? await http.get<unknown>(path) : await http.sendJson<unknown>(method, path, payload);
    } catch (e) {
      if (e instanceof UpstreamHttpError) throw reportErrorOf(e.status, e.retryAfter);
      throw new ReportError("unreachable");
    }
  };
}
