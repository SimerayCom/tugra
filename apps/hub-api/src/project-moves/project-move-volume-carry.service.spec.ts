import { ProjectMoveVolumeCarryService, VolumeCarryError } from "./project-move-volume-carry.service";

const MOVE = "cmproj0000000000000000001";
const SHA = "a".repeat(64);
const I = { moveId: MOVE, idx: 3, srcServerId: "s1", dstServerId: "s2", srcVolume: "tugra_dbv_d1_ext", dstVolume: "tugra_dbv_d1copy_ext" };

type Reply = { exitCode: number; output: string };
function make(o: { parts?: number; entries?: number; apply?: Reply; pack?: Reply; offlineOn?: "pack" | "stat" | "apply"; transfer?: Array<{ ok: true; bytes: number } | { ok: false; busy?: boolean; sendExit: number | null; recvExit: number | null; detail: string }> } = {}) {
  const sent: Array<{ server: string; script: string; cap: string }> = [];
  const parts = o.parts ?? 2;
  const entries = o.entries ?? 7;
  const agentWs = {
    sendCommand: jest.fn(async (server: string, script: string, cap: string): Promise<Reply> => {
      sent.push({ server, script, cap });
      const kind = script.includes("TUGRA_VX_PACKED") ? "pack" : script.includes("TUGRA_VX_APPLY_OK") ? "apply" : script.includes("TUGRA_VX_PART") ? "stat" : "other";
      if (o.offlineOn === kind) throw new Error("agent offline");
      if (kind === "pack") return o.pack ?? { exitCode: 0, output: `TUGRA_VX_PACKED parts=${parts} entries=${entries}` };
      if (kind === "stat") return { exitCode: 0, output: `TUGRA_VX_PART 1024 ${SHA}` };
      if (kind === "apply") return o.apply ?? { exitCode: 0, output: `TUGRA_VX_APPLY_OK entries=${entries}` };
      return { exitCode: 0, output: "" };
    }),
  };
  const queue = [...(o.transfer ?? [])];
  const transfers = { transfer: jest.fn(async () => queue.shift() ?? { ok: true as const, bytes: 1024 }) };
  const svc = new ProjectMoveVolumeCarryService(agentWs as never, transfers as never);
  svc.busyWaitMs = 0;
  svc.retryBackoffMs = 0;
  return { svc, sent, agentWs, transfers };
}

