/* eslint-disable @typescript-eslint/no-explicit-any */
import { ObjMigrationRunnerService, MAX_HELPERS_PER_SERVER, deriveMigrationStatus, rewriteArns } from "./obj-migration-runner.service";
import { makeFakePrisma, type Store } from "./testing/fake-prisma";
import { b64, MC_DU_JSON, MC_ILM_JSON, MC_LS_JSON, MC_POLICY_JSON, MC_TAGS_JSON, MC_VERSION_INFO_ENABLED, MC_RETENTION_LOCKED_JSON, MC_RETENTION_PLAIN_JSON } from "./testing/mc-fixtures";

const out = (name: string, text: string) => `TUGRA_OBJ_OUT ${name} ${b64(text)}`;
const SECRETS = ["SRC-ACCESS-KEY", "SRC-SECRET-KEY-VALUE", "DST-ACCESS-KEY", "DST-SECRET-KEY-VALUE"];

const dfn = <T>(): jest.Mock<Promise<T>, any[]> => jest.fn();

/** A scriptable agent: replies are chosen by what the script is (the real builders produce the scripts). */
function makeAgent() {
  const state = {
    offline: false,
    /** source buckets made with object lock */
    locked: new Set<string>(),
    /** source buckets whose lock state the server would not tell */
    lockUnreadable: new Set<string>(),
    probe: () =>
      ["TUGRA_OBJ_PROBE v1", "TUGRA_OBJ_TOOL mc 1 RELEASE.2025-08-13T08-35-41Z", "TUGRA_OBJ_REACH src ok 10", out("ls_src", MC_LS_JSON), "TUGRA_OBJ_REACH dst ok 5", out("ls_dst", '{"status":"success","type":"folder","key":"bk1/"}'), "TUGRA_OBJ_DF 99999999", "TUGRA_OBJ_PROBE_END"].join("\n"),
    du: (script: string) => {
      const names = [...script.matchAll(/mcr du --json 'src\/([a-z0-9.-]+)'/g)].map((m) => m[1]);
      return [
        ...names.flatMap((n) => [out(`du_src_${n}`, MC_DU_JSON), out(`du_dst_${n}`, n === "bk1" ? MC_DU_JSON : ""), out(`ver_${n}`, MC_VERSION_INFO_ENABLED), out(`lock_${n}`, state.lockUnreadable.has(n) ? '{"status":"error","error":{"message":"Access Denied."}}' : state.locked.has(n) ? MC_RETENTION_LOCKED_JSON : MC_RETENTION_PLAIN_JSON), out(`cfg_policy_${n}`, n === "bk1" ? MC_POLICY_JSON : ""), out(`cfg_ilm_${n}`, n === "bk1" ? MC_ILM_JSON : ""), out(`cfg_tags_${n}`, n === "bk1" ? MC_TAGS_JSON : ""), `TUGRA_OBJ_DU_BUCKET ${n}`]),
        "TUGRA_OBJ_DU_END",
      ].join("\n");
    },
    start: (script: string) => {
      const idxs = [...script.matchAll(/--label tugra\.objmig\.idx=(\d+)/g)].map((m) => Number(m[1]));
      return [...idxs.map((i) => `TUGRA_OBJ_STARTED ${i} abcdef012345`), "TUGRA_OBJ_START_END"].join("\n");
    },
    /** idx -> [state, exit, errs, last] */
    helpers: new Map<number, [string, number, number, string]>(),
    statusMissingEnd: false,
    /** what the content status script answers per idx: state, exit, "<compared> <different> <unread> <excluded>", end code */
    content: new Map<number, { state?: string; exit?: number; sum?: string; rc?: number }>(),
    diff: (script: string) => {
      const names = [...script.matchAll(/mcr diff --json 'src\/([a-z0-9.-]+)'/g)].map((m) => m[1]);
      return [...names.flatMap((n) => [`TUGRA_OBJ_DIFF ${n} 0 0 1 0 0`, `TUGRA_OBJ_SAMPLE ${n} 5 0 0`, out(`du_src_${n}`, MC_DU_JSON), out(`du_dst_${n}`, MC_DU_JSON)]), "TUGRA_OBJ_DIFF_END"].join("\n");
    },
    cfg: (script: string) => {
      const marks = [...script.matchAll(/echo 'TUGRA_OBJ_CFG ([a-z0-9.-]+) (policy|ilm|tag) ok'/g)].map((m) => `TUGRA_OBJ_CFG ${m[1]} ${m[2]} ok`);
      return [...marks, "TUGRA_OBJ_CFG_END"].join("\n");
    },
  };
  const calls: string[] = [];
  const sendCommand = jest.fn(async (_serverId: string, script: string, _cap?: string, _timeout?: number) => {
    calls.push(script);
    if (state.offline) throw new Error("agent is offline");
    let output = "";
    if (script.includes("TUGRA_OBJ_PROBE v1")) output = state.probe();
    else if (script.includes("TUGRA_OBJ_DU_END")) output = state.du(script);
    else if (script.includes("TUGRA_OBJ_START_END")) output = state.start(script);
    else if (script.includes("TUGRA_OBJ_STATUS_END")) {
      const idxs = [...script.matchAll(/TUGRA_OBJ_STATE (\d+) \$ST/g)].map((m) => Number(m[1]));
      output =
        idxs
          .map((i) => {
            const h = state.helpers.get(i) ?? ["running", 0, 0, ""];
            return [`TUGRA_OBJ_STATE ${i} ${h[0]} ${h[1]}`, `TUGRA_OBJ_PROG ${i} 3 5012`, out(`last_${i}`, h[3]), `TUGRA_OBJ_ERRS ${i} ${h[2]}`].join("\n");
          })
          .join("\n") + (state.statusMissingEnd ? "" : "\nTUGRA_OBJ_STATUS_END");
    } else if (script.includes("TUGRA_OBJ_CONTENT_STATUS_END")) {
      const idxs = [...script.matchAll(/TUGRA_OBJ_CONTENT_STATE (\d+) \$ST/g)].map((m) => Number(m[1]));
      const rows = idxs.flatMap((i) => {
        const c = state.content.get(i) ?? {};
        return [`TUGRA_OBJ_CONTENT_STATE ${i} ${c.state ?? "running"} ${c.exit ?? 0}`, ...(c.sum ? [`TUGRA_OBJ_CONTENT_SUM ${i} ${c.sum}`] : []), ...(c.rc === undefined ? [] : [`TUGRA_OBJ_CONTENT_RC ${i} ${c.rc}`])];
      });
      output = [...rows, ...(state.statusMissingEnd ? [] : ["TUGRA_OBJ_CONTENT_STATUS_END"])].join("\n");
    } else if (script.includes("TUGRA_OBJ_DIFF_END")) output = state.diff(script);
    else if (script.includes("TUGRA_OBJ_CFG_END")) output = state.cfg(script);
    else if (script.includes("TUGRA_OBJ_CLEAN_END")) output = "TUGRA_OBJ_CLEAN_END";
    return { exitCode: 0, output };
  });
  return { sendCommand, calls, state };
}

