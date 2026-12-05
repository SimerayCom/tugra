import { PassThrough } from "node:stream";
import { gunzipSync } from "node:zlib";
import { Subject } from "rxjs";
import type { ServerResponse } from "node:http";
import type { LogStreamEvent } from "../agent-gateway/log-stream.service";
import { logFileName, sendLogDownload } from "./log-download";

/** A stand-in response: collects the body and headers, ends like a real one. */
function fakeRes() {
  const body = new PassThrough();
  const chunks: Buffer[] = [];
  body.on("data", (c: Buffer) => chunks.push(c));
  const headers: Record<string, string> = {};
  const res = Object.assign(body, {
    statusCode: 0,
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
  });
  const done = new Promise<void>((r) => body.on("finish", () => r()));
  return { res: res as unknown as ServerResponse, headers, done, body: () => Buffer.concat(chunks), raw: res };
}

describe("sendLogDownload", () => {
  it("a short log is a plain .log with its length", async () => {
    const f = fakeRes();
    const s = new Subject<LogStreamEvent>();
    sendLogDownload(f.res, s, "web-20261205-080000.log");
    s.next({ chunk: "a" });
    s.next({ chunk: "b" });
    s.next({ exitCode: 0 });
    s.complete();
    await f.done;
    expect(f.headers["content-type"]).toContain("text/plain");
    expect(f.headers["content-disposition"]).toBe('attachment; filename="web-20261205-080000.log"');
    expect(f.headers["content-length"]).toBe("4");
    expect(f.body().toString()).toBe("a\nb\n");
  });

  it("a long log turns into .log.gz on the fly and keeps every line", async () => {
    const f = fakeRes();
    const s = new Subject<LogStreamEvent>();
    sendLogDownload(f.res, s, "web.log", 100);
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}`);
    for (const l of lines) s.next({ chunk: l });
    s.complete();
    await f.done;
    expect(f.headers["content-type"]).toBe("application/gzip");
    expect(f.headers["content-disposition"]).toBe('attachment; filename="web.log.gz"');
    expect(gunzipSync(f.body()).toString()).toBe(lines.map((l) => `${l}\n`).join(""));
  });

  it("an error before any byte is a real HTTP error; one mid-file says the download was cut", async () => {
    const a = fakeRes();
    const s1 = new Subject<LogStreamEvent>();
    sendLogDownload(a.res, s1, "x.log");
    s1.error(Object.assign(new Error("agent offline"), { getStatus: () => 503 }));
    await a.done;
    expect(a.raw.statusCode).toBe(503);
    expect(a.body().toString()).toContain("agent offline");

    const b = fakeRes();
    const s2 = new Subject<LogStreamEvent>();
    sendLogDownload(b.res, s2, "x.log", 10);
    s2.next({ chunk: "0123456789abc" });
    s2.error(new Error("boom"));
    await b.done;
    expect(gunzipSync(b.body()).toString()).toContain("[download cut");
  });

  it("stops the agent's log process when the browser leaves", () => {
    const f = fakeRes();
    const s = new Subject<LogStreamEvent>();
    sendLogDownload(f.res, s, "x.log");
    expect(s.observed).toBe(true);
    f.raw.emit("close");
    expect(s.observed).toBe(false);
  });

  it("names the file after the container and the time, safely", () => {
    expect(logFileName("tugra_abc-web-1", new Date("2026-12-05T08:09:10Z"))).toBe("tugra_abc-web-1-20261205-080910.log");
    expect(logFileName('a"; rm -rf /', new Date("2026-12-05T08:09:10Z"))).toBe("a-rm--rf-20261205-080910.log");
    expect(logFileName("", new Date("2026-12-05T08:09:10Z"))).toBe("container-20261205-080910.log");
  });
});
