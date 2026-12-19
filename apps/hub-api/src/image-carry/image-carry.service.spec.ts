import { ImageCarryError, ImageCarryService, imageIdx, localImageRefsIn, MAX_IMAGE_BYTES } from "./image-carry.service";
import { IMAGE_IDX_BASE } from "./image-carry-scripts";

const REF = "localhost/tugra-exact/database-ckx1abc:0123456789ab";
const ID = `sha256:0123456789ab${"c".repeat(52)}`;
const OTHER = `sha256:0123456789ab${"d".repeat(52)}`;
const MOVE = "cm0abcdefghij0123456789";
const GIB = 1024 ** 3;

type Cmd = { server: string; script: string };

function make(o: { src?: string; dst?: string; srcId?: string; size?: number; parts?: number; loadId?: string; loadExit?: number; packExit?: number; failPart?: number; stallPart?: number; busyFirst?: boolean; offline?: string; srcFreeKb?: string; dstFreeKb?: string } = {}) {
  const cmds: Cmd[] = [];
  const parts = o.parts ?? 2;
  let loaded = false;
  const probeOut = (server: string): { exitCode: number; output: string } => {
    const present = server === "s1" ? (o.src ?? "present") === "present" : (o.dst ?? "absent") === "present" || loaded;
    if ((server === "s1" ? o.src : o.dst) === "broken") return { exitCode: 71, output: "" };
    const free = server === "s1" ? (o.srcFreeKb ?? "99999999") : (o.dstFreeKb ?? "99999999");
    if (!present) return { exitCode: 0, output: `TUGRA_IMG ABSENT ${free}\n` };
    const id = server === "s1" ? (o.srcId ?? ID) : loaded ? ID : (o.dst === "present" ? (o.loadId ?? ID) : ID);
    return { exitCode: 0, output: `TUGRA_IMG PRESENT ${id} ${o.size ?? 2 * GIB} ${free}\n` };
  };
  const agentWs = {
    sendCommand: jest.fn(async (server: string, script: string) => {
      cmds.push({ server, script });
      if (o.offline === server) throw new Error("offline");
      if (script.includes("TUGRA_IMG ")) return probeOut(server);
      if (script.includes("docker save")) return { exitCode: o.packExit ?? 0, output: o.packExit ? "" : `TUGRA_IMG_PACKED parts=${parts}\n` };
      if (script.includes("TUGRA_VX_PART")) return { exitCode: 0, output: `TUGRA_VX_PART 1000 ${"a".repeat(64)}\n` };
      if (script.includes("docker load")) {
        loaded = true;
        return { exitCode: o.loadExit ?? 0, output: o.loadExit ? "" : `TUGRA_IMG_LOADED ${o.loadId && o.dst !== "present" ? o.loadId : ID}\n` };
      }
      return { exitCode: 0, output: "" }; // part drop, staging drop
    }),
  };
  let n = 0;
  const transfers = {
    transfer: jest.fn(async (r: { part: number }) => {
      if (o.busyFirst && n++ === 0) return { ok: false, busy: true, sendExit: null, recvExit: null, detail: "" };
      if (o.failPart === r.part) return { ok: false, sendExit: 1, recvExit: 1, detail: "x" };
      if (o.stallPart === r.part) return { ok: false, sendExit: 18, recvExit: 18, detail: "stalled: no bytes", stalled: true };
      return { ok: true, bytes: 1000 };
    }),
  };
  const svc = new ImageCarryService(agentWs as never, transfers as never);
  svc.busyWaitMs = 0;
  svc.retryBackoffMs = 0;
  const input = (extra = {}) => ({ moveId: MOVE, idx: IMAGE_IDX_BASE, srcServerId: "s1", dstServerId: "s2", ref: REF, ...extra });
  return { svc, cmds, agentWs, transfers, input };
}

const reasonOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "none";
  } catch (e) {
    expect(e).toBeInstanceOf(ImageCarryError);
    return (e as ImageCarryError).reason;
  }
};