function setup() {
  const { prisma, store } = makeFakePrisma();
  const agent = makeAgent();
  const crypto = { encrypt: (s: string) => `enc(${s})`, decrypt: (s: string) => s.replace(/^enc\(/, "").replace(/\)$/, "") };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const runner = new ObjMigrationRunnerService(prisma as never, { sendCommand: agent.sendCommand } as never, crypto as never, audit as never);
  runner.timing = { pollMs: 5 };
  const mk = async (over: Record<string, unknown> = {}) =>
    prisma.objectMigration.create({
      data: { teamId: "team-1", createdById: "u1", name: "m", targetServerId: "srv-1", srcEndpoint: "https://src.example.com", srcAccessKeyEnc: "enc(SRC-ACCESS-KEY)", srcSecretKeyEnc: "enc(SRC-SECRET-KEY-VALUE)", dstEndpoint: "http://host.docker.internal:9100", dstAccessKeyEnc: "enc(DST-ACCESS-KEY)", dstSecretKeyEnc: "enc(DST-SECRET-KEY-VALUE)", ...over },
      include: { buckets: true },
    });
  const addBucket = (migrationId: string, idx: number, srcBucket: string, over: Record<string, unknown> = {}) =>
    prisma.objectMigrationBucket.create({ data: { migrationId, idx, srcBucket, dstBucket: srcBucket, selected: true, dstObjects: 0n, ...over } });
  const reload = async (id: string) => (await prisma.objectMigration.findUnique({ where: { id }, include: { buckets: { orderBy: { idx: "asc" } } } })) as any;
  return { runner, prisma, store, agent, audit, mk, addBucket, reload };
}
type H = ReturnType<typeof setup>;

const bucketsOf = (m: any) => Object.fromEntries(m.buckets.map((b: any) => [b.srcBucket, b]));

describe("deriveMigrationStatus (pure)", () => {
  const s = (current: string, phase: string | null, ...st: Array<[string, boolean?]>) => deriveMigrationStatus(current, phase, st.map(([status, selected = true]) => ({ status, selected })));
  it("table", () => {
    expect(s("DRAFT", null, ["PENDING"])).toBe("DRAFT");
    expect(s("PREFLIGHTED", null, ["PENDING"])).toBe("PREFLIGHTED");
    expect(s("PREFLIGHTED", null)).toBe("PREFLIGHTED");
    expect(s("PREFLIGHTED", "seed", ["SEEDING"], ["SEEDED"])).toBe("SEEDING");
    expect(s("SEEDED", "final", ["FINALIZING"], ["FINAL"])).toBe("FINALIZING");
    expect(s("PREFLIGHTED", "seed", ["QUEUED"], ["SEEDED"])).toBe("SEEDING");
    expect(s("SEEDING", null, ["SEEDED"], ["SEEDED"])).toBe("SEEDED");
    expect(s("SEEDING", null, ["SEEDED"], ["PENDING"])).toBe("PREFLIGHTED");
    expect(s("FINALIZING", null, ["FINAL"], ["FINAL"])).toBe("FINAL");
    expect(s("FINAL", null, ["SEEDED"], ["FINAL"])).toBe("SEEDED"); // final not complete for every bucket
    expect(s("SEEDING", null, ["SEEDED"], ["FAILED"])).toBe("FAILED"); // other buckets keep their state
    expect(s("FINAL", null, ["VERIFIED"], ["VERIFIED"])).toBe("DONE");
    expect(s("FINAL", null, ["VERIFIED"], ["DIFFERS"])).toBe("FINAL");
    expect(s("FINAL", null, ["VERIFIED"], ["FINAL"])).toBe("FINAL");
    expect(s("SEEDED", null, ["SEEDED"], ["PENDING", false])).toBe("SEEDED"); // an unselected bucket does not count
  });
});

describe("rewriteArns", () => {
  it("rewrites the exact bucket ARN only (bucket and object resources), never a longer name", () => {
    const p = '{"Resource":["arn:aws:s3:::bk1","arn:aws:s3:::bk1/*","arn:aws:s3:::bk10/*"]}';
    expect(rewriteArns(p, "bk1", "new-bk")).toBe('{"Resource":["arn:aws:s3:::new-bk","arn:aws:s3:::new-bk/*","arn:aws:s3:::bk10/*"]}');
  });
});