describe("ProjectMoveVolumeCarryService", () => {
  it("packs on the source, relays every part with its size and sha256, applies on the target and clears the staging on both hosts", async () => {
    const t = make();
    await t.svc.carry(I);
    expect(t.transfers.transfer).toHaveBeenCalledTimes(2);
    expect(t.transfers.transfer).toHaveBeenNthCalledWith(1, { moveId: MOVE, idx: 3, part: 0, size: 1024, sha256: SHA, srcServerId: "s1", dstServerId: "s2" });
    expect(t.transfers.transfer).toHaveBeenNthCalledWith(2, expect.objectContaining({ part: 1 }));
    // the pack reads the source volume read-only on the source host; the apply replaces the TARGET volume on the target host
    const pack = t.sent.find((s) => s.script.includes("TUGRA_VX_PACKED"))!;
    expect(pack.server).toBe("s1");
    expect(pack.script).toContain("'tugra_dbv_d1_ext':/data:ro");
    const apply = t.sent.find((s) => s.script.includes("TUGRA_VX_APPLY_OK"))!;
    expect(apply.server).toBe("s2");
    expect(apply.script).toContain("tugra_dbv_d1copy_ext");
    expect(apply.script).not.toContain("tugra_dbv_d1_ext");
    // every command goes through the backup capability, and the staging directory is removed on both hosts
    expect(t.sent.every((s) => s.cap === "backup")).toBe(true);
    const cleanups = t.sent.filter((s) => s.script.includes("TUGRA_VX_CLEANUP_DONE"));
    expect(cleanups.map((c) => c.server).sort()).toEqual(["s1", "s2"]);
    // nothing removes a volume: the cleanup names none
    expect(cleanups.every((c) => !/docker volume rm/.test(c.script))).toBe(true);
  });

  it("a pack that fails ends the copy, and the staging is still cleared", async () => {
    const t = make({ pack: { exitCode: 67, output: "empty pack" } });
    await expect(t.svc.carry(I)).rejects.toMatchObject({ reason: "pack_failed" });
    expect(t.transfers.transfer).not.toHaveBeenCalled();
    expect(t.sent.filter((s) => s.script.includes("TUGRA_VX_CLEANUP_DONE"))).toHaveLength(2);
  });

  it("a busy relay seat waits and does not count against the part; three real failures end it without touching the target volume", async () => {
    const busy = make({ parts: 1, transfer: [{ ok: false, busy: true, sendExit: null, recvExit: null, detail: "relay busy" }, { ok: true, bytes: 1024 }] });
    await busy.svc.carry(I);
    expect(busy.transfers.transfer).toHaveBeenCalledTimes(2);
    const bad = { ok: false as const, sendExit: 1, recvExit: 66, detail: "sha mismatch" };
    const fail = make({ parts: 1, transfer: [bad, bad, bad] });
    await expect(fail.svc.carry(I)).rejects.toMatchObject({ reason: "transfer_failed" });
    expect(fail.transfers.transfer).toHaveBeenCalledTimes(3);
    expect(fail.sent.some((s) => s.script.includes("TUGRA_VX_APPLY_OK"))).toBe(false);
  });

  it("an entry count that does not match is a mismatch, whether the apply says so (68) or reports another count", async () => {
    await expect(make({ apply: { exitCode: 68, output: "entry count mismatch" } }).svc.carry(I)).rejects.toMatchObject({ reason: "entry_mismatch" });
    await expect(make({ apply: { exitCode: 0, output: "TUGRA_VX_APPLY_OK entries=99" } }).svc.carry(I)).rejects.toMatchObject({ reason: "entry_mismatch" });
    await expect(make({ apply: { exitCode: 71, output: "rolled back" } }).svc.carry(I)).rejects.toMatchObject({ reason: "apply_failed" });
  });

  it("an agent that is gone is an agent failure in each phase", async () => {
    for (const phase of ["pack", "stat", "apply"] as const) {
      const err = await make({ offlineOn: phase }).svc.carry(I).catch((e) => e);
      expect(err).toBeInstanceOf(VolumeCarryError);
      expect(err.reason).toBe("agent_offline");
    }
  });

  it("refuses names that could reach a shell before any command is sent", async () => {
    const t = make();
    await expect(t.svc.carry({ ...I, srcVolume: "x; rm -rf /" })).rejects.toThrow();
    expect(t.sent.some((s) => s.script.includes("x; rm"))).toBe(false); // the bad name never reached a script
    const before = t.sent.length;
    await expect(t.svc.carry({ ...I, moveId: "../etc" })).rejects.toThrow();
    expect(t.sent).toHaveLength(before); // a bad move id sends nothing at all
  });

  it("a failed part is retried after a growing pause, with a bigger time budget each time", async () => {
    const bad = { ok: false as const, sendExit: 28, recvExit: 28, detail: "timeout", timedOut: true };
    const t = make({ parts: 1, transfer: [bad, bad] });
    t.svc.retryBackoffMs = 5;
    const sleep = jest.spyOn(t.svc as never, "sleep" as never);
    await t.svc.carry(I);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([5, 10]);
    const budgets = (t.transfers.transfer.mock.calls as unknown as Array<[{ maxTimeSec?: number }]>).map((c) => c[0].maxTimeSec);
    expect(budgets[0]).toBeUndefined();
    expect(budgets[2]).toBeGreaterThan(budgets[1] as number);
  });

  it("a link that stalls on every attempt ends with the reason transfer_stalled (not a plain transfer_failed), and the staging is still cleared", async () => {
    const stalled = { ok: false as const, sendExit: 18, recvExit: 18, detail: "stalled: no bytes", stalled: true };
    const t = make({ parts: 1, transfer: Array(10).fill(stalled) });
    await expect(t.svc.carry(I)).rejects.toMatchObject({ reason: "transfer_stalled" });
    expect(t.transfers.transfer).toHaveBeenCalledTimes(6);
    expect(t.sent.filter((s) => s.script.includes("TUGRA_VX_CLEANUP_DONE"))).toHaveLength(2);
  });

  describe("the apply is an operation that can be replayed safely (finding 4)", () => {
    const applyOf = (t: ReturnType<typeof make>) => t.sent.find((s) => s.script.includes("TUGRA_VX_APPLY_OK"))!.script;
    const cleanupsOn = (t: ReturnType<typeof make>, server: string) => t.sent.filter((s) => s.script.includes("TUGRA_VX_CLEANUP_DONE") && s.script.includes("rm -rf") && s.server === server).length; // a staging cleanup (the release script ends differently)

    it("the apply holds the destination's previous content, checks the exact parts (sizes and hashes) before the wipe, and is named by the operation id", async () => {
      const t = make({ parts: 2 });
      await t.svc.carry({ ...I, opId: "abc123def0" });
      const script = applyOf(t);
      expect(script).toContain(".tugra_snapshot_complete"); // held
      expect(script).toContain("TUGRA_MANIFEST");
      expect(script.match(/^0000\d 1024 a{64}$/gm)).toHaveLength(2);
      expect(script).toContain(`tugra_restore_rb_${I.moveId}_3_abc123def0`);
      expect(script).not.toContain("/p.*"); // no wildcard
    });

    it("the caller records the apply BEFORE the previous content is released, and a caller that cannot record it keeps the snapshot", async () => {
      const isRelease = (script: string): boolean => script.includes("tugra.restore-rb") && script.includes("docker volume rm") && !script.includes("TUGRA_VX_APPLY_OK");
      const t = make();
      let recordedAt = -1;
      await t.svc.carry({ ...I, opId: "op1", onApplied: async () => void (recordedAt = t.sent.length) });
      const releaseAt = t.sent.findIndex((s) => isRelease(s.script));
      expect(recordedAt).toBeGreaterThan(-1);
      expect(releaseAt).toBeGreaterThanOrEqual(recordedAt); // nothing was released before the record existed
      expect(t.sent[releaseAt].script).toContain(`tugra_restore_rb_${I.moveId}_3_op1`);

      const t2 = make();
      await expect(t2.svc.carry({ ...I, opId: "op2", onApplied: async () => { throw new Error("db write failed"); } })).rejects.toThrow("db write failed");
      expect(t2.sent.some((s) => isRelease(s.script))).toBe(false);
    });

    it("an apply whose answer says nothing (a timeout) is apply_unknown - never agent_offline - and the target keeps its staging for the replay", async () => {
      const t = make();
      const base = t.agentWs.sendCommand.getMockImplementation()!;
      t.agentWs.sendCommand.mockImplementation(async (server: string, script: string, cap: string) => {
        if (script.includes("TUGRA_VX_APPLY_OK")) throw new Error("command timed out");
        return base(server, script, cap);
      });
      await expect(t.svc.carry({ ...I, opId: "op3" })).rejects.toMatchObject({ reason: "apply_unknown" });
      expect(cleanupsOn(t, "s2")).toBe(0); // the parts and the applied record stay on the target
      expect(cleanupsOn(t, "s1")).toBe(1);
    });

    it("an apply that loses its agent keeps the target's staging too (it may have taken effect), and the replay uses the same operation id", async () => {
      const t = make({ offlineOn: "apply" });
      await expect(t.svc.carry({ ...I, opId: "op4" })).rejects.toMatchObject({ reason: "agent_offline" });
      expect(cleanupsOn(t, "s2")).toBe(0);
      const again = make();
      await again.svc.carry({ ...I, opId: "op4" });
      expect(applyOf(again)).toContain(`tugra_restore_rb_${I.moveId}_3_op4`);
    });

    it("a pack or a measure that merely times out is not 'the agent is offline'", async () => {
      for (const kind of ["pack", "stat"] as const) {
        const t = make();
        const base = t.agentWs.sendCommand.getMockImplementation()!;
        t.agentWs.sendCommand.mockImplementation(async (server: string, script: string, cap: string) => {
          if ((kind === "pack" && script.includes("TUGRA_VX_PACKED")) || (kind === "stat" && script.includes("TUGRA_VX_PART ") && script.includes("stat -c"))) throw new Error("command timed out");
          return base(server, script, cap);
        });
        await expect(t.svc.carry(I)).rejects.toMatchObject({ reason: kind === "pack" ? "pack_failed" : "part_failed" });
      }
    });

    it("an earlier apply that is still running (73) and a failed put-back (70) are named, and the 70 is never an ordinary failure", async () => {
      await expect(make({ apply: { exitCode: 73, output: "still running" } }).svc.carry(I)).rejects.toMatchObject({ reason: "apply_busy" });
      await expect(make({ apply: { exitCode: 70, output: "TUGRA_RESTORE_RECOVERY_REQUIRED" } }).svc.carry(I)).rejects.toMatchObject({ reason: "apply_unknown" });
    });
  });

  describe("the writers' freeze deadline (finding 6)", () => {
    it("the pack and the apply are sent with a time limit cut to what is left before the deadline", async () => {
      const t = make({ parts: 1 });
      const limits: Record<string, number> = {};
      const base = t.agentWs.sendCommand.getMockImplementation()!;
      t.agentWs.sendCommand.mockImplementation(async (server: string, script: string, cap: string, timeoutMs?: number) => {
        if (script.includes("TUGRA_VX_PACKED")) limits.pack = timeoutMs!;
        if (script.includes("TUGRA_VX_APPLY_OK")) limits.apply = timeoutMs!;
        return base(server, script, cap);
      });
      await t.svc.carry({ ...I, opId: "dl1", deadlineMs: Date.now() + 5 * 60_000 });
      expect(limits.pack).toBeLessThanOrEqual(5 * 60_000);
      expect(limits.apply).toBeLessThanOrEqual(5 * 60_000);
    });

    it("with no time left nothing is packed or applied: the carry stops with the reason `deadline`", async () => {
      const t = make();
      await expect(t.svc.carry({ ...I, opId: "dl2", deadlineMs: Date.now() + 5_000 })).rejects.toMatchObject({ reason: "deadline" });
      expect(t.sent.some((s) => s.script.includes("TUGRA_VX_PACKED") || s.script.includes("TUGRA_VX_APPLY_OK"))).toBe(false);
    });

    it("a deadline that comes during the transfer stops before the apply is sent (it is never started on a copy that is out of time)", async () => {
      const t = make({ parts: 1 });
      const dl = Date.now() + 300_000;
      const base = t.transfers.transfer.getMockImplementation()!;
      t.transfers.transfer.mockImplementation(async () => {
        jest.spyOn(Date, "now").mockReturnValue(dl - 1_000);
        return (base as unknown as () => Promise<{ ok: true; bytes: number }>)();
      });
      try {
        await expect(t.svc.carry({ ...I, opId: "dl3", deadlineMs: dl })).rejects.toMatchObject({ reason: "deadline" });
        expect(t.sent.some((s) => s.script.includes("TUGRA_VX_APPLY_OK"))).toBe(false);
      } finally {
        jest.restoreAllMocks();
      }
    });
  });
});

