import { createHash, createHmac } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";
import type { S3Config } from "../backups/destination";
import { endpointUrl } from "../backups/destination";
import { customerTarget } from "../common/public-ip";

/**
 * Puts, reads and deletes single objects of an S3-compatible store from the hub (Signature Version 4, path-style addresses). Backups run
 * on the servers with `mc`; what the hub itself keeps in a store goes through here.
 */
const TIMEOUT_MS = 20_000;
const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();
const encodePart = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export class S3Error extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`the object store answered ${status}${code ? ` (${code})` : ""}`);
  }
}

/** The region to sign for: what the destination says, else the one in a well-known provider's host name, else the usual default. */
export function regionOf(s3: Pick<S3Config, "region" | "endpoint">): string {
  if (s3.region.trim()) return s3.region.trim();
  const host = new URL(endpointUrl(s3 as S3Config)).hostname;
  return /^s3[.-]([a-z0-9-]+)\.(?:amazonaws\.com|backblazeb2\.com|wasabisys\.com)$/.exec(host)?.[1] ?? "us-east-1";
}

export interface SignInput {
  method: string;
  /** Already percent-encoded. */
  path: string;
  headers: Record<string, string>;
  payloadHash: string;
  accessKey: string;
  secretKey: string;
  region: string;
  /** `YYYYMMDDTHHMMSSZ` */
  at: string;
}

/** Pure: the Authorization header of a request without a query. `headers` are lower-case and hold every header that is signed. */
export function authorization(r: SignInput): string {
  const day = r.at.slice(0, 8);
  const names = Object.keys(r.headers).sort();
  const signed = names.join(";");
  const canonical = [r.method, r.path, "", ...names.map((n) => `${n}:${r.headers[n]!.trim()}`), "", signed, r.payloadHash].join("\n");
  const scope = `${day}/${r.region}/s3/aws4_request`;
  const key = [r.region, "s3", "aws4_request"].reduce<Buffer>((k, part) => hmac(k, part), hmac(`AWS4${r.secretKey}`, day));
  const signature = hmac(key, ["AWS4-HMAC-SHA256", r.at, scope, sha256(canonical)].join("\n")).toString("hex");
  return `AWS4-HMAC-SHA256 Credential=${r.accessKey}/${scope},SignedHeaders=${signed},Signature=${signature}`;
}

function request(s3: S3Config, method: "PUT" | "GET" | "DELETE", key: string, body: Buffer | null, maxBytes: number): Promise<Buffer> {
  const url = new URL(endpointUrl(s3));
  const region = regionOf(s3);
  // the global host only answers for buckets of us-east-1
  if (url.hostname === "s3.amazonaws.com" && region !== "us-east-1") url.hostname = `s3.${region}.amazonaws.com`;
  const base = url.pathname.replace(/\/+$/, "");
  const path = `${base}/${[s3.bucket, ...key.split("/")].map(encodePart).join("/")}`;
  const at = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const payloadHash = sha256(body ?? "");
  const headers: Record<string, string> = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": at };
  const auth = authorization({ method, path, headers, payloadHash, accessKey: s3.accessKey, secretKey: s3.secretKey, region, at });
  const secure = url.protocol === "https:";
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || undefined,
        method,
        path,
        headers: { ...headers, authorization: auth, "content-length": String(body?.length ?? 0) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // a pooled socket would skip the address check of this request
        agent: false,
        ...customerTarget(url.hostname),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) return void res.destroy(new Error("the object is larger than expected"));
          chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          const data = Buffer.concat(chunks);
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) return resolve(data);
          // only the code of the error: the rest of the answer repeats the request, its key id included
          reject(new S3Error(status, /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(data.toString("utf8"))?.[1] ?? ""));
        });
      },
    );
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

const ANSWER_MAX = 64 * 1024;
export const s3Object = {
  async put(s3: S3Config, key: string, body: Buffer): Promise<void> {
    await request(s3, "PUT", key, body, ANSWER_MAX);
  },
  get(s3: S3Config, key: string, maxBytes: number): Promise<Buffer> {
    return request(s3, "GET", key, null, maxBytes);
  },
  /** An object that is already gone counts as deleted. */
  async remove(s3: S3Config, key: string): Promise<void> {
    await request(s3, "DELETE", key, null, ANSWER_MAX).catch((e) => {
      if (!(e instanceof S3Error && e.status === 404 && e.code !== "NoSuchBucket")) throw e;
    });
  },
};
