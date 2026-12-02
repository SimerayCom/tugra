import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OBK_HELPER_SCRIPT } from "./obk-helper-script";
import { OBK_LIFECYCLE_JSON } from "./obk-scripts";
import { parseObkStatus } from "./obk-parse";
import { FAKE_MC } from "./testing/fake-mc";

/**
 * Runs the REAL helper script (bash + gpg + jq + coreutils) against a filesystem-backed mc: incremental sync, changed and deleted
 * objects, odd keys, failed uploads, a wrong key, an emptied source, tampered data, restore. Skipped where a tool is missing.
 */
const NEED = ["bash", "gpg", "jq", "shuf", "md5sum", "base64", "comm", "awk", "mkfifo"];
const have = (c: string) => spawnSync("sh", ["-c", `command -v ${c}`]).status === 0;
const ready = NEED.every(have);
const d = ready ? describe : describe.skip;

const PASS = "correct horse battery staple";
jest.setTimeout(120_000);

let root: string;
let bin: string;
let fake: string;

function put(rel: string, content: string | Buffer): void {
  const f = path.join(fake, rel);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, content);
}

function run(extra: Record<string, string> = {}): { out: string; code: number; text: string } {
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    FAKE_ROOT: fake,
    // A short GNUPGHOME: the gpg-agent socket path must fit a unix socket path (104 bytes on macOS).
    GNUPGHOME: path.join(root, "g"),
    OBK_MC: "mc",
    OBK_W: path.join(root, "w"),
    OBK_PP: path.join(root, "pp"),
    OBK_PASS: PASS,
    OBK_LIMIT: "7",
    OBK_DST_BUCKET: "bk",
    OBK_PREFIX: "team/srv/",
    OBK_ILM_B64: Buffer.from(OBK_LIFECYCLE_JSON).toString("base64"),
    OBK_RETRY_S: "0",
    OBK_CKPT_EVERY: "2",
    OBK_CKPT_S: "0",
    OBK_SAMPLE: "10",
    ...extra,
  };
  const r = spawnSync("bash", ["-c", OBK_HELPER_SCRIPT], { env, encoding: "utf8" });
  const out = r.stdout ?? "";
  return { out, code: r.status ?? -1, text: out + (r.stderr ?? "") };
}
const status = (out: string) => parseObkStatus(`TUGRA_OBK_STATE exited 0\n${out}\nTUGRA_OBK_STATUS_END`);
const bucket = (out: string, name: string) => status(out).buckets.find((b) => b.bucket === name)!;
const dstFiles = (b: string) => {
  const base = path.join(fake, "dst/bk/team/srv", b);
  const all: string[] = [];
  const walk = (dir: string, rel = "") => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(dir, e.name), `${rel}${e.name}/`) : all.push(`${rel}${e.name}`));
  };
  walk(base);
  return all.sort();
};
const decrypt = (file: string, pass = PASS) => {
  const r = spawnSync("gpg", ["--batch", "--quiet", "--no-tty", "--pinentry-mode", "loopback", "--passphrase", pass, "--decrypt", file], { env: { ...process.env, GNUPGHOME: path.join(root, "g") }, encoding: "buffer" });
  return r.status === 0 ? r.stdout : null;
};

beforeEach(() => {
  if (!ready) return;
  root = mkdtempSync(existsSync("/tmp") ? "/tmp/obk-" : path.join(require("node:os").tmpdir(), "obk-"));
  bin = path.join(root, "bin");
  fake = path.join(root, "fake");
  mkdirSync(bin);
  mkdirSync(path.join(root, "g"), { mode: 0o700 });
  mkdirSync(path.join(fake, "dst"), { recursive: true });
  writeFileSync(path.join(bin, "mc"), FAKE_MC);
  chmodSync(path.join(bin, "mc"), 0o755);
  put("src/data/a.txt", "hello");
  put("src/data/dir sub/b c.txt", "x y z");
  put("src/media/big.bin", Buffer.alloc(100_000, 7));
  put("src/media/it's $HOME `x`.txt", "quote");
});
afterEach(() => {
  if (!ready) return;
  spawnSync("gpgconf", ["--kill", "gpg-agent"], { env: { ...process.env, GNUPGHOME: path.join(root, "g") } });
  rmSync(root, { recursive: true, force: true });
});

