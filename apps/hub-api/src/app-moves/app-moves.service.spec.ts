import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AGENT_FEATURE_HUB_ORIGIN_ENV } from "@tugra/shared";
import { AppMovesService } from "./app-moves.service";
import { MovePreflightService } from "./move-preflight.service";
import { DOCKER_ROOT, MOVE_STAGING_ROOT } from "./app-move-scripts";
import { fitAnswer, isFitScript } from "./testing/fit-answers";

const APP = {
  id: "capp", teamId: "t1", environmentId: "env1", name: "blog", source: "IMAGE", serverId: "s1", status: "RUNNING", clusterId: null, isPreview: false,
  dbNetwork: false, hostPort: null, extraPorts: null, portMappings: null, containerAlias: null, networkAliases: [], networks: [], volumes: [{ name: "data", path: "/data" }],
  composeFile: null, configMounts: null, templateSlug: null, hostMounts: null, gpus: null, cpusetCpus: null, allowPrivilegedDockerOptions: false, domain: null,
  domainKind: "none", certType: "http", tunnelExposed: false, certPem: null, pushToRegistry: false, buildServerId: null, extraDomains: [], envEnc: null, env: {},
  image: "nginx:1", registryAuthEnc: null, dnsChallenge: false, gitUrl: null, gitBranch: "main", gitTokenEnc: null, gitSshKeyEnc: null, gitSourceId: null, composePath: null,
};
const srv = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, teamId: "t1", publicIp: id === "s1" ? "1.2.3.4" : "5.6.7.8", publicIpv6: null, wildcardDomain: null, magicSuffix: null, proxyBind: "all", cpuCores: 8,
  gpuInventory: null, swarmRole: null, capabilities: ["deploy", "backup"], agentVersion: "0.1.0-beta.89", arch: "amd64", dnsProvider: null, dnsCredsEnc: null, memTotalBytes: null, ...over,
});

const PROBE_OUT = (vol: string, kb: number) =>
  [
    `TUGRA_DF ${DOCKER_ROOT} 100000000 1`,
    `TUGRA_DF ${MOVE_STAGING_ROOT} 100000000 2`,
    "TUGRA_TOOL curl 1", "TUGRA_TOOL split 1", "TUGRA_TOOL sha256sum 1", "TUGRA_TOOL gzip 1", "TUGRA_TOOL helper 1",
    `TUGRA_VOL ${vol} EXISTS ${kb} -`,
    "TUGRA_PORT 22",
    "TUGRA_PROBE_END",
  ].join("\n");
const TARGET_PROBE = (vol: string) =>
  [
    `TUGRA_DF ${DOCKER_ROOT} 100000000 1`, `TUGRA_DF ${MOVE_STAGING_ROOT} 100000000 2`,
    "TUGRA_TOOL curl 1", "TUGRA_TOOL split 1", "TUGRA_TOOL sha256sum 1", "TUGRA_TOOL gzip 1", "TUGRA_TOOL helper 1",
    `TUGRA_VOL ${vol} ABSENT`, "TUGRA_PORT 22", "TUGRA_PROBE_END",
  ].join("\n");

const LINK_SHA = "c".repeat(64);