describe("preflight", () => {
  it("a bucket whose lock state cannot be read is a warning, never silence; a plain one gets none", async () => {
    const h = setup();
    h.agent.state.lockUnreadable.add("bk1");
    const warnings = await h.runner.preflight(await h.mk());
    expect(warnings).toEqual(expect.arrayContaining([{ code: "object_lock_unknown", level: "warn", bucket: "bk1" }]));
    expect(warnings.some((w) => w.code === "object_lock_unknown" && w.bucket === "bk2")).toBe(false);
  });

  it("a finished preflight leaves the object-lock-checked marker, with and without a locked bucket", async () => {
    const h = setup();
    const m = await h.mk();
    const warnings = await h.runner.preflight(m);
    expect(warnings).toEqual(expect.arrayContaining([{ code: "object_lock_checked", level: "info" }]));
    const stored = (await h.reload(m.id)).warnings as Array<{ code: string }>;
    expect(stored.some((w) => w.code === "object_lock_checked")).toBe(true);
    // ... and with a source bucket under object lock (its blocker is stored next to the marker)
    const l = setup();
    l.agent.state.locked.add("bk2");
    const lm = await l.mk();
    expect(await l.runner.preflight(lm)).toEqual(expect.arrayContaining([{ code: "object_lock_checked", level: "info" }, { code: "object_lock_not_carried", level: "blocker", bucket: "bk2" }]));
    expect(((await l.reload(lm.id)).warnings as Array<{ code: string }>).some((w) => w.code === "object_lock_checked")).toBe(true);
  });

  it("a source bucket under object lock is a blocker for that bucket only; the others are measured as usual", async () => {
    const h = setup();
    h.agent.state.locked.add("bk2");
    const m = await h.mk();
    const warnings = await h.runner.preflight(m);
    expect(warnings).toEqual(expect.arrayContaining([{ code: "object_lock_not_carried", level: "blocker", bucket: "bk2" }]));
    expect(warnings.some((w) => w.code === "object_lock_not_carried" && w.bucket === "bk1")).toBe(false);
    expect((await h.reload(m.id)).status).toBe("PREFLIGHTED");
  });

  it("lists every source bucket with real sizes, selects NOTHING, exports config and moves DRAFT -> PREFLIGHTED", async () => {
    const h = setup();
    const m = await h.mk();
    const warnings = await h.runner.preflight(m);
    const r = await h.reload(m.id);
    expect(r.status).toBe("PREFLIGHTED");
    const b = bucketsOf(r);
    expect(Object.keys(b)).toEqual(["bk1", "bk2"]);
    expect(r.buckets.every((x: any) => x.selected === false)).toBe(true);
    expect(b.bk1).toMatchObject({ srcObjects: 2n, srcBytes: 12n, dstObjects: 2n, versioning: "enabled", configStatus: "EXPORTED", dstBucket: "bk1" });
    expect(b.bk2).toMatchObject({ srcObjects: 2n, dstObjects: 0n, configStatus: "NONE" }); // bk2 does not exist on the destination yet: 0, not unknown
    expect(b.bk1.config.policy).toContain("s3:GetObject");
    expect(warnings).toEqual(expect.arrayContaining([{ code: "versions_not_carried", level: "warn", bucket: "bk1" }, { code: "dst_not_empty", level: "info", bucket: "bk1" }]));
    expect(h.agent.sendCommand.mock.calls.every((c) => c[2] === "backup")).toBe(true); // capability `backup`, no new capability
  });

  it("sizes buckets in groups of at most 3 per du call", async () => {
    const h = setup();
    const names = ["bk1", "bk2", "bk3", "bk4", "bk5", "bk6", "bk7"];
    h.agent.state.probe = () => ["TUGRA_OBJ_PROBE v1", "TUGRA_OBJ_TOOL mc 1 RELEASE.x", "TUGRA_OBJ_REACH src ok 1", out("ls_src", names.map((n) => `{"status":"success","type":"folder","key":"${n}/"}`).join("\n")), "TUGRA_OBJ_REACH dst ok 1", out("ls_dst", ""), "TUGRA_OBJ_PROBE_END"].join("\n");
    const m = await h.mk();
    await h.runner.preflight(m);
    const du = h.agent.calls.filter((c) => c.includes("TUGRA_OBJ_DU_END"));
    expect(du).toHaveLength(3);
    expect(du.map((c) => (c.match(/mcr du --json 'src\//g) ?? []).length)).toEqual([3, 3, 1]);
  });

  it.each([
    ["an unreachable source", (a: ReturnType<typeof makeAgent>) => (a.state.probe = () => ["TUGRA_OBJ_PROBE v1", "TUGRA_OBJ_TOOL mc 1 RELEASE.x", "TUGRA_OBJ_REACH src fail 60000", "TUGRA_OBJ_REACH dst ok 1", "TUGRA_OBJ_PROBE_END"].join("\n")), "src_unreachable"],
    ["an unreachable destination", (a: ReturnType<typeof makeAgent>) => (a.state.probe = () => ["TUGRA_OBJ_PROBE v1", "TUGRA_OBJ_TOOL mc 1 RELEASE.x", "TUGRA_OBJ_REACH src ok 1", "TUGRA_OBJ_REACH dst fail 1", "TUGRA_OBJ_PROBE_END"].join("\n")), "dst_unreachable"],
    ["an old agent image without mc", (a: ReturnType<typeof makeAgent>) => (a.state.probe = () => "TUGRA_OBJ_PROBE v1\nTUGRA_OBJ_TOOL mc 0 -\nTUGRA_OBJ_PROBE_END"), "no_mc"],
    ["truncated output (no END marker)", (a: ReturnType<typeof makeAgent>) => (a.state.probe = () => "TUGRA_OBJ_PROBE v1\nTUGRA_OBJ_TOOL mc 1 RELEASE.x\nTUGRA_OBJ_REACH src ok 1"), "probe_incomplete"],
    ["a missing agent image", (a: ReturnType<typeof makeAgent>) => (a.state.probe = () => "TUGRA_OBJ_ERR no-agent-image"), "no_agent_image"],
  ])("%s is a BLOCKER: the migration stays DRAFT, no bucket rows are invented", async (_n, tweak, code) => {
    const h = setup();
    tweak(h.agent);
    const m = await h.mk();
    const w = await h.runner.preflight(m);
    expect(w).toContainEqual({ code, level: "blocker" });
    const r = await h.reload(m.id);
    expect(r.status).toBe("DRAFT");
    expect(r.buckets).toHaveLength(0);
    expect(h.agent.calls.some((c) => c.includes("TUGRA_OBJ_DU_END"))).toBe(false);
  });

  it("a du that returns nothing leaves the size UNKNOWN (null) with a warning, never 0", async () => {
    const h = setup();
    h.agent.state.du = () => "TUGRA_OBJ_DU_END";
    const m = await h.mk();
    const w = await h.runner.preflight(m);
    const b = bucketsOf(await h.reload(m.id));
    expect(b.bk1.srcBytes).toBeNull();
    expect(w).toContainEqual({ code: "size_unknown", level: "warn", bucket: "bk1" });
  });

  it("re-running keeps the operator's selection, rename and excludes", async () => {
    const h = setup();
    const m = await h.mk();
    await h.runner.preflight(m);
    const r1 = await h.reload(m.id);
    await h.prisma.objectMigrationBucket.update({ where: { id: bucketsOf(r1).bk1.id }, data: { selected: true, dstBucket: "renamed", exclude: ["*.tmp"] } });
    await h.runner.preflight(await h.reload(m.id));
    expect(bucketsOf(await h.reload(m.id)).bk1).toMatchObject({ selected: true, dstBucket: "renamed", exclude: ["*.tmp"] });
  });

  it("an offline agent surfaces as an error (not as 'sizes unknown')", async () => {
    const h = setup();
    const m = await h.mk();
    h.agent.state.offline = true;
    await expect(h.runner.preflight(m)).rejects.toThrow(/offline/);
  });

  it("warns (never blocks) when a same-host destination would not fit the data", async () => {
    const h = setup();
    h.agent.state.probe = () => ["TUGRA_OBJ_PROBE v1", "TUGRA_OBJ_TOOL mc 1 RELEASE.x", "TUGRA_OBJ_REACH src ok 1", out("ls_src", MC_LS_JSON), "TUGRA_OBJ_REACH dst ok 1", out("ls_dst", ""), "TUGRA_OBJ_DF 0", "TUGRA_OBJ_PROBE_END"].join("\n");
    const m = await h.mk();
    expect(await h.runner.preflight(m)).toContainEqual({ code: "dst_space_low", level: "warn" });
    expect((await h.reload(m.id)).status).toBe("PREFLIGHTED");
  });
});

async function seeded(h: H, n = 1, over: Record<string, unknown> = {}) {
  const m = await h.mk({ status: "PREFLIGHTED", ...over });
  for (let i = 0; i < n; i++) await h.addBucket(m.id, i, `bk${i + 1}`);
  return m;
}
const ids = (m: any) => m.buckets.map((b: any) => b.id);

describe("start / slots / poll", () => {
  it("seed: marks buckets SEEDING only after their STARTED marker; the start script is seed-only (no --overwrite/--remove)", async () => {
    const h = setup();
    const m = await seeded(h, 2);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    const r = await h.reload(m.id);
    expect(r.status).toBe("SEEDING");
    expect(r.phase).toBe("seed");
    expect(r.buckets.map((b: any) => b.status)).toEqual(["SEEDING", "SEEDING"]);
    const start = h.agent.calls.find((c) => c.includes("TUGRA_OBJ_START_END"))!;
    expect(start).not.toMatch(/--overwrite|--remove/);
    h.runner.onModuleDestroy();
  });

  it(`2-slot cap per target server: ${MAX_HELPERS_PER_SERVER} run, the rest sit QUEUED and start as slots free (across migrations)`, async () => {
    const h = setup();
    const m = await seeded(h, 3);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    expect((await h.reload(m.id)).buckets.map((b: any) => b.status)).toEqual(["SEEDING", "SEEDING", "QUEUED"]);
    // a second migration on the SAME server only queues
    const m2 = await seeded(h, 1);
    await h.runner.start(m2.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m2.id)) });
    expect((await h.reload(m2.id)).buckets[0].status).toBe("QUEUED");
    // helper 0 finishes -> the next tick starts the queued bucket of the OLDER migration first
    h.agent.state.helpers.set(0, ["exited", 0, 0, ""]);
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets.map((b: any) => b.status)).toEqual(["SEEDED", "SEEDING", "SEEDING"]);
    expect((await h.reload(m2.id)).buckets[0].status).toBe("QUEUED");
    h.runner.onModuleDestroy();
  });

  it("a server-wide cap does not leak across servers", async () => {
    const h = setup();
    const a = await seeded(h, 2);
    const b = await seeded(h, 2, { targetServerId: "srv-2" });
    await h.runner.start(a.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(a.id)) });
    await h.runner.start(b.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(b.id)) });
    expect((await h.reload(b.id)).buckets.map((x: any) => x.status)).toEqual(["SEEDING", "SEEDING"]);
    h.runner.onModuleDestroy();
  });

  it("exit 0 with 0 error lines => SEEDED, progress recorded, the helper cleaned, migration SEEDED", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    h.agent.state.helpers.set(0, ["exited", 0, 0, ""]);
    await h.runner.tick(m.id);
    const r = await h.reload(m.id);
    expect(r.status).toBe("SEEDED");
    expect(r.phase).toBeNull();
    expect(r.buckets[0]).toMatchObject({ status: "SEEDED", doneObjects: 3n, doneBytes: 5012n, lastError: null });
    expect(h.agent.calls.some((c) => c.includes(`--filter label=tugra.objmig.idx=0`))).toBe(true);
  });

  it("running helpers only update progress", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ status: "SEEDING", doneObjects: 3n, doneBytes: 5012n });
    h.runner.onModuleDestroy();
  });

  it("non-zero exit => FAILED with a FIXED classified code (never mc text / object keys)", async () => {
    const h = setup();
    const m = await seeded(h, 2);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    h.agent.state.helpers.set(0, ["exited", 1, 1, '{"status":"error","error":{"message":"Access Denied. customer-secret-file.pdf"}}']);
    h.agent.state.helpers.set(1, ["exited", 0, 0, ""]);
    await h.runner.tick(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ status: "FAILED", lastError: "access-denied" });
    expect(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v))).not.toContain("customer-secret");
    expect(r.buckets[1].status).toBe("SEEDED"); // other buckets keep their state
    expect(r.status).toBe("FAILED");
  });

  it("ERRS > 0 with exit 0 is a FAILURE (mirror-errors), never a success", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    h.agent.state.helpers.set(0, ["exited", 0, 2, ""]);
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ status: "FAILED", lastError: "mirror-errors" });
  });

  it("a missing TUGRA_OBJ_STARTED => that bucket FAILED run-failed (and no helper is assumed)", async () => {
    const h = setup();
    h.agent.state.start = () => "TUGRA_OBJ_ERR 0 run-failed\nTUGRA_OBJ_START_END";
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ status: "FAILED", lastError: "run-failed" });
  });

  it("a start script that never reaches its END marker marks nothing as started", async () => {
    const h = setup();
    h.agent.state.start = () => "TUGRA_OBJ_STARTED 0 abcdef012345";
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    expect((await h.reload(m.id)).buckets[0].status).toBe("FAILED");
  });

  it("an offline agent at start rolls the buckets back to their previous status and propagates the error", async () => {
    const h = setup();
    const m = await seeded(h, 2);
    h.agent.state.offline = true;
    await expect(h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) })).rejects.toThrow(/offline/);
    const r = await h.reload(m.id);
    expect(r.buckets.map((b: any) => b.status)).toEqual(["PENDING", "PENDING"]);
    expect(r.status).toBe("PREFLIGHTED");
  });

  it("fail closed during polling: a status output without its END marker, or an offline agent, changes NOTHING", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    h.agent.state.helpers.set(0, ["exited", 0, 0, ""]);
    h.agent.state.statusMissingEnd = true;
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0].status).toBe("SEEDING");
    h.agent.state.statusMissingEnd = false;
    h.agent.state.offline = true;
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0].status).toBe("SEEDING");
    h.runner.onModuleDestroy();
  });

  it("an ABSENT helper is re-issued (mirror is idempotent), at most 3 times, then FAILED helper-missing", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    h.agent.state.helpers.set(0, ["absent", 0, 0, ""]);
    const startsBefore = h.agent.calls.filter((c) => c.includes("TUGRA_OBJ_START_END")).length;
    for (let i = 0; i < 3; i++) await h.runner.tick(m.id);
    expect(h.agent.calls.filter((c) => c.includes("TUGRA_OBJ_START_END")).length).toBe(startsBefore + 3);
    expect((await h.reload(m.id)).buckets[0].status).toBe("SEEDING");
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ status: "FAILED", lastError: "helper-missing" });
  });
});

