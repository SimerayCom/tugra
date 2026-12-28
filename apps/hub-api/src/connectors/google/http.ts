import * as http from "node:http";
import * as https from "node:https";
import { customerTarget } from "../../common/public-ip";
import { ConnectorError } from "../../errors/connector";

const TIMEOUT_MS = 30_000;
/** An event with the frames of every thread is large, and ten of them come in one answer. */
const MAX_ANSWER = 16 * 1024 * 1024;

export interface Answer {
  status: number;
  /** Null when it is no JSON. */
  body: unknown;
  waitMs: number | null;
}

/** One request, without following a redirect: the headers hold the key to everything the account may read. */
export function ask(url: URL, method: "GET" | "POST", headers: Record<string, string>, form?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new ConnectorError("network", "the service could not be reached"));
    const req = (url.protocol === "https:" ? https : http).request(
      url,
      // a pooled socket would skip the address check of this request
      { method, agent: false, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json", ...headers, ...(form === undefined ? {} : { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(form)) }) }, ...customerTarget(url.hostname) },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= MAX_ANSWER) return void chunks.push(c);
          reject(new ConnectorError("format", "the answer of the service is larger than expected"));
          res.destroy();
        });
        res.on("error", fail);
        res.on("aborted", fail);
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: json(Buffer.concat(chunks)), waitMs: retryAfter(res.headers["retry-after"]) }));
      },
    );
    req.on("error", fail);
    req.end(form);
  });
}

function json(data: Buffer): unknown {
  try {
    return JSON.parse(data.toString("utf8"));
  } catch {
    return null;
  }
}

const MAX_WAIT_MS = 24 * 3_600_000;
/** `Retry-After` in seconds or as a date. */
export function retryAfter(v: string | undefined, now = Date.now()): number | null {
  if (!v) return null;
  const ms = /^\d{1,9}$/.test(v.trim()) ? Number(v) * 1_000 : Date.parse(v) - now;
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_WAIT_MS) : null;
}