function make(opts: { moveRow?: Record<string, unknown>; deployCount?: jest.Mock; decrypt?: (s: string) => string; gitSources?: { cloneToken: jest.Mock }; frozenPlan?: Record<string, unknown>; servers?: Record<string, Record<string, unknown>>; transfer?: jest.Mock; app?: Record<string, unknown> | null; perms?: Set<string>; member?: boolean; targetTeam?: string; owner?: boolean; send?: jest.Mock; online?: Record<string, boolean>; supports?: boolean; moves?: Record<string, unknown>[]; importTasks?: Record<string, unknown>[] } = {}) {
  const app = opts.app === undefined ? APP : opts.app && { ...APP, ...opts.app };
  const servers: Record<string, ReturnType<typeof srv>> = { s1: srv("s1", opts.servers?.s1), s2: srv("s2", { teamId: opts.targetTeam ?? "t1", ...opts.servers?.s2 }) };
  const prisma = {
    application: { findUnique: jest.fn().mockResolvedValue(app), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    server: { findUnique: jest.fn(({ where }: { where: { id: string } }) => Promise.resolve(servers[where.id] ?? null)) },
    user: { findUnique: jest.fn().mockResolvedValue({ isInstanceOwner: !!opts.owner }) },
    appDatabaseLink: { count: jest.fn().mockResolvedValue(0) },
    rolloutTarget: { count: jest.fn().mockResolvedValue(0) },
    deployment: { count: opts.deployCount ?? jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue({ commitSha: "abcdef0123456789abcdef0123456789abcdef01" }) },
    bulkTask: { findMany: jest.fn().mockResolvedValue(opts.importTasks ?? []) },
    appMove: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(async () => (opts.frozenPlan || opts.moveRow ? { plan: opts.frozenPlan ?? {}, cancelRequested: false, deadlineAt: null, phase: "PRECHECK", ...opts.moveRow } : null)),
      findMany: jest.fn().mockResolvedValue(opts.moves ?? []),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "mvNEW", createdAt: new Date(), ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
    },
    database: { findMany: jest.fn().mockResolvedValue([]) },
    volumeBackup: { findMany: jest.fn().mockResolvedValue([]) },
    backupDestination: { findMany: jest.fn().mockResolvedValue([]) },
    domain: { count: jest.fn().mockResolvedValue(0) },
    appServiceDomain: { count: jest.fn().mockResolvedValue(0) },
    environment: { findUnique: jest.fn().mockResolvedValue({ id: "env1", projectId: "p1" }) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: undefined as unknown as jest.Mock,
  };
  prisma.$transaction = jest.fn((cb: (tx: unknown) => unknown) => cb(prisma));

  const perms = opts.perms ?? new Set(["apps:config", "apps:deploy", "backups"]);
  const access = {
    requirePermission: jest.fn(async (_u: string, _t: string, p: string) => {
      if (!perms.has(p)) throw new ForbiddenException("insufficient permission for this team");
    }),
    teamRole: jest.fn().mockResolvedValue(opts.member === false ? null : "VIEWER"),
    requireResourceAccess: jest.fn().mockResolvedValue(undefined),
    membershipPermissions: jest.fn().mockResolvedValue(perms),
  };
  const online = opts.online ?? { s1: true, s2: true };
  const send =
    opts.send ??
    jest.fn(async (id: string, script: string) => {
      if (script.includes("head -c")) return { exitCode: 0, output: `TUGRA_VX_PART 16777216 ${LINK_SHA}\n` }; // link-probe file on the source
      if (script.includes("TUGRA_VX_CLEANUP_DONE")) return { exitCode: 0, output: "TUGRA_VX_CLEANUP_DONE\n" };
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script) };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
  const transfers = { transfer: opts.transfer ?? jest.fn().mockResolvedValue({ ok: true, bytes: 16777216 }) };
  const agentWs = {
    isOnline: jest.fn((id: string) => online[id] ?? false),
    agentSupports: jest.fn((_id: string, f: string) => f === AGENT_FEATURE_HUB_ORIGIN_ENV && opts.supports !== false),
    sendCommand: send,
  };
  const crypto = { decrypt: opts.decrypt ?? ((s: string) => s) };
  const config = { get: (k: string) => ({ MOVE_PART_MIB: 64, TUGRA_HOSTPORT_MIN: 20000, TUGRA_HOSTPORT_MAX: 45000, MAGIC_DOMAIN_SUFFIX: "sslip.io" } as Record<string, unknown>)[k] };
  const apps = { moveBuildPlan: jest.fn(async () => ({ git: true, pin: { sha: "abcdef0123456789abcdef0123456789abcdef01", message: null }, prebuild: true })) };
  const pre = new MovePreflightService(prisma as never, agentWs as never, crypto as never, config as never, transfers as never, opts.gitSources as never, apps as never);
  pre.retryDelayMs = 0;
  const runner = { run: jest.fn().mockResolvedValue(undefined), requestCancel: jest.fn() };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new AppMovesService(prisma as never, access as never, audit as never, pre, runner as never, agentWs as never);
  return { svc, pre, prisma, access, agentWs, send, transfers, runner, audit, apps };
}

const input = { targetServerId: "s2", acknowledge: {}, probeLink: false } as never;

describe("AppMovesService.preflight — authorization", () => {
  it("a team member without apps:config / apps:deploy / backups is refused (403) and nothing is probed", async () => {
    for (const missing of ["apps:config", "apps:deploy", "backups"]) {
      const perms = new Set(["apps:config", "apps:deploy", "backups"]);
      perms.delete(missing);
      const t = make({ perms });
      await expect(t.svc.preflight("u1", "capp", input)).rejects.toBeInstanceOf(ForbiddenException);
      expect(t.send).not.toHaveBeenCalled();
    }
  });

  it("a reader (no write permissions at all) gets 403", async () => {
    const t = make({ perms: new Set() });
    await expect(t.svc.preflight("u1", "capp", input)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("404 for an unknown app", async () => {
    await expect(make({ app: null }).svc.preflight("u1", "nope", input)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("a target in ANOTHER team is a uniform 404 (no existence oracle) and an unknown target is the same 404", async () => {
    await expect(make({ targetTeam: "t2" }).svc.preflight("u1", "capp", input)).rejects.toThrow(NotFoundException);
    await expect(make().svc.preflight("u1", "capp", { ...(input as object), targetServerId: "ghost" } as never)).rejects.toThrow(NotFoundException);
  });

  it("per-resource scoping is enforced (a restricted member cannot move an app they cannot access)", async () => {
    const t = make();
    t.access.requireResourceAccess.mockRejectedValueOnce(new ForbiddenException("no access"));
    await expect(t.svc.preflight("u1", "capp", input)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe("AppMovesService.preflight — assembly with live probes", () => {
  it("probes BOTH hosts with the read-only script under the backup capability and returns a sized plan", async () => {
    const t = make();
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.ok).toBe(true);
    expect(r.plan.volumes[0]).toMatchObject({ dockerName: "tugra_appv_capp_data", sizeBytes: 2048 * 1024, state: "move" });
    const probes = t.send.mock.calls.filter((c) => !isFitScript(c[1]));
    const fits = t.send.mock.calls.filter((c) => isFitScript(c[1]));
    expect(probes).toHaveLength(2);
    for (const call of probes) {
      expect(call[2]).toBe("backup");
      expect(call[1]).toContain("TUGRA_PROBE_END");
      expect(call[3]).toBe(600_000);
    }
    expect(probes.map((c) => c[0]).sort()).toEqual(["s1", "s2"]);
    // the fit probes: the same read-only discipline on both hosts, under the backup capability (the shared base read, then what this app asks)
    expect([...new Set(fits.map((c) => c[0]))].sort()).toEqual(["s1", "s2"]);
    for (const call of fits) expect(call[2]).toBe("backup");
    expect(r.plan.image).toEqual({ mode: "pull", sizeBytes: null, buildHost: null });
  });

  it("an offline agent is a blocker and is never probed", async () => {
    const t = make({ online: { s1: true, s2: false } });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.blockers.map((b) => b.code)).toEqual(["agent_offline_target"]);
    expect([...new Set(t.send.mock.calls.map((c) => c[0]))]).toEqual(["s1"]); // only the online side is asked
  });

  it("an agent without hub_origin_env_v1 is agent_too_old on both sides", async () => {
    const r = await make({ supports: false }).svc.preflight("u1", "capp", input);
    expect(r.blockers.filter((b) => b.code === "agent_too_old").map((b) => b.details)).toEqual([{ serverId: "s1" }, { serverId: "s2" }]);
  });

  it("malformed probe output / non-zero exit / agent error => probe_failed (fail closed)", async () => {
    for (const send of [
      jest.fn().mockResolvedValue({ exitCode: 0, output: "garbage" }),
      jest.fn().mockResolvedValue({ exitCode: 2, output: PROBE_OUT("tugra_appv_capp_data", 1) }),
      jest.fn().mockRejectedValue(new Error("timeout")),
    ]) {
      const r = await make({ send }).svc.preflight("u1", "capp", input);
      expect(r.blockers.filter((b) => b.code === "probe_failed").length).toBe(2);
      expect(r.ok).toBe(false);
    }
  });

  it("a NEW app never touches an agent", async () => {
    const t = make({ app: { status: "NEW" }, online: { s1: false, s2: false } });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.ok).toBe(true);
    expect(r.plan.cheap).toBe(true);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("DB facts feed the verdict: db links, previews, other moves, privileged grant by a non-owner", async () => {
    const t = make({ app: { allowPrivilegedDockerOptions: true } });
    t.prisma.appDatabaseLink.count.mockResolvedValue(2);
    t.prisma.application.findMany.mockImplementation(({ where }: { where: { parentAppId?: string; serverId?: string } }) => Promise.resolve(where.parentAppId ? [{ prNumber: 5 }] : []));
    t.prisma.appMove.findFirst.mockResolvedValue({ id: "other" });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.blockers.map((b) => b.code)).toEqual(expect.arrayContaining(["db_links_exist", "previews_exist", "move_active", "move_active_on_server", "privileged_not_owner"]));
  });

  it("the instance owner may acknowledge dropping the privileged grant", async () => {
    const t = make({ app: { allowPrivilegedDockerOptions: true }, owner: true });
    const r = await t.svc.preflight("u1", "capp", { ...(input as object), acknowledge: { dropPrivilegedOptions: true } } as never);
    expect(r.ok).toBe(true);
  });

  it("reserved ports of OTHER apps/databases on the target and alias collisions are read from the DB", async () => {
    const t = make({ app: { hostPort: 8080, containerAlias: "blog" } });
    t.prisma.application.findMany.mockImplementation(({ where }: { where: { serverId?: string } }) =>
      Promise.resolve(where.serverId === "s2" ? [{ id: "x", teamId: "t1", hostPort: 8080, portMappings: [{ hostPort: 9000 }], extraPorts: [{ hostPort: 9100 }], containerAlias: "blog", networkAliases: [], networks: [], domain: null }] : []),
    );
    t.prisma.database.findMany.mockResolvedValue([{ hostPort: 5432 }]);
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.blockers.map((b) => b.code)).toEqual(expect.arrayContaining(["alias_conflict", "host_port_changed"]));
    expect(r.plan.hostPort.to).toBe(20000);
  });

  it("never leaks env values: only key NAMES that mention the old host", async () => {
    const env = JSON.stringify({ PUBLIC_URL: "http://1.2.3.4:8080", SECRET: "hunter2", OTHER: "x" });
    const t = make({ app: { envEnc: env } });
    const r = await t.svc.preflight("u1", "capp", input);
    const w = r.warnings.find((x) => x.code === "env_may_reference_old_host")!;
    expect(w.details).toEqual({ keys: ["PUBLIC_URL"] });
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });
});

describe("AppMovesService.preflight — optional link probe", () => {
  const withLink = { ...(input as object), probeLink: true } as never;

  it("runs ONE real relay part (16 MiB) source->target, reports throughput, and deletes the probe dir on both hosts", async () => {
    const t = make();
    const r = await t.svc.preflight("u1", "capp", withLink);
    expect(r.ok).toBe(true);
    expect(r.plan.link).toEqual({ ok: true, mbps: expect.any(Number) });
    expect(t.transfers.transfer).toHaveBeenCalledTimes(1);
    const req = t.transfers.transfer.mock.calls[0][0];
    expect(req).toMatchObject({ idx: 0, part: 0, size: 16777216, sha256: LINK_SHA, srcServerId: "s1", dstServerId: "s2", maxTimeSec: 120 });
    expect(req.moveId).toMatch(/^probe[0-9a-f]{20}$/);
    const cleanups = t.send.mock.calls.filter((c) => String(c[1]).includes("TUGRA_VX_CLEANUP_DONE"));
    expect(cleanups.map((c) => c[0]).sort()).toEqual(["s1", "s2"]);
    for (const c of cleanups) expect(c[1]).toContain(`rm -rf /etc/tugra/app-moves/${req.moveId}`);
  });

  it("a failed transfer is link_probe_failed with a scrubbed hint, and the probe dir is still removed", async () => {
    const t = make({ transfer: jest.fn().mockResolvedValue({ ok: false, sendExit: 22, recvExit: 0, detail: "source exit 22: curl: (22) 413 https://hub.example.com/api/v1/agent-vx/t/AAAAAAAAAAAAAAAAAAAAAAAA?exp=1&sig=BBBBBBBBBBBBBBBBBBBBBBBB" }) });
    const r = await t.svc.preflight("u1", "capp", withLink);
    const b = r.blockers.find((x) => x.code === "link_probe_failed")!;
    expect(b).toBeDefined();
    expect(String((b.details as { hint: string }).hint)).toContain("413");
    expect(JSON.stringify(r)).not.toContain("sig=");
    expect(JSON.stringify(r)).not.toContain("agent-vx/t/AAAA");
    expect(r.plan.link).toEqual({ ok: false, mbps: null });
    expect(t.send.mock.calls.filter((c) => String(c[1]).includes("TUGRA_VX_CLEANUP_DONE"))).toHaveLength(2);
  });

  it("cannot create the probe file -> link_probe_failed (no transfer attempted)", async () => {
    const send = jest.fn(async (_id: string, script: string) => (script.includes("head -c") ? { exitCode: 1, output: "disk full" } : { exitCode: 0, output: script.includes("TUGRA_VX_CLEANUP_DONE") ? "TUGRA_VX_CLEANUP_DONE\n" : "" }));
    const t = make({ send: send as never });
    const link = await t.pre.probeLinkBetween({ id: "s1", capabilities: ["backup"] } as never, { id: "s2", capabilities: ["backup"] } as never);
    expect(link).toEqual({ ok: false, mbps: null, hint: "could not create the probe file on the source" });
    expect(t.transfers.transfer).not.toHaveBeenCalled();
  });

  it("is skipped (null) when a side is offline / too old / lacks the backup capability — the preflight reports those itself", async () => {
    const t = make({ online: { s1: true, s2: false } });
    expect(await t.pre.probeLinkBetween({ id: "s1", capabilities: ["backup"] } as never, { id: "s2", capabilities: ["backup"] } as never)).toBeNull();
    expect(await make({ supports: false }).pre.probeLinkBetween({ id: "s1", capabilities: ["backup"] } as never, { id: "s2", capabilities: ["backup"] } as never)).toBeNull();
    expect(await make().pre.probeLinkBetween({ id: "s1", capabilities: ["deploy"] } as never, { id: "s2", capabilities: ["backup"] } as never)).toBeNull();
  });

  it("a busy relay is retried with backoff (not a failure)", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"] });
    try {
      const transfer = jest.fn().mockResolvedValueOnce({ ok: false, busy: true, sendExit: null, recvExit: null, detail: "relay busy" }).mockResolvedValueOnce({ ok: true, bytes: 16777216 });
      const t = make({ transfer });
      const p = t.pre.probeLinkBetween({ id: "s1", capabilities: ["backup"] } as never, { id: "s2", capabilities: ["backup"] } as never);
      await jest.advanceTimersByTimeAsync(1500);
      expect(await p).toMatchObject({ ok: true });
      expect(transfer).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("no link test unless asked (probeLink:false never transfers)", async () => {
    const t = make();
    await t.svc.preflight("u1", "capp", input);
    expect(t.transfers.transfer).not.toHaveBeenCalled();
    expect((await t.svc.preflight("u1", "capp", input)).plan.link).toBeNull();
  });
});

describe("AppMovesService views", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: "mv1", appId: "capp", appName: "blog", teamId: "t1", requestedBy: "u1", sourceServerId: "s1", targetServerId: "s2", phase: "TRANSFERRING", prevStatus: "RUNNING",
    plan: { cheap: false }, acks: { hostMounts: true }, repointDns: false, retainDays: 7, snapshotBefore: { secret: "x" },
    volumes: [
      { name: "data", dockerName: "tugra_appv_capp_data", kind: "app", sizeBytes: 1000, state: "APPLIED", parts: 4, partsDone: 4, bytesDone: 500, entries: 3, createdOnTarget: true, archiveOverwritten: false },
      { name: "cache", dockerName: "tugra_appv_capp_cache", kind: "app", sizeBytes: 500, state: "PENDING", parts: 0, partsDone: 0, bytesDone: 0, entries: null, createdOnTarget: false, archiveOverwritten: false },
      { name: "skip", dockerName: "x", kind: "app", sizeBytes: null, state: "SKIPPED", parts: 0, partsDone: 0, bytesDone: 0, entries: null, createdOnTarget: false, archiveOverwritten: false },
    ],
    warnings: [{ code: "history_splits" }], failureReason: null, failurePhase: null, logTail: "tail", cancelRequested: false, deploymentId: null,
    cutoverAt: null, finishedAt: null, archiveUntil: null, sourcePurgedAt: null, targetPurgedAt: null, createdAt: new Date("2026-11-15T10:00:00Z"), ...over,
  });

  it("progress + cancel rules; writer-only plan/acks/logTail; snapshotBefore never exposed", () => {
    const { svc } = make();
    const w = svc.toView(row() as never, true);
    expect(w.progress).toEqual({ volumeIndex: 1, volumeCount: 2, bytesDone: 500, bytesTotal: 1500 });
    expect(w.canCancel).toBe(true);
    expect(w.plan).toEqual({ cheap: false });
    expect(w.acks).toEqual({ hostMounts: true });
    expect(w.logTail).toBe("tail");
    expect(JSON.stringify(w)).not.toContain("snapshotBefore");
    const r = svc.toView(row() as never, false);
    expect([r.plan, r.acks, r.logTail]).toEqual([null, null, null]);
  });

  it("canCancel is false from DEPLOYING on, after a cancel request, and in terminal phases; needsAttention only for an unpurged FAILED", () => {
    const { svc } = make();
    for (const phase of ["DEPLOYING", "FINALIZING", "COMPLETED", "ROLLING_BACK", "ROLLED_BACK", "FAILED"]) expect(svc.toView(row({ phase }) as never, true).canCancel).toBe(false);
    expect(svc.toView(row({ cancelRequested: true }) as never, true).canCancel).toBe(false);
    expect(svc.toView(row({ phase: "FAILED" }) as never, true).needsAttention).toBe(true);
    expect(svc.toView(row({ phase: "FAILED", sourcePurgedAt: new Date(), targetPurgedAt: new Date() }) as never, true).needsAttention).toBe(false);
    expect(svc.toView(row({ phase: "ROLLED_BACK" }) as never, true).needsAttention).toBe(false);
  });

  it("env var NAMES in the stored warnings never reach a read-only member (a writer still sees them); other warnings keep their details", () => {
    const { svc } = make();
    const warnings = [{ code: "env_may_reference_old_host", details: { keys: ["DB_HOST", "SECRET_URL"] } }, { code: "apply_snapshot_kept", details: { volume: "data", snapshot: "tugra_restore_rb_x_0" } }, { code: "local_backups_stranded", details: { count: 2 } }];
    const r = svc.toView(row({ warnings }) as never, false);
    expect(r.warnings).toEqual([{ code: "env_may_reference_old_host" }, { code: "apply_snapshot_kept" }, { code: "local_backups_stranded", details: { count: 2 } }]);
    expect(JSON.stringify(r)).not.toMatch(/DB_HOST|SECRET_URL/);
    expect(svc.toView(row({ warnings }) as never, true).warnings).toEqual(warnings);
  });

  it("snapshotKept is true only while an apply rollback snapshot is kept", () => {
    const { svc } = make();
    expect(svc.toView(row() as never, true).snapshotKept).toBe(false);
    const kept = [{ name: "data", dockerName: "tugra_appv_capp_data", kind: "app", sizeBytes: 1, state: "APPLIED", parts: 1, partsDone: 1, bytesDone: 1, entries: 1, createdOnTarget: true, archiveOverwritten: false, rollbackKept: true }];
    expect(svc.toView(row({ phase: "ROLLED_BACK", volumes: kept }) as never, true).snapshotKept).toBe(true);
  });

  it("the runner's in-move PRECHECK re-run counts only a RUNNING non-move deploy as active; the first preflight counts queued ones too", async () => {
    const t = make();
    const s1 = srv("s1") as never;
    const s2 = srv("s2") as never;
    await t.pre.gatherFacts(APP as never, s1, s2, {}, "u1");
    expect((t.prisma.deployment.count as jest.Mock).mock.calls[0][0].where.status).toEqual({ in: ["QUEUED", "RUNNING"] });
    (t.prisma.deployment.count as jest.Mock).mockClear();
    await t.pre.gatherFacts(APP as never, s1, s2, {}, "u1", "mvX");
    expect((t.prisma.deployment.count as jest.Mock).mock.calls[0][0].where.status).toBe("RUNNING");
  });

  it("Docker options naming a volume another project uses on the target block the move, but not for the instance owner or an undo", async () => {
    const facts = async (o: { owner?: boolean; projectId?: string; undo?: boolean; granted?: boolean }) => {
      const t = make({ owner: o.owner });
      const other = { ...APP, id: "other", dockerOptions: "-v shop_data:/data", composeNetworks: null, composeKeptVolumes: [], composeAdopt: null, composeAdoptPrev: null, environment: { projectId: o.projectId ?? "p2" } };
      (t.prisma.application.findMany as jest.Mock).mockImplementation(async ({ where }: { where: { serverId?: string } }) => (where.serverId === "s2" ? [other] : []));
      (t.prisma.environment.findUnique as jest.Mock).mockResolvedValue({ name: "production", project: { id: "p1", name: "P" } });
      const moved = { ...APP, dockerOptions: "-v shop_data:/x", allowPrivilegedDockerOptions: !!o.granted };
      return (await t.pre.gatherFacts(moved as never, srv("s1") as never, srv("s2") as never, {}, "u1", undefined, o.undo)).db.optionNamesTaken;
    };
    expect(await facts({})).toBe(true);
    expect(await facts({ projectId: "p1" })).toBe(false);
    expect(await facts({ owner: true })).toBe(false);
    expect(await facts({ granted: true })).toBe(false); // the options do not come along
    expect(await facts({ undo: true })).toBe(false);
  });

  it("a migration import that still provisions or may still stream data into the app blocks the move (migration_import_active); a finished, cancelled-away or rolled-back one does not", async () => {
    const future = new Date(Date.now() + 60_000);
    const task = (op: Record<string, unknown>) => ({ operation: { meta: {}, migrationTokenHash: null, migrationTokenExpiresAt: null, tasks: [{ status: "DONE" }], ...op } });
    const blocked = async (importTasks: Record<string, unknown>[]) => (await make({ importTasks }).svc.preflight("u1", "capp", input)).blockers.some((b) => b.code === "migration_import_active");
    expect(await blocked([])).toBe(false);
    expect(await blocked([task({ tasks: [{ status: "DONE" }, { status: "AWAITING_CUTOVER" }] })])).toBe(true);
    expect(await blocked([task({ tasks: [{ status: "DONE" }, { status: "RUNNING" }] })])).toBe(true);
    expect(await blocked([task({ migrationTokenHash: "h", migrationTokenExpiresAt: future })])).toBe(true); // a live token may still ingest data
    expect(await blocked([task({ migrationTokenHash: "h", migrationTokenExpiresAt: new Date(Date.now() - 1) })])).toBe(false);
    expect(await blocked([task({})])).toBe(false);
    expect(await blocked([task({ meta: { rolledBackAt: "2026-11-01" }, tasks: [{ status: "RUNNING" }] })])).toBe(false);
  });

  it("list(active) returns at most the live move; get 404s for a foreign move id", async () => {
    const t = make({ moves: [row()] });
    expect(await t.svc.list("u1", "capp", { active: true })).toHaveLength(1);
    expect(t.prisma.appMove.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1, where: expect.objectContaining({ appId: "capp", phase: { notIn: ["COMPLETED", "ROLLED_BACK", "FAILED"] } }) }));
    t.prisma.appMove.findMany.mockClear();
    await t.svc.list("u1", "capp", { limit: 500 });
    expect(t.prisma.appMove.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
    t.prisma.appMove.findFirst.mockResolvedValue(null);
    await expect(t.svc.get("u1", "capp", "nope")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("reads need team membership (a non-member gets 403) and hide writer fields from a reader", async () => {
    await expect(make({ member: false }).svc.list("u1", "capp")).rejects.toBeInstanceOf(ForbiddenException);
    const t = make({ perms: new Set(), moves: [row()] });
    const [v] = await t.svc.list("u1", "capp");
    expect(v.plan).toBeNull();
    expect(v.logTail).toBeNull();
  });
});


describe("AppMovesService.start", () => {
  const startInput = { targetServerId: "s2", acknowledge: {}, repointDns: false, archiveRetainDays: 7, confirmName: "blog" } as never;

  it("re-runs the FULL preflight, inserts a frozen QUEUED job, audits (ids only) and kicks the runner in-process", async () => {
    const t = make();
    const r = await t.svc.start("u1", "capp", startInput);
    expect(r).toEqual({ moveId: "mvNEW", phase: "QUEUED" });
    expect(t.send).toHaveBeenCalledTimes(6); // both hosts probed again server-side: the move probe, the shared fit read and the app's own fit read, each
    const data = (t.prisma.appMove.create as jest.Mock).mock.calls[0][0].data;
    expect(data).toMatchObject({ appId: "capp", appName: "blog", teamId: "t1", requestedBy: "u1", sourceServerId: "s1", targetServerId: "s2", prevStatus: "RUNNING", repointDns: false, retainDays: 7 });
    expect(data.plan).toMatchObject({ cheap: false, totalBytes: 2048 * 1024, partBytes: 64 * 1024 * 1024 });
    expect(data.volumes).toEqual([expect.objectContaining({ name: "data", dockerName: "tugra_appv_capp_data", state: "PENDING", parts: 0, partsDone: 0, bytesDone: 0, entries: null, createdOnTarget: false })]);
    expect(data.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "history_splits" })]));
    expect(t.runner.run).toHaveBeenCalledWith("mvNEW");
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ actor: "u1", action: "app.move.start", target: "capp", meta: expect.objectContaining({ moveId: "mvNEW", from: "s1", to: "s2" }) }));
    expect(JSON.stringify(t.audit.log.mock.calls)).not.toMatch(/hunter2|envEnc/);
  });

  it("a move started by a project move carries its parent IN the insert (never an orphan that is marked afterwards); an ordinary move has none", async () => {
    const t = make();
    await t.svc.start("u1", "capp", startInput, { parentId: "pm1" });
    expect((t.prisma.appMove.create as jest.Mock).mock.calls[0][0].data.parentId).toBe("pm1");
    const plain = make();
    await plain.svc.start("u1", "capp", startInput);
    expect((plain.prisma.appMove.create as jest.Mock).mock.calls[0][0].data).not.toHaveProperty("parentId");
  });

  it("r3 H4: a move that undoes a forward move names it in its stored plan; an ordinary move names none", async () => {
    const t = make();
    const preflight = jest.spyOn(t.pre, "computePreflight");
    await t.svc.start("u1", "capp", startInput, { parentId: "pm1", undoOf: "mvFWD" });
    expect((t.prisma.appMove.create as jest.Mock).mock.calls[0][0].data.plan).toMatchObject({ undoOf: "mvFWD" });
    expect(preflight.mock.calls[0][6]).toEqual({ fresh: true, undo: true });
    const plain = make();
    await plain.svc.start("u1", "capp", startInput);
    expect((plain.prisma.appMove.create as jest.Mock).mock.calls[0][0].data.plan).not.toHaveProperty("undoOf");
  });

  it("a project move can have a writer's domain work deferred: the flag is in the stored plan, and only then", async () => {
    const t = make();
    await t.svc.start("u1", "capp", startInput, { parentId: "pm1", deferDomains: true });
    expect((t.prisma.appMove.create as jest.Mock).mock.calls[0][0].data.plan).toMatchObject({ deferDomains: true });
    const plain = make();
    await plain.svc.start("u1", "capp", startInput, { parentId: "pm1" });
    expect((plain.prisma.appMove.create as jest.Mock).mock.calls[0][0].data.plan).not.toHaveProperty("deferDomains");
  });

  it("rows are inserted under the app's FOR UPDATE lock", async () => {
    const t = make();
    await t.svc.start("u1", "capp", startInput);
    expect(String((t.prisma.$queryRaw as jest.Mock).mock.calls[0][0].join(""))).toContain('FOR UPDATE');
  });

  it("a stack whose conversion has not finished does not move (409 conversion_unfinished): its old project may still run on the source", async () => {
    const t = make({ app: { composeAdoptConvertingAt: new Date() } });
    await expect(t.svc.start("u1", "capp", startInput)).rejects.toMatchObject({ response: { code: "conversion_unfinished" } });
    expect(t.prisma.appMove.create).not.toHaveBeenCalled();
  });

  it("confirmName must equal the app name (400 confirm_name_mismatch) and nothing is probed", async () => {
    const t = make();
    const e = await t.svc.start("u1", "capp", { ...(startInput as object), confirmName: "Blog" } as never).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BadRequestException);
    expect((e as BadRequestException).getResponse()).toMatchObject({ code: "confirm_name_mismatch" });
    expect(t.send).not.toHaveBeenCalled();
    expect(t.runner.run).not.toHaveBeenCalled();
  });

  it("a preflight with blockers is 409 preflight_failed carrying the FRESH result; a stale/missing ack is one too; nothing is inserted", async () => {
    const t = make({ app: { hostMounts: [{ hostPath: "/mnt/x", containerPath: "/x" }] } });
    const e = (await t.svc.start("u1", "capp", startInput).catch((x: unknown) => x)) as ConflictException;
    expect(e).toBeInstanceOf(ConflictException);
    const body = e.getResponse() as { code: string; preflight: { ok: boolean; blockers: { code: string }[] } };
    expect(body.code).toBe("preflight_failed");
    expect(body.preflight.ok).toBe(false);
    expect(body.preflight.blockers.map((b) => b.code)).toContain("host_mounts");
    expect(t.prisma.appMove.create).not.toHaveBeenCalled();
    expect(t.runner.run).not.toHaveBeenCalled();
    // with the ack it starts (the target probe also reports the bind-mount path)
    const withHostPath = jest.fn(async (id: string, script: string) => isFitScript(script) ? { exitCode: 0, output: fitAnswer(script) } : ({ exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data").replace("TUGRA_PROBE_END", "TUGRA_HOSTPATH /mnt/x 1\nTUGRA_PROBE_END") }));
    const ok = await make({ send: withHostPath as never, app: { hostMounts: [{ hostPath: "/mnt/x", containerPath: "/x" }] } }).svc.start("u1", "capp", { ...(startInput as object), acknowledge: { hostMounts: true } } as never);
    expect(ok.moveId).toBe("mvNEW");
  });

  it("two concurrent starts: the partial unique index (P2002) is 409 move_active", async () => {
    const t = make();
    (t.prisma.appMove.create as jest.Mock).mockRejectedValue(new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" }));
    const e = (await t.svc.start("u1", "capp", startInput).catch((x: unknown) => x)) as ConflictException;
    expect(e).toBeInstanceOf(ConflictException);
    expect(e.getResponse()).toMatchObject({ code: "move_active" });
    expect(t.runner.run).not.toHaveBeenCalled();
  });

  it("the locked re-check refuses a deploy that slipped in (409 deploy_active) or an app that changed (409 changed_under_us)", async () => {
    const busy = make();
    (busy.prisma.deployment.count as jest.Mock).mockImplementation(({ where }: { where: { status?: unknown } }) => Promise.resolve(where.status ? 1 : 0));
    // the preflight's own deploy count would block first; make ONLY the in-tx count see it
    (busy.prisma.deployment.count as jest.Mock).mockResolvedValueOnce(0).mockResolvedValue(1);
    expect(((await busy.svc.start("u1", "capp", startInput).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "deploy_active" });

    const changed = make();
    (changed.prisma.application.findUnique as jest.Mock).mockResolvedValueOnce(APP).mockResolvedValue({ serverId: "other", status: "RUNNING" });
    expect(((await changed.svc.start("u1", "capp", startInput).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "changed_under_us" });
  });

  it("the locked re-check refuses a preview that a pull request opened while the preflight ran (409 previews_exist)", async () => {
    const t = make();
    (t.prisma.application as unknown as { count: jest.Mock }).count = jest.fn().mockResolvedValue(1);
    expect(((await t.svc.start("u1", "capp", startInput).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "previews_exist" });
    expect((t.prisma.application as unknown as { count: jest.Mock }).count).toHaveBeenCalledWith({ where: { parentAppId: "capp", isPreview: true } });
    expect((t.prisma.application as unknown as { count: jest.Mock }).count.mock.invocationCallOrder[0]).toBeGreaterThan(Math.max(...t.prisma.$queryRaw.mock.invocationCallOrder)); // under the app's row lock
    expect(t.prisma.appMove.create).not.toHaveBeenCalled();
  });

  it("authorization: a reader/other-permission member is 403; a cross-team target is 404; no probe, no row", async () => {
    const reader = make({ perms: new Set(["apps:config", "apps:deploy"]) }); // lacks backups
    await expect(reader.svc.start("u1", "capp", startInput)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(make({ targetTeam: "t2" }).svc.start("u1", "capp", startInput)).rejects.toBeInstanceOf(NotFoundException);
    expect(reader.send).not.toHaveBeenCalled();
    expect(reader.prisma.appMove.create).not.toHaveBeenCalled();
  });

  it("a NEW app starts without touching any agent (cheap path)", async () => {
    const t = make({ app: { status: "NEW" }, online: { s1: false, s2: false } });
    const r = await t.svc.start("u1", "capp", startInput);
    expect(r.phase).toBe("QUEUED");
    expect(t.send).not.toHaveBeenCalled();
    expect((t.prisma.appMove.create as jest.Mock).mock.calls[0][0].data.plan.cheap).toBe(true);
  });
});

describe("AppMovesService.cancel", () => {
  const mv = (phase: string) => ({ id: "mv1", appId: "capp", phase });
  it.each(["QUEUED", "PRECHECK", "STOPPING_SOURCE", "TRANSFERRING"])("%s: flags the row (compare-and-set), kills in-flight work and audits", async (phase) => {
    const t = make();
    (t.prisma.appMove.findFirst as jest.Mock).mockResolvedValue(mv(phase));
    await t.svc.cancel("u1", "capp", "mv1");
    expect(t.prisma.appMove.updateMany).toHaveBeenCalledWith({ where: { id: "mv1", phase: { in: ["QUEUED", "PRECHECK", "STOPPING_SOURCE", "TRANSFERRING"] } }, data: { cancelRequested: true } });
    expect(t.runner.requestCancel).toHaveBeenCalledWith("mv1");
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.move.cancel" }));
  });

  it.each(["DEPLOYING", "FINALIZING"])("%s: 409 move_past_cutover (nothing is flagged or killed)", async (phase) => {
    const t = make();
    (t.prisma.appMove.findFirst as jest.Mock).mockResolvedValue(mv(phase));
    const e = (await t.svc.cancel("u1", "capp", "mv1").catch((x: unknown) => x)) as ConflictException;
    expect(e.getResponse()).toMatchObject({ code: "move_past_cutover" });
    expect(t.prisma.appMove.updateMany).not.toHaveBeenCalled();
    expect(t.runner.requestCancel).not.toHaveBeenCalled();
  });

  it("losing the race to the cutover is also 409 move_past_cutover; a finished move is move_not_active; an unknown move 404", async () => {
    const raced = make();
    (raced.prisma.appMove.findFirst as jest.Mock).mockResolvedValue(mv("TRANSFERRING"));
    (raced.prisma.appMove.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    expect(((await raced.svc.cancel("u1", "capp", "mv1").catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "move_past_cutover" });
    for (const phase of ["COMPLETED", "ROLLED_BACK", "FAILED", "ROLLING_BACK"]) {
      const t = make();
      (t.prisma.appMove.findFirst as jest.Mock).mockResolvedValue(mv(phase));
      expect(((await t.svc.cancel("u1", "capp", "mv1").catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "move_not_active" });
    }
    await expect(make().svc.cancel("u1", "capp", "nope")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("needs the mutation permissions (a reader cannot cancel)", async () => {
    await expect(make({ perms: new Set() }).svc.cancel("u1", "capp", "mv1")).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe("AppMovesService.purgeSource", () => {
  const MVID = "ckmv1abcdefghijklmnopqrst";
  const vols = [{ name: "data", dockerName: "tugra_appv_capp_data", kind: "app", state: "APPLIED", createdOnTarget: true, archiveOverwritten: false }];
  const move = (over: Record<string, unknown> = {}) => ({ id: MVID, appId: "capp", phase: "COMPLETED", sourceServerId: "s1", targetServerId: "s2", volumes: vols, sourcePurgedAt: null, targetPurgedAt: null, ...over });
  const purgeOut = (state: string) => ({ exitCode: 0, output: `TUGRA_VX_VOL tugra_appv_capp_data ${state}\nTUGRA_VX_CLEANUP_DONE\n` });

  function setup(m: Record<string, unknown>, opts: { appServer?: string; sendOut?: { exitCode: number; output: string }; online?: Record<string, boolean> } = {}) {
    const t = make({ online: opts.online ?? { s1: true, s2: true }, send: jest.fn().mockResolvedValue(opts.sendOut ?? purgeOut("removed")) as never });
    (t.prisma.appMove.findFirst as jest.Mock).mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.id === MVID && where.appId === "capp" ? m : null));
    (t.prisma.application.findUnique as jest.Mock).mockResolvedValue({ ...APP, serverId: opts.appServer ?? "s2" });
    return t;
  }

  it("COMPLETED: removes the archived source volumes on the SOURCE host and stamps sourcePurgedAt", async () => {
    const t = setup(move());
    await t.svc.purgeSource("u1", "capp", MVID);
    expect(t.send).toHaveBeenCalledWith("s1", expect.stringContaining("docker volume rm 'tugra_appv_capp_data'"), "backup", expect.any(Number));
    expect(t.prisma.appMove.update).toHaveBeenCalledWith({ where: { id: MVID }, data: { sourcePurgedAt: expect.any(Date) } });
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.move.purge_source" }));
  });

  it("409 archive_in_use when the app currently runs on that server (nothing removed, nothing stamped)", async () => {
    const t = setup(move(), { appServer: "s1" });
    expect(((await t.svc.purgeSource("u1", "capp", MVID).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "archive_in_use" });
    expect(t.send).not.toHaveBeenCalled();
    expect(t.prisma.appMove.update).not.toHaveBeenCalled();
  });

  it("409 archive_in_use when another live move targets/uses that server for the app", async () => {
    const t = setup(move());
    (t.prisma.appMove.findFirst as jest.Mock).mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.id === MVID ? move() : { id: "other" }));
    expect(((await t.svc.purgeSource("u1", "capp", MVID).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "archive_in_use" });
    expect(t.send).not.toHaveBeenCalled();
  });

  it("an offline source is 503; a volume docker refused to remove (in use) is 409 purge_incomplete with NO stamp", async () => {
    await expect(setup(move(), { online: { s1: false, s2: true } }).svc.purgeSource("u1", "capp", MVID)).rejects.toBeInstanceOf(ServiceUnavailableException);
    const t = setup(move(), { sendOut: purgeOut("kept") });
    expect(((await t.svc.purgeSource("u1", "capp", MVID).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "purge_incomplete" });
    expect(t.prisma.appMove.update).not.toHaveBeenCalled();
  });

  it("an already-purged archive is 409 nothing_to_purge", async () => {
    const t = setup(move({ sourcePurgedAt: new Date() }));
    expect(((await t.svc.purgeSource("u1", "capp", MVID).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "nothing_to_purge" });
  });

  describe("the older generation a move replaced (held snapshot)", () => {
    const held = (until: string | null, over: Record<string, unknown> = {}) =>
      move({ sourcePurgedAt: new Date(), volumes: [{ ...vols[0], archiveOverwritten: true, priorArchiveKept: true, priorArchiveUntil: until }], warnings: [{ code: "prior_archive_kept" }], ...over });
    const releaseOut = { exitCode: 0, output: `TUGRA_VX_VOL tugra_restore_rb_${MVID}_0 removed\nTUGRA_VX_RELEASE_DONE\n` };

    it("the OWNER's purge disposes of it at once", async () => {
      const t = setup(held("2099-01-01T00:00:00.000Z"), { sendOut: releaseOut });
      await t.svc.purgeSource("u1", "capp", MVID);
      expect(t.send).toHaveBeenCalledWith("s2", expect.stringContaining(`tugra_restore_rb_${MVID}_0`), "backup", expect.any(Number));
    });

    it("a project move's AUTOMATIC purge, at ITS deadline, leaves it alone while the older archive's own deadline has not come (nothing is sent)", async () => {
      const t = setup(held("2099-01-01T00:00:00.000Z"), { sendOut: releaseOut });
      await t.svc.purgeSource("u1", "capp", MVID, { automatic: true });
      expect(t.send).not.toHaveBeenCalled();
    });

    it("...and releases it once that deadline HAS passed", async () => {
      const t = setup(held("2020-01-01T00:00:00.000Z"), { sendOut: releaseOut });
      await t.svc.purgeSource("u1", "capp", MVID, { automatic: true });
      expect(t.send).toHaveBeenCalledWith("s2", expect.stringContaining(`tugra_restore_rb_${MVID}_0`), "backup", expect.any(Number));
    });

    it("an older archive with no recorded deadline is never released by the timer", async () => {
      const t = setup(held(null), { sendOut: releaseOut });
      await t.svc.purgeSource("u1", "capp", MVID, { automatic: true });
      expect(t.send).not.toHaveBeenCalled();
    });
  });

  const cleanOut = { exitCode: 0, output: `TUGRA_VX_VOL tugra_appv_capp_data removed\nTUGRA_VX_VOL tugra_restore_rb_${MVID}_0 absent\nTUGRA_VX_CLEANUP_DONE\n` };

  it("FAILED with the app back on the source: a human clears 'needs attention' - the target cleanup runs and BOTH stamps are written", async () => {
    const t = setup(move({ phase: "FAILED" }), { appServer: "s1", sendOut: cleanOut });
    await t.svc.purgeSource("u1", "capp", MVID);
    expect(t.send).toHaveBeenCalledWith("s2", expect.stringContaining(`rm -rf /etc/tugra/app-moves/${MVID}`), "backup", expect.any(Number));
    const stamps = (t.prisma.appMove.update as jest.Mock).mock.calls.map((c) => c[0].data);
    expect(stamps).toEqual(expect.arrayContaining([expect.objectContaining({ sourcePurgedAt: expect.any(Date), targetPurgedAt: expect.any(Date) })]));
  });

  it("FAILED with the app LIVE on the target (the cutover had committed): NOTHING is removed, the alert is cleared, the audit says skipped_live", async () => {
    const t = setup(move({ phase: "FAILED" }), { appServer: "s2", sendOut: cleanOut });
    await t.svc.purgeSource("u1", "capp", MVID);
    expect(t.send).not.toHaveBeenCalled();
    expect(t.prisma.appMove.update).toHaveBeenCalledWith({ where: { id: MVID }, data: { sourcePurgedAt: expect.any(Date), targetPurgedAt: expect.any(Date) } });
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.move.purge_source", meta: expect.objectContaining({ outcome: "skipped_live" }) }));
  });

  it("FAILED with another live move of the app on the target server: nothing is removed either", async () => {
    const t = setup(move({ phase: "FAILED" }), { appServer: "s1", sendOut: cleanOut });
    (t.prisma.appMove.findFirst as jest.Mock).mockImplementation(async ({ where }: { where: Record<string, unknown> }) => (where.id === MVID ? move({ phase: "FAILED" }) : { id: "other" }));
    await t.svc.purgeSource("u1", "capp", MVID);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("FAILED with the target offline is still cleared, but targetPurgedAt is NOT stamped (the leftovers are still there)", async () => {
    const t = setup(move({ phase: "FAILED" }), { appServer: "s1", online: { s1: true, s2: false } });
    await t.svc.purgeSource("u1", "capp", MVID);
    expect(t.prisma.appMove.update).toHaveBeenCalledWith({ where: { id: MVID }, data: { sourcePurgedAt: expect.any(Date) } });
    // a later retry is still possible: the move is not "nothing_to_purge"
    const again = setup(move({ phase: "FAILED", sourcePurgedAt: new Date() }), { appServer: "s1", sendOut: cleanOut });
    await again.svc.purgeSource("u1", "capp", MVID);
    expect(again.send).toHaveBeenCalled();
  });

  it("an explicit purge also removes the kept apply rollback snapshot and spends its flag + warning; automatic cleanup never does", async () => {
    const kept = [{ ...vols[0], rollbackKept: true }];
    const t = setup(move({ phase: "ROLLED_BACK", targetPurgedAt: new Date(), volumes: kept, warnings: [{ code: "apply_snapshot_kept" }, { code: "dns_repoint_failed" }] }), {
      appServer: "s1",
      sendOut: cleanOut,
    });
    await t.svc.purgeSource("u1", "capp", MVID); // not "nothing_to_purge": a kept snapshot is left
    expect(t.send.mock.calls[0][1]).toContain(`tugra_restore_rb_${MVID}_0`);
    expect(t.prisma.appMove.update).toHaveBeenCalledWith({
      where: { id: MVID },
      data: { targetPurgedAt: expect.any(Date), volumes: [{ ...vols[0], rollbackKept: false }], warnings: [{ code: "dns_repoint_failed" }] },
    });
  });

  it("ROLLED_BACK leftovers are retried; an active move is refused", async () => {
    const t = setup(move({ phase: "ROLLED_BACK" }), { appServer: "s1", sendOut: cleanOut });
    await t.svc.purgeSource("u1", "capp", MVID);
    expect(t.prisma.appMove.update).toHaveBeenCalledWith({ where: { id: MVID }, data: { targetPurgedAt: expect.any(Date) } });
    const live = setup(move({ phase: "TRANSFERRING" }));
    expect(((await live.svc.purgeSource("u1", "capp", MVID).catch((x: unknown) => x)) as ConflictException).getResponse()).toMatchObject({ code: "move_active" });
  });
});


describe("AppMovesService.preflight — the fit checks end to end", () => {
  const GIT_APP = { source: "GIT", image: null, gitUrl: "https://git.example.com/o/r.git", gitBranch: "main", gitTokenEnc: "SECRET-TOKEN-VALUE" };
  const sendWith = (fit: (id: string, script: string) => string | { exitCode: number; output: string }) =>
    jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) {
        const o = fit(id, script);
        return typeof o === "string" ? { exitCode: 0, output: o } : o;
      }
      if (script.includes("TUGRA_GIT_END")) return { exitCode: 0, output: "TUGRA_GIT_BRANCH OK\nTUGRA_GIT_COMMIT OK\nTUGRA_GIT_END\n" };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
  const codesOf = (r: { blockers: { code: string }[] }) => r.blockers.map((b) => b.code);

  it("MinIO: an IMAGE app whose registry no longer serves its image is blocked before anything stops, naming the image", async () => {
    const image = "minio/minio:RELEASE.2025-04-22T22-12-26Z";
    const send = sendWith((id, script) => fitAnswer(script, id === "s2" ? { [`TUGRA_FIT_REG ${image}`]: `TUGRA_FIT_REG ${image} AUTH` } : {}));
    const t = make({ app: { image }, send: send as never });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.blockers.find((b) => b.code === "image_not_pullable")!.details).toEqual({ image, reason: "auth", sourceHasCopy: false });
    expect(r.ok).toBe(false);
    const target = send.mock.calls.filter((c) => c[0] === "s2" && isFitScript(c[1])).map((c) => c[1]).join("\n");
    expect(target).toContain("docker manifest inspect");
    expect(target).toContain("net_check registry-1.docker.io");
    expect(target).not.toMatch(/docker pull/);
  });

  it("a compose app: the images of its file are asked of the registry (variables and Tugra-owned images are not)", async () => {
    const compose = "services:\n  a:\n    image: minio/minio:x\n  b:\n    image: ${OTHER}\n  c:\n    image: localhost/tugra-exact/service-c1:0123456789ab\n  d:\n    image: 'ghcr.io/o/p:1'\n";
    const send = sendWith((_id, script) => fitAnswer(script));
    await make({ app: { source: "COMPOSE", image: null, composeFile: compose }, send: send as never }).svc.preflight("u1", "capp", input);
    const target = send.mock.calls.filter((c) => c[0] === "s2" && isFitScript(c[1])).map((c) => c[1]).join("\n");
    expect(target).toContain("TUGRA_FIT_REG minio/minio:x");
    expect(target).toContain("TUGRA_FIT_REG ghcr.io/o/p:1");
    expect(target).toContain("net_check ghcr.io");
    expect(target).not.toContain("OTHER");
    expect(target).not.toContain("TUGRA_FIT_REG localhost/");
  });

  it("an image from a private registry is not asked anonymously", async () => {
    const send = sendWith((_id, script) => fitAnswer(script));
    await make({ app: { image: "registry.example.com/team/app:1", registryAuthEnc: "x" }, send: send as never }).svc.preflight("u1", "capp", input);
    expect(send.mock.calls.filter((c) => c[0] === "s2" && isFitScript(c[1])).map((c) => c[1]).join("\n")).not.toContain("TUGRA_FIT_REG");
  });

  it("a Git app with a running image: the image is carried, the repository is never asked", async () => {
    const running = `TUGRA_FIT_RUNNING sha256:${"a".repeat(64)} 1048576 amd64`;
    const send = sendWith((id, script) => fitAnswer(script, id === "s1" ? { "TUGRA_FIT_RUNNING": running } : {}));
    const t = make({ app: GIT_APP, send: send as never });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.ok).toBe(true);
    expect(r.plan.image).toEqual({ mode: "carry", sizeBytes: 1048576, buildHost: null });
    expect(send.mock.calls.some((c) => c[1].includes("TUGRA_GIT_END"))).toBe(false);
    const source = send.mock.calls.filter((c) => c[0] === "s1" && isFitScript(c[1])).map((c) => c[1]).join("\n");
    expect(source).toContain("name=^/tugra_capp$");
  });

  it("rows 38/47/48: nothing runs, so the repository is asked ON THE BUILD HOST with the deploy capability and the stored token never appears in clear", async () => {
    const send = jest.fn(async (id: string, script: string, cap: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script) };
      if (script.includes("TUGRA_GIT_END")) return { exitCode: 0, output: "TUGRA_GIT_BRANCH AUTH\nTUGRA_GIT_COMMIT NA\nTUGRA_GIT_END\n" };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
    const t = make({ app: GIT_APP, send: send as never });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(codesOf(r)).toEqual(["git_auth_failed"]);
    const git = send.mock.calls.find((c) => c[1].includes("TUGRA_GIT_END"))!;
    expect(git[0]).toBe("s2"); // the target builds (both servers' memory unknown)
    expect(git[2]).toBe("deploy");
    expect(git[1]).not.toContain("SECRET-TOKEN-VALUE");
    expect(git[1]).toContain("abcdef0123456789abcdef0123456789abcdef01");
    expect(JSON.stringify(r)).not.toContain("SECRET-TOKEN-VALUE");
  });

  it("the build host follows the memory rule: a small target is built on the source", async () => {
    const send = sendWith((_id, script) => fitAnswer(script));
    const t = make({ app: GIT_APP, send: send as never, servers: { s1: { memTotalBytes: 16n * 1024n ** 3n }, s2: { memTotalBytes: 2n * 1024n ** 3n } } });
    await t.svc.preflight("u1", "capp", input);
    expect(send.mock.calls.find((c) => c[1].includes("TUGRA_GIT_END"))![0]).toBe("s1");
  });

  it("a repository check that gave nothing usable is git_unverified, never a pass", async () => {
    const send = jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script) };
      if (script.includes("TUGRA_GIT_END")) return { exitCode: 0, output: "garbage" };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
    expect(codesOf(await make({ app: GIT_APP, send: send as never }).svc.preflight("u1", "capp", input))).toEqual(["git_unverified"]);
  });

  it("a fit probe that failed is fit_probe_failed on that side", async () => {
    const send = sendWith((id, script) => (id === "s2" ? { exitCode: 0, output: "garbage" } : fitAnswer(script)));
    const r = await make({ send: send as never }).svc.preflight("u1", "capp", input);
    expect(r.blockers.filter((b) => b.code === "fit_probe_failed").map((b) => b.details?.side)).toEqual(["target"]);
  });

  it("row 80/85/86 through the agents: old agent, old Docker, missing tool", async () => {
    const send = sendWith((id, script) => fitAnswer(script, id === "s2" ? { "TUGRA_FIT_DOCKER": "TUGRA_FIT_DOCKER 19.03.1", "TUGRA_FIT_TOOL gunzip": "TUGRA_FIT_TOOL gunzip 0" } : {}));
    const t = make({ send: send as never, servers: { s1: { agentVersion: "0.1.0-beta.40" } } });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(codesOf(r).sort()).toEqual(["agent_version_too_old", "docker_too_old", "no_tool"]);
    expect(r.blockers.find((b) => b.code === "no_tool")!.details).toMatchObject({ server: "s2", tools: ["gunzip"] });
  });

  it("row 69: a DNS-01 app needs DNS provider credentials on the target", async () => {
    const send = sendWith((_id, script) => fitAnswer(script));
    const app = { certType: "le-dns", domain: "app.example.com", domainKind: "custom" };
    const ack = { ...(input as object), acknowledge: { domainChanges: true } } as never;
    expect(codesOf(await make({ app, send: send as never }).svc.preflight("u1", "capp", ack))).toContain("dns01_unavailable");
    expect(codesOf(await make({ app, send: send as never, servers: { s2: { dnsProvider: "cloudflare", dnsCredsEnc: "x" } } }).svc.preflight("u1", "capp", ack))).not.toContain("dns01_unavailable");
    expect(codesOf(await make({ app: { domain: "*.example.com", domainKind: "custom", certType: "le-http" }, send: send as never }).svc.preflight("u1", "capp", ack))).toContain("dns01_unavailable");
  });

  it("a NEW app still gets the DNS-01 verdict without touching an agent", async () => {
    const t = make({ app: { status: "NEW", certType: "le-dns", domain: "a.example.com", domainKind: "custom" }, online: { s1: false, s2: false } });
    const r = await t.svc.preflight("u1", "capp", { ...(input as object), acknowledge: { domainChanges: true } } as never);
    expect(codesOf(r)).toEqual(["dns01_unavailable"]);
    expect(t.send).not.toHaveBeenCalled();
  });

  it("inside a live move (the runner's re-check) only the host checks are asked", async () => {
    const send = sendWith((_id, script) => fitAnswer(script));
    const t = make({ app: { image: "minio/minio:x" }, send: send as never });
    const app = (await t.prisma.application.findUnique({} as never)) as never;
    const target = (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never;
    await t.pre.computePreflight(app, target, {}, "u1", false, "mvLIVE");
    const fit = send.mock.calls.filter((c) => isFitScript(c[1])).map((c) => c[1]).join("\n");
    expect(fit).not.toContain("manifest inspect");
    expect(fit).not.toContain("TUGRA_FIT_RUNNING");
    expect(fit).toContain("net_check hub");
  });
});


describe("AppMovesService.preflight — what the hosts said is reused, and read again where it matters", () => {
  const startInput2 = { targetServerId: "s2", acknowledge: {}, repointDns: false, archiveRetainDays: 7, confirmName: "blog" } as never;

  it("ticking an acknowledgement does not ask the agents again; the start reads everything anew", async () => {
    const t = make();
    await t.svc.preflight("u1", "capp", input);
    const first = t.send.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    for (const ack of [{ domainChanges: true }, { domainChanges: true, hostMounts: true }, {}]) await t.svc.preflight("u1", "capp", { ...(input as object), acknowledge: ack } as never);
    expect(t.send.mock.calls.length).toBe(first); // nothing was dispatched for three more verdicts
    await t.svc.start("u1", "capp", startInput2);
    expect(t.send.mock.calls.length).toBe(first * 2); // the start's own full read
  });

  it("a read that failed is not remembered: the next look asks again", async () => {
    let bad = true;
    const send = jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return bad ? { exitCode: 0, output: "garbage" } : { exitCode: 0, output: fitAnswer(script) };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
    const t = make({ send: send as never });
    expect((await t.svc.preflight("u1", "capp", input)).blockers.map((b) => b.code)).toContain("fit_probe_failed");
    bad = false;
    expect((await t.svc.preflight("u1", "capp", input)).ok).toBe(true);
  });

  it("two apps of one request share the hosts' base read (engine, tools, hub): it is asked once per server", async () => {
    const t = make();
    const target = (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never;
    await t.pre.computePreflight({ ...APP, image: "nginx:1" } as never, target, {}, "u1", false);
    await t.pre.computePreflight({ ...APP, id: "capp2", name: "api", image: "redis:7", volumes: [{ name: "data", path: "/data" }] } as never, target, {}, "u1", false);
    const hubReads = t.send.mock.calls.filter((c) => c[0] === "s2" && isFitScript(c[1]) && c[1].includes("net_check hub"));
    expect(hubReads).toHaveLength(1);
    const both = t.send.mock.calls.filter((c) => c[0] === "s2" && c[1].includes("TUGRA_FIT_REG"));
    expect(both).toHaveLength(2); // each app's own images are its own read
  });

  it("two requests arriving together share the in-flight read", async () => {
    const t = make();
    await Promise.all([t.svc.preflight("u1", "capp", input), t.svc.preflight("u1", "capp", input)]);
    expect(t.send.mock.calls.filter((c) => c[0] === "s2" && c[1].includes("TUGRA_PROBE_END"))).toHaveLength(1);
  });
});

describe("MovePreflightService — a live re-check (the runner's PRECHECK)", () => {
  const live = async (t: ReturnType<typeof make>) => {
    const app = (await t.prisma.application.findUnique({} as never)) as never;
    const target = (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never;
    return t.pre.computePreflight(app, target, {}, "u1", false, "mvLIVE");
  };
  const hubDown = (times: number) => {
    let n = 0;
    return jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script, id === "s2" && script.includes("net_check hub") && n++ < times ? { "TUGRA_FIT_NET hub": "TUGRA_FIT_NET hub 000 28" } : {}) };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
  };

  it("one dropped hub /health curl does not abort an accepted move: it is read again", async () => {
    const send = hubDown(1);
    const t = make({ send: send as never });
    const r = await live(t);
    expect(r.ok).toBe(true);
    expect(send.mock.calls.filter((c) => c[0] === "s2" && c[1].includes("net_check hub"))).toHaveLength(2);
  });

  it("a hub that stays unreachable still ends it, after three looks", async () => {
    const send = hubDown(99);
    const t = make({ send: send as never });
    const r = await live(t);
    expect(r.blockers.map((b) => b.code)).toEqual(["target_unreachable"]);
    expect(send.mock.calls.filter((c) => c[0] === "s2" && c[1].includes("net_check hub"))).toHaveLength(3);
  });

  it("a failed fit command is read again too; a real finding (an old engine) is not retried", async () => {
    let calls = 0;
    const flaky = jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return calls++ === 0 ? { exitCode: 0, output: "garbage" } : { exitCode: 0, output: fitAnswer(script) };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
    expect((await live(make({ send: flaky as never }))).ok).toBe(true);
    const oldDocker = jest.fn(async (id: string, script: string) => (isFitScript(script) ? { exitCode: 0, output: fitAnswer(script, { TUGRA_FIT_DOCKER: "TUGRA_FIT_DOCKER 19.3.0" }) } : { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") }));
    const r = await live(make({ send: oldDocker as never }));
    expect(r.blockers.map((b) => b.code)).toEqual(["docker_too_old", "docker_too_old"]);
    expect(oldDocker.mock.calls.filter((c) => c[0] === "s2" && isFitScript(c[1]))).toHaveLength(1);
  });

  it("the image the move was accepted with is kept in the disk check (free space may have shrunk since the start)", async () => {
    const frozen = { image: { mode: "carry", sizeBytes: 92 * 1024 ** 3 } };
    const r = await live(make({ frozenPlan: frozen }));
    const d = r.blockers.find((b) => b.code === "disk_insufficient");
    expect(d).toBeDefined();
    expect(d!.details).toMatchObject({ side: "target" });
    expect((await live(make())).ok).toBe(true);
  });

  it("the commit it checks is chosen by the build's own selection (the move's id keeps its own rows out)", async () => {
    const t = make({ app: { source: "GIT", image: null, gitUrl: "https://git.example.com/o/r.git" } });
    await live(t);
    expect(t.apps.moveBuildPlan).toHaveBeenCalledWith(expect.anything(), "mvLIVE");
    const t2 = make({ app: { source: "GIT", image: null, gitUrl: "https://git.example.com/o/r.git" } });
    await t2.svc.preflight("u1", "capp", input);
    expect(t2.apps.moveBuildPlan).toHaveBeenCalledWith(expect.anything(), "preflight");
  });
});

describe("MovePreflightService — the Git probe's credentials", () => {
  const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
  const GIT = { source: "GIT", image: null, gitUrl: "https://git.example.com/o/r.git", gitBranch: "main" };
  const run = (extra: Record<string, unknown>, cloneToken?: jest.Mock) => {
    const send = jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script) };
      if (script.includes("TUGRA_GIT_END")) return { exitCode: 0, output: "TUGRA_GIT_BRANCH OK\nTUGRA_GIT_COMMIT OK\nTUGRA_GIT_END\n" };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
    const t = make({ app: { ...GIT, ...extra }, send: send as never, ...(cloneToken ? { gitSources: { cloneToken } } : {}) });
    return { t, send };
  };

  it("a linked git source's token replaces the app's own (the build's precedence); only the git script carries it, and only as base64", async () => {
    const cloneToken = jest.fn(async () => "SOURCE-TOKEN-1");
    const { t, send } = run({ gitTokenEnc: "APP-TOKEN-2", gitSourceId: "gs1" }, cloneToken);
    const r = await t.svc.preflight("u1", "capp", input);
    expect(cloneToken).toHaveBeenCalledWith("gs1", "https://git.example.com/o/r.git");
    const git = send.mock.calls.filter((c) => c[1].includes("TUGRA_GIT_END"));
    expect(git).toHaveLength(1);
    expect(git[0][1]).toContain(b64("SOURCE-TOKEN-1"));
    expect(git[0][1]).not.toContain(b64("APP-TOKEN-2"));
    for (const secret of ["SOURCE-TOKEN-1", "APP-TOKEN-2"]) {
      for (const c of send.mock.calls) expect(c[1]).not.toContain(secret);
      for (const hit of [secret, b64(secret)]) expect(JSON.stringify(r)).not.toContain(hit);
    }
    for (const c of send.mock.calls.filter((x) => !x[1].includes("TUGRA_GIT_END"))) expect(c[1]).not.toContain(b64("SOURCE-TOKEN-1"));
    expect(git[0][1].split("\n").filter((l) => l.includes(b64("SOURCE-TOKEN-1")))).toHaveLength(1);
  });

  it("without a linked source the app's own token is used", async () => {
    const { send, t } = run({ gitTokenEnc: "APP-TOKEN-2" });
    await t.svc.preflight("u1", "capp", input);
    expect(send.mock.calls.find((c) => c[1].includes("TUGRA_GIT_END"))![1]).toContain(b64("APP-TOKEN-2"));
  });
});

describe("MovePreflightService.measureVolumes — its own disk probe", () => {
  it("reads the disk with the disk script, so an unreadable port inventory cannot invalidate it; remembered for a tick, read anew when asked", async () => {
    const send = jest.fn(async (_id: string, script: string) => {
      if (script.includes("TUGRA_DISK_END")) return { exitCode: 0, output: ["TUGRA_DISK_DF /var/lib/docker 1000 1", "TUGRA_DISK_DF /etc/tugra/app-moves 900 2", ...(script.includes("tugra_dbv_x") ? ["TUGRA_DISK_VOL tugra_dbv_x EXISTS 2048"] : []), "TUGRA_DISK_END"].join("\n") };
      return { exitCode: 0, output: "no ports here\nTUGRA_PORT -\n" }; // the move probe's own inventory fails: irrelevant to the disk
    });
    const t = make({ send: send as never });
    const s1 = (await t.prisma.server.findUnique({ where: { id: "s1" } })) as never;
    const s2 = (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never;
    const m = await t.pre.measureVolumes(s1, s2, ["tugra_dbv_x"]);
    expect(m).toEqual({ sizes: { tugra_dbv_x: 2048 * 1024 }, targetDockerFreeBytes: 1000 * 1024, targetStagingFreeBytes: 900 * 1024, sameDevice: false });
    expect(send.mock.calls.every((c) => c[1].includes("TUGRA_DISK_END"))).toBe(true);
    const n = send.mock.calls.length;
    await t.pre.measureVolumes(s1, s2, ["tugra_dbv_x"]);
    expect(send.mock.calls.length).toBe(n);
    await t.pre.measureVolumes(s1, s2, ["tugra_dbv_x"], { fresh: true });
    expect(send.mock.calls.length).toBe(n * 2);
  });

  it("a host whose answer is unusable is null (unknown), never 'fits'", async () => {
    const t = make({ send: jest.fn(async () => ({ exitCode: 0, output: "garbage" })) as never });
    const s1 = (await t.prisma.server.findUnique({ where: { id: "s1" } })) as never;
    const s2 = (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never;
    expect(await t.pre.measureVolumes(s1, s2, ["tugra_dbv_x"])).toBeNull();
  });
});


describe("MovePreflightService — a live re-check judges the accepted path", () => {
  const gitApp = { source: "GIT", image: null, gitUrl: "https://git.example.com/o/r.git", gitBranch: "main" };
  const live = async (t: ReturnType<typeof make>) => {
    const app = (await t.prisma.application.findUnique({} as never)) as never;
    const target = (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never;
    return t.pre.computePreflight(app, target, {}, "u1", false, "mvLIVE");
  };
  const noGit = (host: "s1" | "s2" | "both") =>
    jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script, host === "both" || host === id ? { "TUGRA_FIT_TOOL git": "TUGRA_FIT_TOOL git 0" } : {}) };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });

  it("an accepted carry passes PRECHECK on a target without git (start accepted it; the live reads do not inspect the running image)", async () => {
    const t = make({ app: gitApp, send: noGit("s2") as never, frozenPlan: { image: { mode: "carry", sizeBytes: 1024 } } });
    expect((await live(t)).ok).toBe(true);
  });

  it("an accepted build on the source needs git on the source: present there, absent on the target, it passes; absent there, it fails naming the source", async () => {
    const plan = { image: { mode: "build", sizeBytes: null, buildHost: "source" } };
    expect((await live(make({ app: gitApp, send: noGit("s2") as never, frozenPlan: plan }))).ok).toBe(true);
    const r = await live(make({ app: gitApp, send: noGit("s1") as never, frozenPlan: plan }));
    expect(r.blockers.map((b) => [b.code, b.details?.side, b.details?.tools])).toEqual([["no_tool", "source", ["git"]]]);
  });

  it("an accepted build on the target fails without git there", async () => {
    const r = await live(make({ app: gitApp, send: noGit("s2") as never, frozenPlan: { image: { mode: "build", sizeBytes: null, buildHost: "target" } } }));
    expect(r.blockers.map((b) => [b.code, b.details?.side])).toEqual([["no_tool", "target"]]);
  });

  it("a build whose staged image is already on the target is adopted: no git needed there", async () => {
    const send = jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) {
        const out = fitAnswer(script, id === "s2" ? { "TUGRA_FIT_TOOL git": "TUGRA_FIT_TOOL git 0" } : {});
        return { exitCode: 0, output: id === "s2" && script.includes("tugra_capp:pre") ? out.replace(/TUGRA_FIT_IMG (\S+) ABSENT/g, `TUGRA_FIT_IMG $1 sha256:${"a".repeat(64)} 1 amd64`) : out };
      }
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
    const t = make({ app: gitApp, send: send as never, frozenPlan: { image: { mode: "build", sizeBytes: null, buildHost: "target" } } });
    expect((await live(t)).ok).toBe(true);
    expect(send.mock.calls.some((c) => c[0] === "s2" && c[1].includes("tugra_capp:pre"))).toBe(true);
  });
});

describe("MovePreflightService — retries of a live re-check", () => {
  const live = async (t: ReturnType<typeof make>) => {
    const app = (await t.prisma.application.findUnique({} as never)) as never;
    const target = (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never;
    return t.pre.computePreflight(app, target, {}, "u1", false, "mvLIVE");
  };
  const probeOut = (id: string) => (id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data"));

  it("only the reads that failed are read again", async () => {
    let fitCalls = 0;
    const send = jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return id === "s2" && fitCalls++ === 0 ? { exitCode: 0, output: "garbage" } : { exitCode: 0, output: fitAnswer(script) };
      return { exitCode: 0, output: probeOut(id) };
    });
    const t = make({ send: send as never });
    expect((await live(t)).ok).toBe(true);
    expect(send.mock.calls.filter((c) => c[0] === "s1")).toHaveLength(2); // the source: its move probe and its fit read, once each
    expect(send.mock.calls.filter((c) => c[0] === "s2" && c[1].includes("TUGRA_PROBE_END"))).toHaveLength(1); // the target's move probe was fine: not repeated
    expect(send.mock.calls.filter((c) => c[0] === "s2" && isFitScript(c[1]))).toHaveLength(2); // its fit read failed once and was read again
  });

  it("a slow failing read after the writer freeze stays inside the elapsed budget, and each retried probe gets the time that is left as its own deadline", async () => {
    const send = jest.fn(async (id: string, script: string, _cap: string, timeoutMs?: number) => {
      if (isFitScript(script) && id === "s2") {
        await new Promise((r) => setTimeout(r, 40));
        return { exitCode: 0, output: "garbage" };
      }
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script) };
      void timeoutMs;
      return { exitCode: 0, output: probeOut(id) };
    });
    const t = make({ send: send as never });
    t.pre.retryDelayMs = 10;
    t.pre.retryBudgetMs = 120;
    // a fake clock (Date.now and setTimeout): the elapsed time is the code's own, not the machine's load
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"], now: 1_800_000_000_000 });
    let r!: Awaited<ReturnType<typeof live>>;
    let took = 0;
    try {
      const started = Date.now();
      let done = false;
      const p = live(t).then((x) => ((done = true), x));
      for (let i = 0; !done && i < 10_000; i++) await jest.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
      r = await p;
      took = Date.now() - started;
    } finally {
      jest.useRealTimers();
    }
    expect(r.blockers.map((b) => b.code)).toContain("fit_probe_failed");
    expect(took).toBeLessThan(120 + 40 + 100); // the budget plus the read in flight when it ran out, plus slack; never three full attempts of 10 minutes
    const fitCalls = send.mock.calls.filter((c) => c[0] === "s2" && isFitScript(c[1]));
    expect(fitCalls[0][3]).toBe(600_000); // the first look keeps its usual time
    for (const c of fitCalls.slice(1)) expect(c[3]).toBeLessThanOrEqual(120); // every retried read is told how long it may take
  });

  it("a conflict that appears during the wait is reported: the database facts are read again before every verdict", async () => {
    const deployCount = jest.fn().mockResolvedValueOnce(0).mockResolvedValue(1);
    let n = 0;
    const send = jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script, id === "s2" && script.includes("net_check hub") && n++ === 0 ? { "TUGRA_FIT_NET hub": "TUGRA_FIT_NET hub 000 28" } : {}) };
      return { exitCode: 0, output: probeOut(id) };
    });
    const r = await live(make({ send: send as never, deployCount }));
    expect(r.blockers.map((b) => b.code)).toEqual(["deploy_active"]);
  });

  it("a cancelled move, one past its deadline or one already over is not retried", async () => {
    for (const row of [{ cancelRequested: true }, { deadlineAt: new Date(Date.now() - 1000) }, { phase: "FAILED" }]) {
      const send = jest.fn(async (id: string, script: string) => (isFitScript(script) ? { exitCode: 0, output: id === "s2" && script.includes("net_check hub") ? fitAnswer(script, { "TUGRA_FIT_NET hub": "TUGRA_FIT_NET hub 000 28" }) : fitAnswer(script) } : { exitCode: 0, output: probeOut(id) }));
      const r = await live(make({ send: send as never, moveRow: row }));
      expect(r.blockers.map((b) => b.code)).toEqual(["target_unreachable"]);
      expect(send.mock.calls.filter((c) => c[0] === "s2" && c[1].includes("net_check hub"))).toHaveLength(1);
    }
  });
});

describe("MovePreflightService — what is remembered", () => {
  const GIT = { source: "GIT", image: null, gitUrl: "https://git.example.com/o/r.git", gitBranch: "main" };
  const probeOut = (id: string, script = "") => {
    const base = id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data");
    return [...script.matchAll(/echo "TUGRA_HOSTPATH (\S+) /g)].reduce((o, m) => o.replace("TUGRA_PROBE_END", `TUGRA_HOSTPATH ${m[1]} 1\nTUGRA_PROBE_END`), base);
  };
  const send = () =>
    jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script) };
      if (script.includes("TUGRA_GIT_END")) return { exitCode: 0, output: "TUGRA_GIT_BRANCH OK\nTUGRA_GIT_COMMIT OK\nTUGRA_GIT_END\n" };
      return { exitCode: 0, output: probeOut(id, script) };
    });
  const pair = async (t: ReturnType<typeof make>) => ({ source: (await t.prisma.server.findUnique({ where: { id: "s1" } })) as never, target: (await t.prisma.server.findUnique({ where: { id: "s2" } })) as never });

  it("the same commit with another branch, address or stored credential is not answered from the old read", async () => {
    const sd = send();
    const t = make({ app: GIT, send: sd as never });
    const { target } = await pair(t);
    const run = (over: Record<string, unknown>) => t.pre.computePreflight({ ...APP, ...GIT, ...over } as never, target, {}, "u1", false);
    await run({});
    const n = sd.mock.calls.length;
    await run({});
    expect(sd.mock.calls.length).toBe(n); // unchanged: remembered
    for (const over of [{ gitBranch: "release" }, { gitUrl: "https://git.example.com/o/other.git" }, { gitTokenEnc: "rotated" }, { gitSshKeyEnc: "key" }, { gitSourceId: "gs9" }]) {
      const before = sd.mock.calls.length;
      await run(over);
      expect(sd.mock.calls.length).toBeGreaterThan(before);
    }
  });

  it("a host that was offline is not remembered as empty: when it is back the checks run", async () => {
    const sd = send();
    const online: Record<string, boolean> = { s1: true, s2: false };
    const t = make({ send: sd as never, online });
    const { target } = await pair(t);
    const r1 = await t.pre.computePreflight(APP as never, target, {}, "u1", false);
    expect(r1.blockers.map((b) => b.code)).toContain("agent_offline_target");
    online.s2 = true;
    const r2 = await t.pre.computePreflight(APP as never, target, {}, "u1", false);
    expect(r2.ok).toBe(true);
    expect(sd.mock.calls.some((c) => c[0] === "s2" && isFitScript(c[1]))).toBe(true);
  });

  it("two different lists of host paths never share an answer (a comma is not a separator)", async () => {
    const sd = send();
    const t = make({ send: sd as never });
    const { target } = await pair(t);
    const mounts = (...paths: string[]) => ({ ...APP, hostMounts: paths.map((hostPath) => ({ hostPath, containerPath: "/x" })) }) as never;
    await t.pre.computePreflight(mounts("/a,/b"), target, {}, "u1", false);
    const n = sd.mock.calls.length;
    await t.pre.computePreflight(mounts("/a", "/b"), target, {}, "u1", false);
    expect(sd.mock.calls.length).toBeGreaterThan(n);
    await t.pre.computePreflight(mounts("/a", "/b"), target, {}, "u1", false);
    const m = sd.mock.calls.length;
    await t.pre.computePreflight(mounts("/a", "/b"), target, {}, "u1", false);
    expect(sd.mock.calls.length).toBe(m);
  });
});

describe("MovePreflightService — Git credentials as the build resolves them", () => {
  const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
  const GIT = { source: "GIT", image: null, gitUrl: "https://git.example.com/o/r.git", gitBranch: "main" };
  const sendGit = () =>
    jest.fn(async (id: string, script: string) => {
      if (isFitScript(script)) return { exitCode: 0, output: fitAnswer(script) };
      if (script.includes("TUGRA_GIT_END")) return { exitCode: 0, output: "TUGRA_GIT_BRANCH OK\nTUGRA_GIT_COMMIT OK\nTUGRA_GIT_END\n" };
      return { exitCode: 0, output: id === "s1" ? PROBE_OUT("tugra_appv_capp_data", 2048) : TARGET_PROBE("tugra_appv_capp_data") };
    });
  const decrypt = (s: string): string => {
    if (s === "BAD") throw new Error("cannot decrypt");
    return s;
  };

  it("a valid linked token wins over an unreadable app token (the build tolerates it); the app token is not even decrypted", async () => {
    const sd = sendGit();
    const seen: string[] = [];
    const t = make({ app: { ...GIT, gitTokenEnc: "BAD", gitSourceId: "gs1" }, send: sd as never, decrypt: (s) => (seen.push(s), decrypt(s)), gitSources: { cloneToken: jest.fn(async () => "LINKED-TOKEN") } });
    const r = await t.svc.preflight("u1", "capp", input);
    expect(r.ok).toBe(true);
    expect(sd.mock.calls.find((c) => c[1].includes("TUGRA_GIT_END"))![1]).toContain(b64("LINKED-TOKEN"));
    expect(seen).not.toContain("BAD");
  });

  it("an unreadable app token without a linked source is no token (the public path), not a failed check", async () => {
    const sd = sendGit();
    const t = make({ app: { ...GIT, gitTokenEnc: "BAD" }, send: sd as never, decrypt });
    expect((await t.svc.preflight("u1", "capp", input)).ok).toBe(true);
    const git = sd.mock.calls.find((c) => c[1].includes("TUGRA_GIT_END"))![1];
    expect(git).not.toContain("GIT_ASKPASS");
  });
});