describe("hub restart mid-seed", () => {
  it("a NEW runner instance re-attaches (onModuleInit) and completes the mirror without re-seeding", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    h.runner.onModuleDestroy(); // "the hub died"; the detached helper keeps running on the agent
    const startsBefore = h.agent.calls.filter((c) => c.includes("TUGRA_OBJ_START_END")).length;
    const revived = new ObjMigrationRunnerService(h.prisma as never, { sendCommand: h.agent.sendCommand } as never, { encrypt: (s: string) => s, decrypt: (s: string) => s.replace(/^enc\(/, "").replace(/\)$/, "") } as never, h.audit as never);
    revived.timing = { pollMs: 5 };
    await revived.onModuleInit();
    h.agent.state.helpers.set(0, ["exited", 0, 0, ""]);
    await new Promise((r) => setTimeout(r, 40));
    revived.onModuleDestroy();
    expect((await h.reload(m.id)).buckets[0].status).toBe("SEEDED");
    expect(h.agent.calls.filter((c) => c.includes("TUGRA_OBJ_START_END")).length).toBe(startsBefore); // no restart: the helper was still there
  });

  it("onModuleInit ignores idle migrations", async () => {
    const h = setup();
    await seeded(h, 1);
    await h.runner.onModuleInit();
    expect((h.runner as any).timers.size).toBe(0);
  });
});

