import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseProgress, progressProbeLines, watchTransfer } from "./xfer-progress";

describe("progressProbeLines (real bash on real dd output files)", () => {
  // the probe reads /tmp/tugra-xfer.<id>.*.progress: use a unique id per test so nothing else on the machine matches
  const ids: string[] = [];
  const file = (id: string, name: string, content: string) => {
    const f = `/tmp/tugra-xfer.${id}.${name}.progress`;
    writeFileSync(f, content);
    ids.push(f);
  };
  afterEach(() => {
    for (const f of ids.splice(0)) rmSync(f, { force: true });
  });
  const probe = (id: string) => parseProgress(spawnSync("bash", ["-s"], { input: progressProbeLines(id).join("\n"), encoding: "utf8" }).stdout);

  it("a running dd: the last number of its redrawn progress line", () => {
    file("t1", "a.dump.gz", "1048576 bytes (1.0 MB, 1.0 MiB) copied, 1 s, 1.0 MB/s\r2097152 bytes (2.1 MB, 2.0 MiB) copied, 2 s, 1.0 MB/s\r");
    expect(probe("t1")).toBe(2097152);
  });

  it("finished stages are summed with the one that runs: the second dd starts from zero again", () => {
    file(
      "t2",
      "a.dump.gz",
      "1000 bytes (1 kB) copied, 1 s\r2000 bytes (2 kB) copied, 2 s\r\n1+0 records in\n1+0 records out\n2000 bytes (2 kB) copied, 2 s, 1 kB/s\n300 bytes (300 B) copied, 1 s\r500 bytes (500 B) copied, 2 s\r",
    );
    expect(probe("t2")).toBe(2500);
  });

  it("a stage that ended counts the summary's total once: the progress lines before it lag, they are not added to it", () => {
    file("t4", "a.dump.gz", "1048576 bytes (1.0 MB, 1.0 MiB) copied, 1 s, 1.0 MB/s\r2097152 bytes (2.1 MB, 2.0 MiB) copied, 2 s, 1.0 MB/s\r\n40+1 records in\n40+1 records out\n2621440 bytes (2.6 MB, 2.5 MiB) copied, 2.4 s, 1.1 MB/s\n");
    expect(probe("t4")).toBe(2621440);
  });

  it("no file yet is zero, and an unrelated database's file never counts", () => {
    file("t3other", "x", "999 bytes (1 kB) copied\r");
    expect(probe("t3")).toBe(0);
  });

  it("parseProgress reads the marker and nothing else", () => {
    expect(parseProgress("noise\nTUGRA_XFER_BYTES 42\n")).toBe(42);
    expect(parseProgress("nothing")).toBeNull();
  });
});

describe("watchTransfer", () => {
  const dir = mkdtempSync(join(tmpdir(), "xw-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reports each growth once, in order, and nothing after stop()", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    try {
      await watchOnce();
    } finally {
      jest.useRealTimers();
    }
  });

  async function watchOnce(): Promise<void> {
    const seq = [100, 100, 250, 400];
    const asked: string[] = [];
    const got: number[] = [];
    const w = watchTransfer(
      { agentWs: { sendCommand: async (s, cmd) => { asked.push(s); expect(cmd).toContain("/tmp/tugra-xfer.db1."); return { exitCode: 0, output: `TUGRA_XFER_BYTES ${seq.shift() ?? 400}` }; } } },
      { serverId: "s1", nsId: "db1", everyMs: 5, onBytes: (n) => void got.push(n) },
    );
    await jest.advanceTimersByTimeAsync(80);
    await w.stop();
    const after = got.length;
    await jest.advanceTimersByTimeAsync(30);
    expect(got).toEqual([100, 250, 400]);
    expect(got.length).toBe(after);
    expect(new Set(asked)).toEqual(new Set(["s1"]));
  }

  it("a look that fails or an agent that is gone is skipped, never thrown", async () => {
    let n = 0;
    const got: number[] = [];
    const w = watchTransfer(
      { agentWs: { sendCommand: async () => { n++; if (n === 1) throw new Error("offline"); if (n === 2) return { exitCode: 1, output: "" }; return { exitCode: 0, output: "TUGRA_XFER_BYTES 7" }; } } },
      { serverId: "s1", nsId: "db1", everyMs: 3, onBytes: (b) => void got.push(b) },
    );
    for (const t0 = Date.now(); n < 5 && Date.now() - t0 < 4_000; ) await new Promise((r) => setTimeout(r, 5)); // the looks, not a time: a busy machine is slow
    await w.stop();
    expect(n).toBeGreaterThanOrEqual(5);
    expect(got).toEqual([7]);
  });

  it("stop() returns at once even with a long interval", async () => {
    const w = watchTransfer({ agentWs: { sendCommand: async () => ({ exitCode: 0, output: "" }) } }, { serverId: "s1", nsId: "db1", everyMs: 60_000, onBytes: () => undefined });
    const t0 = Date.now();
    await w.stop();
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
