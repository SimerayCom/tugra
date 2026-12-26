import type { IncomingMessage, ServerResponse } from "node:http";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { HttpException, PayloadTooLargeException, UnsupportedMediaTypeException } from "@nestjs/common";
import { OTLP_PATH } from "./observe-env";

/** What one request may weigh on the wire and unpacked. SDK batches are far smaller. */
export const MAX_WIRE = 4 * 1024 * 1024;
export const MAX_BODY = 8 * 1024 * 1024;
/** Bodies being received at once: all apps together, and one app, so that a slow or hostile one leaves room for the others. */
const MAX_IN_FLIGHT = 48 * 1024 * 1024;
export const APP_IN_FLIGHT = 8 * 1024 * 1024;
const READ_MS = 15_000;
const unzip = promisify(gunzip);

type Req = IncomingMessage & { originalUrl?: string };

/**
 * Leaves the body of an OTLP request unread, so that the route can check the token first and then read it with its own limits: the
 * framework's parsers, which skip a request that announces no body, would take 100 kB of JSON and nothing else. Mounted before them.
 */
export function otlpBody(req: Req, _res: ServerResponse, next: () => void): void {
  const path = (req.originalUrl ?? req.url ?? "").split("?")[0]!;
  if (req.method === "POST" && path.startsWith(`${OTLP_PATH}/`)) {
    delete req.headers["content-length"];
    delete req.headers["transfer-encoding"];
  }
  next();
}

const busy = (): HttpException => new HttpException("the hub is receiving too much at once; send it again", 503);
let inFlight = 0;
const byApp = new Map<string, number>();

function hold(app: string, bytes: number): void {
  inFlight += bytes;
  const now = (byApp.get(app) ?? 0) + bytes;
  if (now > 0) byApp.set(app, now);
  else byApp.delete(app);
}

/**
 * The unpacked body, or the HTTP error an exporter understands (503 = send again later). `spent`: told what was unpacked for nothing, so
 * that small files which unpack to too much count against the app's share like data that is kept.
 */
export async function readOtlpBody(req: IncomingMessage, encoding: string | undefined, app: string, spent: (bytes: number) => void): Promise<Buffer> {
  const coding = (encoding ?? "").trim().toLowerCase();
  if (coding && coding !== "gzip" && coding !== "identity") throw new UnsupportedMediaTypeException("only gzip or no compression is accepted");
  const wire = await receive(req, app);
  if (coding !== "gzip") return wire;
  try {
    return await unzip(wire, { maxOutputLength: MAX_BODY });
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      spent(MAX_BODY);
      throw new PayloadTooLargeException("request body too large");
    }
    throw new HttpException("the body is not valid gzip", 400);
  }
}

function receive(req: IncomingMessage, app: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const end = (e: Error | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      hold(app, -size);
      if (!e) return resolve(Buffer.concat(chunks));
      chunks.length = 0;
      req.resume(); // the rest is read and dropped, so that the answer reaches the sender
      reject(e);
    };
    const timer = setTimeout(() => end(new HttpException("the body did not arrive in time", 408)), READ_MS);
    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;
      hold(app, c.length);
      if (size > MAX_WIRE) return end(new PayloadTooLargeException("request body too large"));
      if (inFlight > MAX_IN_FLIGHT || byApp.get(app)! > APP_IN_FLIGHT) return end(busy());
      chunks.push(c);
    });
    req.on("end", () => end(null));
    req.on("error", () => end(new HttpException("could not read the request body", 400)));
    req.on("close", () => end(new HttpException("could not read the request body", 400)));
  });
}