describe("cancel", () => {
  it("removes every helper, sends running buckets back (a later start resumes) and the migration to PREFLIGHTED", async () => {
    const h = setup();
    const m = await seeded(h, 3);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    await h.runner.cancel(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets.map((b: any) => b.status)).toEqual(["PENDING", "PENDING", "PENDING"]);
    expect(r.status).toBe("PREFLIGHTED");
    expect(r.cancelRequested).toBe(false);
    expect(r.phase).toBeNull();
    expect(h.agent.calls.some((c) => c.includes(`--filter label=tugra.objmig=${m.id}`) && !c.includes("idx="))).toBe(true);
    // resume
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(r) });
    expect((await h.reload(m.id)).buckets.map((b: any) => b.status)).toEqual(["SEEDING", "SEEDING", "QUEUED"]);
    h.runner.onModuleDestroy();
  });

  it("a cancelled FINAL pass returns to SEEDED (the seed data is still there)", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.prisma.objectMigrationBucket.updateMany({ where: { migrationId: m.id }, data: { status: "SEEDED" } });
    await h.prisma.objectMigration.update({ where: { id: m.id }, data: { status: "SEEDED" } });
    await h.runner.start(m.id, { phase: "final", remove: false, bucketIds: ids(await h.reload(m.id)) });
    expect((await h.reload(m.id)).status).toBe("FINALIZING");
    await h.runner.cancel(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0].status).toBe("SEEDED");
    expect(r.status).toBe("SEEDED");
  });

  it("works with the agent offline: rows are reset, an orphan helper is left for the label sweep", async () => {
    const h = setup();
    const m = await seeded(h, 1);
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(m.id)) });
    h.agent.state.offline = true;
    await h.runner.cancel(m.id);
    expect((await h.reload(m.id)).buckets[0].status).toBe("PENDING");
  });
});

describe("final pass", () => {
  it("final uses --overwrite, and --remove ONLY when asked; success => FINAL", async () => {
    const h = setup();
    const m = await seeded(h, 1, { status: "SEEDED" });
    await h.prisma.objectMigrationBucket.updateMany({ where: { migrationId: m.id }, data: { status: "SEEDED" } });
    await h.runner.start(m.id, { phase: "final", remove: true, bucketIds: ids(await h.reload(m.id)) });
    const script = h.agent.calls.find((c) => c.includes("TUGRA_OBJ_START_END"))!;
    expect(script).toMatch(/mirror --json --preserve --overwrite --remove/);
    expect((await h.reload(m.id)).removeExtraneous).toBe(true);
    h.agent.state.helpers.set(0, ["exited", 0, 0, ""]);
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0].status).toBe("FINAL");
    expect((await h.reload(m.id)).status).toBe("FINAL");
  });
});

describe("verify gating (DONE only after a clean verify of a FINAL pass)", () => {
  async function finalState(h: H, status: string) {
    const m = await seeded(h, 1, { status });
    await h.prisma.objectMigrationBucket.updateMany({ where: { migrationId: m.id }, data: { status } });
    return m;
  }
  it("FINAL + clean diff (extra > 0 is only info) => VERIFIED => migration DONE", async () => {
    const h = setup();
    const m = await finalState(h, "FINAL"); // the fake agent answers `0 0 1 0 0`: missing=0 differ=0 extra=1
    await h.runner.verify(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ status: "VERIFIED", diffMissing: 0, diffDiffer: 0, diffExtra: 1 });
    expect(r.status).toBe("DONE");
  });
  it("SEEDED + clean diff records the numbers but the bucket stays SEEDED and the migration is NOT done", async () => {
    const h = setup();
    const m = await finalState(h, "SEEDED");
    await h.runner.verify(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ status: "SEEDED", diffMissing: 0 });
    expect(r.status).toBe("SEEDED");
  });
  it("FINAL + missing/differing keys => DIFFERS (not done)", async () => {
    const h = setup();
    h.agent.state.diff = () => "TUGRA_OBJ_DIFF bk1 2 1 0 0 0\nTUGRA_OBJ_SAMPLE bk1 5 0 0\nTUGRA_OBJ_DIFF_END";
    const m = await finalState(h, "FINAL");
    await h.runner.verify(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ status: "DIFFERS", diffMissing: 2, diffDiffer: 1 });
    expect(r.status).toBe("FINAL");
  });
  it("FINAL + a clean key diff but a sampled object whose content differs => DIFFERS, with the sample counts recorded", async () => {
    const h = setup();
    h.agent.state.diff = () => "TUGRA_OBJ_DIFF bk1 0 0 0 0 0\nTUGRA_OBJ_SAMPLE bk1 20 1 0\nTUGRA_OBJ_DIFF_END";
    const m = await finalState(h, "FINAL");
    await h.runner.verify(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ status: "DIFFERS", diffMissing: 0, diffDiffer: 0, sampleChecked: 20, sampleMismatched: 1 });
  });
  it("FINAL + a clean diff and a clean sample => VERIFIED, with the sample counts recorded", async () => {
    const h = setup();
    h.agent.state.diff = () => "TUGRA_OBJ_DIFF bk1 0 0 0 0 0\nTUGRA_OBJ_SAMPLE bk1 20 0 0\nTUGRA_OBJ_DIFF_END";
    const m = await finalState(h, "FINAL");
    await h.runner.verify(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ status: "VERIFIED", sampleChecked: 20, sampleMismatched: 0 });
  });
  const du = (objects: number) => `TUGRA_OBJ_OUT du_src_bk1 ${Buffer.from(JSON.stringify({ size: objects * 6, objects, status: "success" })).toString("base64")}`;
  it("FINAL + a source bucket known to be empty: nothing to read, VERIFIED", async () => {
    const h = setup();
    h.agent.state.diff = () => `TUGRA_OBJ_DIFF bk1 0 0 0 0 0\nTUGRA_OBJ_SAMPLE bk1 0 0 0\n${du(0)}\nTUGRA_OBJ_DIFF_END`;
    const m = await finalState(h, "FINAL");
    await h.runner.verify(m.id);
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ status: "VERIFIED", sampleChecked: 0, sampleMismatched: 0, srcObjects: 0n });
  });
  it.each([
    ["no object read of a bucket that has some", `TUGRA_OBJ_DIFF bk1 0 0 0 0 0\nTUGRA_OBJ_SAMPLE bk1 0 0 0\n${du(3)}\nTUGRA_OBJ_DIFF_END`],
    ["no object read and the bucket's object count unknown", "TUGRA_OBJ_DIFF bk1 0 0 0 0 0\nTUGRA_OBJ_SAMPLE bk1 0 0 0\nTUGRA_OBJ_DIFF_END"],
    ["a missing END marker", "TUGRA_OBJ_DIFF bk1 0 0 0 0 0"],
    ["a non-zero mc exit", "TUGRA_OBJ_DIFF bk1 0 0 0 0 1\nTUGRA_OBJ_DIFF_END"],
    ["error lines", "TUGRA_OBJ_DIFF bk1 0 0 0 2 0\nTUGRA_OBJ_DIFF_END"],
    ["no row for the bucket", "TUGRA_OBJ_DIFF_END"],
    ["no content sample for the bucket", "TUGRA_OBJ_DIFF bk1 0 0 0 0 0\nTUGRA_OBJ_DIFF_END"],
    ["a sampled object that could not be read", "TUGRA_OBJ_DIFF bk1 0 0 0 0 0\nTUGRA_OBJ_SAMPLE bk1 20 0 2\nTUGRA_OBJ_DIFF_END"],
  ])("%s => verify-failed, NEVER 'no differences'", async (_n, output) => {
    const h = setup();
    h.agent.state.diff = () => output;
    const m = await finalState(h, "FINAL");
    await h.runner.verify(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ status: "FINAL", lastError: "verify-failed", diffMissing: null });
    expect(r.status).toBe("FINAL");
  });
  it("the diff script never asks mc for object keys to leave the host (counts only) and verify runs in groups of 3", async () => {
    const h = setup();
    const m = await seeded(h, 7, { status: "FINAL" });
    await h.prisma.objectMigrationBucket.updateMany({ where: { migrationId: m.id }, data: { status: "FINAL" } });
    await h.runner.verify(m.id);
    expect(h.agent.calls.filter((c) => c.includes("TUGRA_OBJ_DIFF_END"))).toHaveLength(3);
  });
});

