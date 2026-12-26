import { createWriteStream } from "node:fs";
import { mkdtemp, open, rm, statfs } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardedLookup } from "../importer/sources/ssrf-guard";
import type { ZipSource } from "./osv";

/** Why a download did not give a file: a closed code, shown to the owner. */
export type FeedError = "unreachable" | "bad-status" | "too-large" | "no-space" | "damaged" | "timeout" | "failed";

export class FeedDownloadError extends Error {
  constructor(readonly code: FeedError) {
    super(`advisory download: ${code}`);
  }
}

/** npm's file is about 226 MB, Debian's 95 MB (December 2026). */
const MAX_BYTES = 512 * 1024 * 1024;
const DEADLINE_MS = 15 * 60_000;
const IDLE_MS = 60_000;

/**
 * Download one public file to a private temporary folder and hand it to `use` as a zip; the folder is removed afterwards, whatever
 * happens. Returns null when the server says the file is still the one named by `etag`. Fixed https addresses, no redirects.
 */
export async function withFeedFile<T>(url: string, etag: string | null, use: (zip: ZipSource) => Promise<T>): Promise<{ etag: string | null; result: T } | null> {
  const dir = await mkdtemp(join(tmpdir(), "tugra-osv-"));
  try {
    const file = join(dir, "all.zip");
    const got = await fetchTo(url, etag, file);
    if (!got) return null;
    const fh = await open(file, "r");
    try {
      const { size } = await fh.stat();
      const read = async (offset: number, length: number): Promise<Buffer> => {
        const b = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
        let at = 0;
        while (at < b.length) {
          const { bytesRead } = await fh.read(b, at, b.length - at, offset + at);
          if (bytesRead === 0) break;
          at += bytesRead;
        }
        return b.subarray(0, at);
      };
      return { etag: got.etag, result: await use({ size, read }) };
    } finally {
      await fh.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function fetchTo(url: string, etag: string | null, file: string): Promise<{ etag: string | null } | null> {
  const free = await statfs(tmpdir()).then((s) => s.bavail * s.bsize, () => null);
  return new Promise((resolve, reject) => {
    let settled = false;
    let sink: { destroy(): unknown } | null = null;
    const end = (err: FeedDownloadError | null, value: { etag: string | null } | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (err) {
        req.destroy();
        sink?.destroy();
        reject(err);
      } else resolve(value);
    };
    const req = request(
      new URL(url),
      { method: "GET", lookup: guardedLookup, agent: false, headers: { "User-Agent": "tugra-hub", ...(etag ? { "If-None-Match": etag } : {}) } },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status === 304) {
          res.resume();
          return end(null, null);
        }
        if (status !== 200) {
          res.resume();
          return end(new FeedDownloadError("bad-status"));
        }
        const length = Number(res.headers["content-length"] ?? 0);
        if (length > MAX_BYTES) return end(new FeedDownloadError("too-large"));
        // leave the disk the hub's own database and backups live on alone
        if (free !== null && length * 2 > free) return end(new FeedDownloadError("no-space"));
        let seen = 0;
        const out = createWriteStream(file, { mode: 0o600 });
        sink = out;
        res.on("data", (c: Buffer) => {
          seen += c.length;
          if (seen > MAX_BYTES) end(new FeedDownloadError("too-large"));
        });
        res.on("aborted", () => end(new FeedDownloadError("unreachable")));
        res.on("error", () => end(new FeedDownloadError("unreachable")));
        out.on("error", (e: NodeJS.ErrnoException) => end(new FeedDownloadError(e.code === "ENOSPC" ? "no-space" : "failed")));
        out.on("finish", () => {
          if (length > 0 && seen !== length) return end(new FeedDownloadError("damaged"));
          const tag = res.headers.etag;
          end(null, { etag: typeof tag === "string" && tag.length <= 200 ? tag : null });
        });
        res.pipe(out);
      },
    );
    const deadline = setTimeout(() => end(new FeedDownloadError("timeout")), DEADLINE_MS);
    req.setTimeout(IDLE_MS, () => end(new FeedDownloadError("timeout")));
    req.on("error", () => end(new FeedDownloadError("unreachable")));
    req.end();
  });
}