d("object backup helper script (real bash/gpg/jq against a fake mc)", () => {
  it("first run: encrypts every object (key.gpg), writes the manifest, sets up the bucket, verifies each bucket", () => {
    const r = run();
    expect(r.code).toBe(0);
    expect(status(r.out).lifecycle).toBe("ok");
    expect(status(r.out).done).toBe(true);
    const data = bucket(r.out, "data");
    expect(data).toMatchObject({ status: "ok", srcObjects: 2, srcBytes: 10, uploaded: 2, deleted: 0, failed: 0, kept: 0, dstObjects: 2, manifestObjects: 2, manifestState: "missing", issues: [] });
    expect(data.verified).toEqual({ sampled: 2, ok: 2, md5Checked: 2 });
    expect(bucket(r.out, "media")).toMatchObject({ status: "ok", srcObjects: 2, uploaded: 2 });
    // layout: <prefix><bucket>/<key>.gpg and the manifest next to them; the key with spaces and shell metacharacters survives byte for byte
    expect(dstFiles("data")).toEqual([".tugra-manifest.json.gpg", "a.txt.gpg", "dir sub/b c.txt.gpg"]);
    expect(dstFiles("media")).toContain("it's $HOME `x`.txt.gpg");
    // encrypted with the passphrase, not plain, and not decryptable with another
    const f = path.join(fake, "dst/bk/team/srv/data/a.txt.gpg");
    expect(readFileSync(f).includes("hello")).toBe(false);
    expect(decrypt(f)!.toString()).toBe("hello");
    expect(decrypt(f, "wrong")).toBeNull();
    // bucket setup: versioning enabled, lifecycle imported, versioning never lock
    expect(readdirSync(fake).some((n) => n.startsWith("versioning."))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(fake, "ilm.json"), "utf8")).Rules).toHaveLength(3);
    // the rate limit is applied to uploads AND source reads
    const limits = readFileSync(path.join(fake, "limits.log"), "utf8");
    expect(limits).toContain("--limit-upload 7Mi");
    expect(limits).toContain("--limit-download 7Mi");
    // the manifest is encrypted JSON listing counts
    const man = decrypt(path.join(fake, "dst/bk/team/srv/data/.tugra-manifest.json.gpg"))!.toString();
    expect(JSON.parse(man)).toMatchObject({ v: 1, bucket: "data", count: 2 });
  });

  it("never prints the passphrase or an object key", () => {
    const r = run();
    expect(r.text).not.toContain(PASS);
    expect(r.text).not.toContain("a.txt");
    expect(r.text).not.toContain("HOME");
    for (const l of r.out.split("\n").filter(Boolean)) expect(l).toMatch(/^TUGRA_OBK (SETUP|BUCKET|PROG|DONE)/);
  });

  it("is incremental: an unchanged source uploads nothing; a changed, new and deleted object are handled (and versioning keeps the old)", () => {
    run();
    const again = run();
    expect(bucket(again.out, "data")).toMatchObject({ status: "ok", uploaded: 0, kept: 2, manifestState: "ok" });
    put("src/data/a.txt", "changed!");
    put("src/data/new.txt", "new");
    rmSync(path.join(fake, "src/media/big.bin"));
    const third = run();
    expect(bucket(third.out, "data")).toMatchObject({ status: "ok", uploaded: 2, kept: 1, srcObjects: 3 });
    expect(bucket(third.out, "media")).toMatchObject({ status: "ok", uploaded: 0, deleted: 1, srcObjects: 1, dstObjects: 1 });
    expect(decrypt(path.join(fake, "dst/bk/team/srv/data/a.txt.gpg"))!.toString()).toBe("changed!");
    expect(dstFiles("media")).not.toContain("big.bin.gpg");
  });

  it("a failed upload makes the bucket PARTIAL, is classified, is left OUT of the manifest and is retried next run", () => {
    run();
    put("src/data/n2.txt", "n2");
    const bad = run({ FAKE_PIPE_FAIL: "n2.txt" });
    expect(bucket(bad.out, "data")).toMatchObject({ status: "partial", failed: 1, uploaded: 0, errorCode: "access-denied" });
    expect(bucket(bad.out, "data").issues).toContain("upload-failed");
    const fixed = run();
    expect(bucket(fixed.out, "data")).toMatchObject({ status: "ok", uploaded: 1, failed: 0, srcObjects: 3 });
  });

  it("a manifest that cannot be read (wrong key) FAILS the bucket and overwrites nothing", () => {
    run();
    const f = path.join(fake, "dst/bk/team/srv/data/a.txt.gpg");
    const before = readFileSync(f);
    const r = run({ OBK_PASS: "another key" });
    expect(bucket(r.out, "data")).toMatchObject({ status: "failed", manifestState: "corrupt" });
    expect(bucket(r.out, "data").issues).toContain("manifest-unreadable");
    expect(readFileSync(f).equals(before)).toBe(true);
  });

  it("never deletes from the backup when the source suddenly lists empty", () => {
    run();
    rmSync(path.join(fake, "src/data"), { recursive: true });
    mkdirSync(path.join(fake, "src/data"));
    const r = run();
    expect(bucket(r.out, "data")).toMatchObject({ status: "partial", deleted: 0, srcObjects: 0, manifestObjects: 2 });
    expect(bucket(r.out, "data").issues).toContain("source-empty");
    expect(dstFiles("data")).toEqual([".tugra-manifest.json.gpg", "a.txt.gpg", "dir sub/b c.txt.gpg"]);
  });

  it("verification catches tampered data (decrypt + size/md5 sample) and a missing object", () => {
    run();
    const f = path.join(fake, "dst/bk/team/srv/data/a.txt.gpg");
    writeFileSync(f, Buffer.concat([readFileSync(f).subarray(0, 20), Buffer.from("garbage-garbage")]));
    const t = run({ OBK_CKPT_EVERY: "1000" });
    expect(bucket(t.out, "data").issues).toContain("sample-mismatch");
    expect(bucket(t.out, "data").verified.ok).toBeLessThan(bucket(t.out, "data").verified.sampled);
    expect(bucket(t.out, "data").status).toBe("partial");
    // an object missing at the target while the manifest lists it
    rmSync(path.join(fake, "dst/bk/team/srv/media/big.bin.gpg"));
    const m = run();
    expect(bucket(m.out, "media").issues).toContain("target-missing");
  });

  it("a multipart etag is verified by size only (md5 checked count drops)", () => {
    const r = run({ FAKE_ETAG_MULTIPART: "1" });
    expect(bucket(r.out, "data")).toMatchObject({ status: "ok", verified: { sampled: 2, ok: 2, md5Checked: 0 } });
  });

  it("a source bucket that cannot be listed fails closed (no upload, no delete)", () => {
    const r = run({ OBK_BUCKETS: "data ghost" });
    expect(bucket(r.out, "ghost")).toMatchObject({ status: "failed" });
    expect(bucket(r.out, "ghost").issues).toContain("list-failed");
    expect(bucket(r.out, "data").status).toBe("ok");
  });

  it("an empty bucket list backs up every source bucket", () => {
    const r = run();
    expect(status(r.out).buckets.map((b) => b.bucket).sort()).toEqual(["data", "media"]);
  });

  it("refuses to start without a passphrase or with an unreachable destination", () => {
    const noPass = run({ OBK_PASS: "" });
    expect(noPass.code).toBe(3);
    expect(noPass.out).toContain("TUGRA_OBK ERR no-passphrase");
    rmSync(path.join(fake, "dst"), { recursive: true });
    const noDst = run();
    expect(noDst.code).toBe(4);
    expect(noDst.out).toContain("TUGRA_OBK ERR dst-unreachable");
  });

  it("restore: decrypts into a bucket of the same MinIO, skips existing objects, overwrites only with the explicit flag, honours a prefix", () => {
    run();
    const env = { OBK_MODE: "restore", OBK_RS_BUCKET: "data", OBK_RS_TARGET: "restored", OBK_RS_PFX_B64: "", OBK_RS_OVERWRITE: "0" };
    const r1 = run(env);
    expect(status(r1.out).restore).toMatchObject({ total: 2, restored: 2, skipped: 0, failed: 0 });
    expect(readFileSync(path.join(fake, "src/restored/a.txt"), "utf8")).toBe("hello");
    expect(readFileSync(path.join(fake, "src/restored/dir sub/b c.txt"), "utf8")).toBe("x y z");
    put("src/restored/a.txt", "LOCAL EDIT");
    const r2 = run(env);
    expect(status(r2.out).restore).toMatchObject({ restored: 0, skipped: 2 });
    expect(readFileSync(path.join(fake, "src/restored/a.txt"), "utf8")).toBe("LOCAL EDIT");
    const r3 = run({ ...env, OBK_RS_OVERWRITE: "1" });
    expect(status(r3.out).restore).toMatchObject({ restored: 2, skipped: 0 });
    expect(readFileSync(path.join(fake, "src/restored/a.txt"), "utf8")).toBe("hello");
    const r4 = run({ ...env, OBK_RS_TARGET: "only-dir", OBK_RS_PFX_B64: Buffer.from("dir sub/").toString("base64") });
    expect(status(r4.out).restore).toMatchObject({ total: 1, restored: 1 });
    expect(existsSync(path.join(fake, "src/only-dir/a.txt"))).toBe(false);
    expect(statSync(path.join(fake, "src/only-dir/dir sub/b c.txt")).size).toBe(5);
  });

  it("restore refuses when the manifest is missing or unreadable", () => {
    const none = run({ OBK_MODE: "restore", OBK_RS_BUCKET: "data", OBK_RS_TARGET: "restored" });
    expect(none.out).toContain("TUGRA_OBK ERR manifest-missing");
    run();
    const wrong = run({ OBK_MODE: "restore", OBK_RS_BUCKET: "data", OBK_RS_TARGET: "restored", OBK_PASS: "nope" });
    expect(wrong.out).toContain("TUGRA_OBK ERR manifest-corrupt");
    expect(existsSync(path.join(fake, "src/restored"))).toBe(false);
  });
});