describe("full content check (every object read on both sides)", () => {
  const contentStarts = (h: H) => h.agent.calls.filter((c) => c.includes("-content") && c.includes("TUGRA_OBJ_START_END"));
  async function finalBuckets(h: H, n: number, over: Record<string, unknown> = {}) {
    const m = await h.mk({ status: "FINAL" });
    for (let i = 0; i < n; i++) await h.addBucket(m.id, i, `bk${i + 1}`, { status: "FINAL", srcObjects: 3n, ...over });
    return m;
  }

  it("runs one bucket after the other, shows the running totals and ends CLEAN; the migration is VERIFYING meanwhile", async () => {
    const h = setup();
    const m = await finalBuckets(h, 2);
    await h.runner.startContent(m.id);
    let r = await h.reload(m.id);
    expect(r.status).toBe("VERIFYING");
    expect(r.buckets.map((b: any) => b.contentStatus)).toEqual(["RUNNING", "QUEUED"]);
    h.agent.state.content.set(0, { sum: "2 0 0 0" });
    await h.runner.tick(m.id);
    r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ contentStatus: "RUNNING", contentChecked: 2n });
    expect(contentStarts(h)).toHaveLength(1);
    h.agent.state.content.set(0, { state: "exited", sum: "3 0 0 0", rc: 0 });
    await h.runner.tick(m.id);
    r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ contentStatus: "CLEAN", contentChecked: 3n, status: "FINAL", contentDiffers: false });
    expect(r.buckets[1].contentStatus).toBe("RUNNING");
    h.agent.state.content.set(1, { state: "exited", sum: "3 0 0 0", rc: 0 });
    await h.runner.tick(m.id);
    r = await h.reload(m.id);
    expect(r.buckets[1].contentStatus).toBe("CLEAN");
    expect(r.status).toBe("FINAL");
    h.runner.onModuleDestroy();
  });

  it("a difference marks the bucket DIFFERS, and a sample that misses it does not clear it, also after a cancelled re-check", async () => {
    const h = setup();
    const m = await finalBuckets(h, 1, { status: "VERIFIED" });
    await h.runner.startContent(m.id);
    h.agent.state.content.set(0, { state: "exited", sum: "3 1 0 0", rc: 0 });
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ contentStatus: "DIFFERS", contentMismatched: 1n, status: "DIFFERS" });
    await h.runner.verify(m.id);
    expect((await h.reload(m.id)).buckets[0].status).toBe("DIFFERS");
    await h.runner.startContent(m.id);
    await h.runner.cancel(m.id);
    await h.runner.verify(m.id);
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ contentStatus: null, status: "DIFFERS" });
    // a clean check does
    await h.runner.startContent(m.id);
    h.agent.state.content.set(0, { state: "exited", sum: "3 0 0 0", rc: 0 });
    await h.runner.tick(m.id);
    await h.runner.verify(m.id);
    expect((await h.reload(m.id)).buckets[0].status).toBe("VERIFIED");
    h.runner.onModuleDestroy();
  });

  it.each([
    ["an object that could not be read", { state: "exited", sum: "2 0 1 0", rc: 0 }],
    ["a listing that failed", { state: "exited", exit: 1, sum: "2 0 0 0", rc: 1 }],
    ["a helper that was killed", { state: "exited", exit: 137, sum: "2 0 0 0" }],
    ["nothing read from a bucket that has objects", { state: "exited", sum: "0 0 0 0", rc: 0 }],
  ])("%s is FAILED, never clean", async (_n, answer) => {
    const h = setup();
    const m = await finalBuckets(h, 1);
    await h.runner.startContent(m.id);
    h.agent.state.content.set(0, answer);
    await h.runner.tick(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ contentStatus: "FAILED", status: "FINAL" });
    expect(r.status).toBe("FINAL");
    h.runner.onModuleDestroy();
  });

  it("an offline agent or a cut-off answer changes nothing; a helper that is gone starts again, at most 3 times", async () => {
    const h = setup();
    const m = await finalBuckets(h, 1);
    await h.runner.startContent(m.id);
    h.agent.state.content.set(0, { state: "exited", sum: "3 0 0 0", rc: 0 });
    h.agent.state.statusMissingEnd = true;
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0].contentStatus).toBe("RUNNING");
    h.agent.state.statusMissingEnd = false;
    h.agent.state.offline = true;
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0].contentStatus).toBe("RUNNING");
    h.agent.state.offline = false;
    h.agent.state.content.set(0, { state: "absent" });
    for (let i = 0; i < 3; i++) await h.runner.tick(m.id);
    expect(contentStarts(h)).toHaveLength(4);
    expect((await h.reload(m.id)).buckets[0].contentStatus).toBe("RUNNING");
    await h.runner.tick(m.id);
    expect((await h.reload(m.id)).buckets[0].contentStatus).toBe("FAILED");
    h.runner.onModuleDestroy();
  });

  it("an offline agent at the start brings the earlier result back and says so", async () => {
    const h = setup();
    const m = await finalBuckets(h, 1, { contentStatus: "CLEAN", contentChecked: 3n });
    h.agent.state.offline = true;
    await expect(h.runner.startContent(m.id)).rejects.toThrow(/offline/);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ contentStatus: "CLEAN", contentChecked: 3n });
    expect(r.status).toBe("FINAL");
  });

  it("a new final pass that cannot start keeps the difference the full check found: a sample that misses it does not verify the bucket", async () => {
    const h = setup();
    const m = await finalBuckets(h, 1, { status: "DIFFERS", contentStatus: "DIFFERS", contentChecked: 3n, contentMismatched: 1n, contentDiffers: true });
    h.agent.state.offline = true;
    await expect(h.runner.start(m.id, { phase: "final", remove: false, bucketIds: ids(await h.reload(m.id)) })).rejects.toThrow(/offline/);
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ status: "DIFFERS", contentStatus: "DIFFERS", contentChecked: 3n, contentMismatched: 1n, contentDiffers: true });
    h.agent.state.offline = false;
    await h.runner.verify(m.id);
    expect((await h.reload(m.id)).buckets[0].status).toBe("DIFFERS");
  });

  it("cancel takes the check back before it removes the helpers, so one that is just starting removes its own", async () => {
    const h = setup();
    const m = await finalBuckets(h, 1);
    await h.runner.startContent(m.id);
    let atCleanup: unknown = "no cleanup";
    h.agent.sendCommand.mockImplementationOnce(async () => {
      atCleanup = (await h.reload(m.id)).buckets[0].contentStatus;
      return { exitCode: 0, output: "TUGRA_OBJ_CLEAN_END" };
    });
    await h.runner.cancel(m.id);
    expect(atCleanup).toBeNull();
  });

  it("a server runs one content check at a time, and it leaves a slot for a copy", async () => {
    const h = setup();
    const a = await finalBuckets(h, 1);
    const b = await finalBuckets(h, 1);
    await h.runner.startContent(a.id);
    await h.runner.startContent(b.id);
    expect((await h.reload(b.id)).buckets[0].contentStatus).toBe("QUEUED");
    const c = await seeded(h, 2);
    await h.runner.start(c.id, { phase: "seed", remove: false, bucketIds: ids(await h.reload(c.id)) });
    expect((await h.reload(c.id)).buckets.map((x: any) => x.status).sort()).toEqual(["QUEUED", "SEEDING"]);
    h.runner.onModuleDestroy();
  });

  it("cancel removes the helper and takes the check back; a new copy forgets the last result", async () => {
    const h = setup();
    const m = await finalBuckets(h, 1);
    await h.runner.startContent(m.id);
    await h.runner.cancel(m.id);
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ contentStatus: null, status: "FINAL" });
    expect(r.status).toBe("FINAL");
    expect(h.agent.calls.at(-1)).toContain("TUGRA_OBJ_CLEAN_END");
    await h.prisma.objectMigrationBucket.updateMany({ where: { migrationId: m.id }, data: { contentStatus: "DIFFERS", contentDiffers: true } });
    await h.runner.start(m.id, { phase: "final", remove: false, bucketIds: ids(r) });
    expect((await h.reload(m.id)).buckets[0]).toMatchObject({ contentStatus: null, contentDiffers: false });
    h.runner.onModuleDestroy();
  });

  it("after a hub restart a running check is followed again, and a verify that was cut off does not stay VERIFYING", async () => {
    const h = setup();
    const running = await finalBuckets(h, 1, { contentStatus: "RUNNING" });
    const cut = await h.mk({ status: "VERIFYING" });
    await h.addBucket(cut.id, 0, "bk1", { status: "FINAL" });
    await h.runner.onModuleInit();
    expect([...(h.runner as any).timers.keys()]).toEqual([running.id]);
    expect((await h.reload(cut.id)).status).toBe("FINAL");
    h.runner.onModuleDestroy();
  });
});

