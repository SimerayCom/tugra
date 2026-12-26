import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { S3Config } from "../backups/destination";
import { authorization, regionOf, s3Object } from "./s3-object";

const sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("authorization", () => {
  it("signs as the published example of a GET with a range does", () => {
    const headers = { host: "examplebucket.s3.amazonaws.com", range: "bytes=0-9", "x-amz-content-sha256": sha, "x-amz-date": "20130524T000000Z" };
    const auth = authorization({ method: "GET", path: "/test.txt", headers, payloadHash: sha, accessKey: "AKIAIOSFODNN7EXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", at: "20130524T000000Z" });
    expect(auth).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
  });
});

describe("regionOf", () => {
  it.each([["eu-west-1", "s3.amazonaws.com", "eu-west-1"], ["", "https://s3.eu-central-1.amazonaws.com", "eu-central-1"], ["", "s3.us-west-004.backblazeb2.com", "us-west-004"], ["", "minio.example.com:9000", "us-east-1"]])("%s %s", (region, endpoint, want) => {
    expect(regionOf({ region, endpoint })).toBe(want);
  });
});

describe("s3Object", () => {
  const seen: { method?: string; url?: string; auth?: string; body: string }[] = [];
  let answer: { status: number; body: string } = { status: 200, body: "" };
  let server: http.Server;
  let s3: S3Config;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
        res.writeHead(answer.status, answer.status === 302 ? { location: "http://127.0.0.1:1/" } : {});
        res.end(answer.body);
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    s3 = { bucket: "my-bucket", region: "", endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, accessKey: "AK", secretKey: "very-secret", prefix: "" };
  });
  afterAll(() => new Promise((ok) => server.close(ok)));
  beforeEach(() => {
    seen.length = 0;
    answer = { status: 200, body: "" };
  });

  it("puts, reads and deletes under the bucket, signed", async () => {
    await s3Object.put(s3, "a/b c+d.gz", Buffer.from("data"));
    answer.body = "stored";
    expect((await s3Object.get(s3, "a/b", 100)).toString()).toBe("stored");
    await s3Object.remove(s3, "a/b");
    expect(seen.map((r) => `${r.method} ${r.url} ${r.body}`)).toEqual(["PUT /my-bucket/a/b%20c%2Bd.gz data", "GET /my-bucket/a/b ", "DELETE /my-bucket/a/b "]);
    expect(seen.every((r) => /^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/us-east-1\/s3\/aws4_request,/.test(r.auth ?? ""))).toBe(true);
  });

  it("reports the store's error code and nothing else of its answer", async () => {
    answer = { status: 403, body: "<Error><Code>SignatureDoesNotMatch</Code><AWSAccessKeyId>AK</AWSAccessKeyId></Error>" };
    await expect(s3Object.put(s3, "a", Buffer.from("x"))).rejects.toThrow(/^the object store answered 403 \(SignatureDoesNotMatch\)$/);
  });

  it("does not follow a redirect, and stops at the size it was given", async () => {
    answer = { status: 302, body: "" };
    await expect(s3Object.get(s3, "a", 100)).rejects.toThrow("answered 302");
    answer = { status: 200, body: "x".repeat(500) };
    await expect(s3Object.get(s3, "a", 100)).rejects.toThrow();
  });

  it("counts an object that is gone as deleted, but not a bucket that is", async () => {
    answer = { status: 404, body: "<Code>NoSuchKey</Code>" };
    await expect(s3Object.remove(s3, "a")).resolves.toBeUndefined();
    answer = { status: 404, body: "<Code>NoSuchBucket</Code>" };
    await expect(s3Object.remove(s3, "a")).rejects.toThrow("NoSuchBucket");
  });
});
