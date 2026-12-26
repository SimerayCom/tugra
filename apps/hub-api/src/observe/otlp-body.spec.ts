import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_IN_FLIGHT, MAX_BODY, MAX_WIRE, otlpBody, readOtlpBody as readBody } from "./otlp-body";

const readOtlpBody = (req: IncomingMessage, encoding: string | undefined, app = "a", spent: (n: number) => void = () => undefined) => readBody(req, encoding, app, spent);

const send = (body: Buffer): IncomingMessage => {
  const s = new PassThrough();
  s.end(body);
  return s as unknown as IncomingMessage;
};

describe("otlpBody", () => {
  const through = (method: string, originalUrl: string) => {
    const req = { method, originalUrl, headers: { "content-length": "9", "transfer-encoding": "chunked", "content-type": "application/json" } };
    const next = jest.fn();
    otlpBody(req as unknown as IncomingMessage, {} as ServerResponse, next);
    expect(next).toHaveBeenCalledTimes(1);
    return req.headers;
  };
  it("leaves only the telemetry routes unread", () => {
    expect(through("POST", "/webhooks/otlp/v1/traces?x=1")).toEqual({ "content-type": "application/json" });
    expect(through("POST", "/webhooks/github")).toHaveProperty("content-length", "9");
    expect(through("POST", "/webhooks/otlpx")).toHaveProperty("content-length", "9");
    expect(through("GET", "/webhooks/otlp/v1/traces")).toHaveProperty("content-length", "9");
  });
});

describe("readOtlpBody", () => {
  it("reads plain and gzipped bodies", async () => {
    expect((await readOtlpBody(send(Buffer.from("abc")), undefined)).toString()).toBe("abc");
    expect((await readOtlpBody(send(gzipSync("abc")), "gzip")).toString()).toBe("abc");
  });

  it("refuses too much, on the wire and unpacked", async () => {
    await expect(readOtlpBody(send(Buffer.alloc(MAX_WIRE + 1)), undefined)).rejects.toMatchObject({ status: 413 });
    await expect(readOtlpBody(send(gzipSync(Buffer.alloc(MAX_BODY + 1))), "gzip")).rejects.toMatchObject({ status: 413 });
  });

  it("refuses another compression and broken gzip", async () => {
    await expect(readOtlpBody(send(Buffer.from("x")), "br")).rejects.toMatchObject({ status: 415 });
    await expect(readOtlpBody(send(Buffer.from("not gzip")), "gzip")).rejects.toMatchObject({ status: 400 });
  });

  it("does not wait for a sender that went away, and frees its share", async () => {
    for (let i = 0; i < 20; i++) {
      const s = new PassThrough();
      s.write(Buffer.alloc(3 * 1024 * 1024));
      const read = readOtlpBody(s as unknown as IncomingMessage, undefined);
      setImmediate(() => s.destroy());
      await expect(read).rejects.toMatchObject({ status: 400 });
    }
    expect((await readOtlpBody(send(Buffer.from("ok")), undefined)).toString()).toBe("ok");
  });

  it("counts a small file that unpacks to too much", async () => {
    const spent = jest.fn();
    await expect(readOtlpBody(send(gzipSync(Buffer.alloc(MAX_BODY + 1))), "gzip", "a", spent)).rejects.toMatchObject({ status: 413 });
    expect(spent).toHaveBeenCalledWith(MAX_BODY);
  });

  it("one app that sends slowly does not hold up another", async () => {
    const slow = Array.from({ length: 3 }, () => new PassThrough());
    const reads = slow.map((s) => readOtlpBody(s as unknown as IncomingMessage, undefined, "slow"));
    const ends = Promise.allSettled(reads);
    for (const s of slow) s.write(Buffer.alloc(APP_IN_FLIGHT / 2 - 1024));
    await expect(Promise.race(reads)).rejects.toMatchObject({ status: 503 });
    expect((await readOtlpBody(send(Buffer.from("ok")), undefined, "other")).toString()).toBe("ok");
    for (const s of slow) s.end();
    await ends;
    expect((await readOtlpBody(send(Buffer.from("ok")), undefined, "slow")).toString()).toBe("ok");
  });
});
