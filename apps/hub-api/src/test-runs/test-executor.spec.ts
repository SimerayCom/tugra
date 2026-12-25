import { AgentTestExecutor, parseMark, type StartSpec } from "./test-executor";

const spec: StartSpec = { run: "r1", attempt: 2, image: "ghcr.io/a/b@sha256:x", commit: "c", command: ["npm", "test"], cpuMilli: 1500, memMb: 512, scratchMb: 64, pids: 100, timeoutSec: 60 };

function mk(answer: { exitCode: number; output: string } = { exitCode: 0, output: "" }, over: Record<string, unknown> = {}) {
  const ws = { isOnline: jest.fn(() => true), supportsOp: jest.fn((_id: string, _op: string) => true), isCapabilityGranted: jest.fn(async () => true), sendOp: jest.fn(async () => answer), ...over };
  const sample = { memUsed: 1n << 30n, memTotal: 4n << 30n, diskUsed: 10n, diskTotal: 100n };
  const prisma = { metric: { findFirst: jest.fn(async (): Promise<typeof sample | null> => sample) } };
  return { ws, prisma, sample, ex: new AgentTestExecutor(ws as never, prisma as never) };
}
const said = (output: string, exitCode = 0) => mk({ exitCode, output }).ex;

describe("AgentTestExecutor", () => {
  it("reads only its own line of an answer", () => {
    expect(parseMark("noise\nTUGRA_TEST state=exited exit=0 oom=\nTUGRA_TEST state=missing")).toEqual({ state: "exited", exit: "0", oom: "" });
    expect(parseMark("state=exited")).toBeNull();
  });

  it("starts through the closed operation, under the tests capability", async () => {
    const { ex, ws } = mk({ exitCode: 0, output: "TUGRA_TEST started=1 revision=match" });
    await expect(ex.start("s1", spec)).resolves.toEqual({ ok: true, revisionMatch: true });
    expect(ws.sendOp).toHaveBeenCalledWith("s1", "test.start", expect.objectContaining({ run: "r1", attempt: "2", command: '["npm","test"]', memMb: "512" }), "tests", expect.any(Number));
    await expect(said("TUGRA_TEST started=again revision=none").start("s1", spec)).resolves.toEqual({ ok: true, revisionMatch: null });
  });

  it("a refusal is an answer; anything else is not one", async () => {
    await expect(said("TUGRA_TEST refused=image-missing", 1).start("s1", spec)).resolves.toMatchObject({ ok: false, reason: "image_missing" });
    await expect(said("TUGRA_TEST refused=start-failed\nboom", 1).start("s1", spec)).resolves.toEqual({ ok: false, reason: "start_failed", detail: "boom" });
    await expect(said("TUGRA_OP_REFUSED bad argument", 126).start("s1", spec)).resolves.toMatchObject({ ok: false, reason: "start_failed" });
    for (const [out, code] of [["", 0], ["Killed", 137], ["TUGRA_TEST refused=new-word", 1]] as const) await expect(said(out, code).start("s1", spec)).rejects.toThrow(/could not be read/);
  });

  it("status: running, ended, missing; never a guess", async () => {
    const at = { run: "r1", attempt: 1 };
    await expect(said("TUGRA_TEST state=running exit=0 oom=false cpuUsec=1500000 memPeak=1048576").status("s1", at)).resolves.toEqual({ state: "running", cpuMs: 1500, memPeakBytes: 1048576 });
    await expect(said("TUGRA_TEST state=running exit=0 oom=false cpuUsec= memPeak=").status("s1", at)).resolves.toEqual({ state: "running", cpuMs: null, memPeakBytes: null });
    await expect(said("TUGRA_TEST state=exited exit=3 oom=false started=2026-01-01T00:00:00.5Z finished=2026-01-01T00:00:02.5Z deadline=1767225660").status("s1", at)).resolves.toEqual({ state: "ended", exitCode: 3, oom: false, pastDeadline: false });
    // it began 3 seconds after its deadline was set, so it ran for less than its limit
    await expect(said("TUGRA_TEST state=exited exit=137 oom=false started=2026-01-01T00:00:03Z finished=2026-01-01T00:01:00.9Z deadline=1767225660").status("s1", at)).resolves.toEqual({ state: "ended", exitCode: 137, oom: false, pastDeadline: true });
    await expect(said("TUGRA_TEST state=exited exit=").status("s1", at)).resolves.toMatchObject({ state: "ended", exitCode: null });
    await expect(said("TUGRA_TEST state=missing").status("s1", at)).resolves.toEqual({ state: "missing" });
    for (const [out, code] of [["TUGRA_TEST refused=no-docker", 1], ["", 0], ["TUGRA_TEST state=weird", 0]] as const) await expect(said(out, code).status("s1", at)).rejects.toThrow();
  });

  it("cleanup needs all three counts", async () => {
    const at = { run: "r1", attempt: 1 };
    await expect(said("TUGRA_TEST containers=0 volumes=1 networks=0").cleanup("s1", at)).resolves.toEqual({ containers: 0, volumes: 1, networks: 0 });
    for (const out of ["TUGRA_TEST containers=0 volumes=0", "TUGRA_TEST containers= volumes=0 networks=0", ""]) await expect(said(out).cleanup("s1", at)).rejects.toThrow();
  });

  it("an older agent, a server without the capability, one that is away or full takes no run and is sent nothing", async () => {
    const why = async (over: Record<string, unknown>) => {
      const m = mk(undefined, over);
      const r = await m.ex.unavailable("s1", 512);
      expect(m.ws.sendOp).not.toHaveBeenCalled();
      return r;
    };
    expect(await why({})).toBeNull();
    expect(await why({ isOnline: () => false })).toBe("offline");
    expect(await why({ supportsOp: (_: string, op: string) => op !== "test.cleanup" })).toBe("agent_outdated");
    expect(await why({ isCapabilityGranted: async () => false })).toBe("not_granted");
    const m = mk();
    expect(await m.ex.unavailable("s1", 4096)).toBe("server_busy"); // 3 GiB are free
    m.prisma.metric.findFirst.mockResolvedValueOnce({ ...m.sample, diskUsed: 95n });
    expect(await m.ex.unavailable("s1", 512)).toBe("server_busy");
    m.prisma.metric.findFirst.mockResolvedValueOnce(null); // it has not reported lately
    expect(await m.ex.unavailable("s1", 512)).toBe("server_busy");
  });
});
