import type { ServerResponse } from "node:http";
import { createGzip, type Gzip } from "node:zlib";
import type { Observable } from "rxjs";
import type { LogStreamEvent } from "../agent-gateway/log-stream.service";

/** `docker logs --tail` for "everything": the agent sends the tail as a number, and docker reads the whole log for any count above its line total. */
export const LOG_TAIL_ALL = 100_000_000;
/** A download that grows past this is sent gzip-compressed (`.log.gz`); a smaller one is a plain `.log`. */
export const LOG_GZIP_OVER_BYTES = 4 * 1024 * 1024;

/** `<name>-<UTC time>.log`, from a container / app name reduced to a safe file name. */
export function logFileName(name: string, now = new Date()): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 80) || "container";
  return `${safe}-${now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}.log`;
}

/**
 * Stream a whole container log to the browser as a file, as it arrives from the agent (never held whole in the hub). The first
 * {@link LOG_GZIP_OVER_BYTES} are held back to decide the format: a log that ends before that goes out as a plain `.log`; a longer one
 * goes out as `.log.gz`, compressed on the fly. An error before the first byte is a real HTTP error; one after it ends the file with a
 * line that says the download was cut, so a short file never passes for a whole one. The agent's log process stops when the browser
 * goes away.
 */
export function sendLogDownload(res: ServerResponse, stream: Observable<LogStreamEvent>, fileName: string, gzipOver = LOG_GZIP_OVER_BYTES): void {
  const held: Buffer[] = [];
  let heldBytes = 0;
  let gz: Gzip | null = null;
  let finished = false;
  const headers = (type: string, name: string) => {
    res.statusCode = 200;
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
  };
  const startGzip = () => {
    headers("application/gzip", `${fileName}.gz`);
    gz = createGzip();
    gz.pipe(res);
    for (const b of held) gz.write(b);
    held.length = 0;
  };
  const sub = stream.subscribe({
    next: (e) => {
      if (typeof e.chunk !== "string") return;
      const b = Buffer.from(`${e.chunk}\n`, "utf8");
      if (gz) {
        gz.write(b);
        return;
      }
      held.push(b);
      heldBytes += b.length;
      if (heldBytes > gzipOver) startGzip();
    },
    error: (err: unknown) => {
      finished = true;
      if (gz) {
        gz.end(Buffer.from("\n[download cut: the log stream ended with an error]\n", "utf8"));
        return;
      }
      const status = typeof (err as { getStatus?: () => number })?.getStatus === "function" ? (err as { getStatus: () => number }).getStatus() : 502;
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ statusCode: status, message: err instanceof Error ? err.message : "log stream failed" }));
    },
    complete: () => {
      finished = true;
      if (gz) {
        gz.end();
        return;
      }
      const body = Buffer.concat(held);
      headers("text/plain; charset=utf-8", fileName);
      res.setHeader("Content-Length", String(body.length));
      res.end(body);
    },
  });
  res.on("close", () => {
    if (!finished) sub.unsubscribe(); // the browser left: stop the agent's log process
  });
}