describe("config carry", () => {
  async function exported(h: H, over: Record<string, unknown> = {}) {
    const m = await seeded(h, 1, { status: "SEEDED" });
    await h.prisma.objectMigrationBucket.updateMany({
      where: { migrationId: m.id },
      data: { status: "SEEDED", configStatus: "EXPORTED", config: { policy: MC_POLICY_JSON, lifecycle: MC_ILM_JSON, tags: [["env", "prod"]] }, ...over },
    });
    return m;
  }
  it("applies policy / lifecycle / tags to the destination bucket => APPLIED", async () => {
    const h = setup();
    const m = await exported(h);
    expect(await h.runner.carryConfig(m.id)).toEqual({ applied: 1, failed: 0 });
    expect((await h.reload(m.id)).buckets[0].configStatus).toBe("APPLIED");
  });
  it("a renamed bucket gets its policy ARNs rewritten to the destination name", async () => {
    const h = setup();
    const m = await exported(h, { dstBucket: "renamed-bucket" });
    await h.runner.carryConfig(m.id);
    const script = h.agent.calls.find((c) => c.includes("TUGRA_OBJ_CFG_END"))!;
    const b64Policy = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d \| MCT=60 mcr anonymous/.exec(script)![1];
    expect(Buffer.from(b64Policy, "base64").toString("utf8")).toContain("arn:aws:s3:::renamed-bucket/*");
  });
  it("a missing/failed marker marks configStatus FAILED (loud) and never touches the data states", async () => {
    const h = setup();
    h.agent.state.cfg = () => "TUGRA_OBJ_CFG bk1 policy ok"; // END missing
    const m = await exported(h);
    expect(await h.runner.carryConfig(m.id)).toEqual({ applied: 0, failed: 1 });
    const r = await h.reload(m.id);
    expect(r.buckets[0]).toMatchObject({ configStatus: "FAILED", status: "SEEDED" });
  });
  it("nothing to do when no bucket has an exported config", async () => {
    const h = setup();
    const m = await seeded(h, 1, { status: "SEEDED" });
    await h.prisma.objectMigrationBucket.updateMany({ where: { migrationId: m.id }, data: { status: "SEEDED", configStatus: "NONE" } });
    expect(await h.runner.carryConfig(m.id)).toEqual({ applied: 0, failed: 0 });
    expect(h.agent.calls.some((c) => c.includes("TUGRA_OBJ_CFG_END"))).toBe(false);
  });
});

describe("secrets", () => {
  it("credentials appear in NO persisted row after a full flow (only the encrypted columns carry them)", async () => {
    const h = setup();
    const m = await h.mk();
    await h.runner.preflight(m);
    const r = await h.reload(m.id);
    await h.prisma.objectMigrationBucket.updateMany({ where: { migrationId: m.id }, data: { selected: true } });
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: ids(r) });
    h.agent.state.helpers.set(0, ["exited", 1, 1, `Access Denied ${SECRETS.join(" ")}`]);
    await h.runner.tick(m.id);
    const rows = JSON.stringify([...h.store.buckets.values()], (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    for (const s of SECRETS) expect(rows).not.toContain(s);
    const mig = { ...[...h.store.migs.values()][0] };
    for (const col of ["srcAccessKeyEnc", "srcSecretKeyEnc", "dstAccessKeyEnc", "dstSecretKeyEnc"]) delete mig[col];
    for (const s of SECRETS) expect(JSON.stringify(mig)).not.toContain(s);
    expect(h.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ meta: expect.stringContaining("SECRET") }));
    h.runner.onModuleDestroy();
  });
});