describe("ImageCarryService.ensureOnTarget", () => {
  it("the target already has the identical image: nothing is transferred or even packed", async () => {
    const { svc, cmds, transfers, input } = make({ dst: "present" });
    expect(await svc.ensureOnTarget(input())).toEqual({ transferred: false, imageId: ID, sizeBytes: 2 * GIB });
    expect(transfers.transfer).not.toHaveBeenCalled();
    expect(cmds.some((c) => c.script.includes("docker save") || c.script.includes("docker load"))).toBe(false);
  });

  it("saves on the source, moves every part through the relay, loads on the target and accepts only the same id", async () => {
    const { svc, cmds, transfers, input } = make({ parts: 3 });
    const progress: Array<[number, number, number]> = [];
    const r = await svc.ensureOnTarget(input({ onProgress: (d: number, t: number, b: number) => progress.push([d, t, b]) }));
    expect(r).toEqual({ transferred: true, imageId: ID, sizeBytes: 2 * GIB });
    expect(transfers.transfer).toHaveBeenCalledTimes(3);
    expect(transfers.transfer).toHaveBeenCalledWith(expect.objectContaining({ moveId: MOVE, idx: IMAGE_IDX_BASE, part: 2, srcServerId: "s1", dstServerId: "s2", size: 1000 }));
    // the bytes are the parts' own sizes, added up as each arrives
    expect(progress).toEqual([[1, 3, 1000], [2, 3, 2000], [3, 3, 3000]]);
    const save = cmds.findIndex((c) => c.script.includes("docker save"));
    const load = cmds.findIndex((c) => c.script.includes("docker load"));
    expect(cmds[save].server).toBe("s1");
    expect(cmds[load].server).toBe("s2");
    expect(save).toBeLessThan(load);
    // only the local tag ever reaches docker; nothing is pulled
    expect(cmds.every((c) => !c.script.includes("docker pull"))).toBe(true);
    expect(cmds[save].script).toContain(`'${REF}'`);
    // the staging directory of this image is removed on both hosts afterwards
    const drops = cmds.filter((c) => c.script === `rm -rf /etc/tugra/app-moves/${MOVE}/${IMAGE_IDX_BASE}`);
    expect(drops.map((d) => d.server).sort()).toEqual(["s1", "s2"]);
  });

  it("a busy relay seat waits and is not a failure; a part that fails three times ends the carry", async () => {
    const ok = make({ busyFirst: true });
    expect((await ok.svc.ensureOnTarget(ok.input())).transferred).toBe(true);
    const bad = make({ failPart: 1 });
    expect(await reasonOf(bad.svc.ensureOnTarget(bad.input()))).toBe("transfer_failed");
    // a link that only ever stalls is named as such, after the longer retry run a stall gets
    const stalled = make({ stallPart: 1 });
    expect(await reasonOf(stalled.svc.ensureOnTarget(stalled.input()))).toBe("transfer_stalled");
    expect(stalled.transfers.transfer.mock.calls.filter((c) => (c[0] as { part: number }).part === 1)).toHaveLength(6);
    expect(bad.transfers.transfer).toHaveBeenCalledTimes(1 + 3);
    expect(bad.cmds.some((c) => c.script.includes("docker load"))).toBe(false);
    expect(bad.cmds.filter((c) => c.script.startsWith("rm -rf")).length).toBe(2); // staging cleaned even on failure
  });

  it("an id on the target different from the source's fails closed with both ids named", async () => {
    const { svc, input } = make({ loadId: OTHER });
    const e = await svc.ensureOnTarget(input()).catch((x: unknown) => x as ImageCarryError);
    expect(e).toBeInstanceOf(ImageCarryError);
    expect((e as ImageCarryError).reason).toBe("id_mismatch");
    expect((e as ImageCarryError).message).toContain("another id on the target");
    expect((e as ImageCarryError).message).toContain(OTHER.slice(0, 19));
  });

  it("a different image already under the tag on the target is never overwritten", async () => {
    const { svc, cmds, input } = make({ dst: "present", loadId: OTHER });
    expect(await reasonOf(svc.ensureOnTarget(input()))).toBe("id_mismatch");
    expect(cmds.some((c) => c.script.includes("docker save") || c.script.includes("docker load"))).toBe(false);
  });

  it("the source does not hold the image: a worded reason, nothing sent", async () => {
    const { svc, cmds, transfers, input } = make({ src: "absent" });
    const e = await svc.ensureOnTarget(input()).catch((x: unknown) => x as ImageCarryError);
    expect((e as ImageCarryError).reason).toBe("source_missing");
    expect((e as ImageCarryError).message).toContain("not on the source server");
    expect(transfers.transfer).not.toHaveBeenCalled();
    expect(cmds.some((c) => c.server === "s2")).toBe(false);
  });

  it("a source that holds another image than the tag names is refused", async () => {
    const { svc, input } = make({ srcId: `sha256:ffffffffffff${"c".repeat(52)}` });
    expect(await reasonOf(svc.ensureOnTarget(input()))).toBe("id_mismatch");
  });

  it("a probe docker could not answer is an error, never 'absent'", async () => {
    expect(await reasonOf(make({ src: "broken" }).svc.ensureOnTarget(make().input()))).toBe("source_unreadable");
    const t = make({ dst: "broken" });
    expect(await reasonOf(t.svc.ensureOnTarget(t.input()))).toBe("source_unreadable");
  });

  it("an agent that is offline is its own reason", async () => {
    const t = make({ offline: "s2" });
    expect(await reasonOf(t.svc.ensureOnTarget(t.input()))).toBe("agent_offline");
  });

  it("refuses an image over the size limit and a host with too little room, before anything is written", async () => {
    const big = make({ size: MAX_IMAGE_BYTES + 1 });
    expect(await reasonOf(big.svc.ensureOnTarget(big.input()))).toBe("too_large");
    const full = make({ dstFreeKb: String(GIB / 1024) }); // 1 GiB free, 2 GiB image
    expect(await reasonOf(full.svc.ensureOnTarget(full.input()))).toBe("no_space");
    expect(full.cmds.some((c) => c.script.includes("docker save"))).toBe(false);
  });

  it("pack and load failures are named, and the staging is cleaned", async () => {
    const p = make({ packExit: 1 });
    expect(await reasonOf(p.svc.ensureOnTarget(p.input()))).toBe("pack_failed");
    const l = make({ loadExit: 1 });
    expect(await reasonOf(l.svc.ensureOnTarget(l.input()))).toBe("load_failed");
    expect(l.cmds.filter((c) => c.script.startsWith("rm -rf")).length).toBeGreaterThanOrEqual(2);
  });

  it("never carries a ref that is not a Tugra-owned local tag", async () => {
    const t = make();
    expect(await reasonOf(t.svc.ensureOnTarget(t.input({ ref: "postgres:16" })))).toBe("not_local_image");
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("the timeouts grow with the image's size", async () => {
    const small = make({ size: GIB });
    await small.svc.ensureOnTarget(small.input());
    const big = make({ size: 30 * GIB });
    await big.svc.ensureOnTarget(big.input());
    const timeoutOf = (t: ReturnType<typeof make>, needle: string): number => (t.agentWs.sendCommand.mock.calls as unknown as Array<[string, string, string, number]>).find((c) => c[1].includes(needle))![3];
    expect(timeoutOf(big, "docker save")).toBeGreaterThan(timeoutOf(small, "docker save"));
    expect(timeoutOf(big, "docker load")).toBeGreaterThan(timeoutOf(small, "docker load"));
  });
});

describe("ImageCarryService.assess (the preview)", () => {
  it("says what each local image needs, reading only", async () => {
    const t = make();
    expect(await t.svc.assess("s1", "s2", [REF, REF, "postgres:16"])).toEqual([{ ref: REF, state: "carry", sizeBytes: 2 * GIB }]);
    expect(t.cmds.every((c) => c.script.includes("TUGRA_IMG "))).toBe(true);
    const there = make({ dst: "present" });
    expect((await there.svc.assess("s1", "s2", [REF]))[0]).toMatchObject({ state: "present" });
  });

  it("an image the source cannot give is unavailable with its reason (never a throw)", async () => {
    expect(await make({ src: "absent" }).svc.assess("s1", "s2", [REF])).toEqual([{ ref: REF, state: "unavailable", sizeBytes: null, reason: "source_missing" }]);
    expect((await make({ src: "broken" }).svc.assess("s1", "s2", [REF]))[0]).toMatchObject({ state: "unavailable", reason: "source_unreadable" });
    expect((await make({ size: MAX_IMAGE_BYTES + 1 }).svc.assess("s1", "s2", [REF]))[0]).toMatchObject({ state: "unavailable", reason: "too_large" });
    expect((await make({ dst: "present", loadId: OTHER }).svc.assess("s1", "s2", [REF]))[0]).toMatchObject({ state: "unavailable", reason: "id_mismatch" });
  });
});

describe("helpers", () => {
  it("imageIdx stays inside the reserved range", () => {
    expect(imageIdx(0)).toBe(700);
    expect(imageIdx(299)).toBe(999);
    expect(imageIdx(300)).toBe(700);
  });
  it("finds the local tags a compose file or an app image mentions, and only those", () => {
    const compose = `services:\n  db:\n    image: ${REF}\n  web:\n    image: "localhost/tugra-exact/service-abc123:aaaaaaaaaaaa"\n  cache:\n    image: redis:7\n  bad:\n    image: localhost/tugra-exact/service-abc:aaaaaaaaaaaaf\n`;
    expect(localImageRefsIn(compose, REF, null, undefined)).toEqual([REF, "localhost/tugra-exact/service-abc123:aaaaaaaaaaaa"]);
    expect(localImageRefsIn("postgres:16", null)).toEqual([]);
  });
});
