import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "mig-stage-test-"));
  process.env.MIGRATION_STAGING_DIR = dir;
});
afterAll(async () => {
  delete process.env.MIGRATION_STAGING_DIR;
  await rm(dir, { recursive: true, force: true });
});

// Imported AFTER the env is set so stagingDir() picks it up at call time (it reads process.env per call).
import {
  ArtifactTooLargeError,
  assertDiskHeadroom,
  stagingFullMessage,
  cleanupArtifact,
  cleanupOpStaging,
  cleanupUsed,
  commitStaged,
  discardPart,
  finalizePart,
  looksGzip,
  readStagedMeta,
  stageToPart,
  stagedSize,
  writeStagedMeta,
} from "./migration-staging";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("staging disk headroom", () => {
  it("passes for a small upload and refuses an impossible one with what the hub has and what it needs", async () => {
    await expect(assertDiskHeadroom(1024)).resolves.toBeUndefined();
    const err = await assertDiskHeadroom(Number.MAX_SAFE_INTEGER / 4).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: "ENOSPC", needBytes: (Number.MAX_SAFE_INTEGER / 4) * 2 });
    expect(typeof (err as { freeBytes: unknown }).freeBytes).toBe("number");
    expect(stagingFullMessage(err)).toMatch(/^insufficient staging storage: the hub has [0-9.]+ GiB free and needs about [0-9.]+ GiB$/);
  });
  it("falls back to the plain sentence when the numbers are unknown", () => {
    expect(stagingFullMessage(new Error("x"))).toBe("insufficient staging storage");
    expect(stagingFullMessage(null)).toBe("insufficient staging storage");
  });
});

describe("migration-staging", () => {
  it("streams to a unique .part and computes the hub's OWN byte count + sha256, then finalizes", async () => {
    const body = Buffer.from("PGDMP\x00\x01\x02 fixture dump bytes");
    const res = await stageToPart("op-x", "task-1", Readable.from(body), 1024);
    expect(res.bytes).toBe(body.length);
    expect(res.sha256).toBe(sha(body));
    expect(res.head.slice(0, 5)).toEqual([...body.subarray(0, 5)]);
    expect(res.partPath).toMatch(/\.part$/);
    expect(await stagedSize("op-x", "task-1")).toBeNull(); // not promoted yet
    await finalizePart(res.partPath, "op-x", "task-1");
    expect(await stagedSize("op-x", "task-1")).toBe(body.length);
  });

  it("concurrent uploads use distinct .part files (no shared inode)", async () => {
    const a = await stageToPart("op-c", "task-c", Readable.from(Buffer.from("aaaa")), 1024);
    const b = await stageToPart("op-c", "task-c", Readable.from(Buffer.from("bbbbbb")), 1024);
    expect(a.partPath).not.toBe(b.partPath);
    expect(a.bytes).toBe(4);
    expect(b.bytes).toBe(6);
    await discardPart(a.partPath);
    await discardPart(b.partPath);
  });

  it("aborts with ArtifactTooLargeError over the cap, leaving no .part and no .bin", async () => {
    await expect(stageToPart("op-x", "task-cap", Readable.from(Buffer.alloc(2048, 7)), 1024)).rejects.toThrow(ArtifactTooLargeError);
    expect(await stagedSize("op-x", "task-cap")).toBeNull();
  });

  it("looksGzip detects the 1f 8b magic", () => {
    expect(looksGzip([0x1f, 0x8b, 0x08])).toBe(true);
    expect(looksGzip([0x50, 0x47])).toBe(false);
    expect(looksGzip([])).toBe(false);
  });

  it("round-trips staged meta and cleans up (per-artifact and per-op)", async () => {
    const r = await stageToPart("op-y", "task-2", Readable.from(Buffer.from("x")), 1024);
    await finalizePart(r.partPath, "op-y", "task-2");
    await writeStagedMeta("op-y", "task-2", { sha256: sha(Buffer.from("x")), bytes: 1, gzip: false, engine: "POSTGRES", pgFormat: "custom", stagedAt: "t" });
    expect((await readStagedMeta("op-y", "task-2"))?.engine).toBe("POSTGRES");
    await cleanupArtifact("op-y", "task-2");
    expect(await stagedSize("op-y", "task-2")).toBeNull();
    expect(await readStagedMeta("op-y", "task-2")).toBeNull();

    const r2 = await stageToPart("op-z", "task-3", Readable.from(Buffer.from("y")), 1024);
    await finalizePart(r2.partPath, "op-z", "task-3");
    await cleanupOpStaging("op-z");
    expect(await stagedSize("op-z", "task-3")).toBeNull();
  });

  it("the clean-up of a finished restore deletes only the upload it used, never a newer one or one in use again", async () => {
    const put = async (text: string, stagedAt: string) => {
      const r = await stageToPart("op-u", "task-u", Readable.from(Buffer.from(text)), 1024);
      const meta = { sha256: r.sha256, bytes: r.bytes, gzip: false, engine: "POSTGRES", stagedAt };
      await commitStaged(r.partPath, "op-u", "task-u", meta);
      return meta;
    };
    const idle = async () => false;
    const old = await put("same", "2026-12-24T10:00:00.000Z");
    const again = await put("same", "2026-12-24T10:00:01.000Z"); // the same bytes, uploaded again
    await cleanupUsed("op-u", "task-u", old, idle);
    expect(await stagedSize("op-u", "task-u")).toBe(4);
    expect(await readStagedMeta("op-u", "task-u")).toEqual(again);
    await cleanupUsed("op-u", "task-u", again, async () => true); // a second restore reads it
    expect(await stagedSize("op-u", "task-u")).toBe(4);
    await cleanupUsed("op-u", "task-u", again, idle);
    expect(await stagedSize("op-u", "task-u")).toBeNull();
    expect(await readStagedMeta("op-u", "task-u")).toBeNull();
  });

  it("an upload that meets the clean-up stays whole, whichever comes first", async () => {
    const used = { sha256: "0", bytes: 3, gzip: false, engine: "POSTGRES", stagedAt: "2026-12-24T10:00:00.000Z" };
    for (let i = 0; i < 20; i++) {
      const first = await stageToPart("op-m", "task-m", Readable.from(Buffer.from("old")), 1024);
      await commitStaged(first.partPath, "op-m", "task-m", used); // what the clean-up is for is there each time
      const r = await stageToPart("op-m", "task-m", Readable.from(Buffer.from("new")), 1024);
      const meta = { sha256: r.sha256, bytes: r.bytes, gzip: false, engine: "POSTGRES", stagedAt: `2026-12-24T11:00:00.${String(i).padStart(3, "0")}Z` };
      const both = [() => commitStaged(r.partPath, "op-m", "task-m", meta), () => cleanupUsed("op-m", "task-m", used, async () => false)];
      await Promise.all((i % 2 ? both : both.reverse()).map((f) => f()));
      expect(await readStagedMeta("op-m", "task-m")).toEqual(meta);
      expect(await stagedSize("op-m", "task-m")).toBe(3);
    }
  });
});