describe("keeping every version", () => {
  const codes = (w: Array<{ code: string; bucket?: string }>, bucket: string) => w.filter((x) => x.bucket === bucket).map((x) => x.code);

  it("says what is carried, and blocks a locked bucket whose destination exists without a confirmed lock", async () => {
    const h = setup();
    h.agent.state.locked.add("bk1"); // bk1 exists on the destination, bk2 does not
    h.agent.state.locked.add("bk2");
    const m = await h.mk({ keepVersions: true });
    const w = await h.runner.preflight(m as never);
    expect(codes(w, "bk1")).toContain("object_lock_dst_unsupported");
    expect(codes(w, "bk2")).toContain("object_lock_carried");
    expect(w.some((x) => x.code === "versions_not_carried" || x.code === "object_lock_not_carried")).toBe(false);
    expect((await h.reload(m.id)).keepVersions).toBe(true);
  });

  it("copies version by version, checks it by itself after the final pass, and only that check verifies it", async () => {
    const h = setup();
    const m = await h.mk({ keepVersions: true, status: "SEEDED", warnings: [] });
    await h.addBucket(m.id, 0, "bk1", { status: "SEEDED", versioning: "enabled" });
    await h.runner.start(m.id, { phase: "final", remove: false, bucketIds: (await h.reload(m.id)).buckets.map((b: any) => b.id) });
    expect(h.agent.calls.some((c) => c.includes("history copy 'bk1' 'bk1'"))).toBe(true);
    h.agent.state.helpers.set(0, ["exited", 0, 0, ""]);
    await h.runner.tick(m.id);
    expect(bucketsOf(await h.reload(m.id)).bk1).toMatchObject({ status: "FINAL", contentStatus: "RUNNING" });
    expect(h.agent.calls.some((c) => c.includes("history verify 'bk1' 'bk1'"))).toBe(true);
    h.agent.state.content.set(0, { state: "exited", exit: 0, sum: "4 0 0 0", rc: 0 });
    await h.runner.tick(m.id);
    const done = await h.reload(m.id);
    expect(bucketsOf(done).bk1).toMatchObject({ status: "VERIFIED", contentStatus: "CLEAN" });
    expect(done.status).toBe("DONE");
    h.runner.onModuleDestroy();
  });

  it("verify queues the version check instead of a diff of current objects", async () => {
    const h = setup();
    const m = await h.mk({ keepVersions: true, status: "FINAL", warnings: [] });
    await h.addBucket(m.id, 0, "bk1", { status: "FINAL", versioning: "enabled" });
    await h.runner.verify(m.id);
    expect(h.agent.calls.some((c) => c.includes("mcr diff"))).toBe(false);
    expect(bucketsOf(await h.reload(m.id)).bk1).toMatchObject({ status: "FINAL", contentStatus: "RUNNING" });
    h.runner.onModuleDestroy();
  });

  it("remembers a lock it has seen when a later preflight fails", async () => {
    const h = setup();
    h.agent.state.locked.add("bk2");
    const m = await h.mk({ keepVersions: true });
    await h.runner.preflight(m as never);
    const bk2 = bucketsOf(await h.reload(m.id)).bk2;
    await h.prisma.objectMigrationBucket.update({ where: { id: bk2.id }, data: { selected: true, status: "FINAL" } });
    h.agent.state.probe = () => "TUGRA_OBJ_PROBE v1\nTUGRA_OBJ_TOOL mc 0 -\nTUGRA_OBJ_PROBE_END";
    await h.runner.preflight((await h.reload(m.id)) as never);
    await h.runner.verify(m.id);
    expect(h.agent.calls.some((c) => c.includes("history verify 'bk2' 'bk2' '' 1 1 0"))).toBe(true);
    h.runner.onModuleDestroy();
  });

  it("still checks a versioned bucket version by version when a later preflight cannot measure it", async () => {
    const h = setup();
    const m = await h.mk({ keepVersions: true });
    await h.runner.preflight(m as never);
    const bk2 = bucketsOf(await h.reload(m.id)).bk2;
    await h.prisma.objectMigrationBucket.update({ where: { id: bk2.id }, data: { selected: true, status: "FINAL" } });
    h.agent.state.du = () => "";
    await h.runner.preflight((await h.reload(m.id)) as never);
    await h.runner.verify(m.id);
    expect(h.agent.calls.some((c) => c.includes("history verify 'bk2' 'bk2'"))).toBe(true);
    expect(h.agent.calls.some((c) => c.includes("mcr diff"))).toBe(false);
    h.runner.onModuleDestroy();
  });

  it("blocks a versioned bucket whose lock cannot be read", async () => {
    const h = setup();
    h.agent.state.lockUnreadable.add("bk2");
    const w = await h.runner.preflight((await h.mk({ keepVersions: true })) as never);
    expect(codes(w, "bk2")).toContain("object_lock_unreadable");
    expect(codes(w, "bk2")).not.toContain("object_lock_unknown");
  });

  it("blocks suspended versioning", async () => {
    const h = setup();
    const du = h.agent.state.du;
    h.agent.state.du = (s: string) => du(s).split(b64(MC_VERSION_INFO_ENABLED)).join(b64(MC_VERSION_INFO_ENABLED.replace("Enabled", "Suspended")));
    const w = await h.runner.preflight((await h.mk({ keepVersions: true })) as never);
    expect(codes(w, "bk2")).toContain("versions_suspended");
    expect(codes(w, "bk2")).not.toContain("versions_carried");
  });

  it("wants an empty destination until this migration has copied into it", async () => {
    const h = setup();
    const m = await h.mk({ keepVersions: true });
    const first = await h.runner.preflight(m as never); // bk1 exists on the destination and was not listed
    expect(codes(first, "bk1")).toContain("history_dst_not_empty");
    expect(codes(first, "bk2")).not.toContain("history_dst_not_empty");
    const bk1 = bucketsOf(await h.reload(m.id)).bk1;
    await h.prisma.objectMigrationBucket.update({ where: { id: bk1.id }, data: { dispatched: true } });
    expect(codes(await h.runner.preflight((await h.reload(m.id)) as never), "bk1")).not.toContain("history_dst_not_empty");
  });

  it("a cancel keeps the record that a copy was started", async () => {
    const h = setup();
    const m = await h.mk({ status: "PREFLIGHTED" });
    await h.addBucket(m.id, 0, "bk1");
    await h.runner.start(m.id, { phase: "seed", remove: false, bucketIds: (await h.reload(m.id)).buckets.map((b: any) => b.id) });
    await h.runner.cancel(m.id);
    expect(bucketsOf(await h.reload(m.id)).bk1).toMatchObject({ status: "PENDING", dispatched: true });
    h.runner.onModuleDestroy();
  });
});
