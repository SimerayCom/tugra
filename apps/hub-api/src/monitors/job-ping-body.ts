import type { IncomingMessage, ServerResponse } from "node:http";

/** How much of the end of a job's output is kept while it is read. */
export const KEEP_BYTES = 16 * 1024;
/** Beyond this the ping is answered without waiting for the rest of the output, which is read and dropped. */
const READ_BYTES = 8 * 1024 * 1024;

type Req = IncomingMessage & { originalUrl?: string; body?: unknown };
export interface JobOutput {
  text: string;
  /** Something before `text` was dropped. */
  cut: boolean;
}

/**
 * Reads the body of a ping (`curl --data-binary @log`) whatever its content type and size: the framework's parsers would answer 413 to a
 * long log, and the ping would be lost. Only the end is kept, so a large body costs no memory. Mounted before those parsers, which skip a
 * request without a body: the headers that announce one are taken off.
 */
export function jobPingBody(req: Req, _res: ServerResponse, next: () => void): void {
  const path = (req.originalUrl ?? req.url ?? "").split("?")[0];
  if (req.method !== "POST" || !path.startsWith("/webhooks/heartbeat/")) return next();
  let kept: Buffer[] = [];
  let size = 0;
  let total = 0;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    const all = Buffer.concat(kept);
    const out: JobOutput = { text: all.subarray(Math.max(0, all.length - KEEP_BYTES)).toString("utf8"), cut: total > KEEP_BYTES };
    req.body = out;
    delete req.headers["content-length"];
    delete req.headers["transfer-encoding"];
    next();
  };
  req.on("data", (c: Buffer) => {
    if (done) return;
    total += c.length;
    kept.push(c);
    size += c.length;
    if (size > 4 * KEEP_BYTES) {
      const tail = Buffer.concat(kept).subarray(-KEEP_BYTES);
      kept = [Buffer.from(tail)];
      size = tail.length;
    }
    if (total > READ_BYTES) finish();
  });
  req.on("end", finish);
  // the client went away in the middle of its output: whatever it wanted to say about the job is not known
  req.on("error", () => (done = true));
}
