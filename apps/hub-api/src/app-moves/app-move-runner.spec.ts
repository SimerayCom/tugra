import { APP_ID, FakeWorld, MOVE_BUILD_NONCE, MOVE_ID, type CommandRecord, type Row, type WorldOptions } from "./testing/fake-world";

const SRC_VOL = `tugra_appv_${APP_ID}_data`;

async function go(w: FakeWorld): Promise<void> {
  await w.build().run(MOVE_ID);
  await new Promise((r) => setImmediate(r)); // let fire-and-forget tails (drain, inline archive purge) settle
  await new Promise((r) => setImmediate(r));
}

/** The three invariants the spec asserts at every point of every run. */
function guard(w: FakeWorld): { violations: string[]; serverIds: Set<string> } {
  const out = { violations: [] as string[], serverIds: new Set<string>() };
  const prev = w.beforeCommand;
  w.beforeCommand = async (rec: CommandRecord) => {
    out.serverIds.add(String(w.app.serverId));
    // source volumes are never removed before COMPLETED (a volume rm aimed at the source host)
    if (rec.server === "s1" && /docker volume rm/.test(rec.script) && w.move.phase !== "COMPLETED") out.violations.push(`source volume removed during ${w.move.phase}: ${rec.kind}`);
    // serverId may only be the source until the cutover, then the target; never a third value
    if (!["s1", "s2"].includes(String(w.app.serverId))) out.violations.push(`app on unknown server ${w.app.serverId}`);
    // before the cutover tx commits the app is still on the source
    if (["QUEUED", "PRECHECK", "STOPPING_SOURCE", "TRANSFERRING"].includes(String(w.move.phase)) && w.app.serverId !== "s1") out.violations.push(`app moved early during ${w.move.phase}`);
    await prev?.(rec);
  };
  return out;
}

const runnableOnExactlyOneServer = (w: FakeWorld): boolean => {
  const hosts = Object.entries(w.running).filter(([, r]) => r).map(([h]) => h);
  return hosts.length <= 1 && (hosts.length === 0 || hosts[0] === w.app.serverId);
};

const kinds = (w: FakeWorld): string[] => w.kinds();

describe("AppMoveRunnerService — forward path", () => {
  it("classic RUNNING app: QUEUED -> PRECHECK -> STOPPING_SOURCE -> TRANSFERRING -> DEPLOYING -> FINALIZING -> COMPLETED, in the documented order", async () => {
    const w = new FakeWorld();
    const g = guard(w);
    await go(w);
    expect(w.phases).toEqual(["PRECHECK", "STOPPING_SOURCE", "TRANSFERRING", "DEPLOYING", "FINALIZING", "COMPLETED"]);
    expect(w.move.phase).toBe("COMPLETED");
    // command order: prepare on the target; stop + verify on the source; pack/stat/(relay)/drop per part; apply on the target; deploy; cleanup
    const order = kinds(w);
    expect(order.slice(0, 6)).toEqual(["prepare@s2", "stop@s1", "verify@s1", "fence-read@s1", "fence@s1", "pack@s1"]); // the write fence is in place before the first byte is packed
    expect(order.filter((k) => k === "stat@s1")).toHaveLength(3);
    expect(order.filter((k) => k === "drop@s1")).toHaveLength(3);
    expect(w.transferCalls).toBe(3);
    expect(order.indexOf("apply@s2")).toBeGreaterThan(order.lastIndexOf("drop@s1"));
    expect(order.indexOf("remove@s1")).toBeGreaterThan(order.indexOf("apply@s2"));
    expect(order.slice(-2).sort()).toEqual(["cleanup@s1", "cleanup@s2"]);
    expect(g.violations).toEqual([]);
    expect([...g.serverIds]).toEqual(["s1", "s2"]); // the server id flipped exactly once
  });

  it("the app ends on the target with the SAME id, running there, the source container removed but its volumes kept", async () => {
    const w = new FakeWorld();
    await go(w);
    expect(w.app.id).toBe(APP_ID);
    expect(w.app.serverId).toBe("s2");
    expect(w.app.status).toBe("RUNNING");
    expect(runnableOnExactlyOneServer(w)).toBe(true);
    expect(w.running).toEqual({ s1: false, s2: true });
    expect(w.onHost("remove").map((c) => c.server)).toEqual(["s1"]);
    // no volume rm anywhere on the source (the archive stays until archiveUntil)
    expect(w.commands.filter((c) => c.server === "s1" && /docker volume rm/.test(c.script))).toEqual([]);
    expect(runnableOnExactlyOneServer(w)).toBe(true);
  });

  it("records the transfer state per volume (PENDING -> PACKED -> TRANSFERRED -> APPLIED) with part/byte progress", async () => {
    const w = new FakeWorld();
    await go(w);
    const v = w.move.volumes[0];
    expect(v).toMatchObject({ state: "APPLIED", parts: 3, partsDone: 3, bytesDone: 3072, entries: 5, createdOnTarget: true, archiveOverwritten: false });
  });

  it("the move deploy is keyed move:<id> with the move's requester; the deployment id is stored", async () => {
    const w = new FakeWorld();
    await go(w);
    expect(w.deployments).toHaveLength(1);
    expect(w.deployments[0]).toMatchObject({ idempotencyKey: `move:${MOVE_ID}`, requestedBy: "u1" });
    expect(w.move.deploymentId).toBe(w.deployments[0].id);
  });

  it("cutover stamps legacy deployments/backups with the SOURCE, moves ONLY the app's log drains, and stores a secret-free snapshot", async () => {
    const w = new FakeWorld();
    w.deployments.push({ id: "old", appId: APP_ID, status: "SUCCESS", runServerId: null, idempotencyKey: null });
    await go(w);
    expect(w.deployments.find((d) => d.id === "old")!.runServerId).toBe("s1");
    expect(w.deployments.find((d) => d.idempotencyKey === `move:${MOVE_ID}`)!.runServerId ?? null).toBeNull(); // new deploys keep NULL = "current"
    // LOCAL (no destination / a LOCAL destination) are stamped, S3 is not
    expect(Object.fromEntries(w.volumeBackups.map((b) => [b.id, b.hostServerId]))).toEqual({ "vb-local": "s1", "vb-s3": null, "vb-localdest": "s1" });
    expect(Object.fromEntries(w.logDrains.map((d) => [d.id, d.serverId]))).toEqual({ ld1: "s2", "ld-server-wide": "s1" });
    expect(w.move.snapshotBefore).toEqual({ serverId: "s1", logDrains: [{ id: "ld1", serverId: "s1" }], domains: [] });
    expect(JSON.stringify(w.move.snapshotBefore)).not.toMatch(/env|cert|token|secret/i);
  });

  it("finalize: archive clock starts (retainDays), the completed notification carries names + date, audit trail, queue drained", async () => {
    const w = new FakeWorld({ retainDays: 3 });
    await go(w);
    expect(w.move.finishedAt).toBeInstanceOf(Date);
    expect(w.move.archiveUntil.getTime() - w.move.finishedAt.getTime()).toBeGreaterThan(3 * 86_400_000 - 5000);
    expect(w.move.archiveUntil.getTime() - w.move.finishedAt.getTime()).toBeLessThan(3 * 86_400_000 + 5000);
    expect(w.move.sourcePurgedAt).toBeNull();
    expect(w.move.ownerId).toBeNull();
    expect(w.events).toEqual([{ teamId: "t1", type: "app_move_completed", ctx: expect.objectContaining({ appId: APP_ID, appName: "blog", sourceName: "alpha", targetName: "beta", archiveUntil: expect.any(String) }) }]);
    expect(w.audits.map((a) => a.action)).toEqual(["app.move.cutover", "app.move.complete"]);
    expect(w.drains).toEqual([APP_ID]);
    expect(JSON.stringify(w.events)).not.toMatch(/agent-vx|sig=/);
  });

  it("a volume that is absent on the source / external is never packed (SKIPPED) and a move with NO data volume has no archive", async () => {
    const w = new FakeWorld({ volumes: [{ name: "x", dockerName: "tugra_appv_x", kind: "app", sizeBytes: null, state: "SKIPPED", parts: 0, partsDone: 0, bytesDone: 0, entries: null, createdOnTarget: false, archiveOverwritten: false }] });
    await go(w);
    expect(w.onHost("pack")).toEqual([]);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.move.archiveUntil).toBeNull();
    expect(w.move.sourcePurgedAt).toBeInstanceOf(Date); // nothing to archive: nothing to purge
    expect(w.events[0].ctx.archiveUntil).toBe("");
  });

  it("compose volumes are prepared with the labels compose expects (no 'not created for project' warning)", async () => {
    const dockerName = `tugra_${APP_ID}_dbdata`;
    const w = new FakeWorld({ app: { source: "COMPOSE" }, volumes: [{ name: "dbdata", dockerName, kind: "compose", sizeBytes: 100, state: "PENDING", parts: 0, partsDone: 0, bytesDone: 0, entries: null, createdOnTarget: false, archiveOverwritten: false }] });
    await go(w);
    const prep = w.onHost("prepare")[0].script;
    expect(prep).toContain(`--label com.docker.compose.project=tugra_${APP_ID}`);
    expect(prep).toContain("--label com.docker.compose.volume=dbdata");
    expect(w.move.phase).toBe("COMPLETED");
  });

  it("an archive-overwriting volume (it already existed on the target) is flagged and not marked createdOnTarget", async () => {
    const w = new FakeWorld();
    w.volumesOnHost.s2.add(SRC_VOL); // an earlier move left an archive here
    await go(w);
    expect(w.move.volumes[0]).toMatchObject({ createdOnTarget: false, archiveOverwritten: true, state: "APPLIED" });
  });
});

describe("AppMoveRunnerService — STOPPED / FAILED / NEW origins", () => {
  it("STOPPED origin: no stop before the copy needed, deployed on the target, then STOPPED again there", async () => {
    const w = new FakeWorld({ status: "STOPPED" });
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("stop").map((c) => c.server)).toEqual(["s2"]); // the post-deploy stop, only on the target
    expect(w.app.status).toBe("STOPPED");
    expect(w.app.serverId).toBe("s2");
    expect(w.running).toEqual({ s1: false, s2: false });
  });

  it("a STOPPED origin whose source is NOT actually quiescent is stopped first, then verified", async () => {
    const w = new FakeWorld({ status: "STOPPED" });
    w.running.s1 = true; // the row says STOPPED but a container still runs
    await go(w);
    expect(kinds(w).slice(0, 7)).toEqual(["prepare@s2", "verify@s1", "stop@s1", "verify@s1", "fence-read@s1", "fence@s1", "pack@s1"]);
    expect(w.move.phase).toBe("COMPLETED");
  });

  it("FAILED origin + a failing target deploy: NO rollback — stays on the target as FAILED with a warning", async () => {
    const w = new FakeWorld({ status: "FAILED" });
    w.deployOutcomes.move = "FAILED";
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.app.serverId).toBe("s2");
    expect(w.app.status).toBe("FAILED");
    expect(w.move.warnings).toEqual(expect.arrayContaining([{ code: "deploy_failed_after_move" }]));
    expect(w.phases).not.toContain("ROLLING_BACK");
  });

  it("a STOPPED origin whose target deploy fails IS rolled back (it must be able to run somewhere)", async () => {
    const w = new FakeWorld({ status: "STOPPED" });
    w.deployOutcomes.move = "FAILED";
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.app.serverId).toBe("s1");
    expect(w.app.status).toBe("STOPPED");
  });

  it("a STOPPED target stop that fails is only a warning (target_stop_failed)", async () => {
    const w = new FakeWorld({ status: "STOPPED" });
    w.handlers.stop = [(_n, server) => (server === "s2" ? { exitCode: 1, output: "boom" } : undefined)];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.move.warnings).toEqual(expect.arrayContaining([{ code: "target_stop_failed" }]));
  });

  it("NEW app (cheap path): config flip only — no agent command at all, no deploy, COMPLETED in the cutover tx with nothing to archive", async () => {
    const w = new FakeWorld({ status: "NEW" });
    guard(w);
    await go(w);
    expect(w.commands).toEqual([]);
    expect(w.deployments).toEqual([]);
    expect(w.phases).toEqual(["PRECHECK", "COMPLETED"]);
    expect(w.app).toMatchObject({ serverId: "s2", status: "NEW" });
    expect(w.move).toMatchObject({ phase: "COMPLETED", archiveUntil: null, ownerId: null });
    expect(w.move.sourcePurgedAt).toBeInstanceOf(Date);
    expect(w.events.map((e) => e.type)).toEqual(["app_move_completed"]);
  });
});

describe("AppMoveRunnerService — cutover field rules", () => {
  it("magic domain follows the target (acknowledged); the pre-image records the old one", async () => {
    const w = new FakeWorld({
      app: { domain: "blog-ab12cd.1-2-3-4.sslip.io", domainKind: "magic" },
      acks: { domainChanges: true },
      plan: { domain: { kind: "magic", from: "blog-ab12cd.1-2-3-4.sslip.io", to: "blog-ab12cd.5-6-7-8.sslip.io" } },
    });
    await go(w);
    expect(w.app.domain).toBe("blog-ab12cd.5-6-7-8.sslip.io");
    expect(w.move.snapshotBefore).toMatchObject({ serverId: "s1", domain: "blog-ab12cd.1-2-3-4.sslip.io" });
  });

  it("a busy host port is reallocated through the allocator INSIDE the transaction (acknowledged)", async () => {
    const w = new FakeWorld({ app: { hostPort: 8080 }, acks: { hostPortChanged: true }, plan: { hostPort: { from: 8080, to: 20001 } } });
    w.otherApps.push({ id: "other", serverId: "s2", hostPort: 8080, portMappings: null, extraPorts: null });
    await go(w);
    expect(w.app.hostPort).toBe(20001);
    expect(w.portAlloc.allocate).toHaveBeenCalledWith("s2", 1, expect.anything(), expect.any(Set));
    expect(w.move.snapshotBefore).toMatchObject({ hostPort: 8080 });
  });

  it("the reallocated port is chosen against the target's extraPorts AND the moving app's own baked ports, not only live listeners", async () => {
    const w = new FakeWorld({ app: { hostPort: 8080, extraPorts: [{ hostPort: 20002, containerPort: 1 }], portMappings: [{ hostPort: 20003 }] }, acks: { hostPortChanged: true }, plan: { hostPort: { from: 8080, to: 20001 } } });
    w.otherApps.push({ id: "other", serverId: "s2", hostPort: 8080, portMappings: null, extraPorts: [{ hostPort: 20001 }] });
    (w.portAlloc.allocate as jest.Mock).mockResolvedValueOnce([20004]); // what a correct allocator returns given the set it was handed
    await go(w);
    const taken = (w.portAlloc.allocate as jest.Mock).mock.calls[0][3] as Set<number>;
    expect([...taken].sort((a, b) => a - b)).toEqual([8080, 20001, 20002, 20003]);
    expect(w.app.hostPort).toBe(20004);
    expect(w.move.phase).toBe("COMPLETED");
  });

  it("a reallocated port that collides with a baked port aborts the cutover (the defensive check), source untouched", async () => {
    const w = new FakeWorld({ app: { hostPort: 8080, extraPorts: [{ hostPort: 20001 }] }, acks: { hostPortChanged: true }, plan: { hostPort: { from: 8080, to: 20001 } } });
    w.otherApps.push({ id: "other", serverId: "s2", hostPort: 8080, portMappings: null, extraPorts: null });
    await go(w); // the (fake) allocator ignores `probed` and hands out 20001, which the app itself bakes in
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "cutover_failed" });
    expect(w.app).toMatchObject({ serverId: "s1", hostPort: 8080 });
  });

  it("a free host port is kept (the allocator is not consulted)", async () => {
    const w = new FakeWorld({ app: { hostPort: 8080 }, plan: { hostPort: { from: 8080, to: 8080 } } });
    await go(w);
    expect(w.app.hostPort).toBe(8080);
    expect(w.portAlloc.allocate).not.toHaveBeenCalled();
  });

  it("dropped host-bound settings (acknowledged) are cleared and remembered", async () => {
    const w = new FakeWorld({
      app: { cpusetCpus: "0-15", gpus: "all", allowPrivilegedDockerOptions: true, dockerOptions: "--privileged" },
      acks: { resetCpuset: true, dropGpus: true, dropPrivilegedOptions: true },
    });
    w.servers.s2.cpuCores = 4;
    await go(w);
    expect(w.app).toMatchObject({ cpusetCpus: null, gpus: null, allowPrivilegedDockerOptions: false, dockerOptions: null });
    expect(w.move.snapshotBefore).toMatchObject({ cpusetCpus: "0-15", gpus: "all", allowPrivilegedDockerOptions: true, dockerOptions: "--privileged" });
  });

  it("a template compose gets its self-urls rebased to the target", async () => {
    const composeFile = "services:\n  a:\n    environment:\n      URL: http://blog-ab12cd.1-2-3-4.sslip.io\n";
    const w = new FakeWorld({
      app: { source: "COMPOSE", templateSlug: "wp", composeFile, domain: "blog-ab12cd.1-2-3-4.sslip.io", domainKind: "magic" },
      acks: { domainChanges: true },
      plan: { domain: { kind: "magic", from: "blog-ab12cd.1-2-3-4.sslip.io", to: "blog-ab12cd.5-6-7-8.sslip.io" } },
      volumes: [],
    });
    await go(w);
    expect(w.app.composeFile).toContain("blog-ab12cd.5-6-7-8.sslip.io");
    expect(w.move.snapshotBefore.composeFile).toBe(composeFile);
  });

  it("an acknowledgement that went missing by cutover time (the situation changed) rolls back instead of silently continuing", async () => {
    const w = new FakeWorld({ app: { hostPort: 8080 }, acks: {}, plan: { hostPort: { from: 8080, to: 8080 } } });
    w.otherApps.push({ id: "other", serverId: "s2", hostPort: 8080, portMappings: null, extraPorts: null });
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "changed_under_us" });
    expect(w.app).toMatchObject({ serverId: "s1", hostPort: 8080 });
  });
});

// ───────────────────────────── failure injection ─────────────────────────────

const fail = (exitCode: number, output = "boom\n") => ({ exitCode, output });
const only = (server: string, r: { exitCode: number; output: string }) => (_n: number, s: string) => (s === server ? r : undefined);
const badTransfer = { ok: false, sendExit: 22, recvExit: 0, detail: "source exit 22: curl: (22) 502" };

function expectRolledBack(w: FakeWorld, reason: string, phase: string, opts: { restarted?: boolean } = {}): void {
  expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: reason, failurePhase: phase, ownerId: null });
  expect(w.move.finishedAt).toBeTruthy();
  // the app is back where it was, in the state it was
  expect(w.app.serverId).toBe("s1");
  expect(w.app.status).toBe("RUNNING");
  if (opts.restarted !== false) expect(w.running).toEqual({ s1: true, s2: false });
  // the source's DATA was never touched (the volume exists untouched; no volume rm aimed at the source)
  expect(w.commands.filter((c) => c.server === "s1" && /docker volume rm/.test(c.script))).toEqual([]);
  expect(w.events.map((e) => e.type)).toEqual(["app_move_rolled_back"]);
  expect(w.events[0].ctx.reason).toBe(reason);
  expect(w.audits.map((a) => a.action)).toContain("app.move.rollback");
  expect(w.drains).toEqual([APP_ID]);
}

describe("AppMoveRunnerService — every failure before the cutover rolls back with the source intact", () => {
  const cases: [string, (w: FakeWorld) => void, string, string, { restarted?: boolean }?][] = [
    ["stop command fails", (w) => (w.handlers.stop = [only("s1", fail(1))]), "stop_failed", "STOPPING_SOURCE"],
    ["the app is still running after the stop (unverified)", (w) => (w.handlers.verify = [() => fail(1, "TUGRA_VX_RUNNING\n")]), "stop_unverified", "STOPPING_SOURCE"],
    ["prepare fails", (w) => (w.handlers.prepare = [() => fail(1)]), "prepare_failed", "PRECHECK", { restarted: true }],
    ["prepare output is unparseable", (w) => (w.handlers.prepare = [() => ({ exitCode: 0, output: "garbage" })]), "prepare_failed", "PRECHECK"],
    ["pack fails", (w) => (w.handlers.pack = [() => fail(1)]), "pack_failed", "TRANSFERRING"],
    ["pack output is unparseable", (w) => (w.handlers.pack = [() => ({ exitCode: 0, output: "TUGRA_VX_PACKED parts=0 entries=1" })]), "pack_failed", "TRANSFERRING"],
    ["a part cannot be measured", (w) => (w.handlers.stat = [() => ({ exitCode: 0, output: "nope" })]), "part_stat_failed", "TRANSFERRING"],
    ["a part fails 3 times in a row", (w) => (w.transferResults = [badTransfer, badTransfer, badTransfer]), "transfer_failed", "TRANSFERRING"],
    ["the target reports a sha mismatch", (w) => (w.transferResults = Array(3).fill({ ...badTransfer, recvExit: 66 })), "sha_mismatch", "TRANSFERRING"],
    ["the target reports a size mismatch", (w) => (w.transferResults = Array(3).fill({ ...badTransfer, recvExit: 65 })), "size_mismatch", "TRANSFERRING"],
    ["apply aborts before the wipe (72)", (w) => (w.handlers.apply = [() => fail(72)]), "apply_aborted", "TRANSFERRING"],
    ["apply fails and rolls back (71)", (w) => (w.handlers.apply = [() => fail(71)]), "apply_rolled_back", "TRANSFERRING"],
    ["apply AND its rollback fail (70)", (w) => (w.handlers.apply = [() => fail(70)]), "apply_rollback_failed", "TRANSFERRING"],
    ["the extracted entry count differs (68)", (w) => (w.handlers.apply = [() => fail(68)]), "entry_count_mismatch", "TRANSFERRING"],
    ["apply reports a different count than the pack", (w) => (w.handlers.apply = [() => ({ exitCode: 0, output: "TUGRA_VX_APPLY_OK entries=4\n" })]), "entry_count_mismatch", "TRANSFERRING"],
    ["apply fails with an unknown code", (w) => (w.handlers.apply = [() => fail(5)]), "apply_failed", "TRANSFERRING"],
    ["a new blocker appears at PRECHECK", (w) => (w.preflight = () => ({ ...w.okPreflight(), ok: false, blockers: [{ code: "db_links_exist" }] })), "preflight_changed", "PRECHECK"],
    ["the planned volume set changed", (w) => (w.preflight = () => ({ ...w.okPreflight(), plan: { ...w.okPreflight().plan, volumes: [] } })), "preflight_changed", "PRECHECK"],
    ["the derived domain changed", (w) => (w.preflight = () => ({ ...w.okPreflight(), plan: { ...w.okPreflight().plan, domain: { kind: "magic", from: "a", to: "b" } } })), "preflight_changed", "PRECHECK"],
    ["the app was moved/edited under us (CAS lost)", (w) => (w.beforeCommand = (rec) => void (rec.kind === "apply" && (w.app.serverId = "sX"))), "changed_under_us", "TRANSFERRING", { restarted: false }],
  ];

  // (rest params: jest-each would mistake a 5th declared parameter for a `done` callback on rows that omit it)
  it.each(cases)("%s", async (...row) => {
    const [, arrange, reason, phase, opts] = row;
    const w = new FakeWorld();
    const g = guard(w);
    arrange(w);
    // a guard replaced by arrange() (CAS case) must still be restored for the invariant check below
    if (reason !== "changed_under_us") expect(w.beforeCommand).toBeDefined();
    await go(w);
    if (reason === "changed_under_us") {
      expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: reason, failurePhase: "TRANSFERRING" });
      expect(w.app.serverId).toBe("sX"); // we never touched an app someone else moved
      return;
    }
    expectRolledBack(w, reason, phase, opts);
    expect(g.violations).toEqual([]);
    expect(runnableOnExactlyOneServer(w)).toBe(true);
    // never a cutover: the move deploy was not enqueued, the stamps were not written
    expect(w.deployments).toEqual([]);
    expect(w.volumeBackups.every((b) => b.hostServerId === null)).toBe(true);
    expect(w.move.snapshotBefore).toBeNull();
    expect(w.move.cutoverAt).toBeNull();
  });

  it("rollback cleans the TARGET: staging + the volumes THIS move created + the apply snapshot, label-checked in-script; source staging too", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => fail(71)];
    await go(w);
    const cleanups = w.onHost("cleanup");
    expect(cleanups.map((c) => c.server).sort()).toEqual(["s1", "s2"]);
    const target = cleanups.find((c) => c.server === "s2")!.script;
    expect(target).toContain(`docker volume rm '${SRC_VOL}'`);
    expect(target).toContain(`tugra_restore_rb_${MOVE_ID}_0`);
    expect(target).toContain(`[ "$lb" = '${MOVE_ID}' ]`);
    expect(cleanups.find((c) => c.server === "s1")!.script).not.toContain("docker volume rm"); // the source only loses its staging dir
    expect(w.move.targetPurgedAt).toBeTruthy();
  });

  it("an archive-overwritten volume is NEVER removed by the rollback (only its rollback snapshot is)", async () => {
    const w = new FakeWorld();
    w.volumesOnHost.s2.add(SRC_VOL);
    w.handlers.apply = [() => fail(71)];
    await go(w);
    const target = w.onHost("cleanup").find((c) => c.server === "s2")!.script;
    expect(target).not.toContain(`docker volume rm '${SRC_VOL}'`);
    expect(target).toContain(`tugra_restore_rb_${MOVE_ID}_0`);
  });

  it("apply exit 70 (extract AND rollback failed): the rollback snapshot is the only intact copy, so the rollback keeps it, flags it and warns", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => fail(70, "RECOVERY_REQUIRED rollback=tugra_restore_rb_x\n")];
    await go(w);
    const target = w.onHost("cleanup").find((c) => c.server === "s2")!.script;
    expect(target).toContain(`docker volume rm '${SRC_VOL}'`); // the volume this move created still goes
    expect(target).not.toContain(`tugra_restore_rb_${MOVE_ID}_0`); // the snapshot does not
    expect(w.move.volumes[0]).toMatchObject({ rollbackKept: true });
    expect(w.move.warnings).toEqual([{ code: "apply_snapshot_kept", details: { volume: "data", snapshot: `tugra_restore_rb_${MOVE_ID}_0` } }]);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "apply_rollback_failed", targetPurgedAt: expect.any(Date) });
  });

  it("an apply with an UNKNOWN outcome (timeout / lost agent) keeps the snapshot of an overwritten archive, not that of a fresh volume", async () => {
    const overwritten = new FakeWorld();
    overwritten.volumesOnHost.s2.add(SRC_VOL);
    overwritten.handlers.apply = [() => { throw new Error("command timed out"); }];
    await go(overwritten);
    expect(overwritten.move.volumes[0]).toMatchObject({ archiveOverwritten: true, rollbackKept: true });
    expect(overwritten.onHost("cleanup").find((c) => c.server === "s2")!.script).not.toContain(`tugra_restore_rb_${MOVE_ID}_0`);

    const fresh = new FakeWorld();
    fresh.handlers.apply = [() => { throw new Error("command timed out"); }];
    await go(fresh);
    expect(fresh.move.volumes[0].rollbackKept).toBeUndefined();
    expect(fresh.onHost("cleanup").find((c) => c.server === "s2")!.script).toContain(`tugra_restore_rb_${MOVE_ID}_0`);
  });

  it("a prepare that fails after creating some volumes: the rollback removes them by label (createdOnTarget was never recorded)", async () => {
    const w = new FakeWorld();
    w.handlers.prepare = [() => fail(1, `TUGRA_VX_CREATED ${SRC_VOL} 1\ndocker: no space left\n`)];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "prepare_failed" });
    expect(w.move.volumes[0].createdOnTarget).toBe(false);
    const target = w.onHost("cleanup").find((c) => c.server === "s2")!.script;
    expect(target).toContain(`docker volume rm '${SRC_VOL}'`);
    expect(target).toContain(`[ "$lb" = '${MOVE_ID}' ]`);
    expect(w.move.targetPurgedAt).toBeTruthy();
  });

  it("an offline target during rollback: cleanup is skipped and left for the sweeper (targetPurgedAt stays NULL) — the app is still restored", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => { w.online.s2 = false; return fail(71); }];
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.targetPurgedAt).toBeNull();
    expect(w.onHost("cleanup").map((c) => c.server)).toEqual(["s1"]);
    expect(w.app.status).toBe("RUNNING");
  });

  it("a target that goes offline mid-copy is reported as agent_offline", async () => {
    const w = new FakeWorld();
    w.handlers.pack = [() => { w.online.s2 = false; return undefined; }];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "agent_offline" });
  });

  it("a failure BEFORE the stop never touches the running app (no stop, no restart)", async () => {
    const w = new FakeWorld();
    w.handlers.prepare = [() => fail(1)];
    await go(w);
    expect(w.onHost("stop")).toEqual([]);
    expect(w.onHost("start")).toEqual([]);
    expect(w.running.s1).toBe(true);
  });

  it("a failed stop restarts the source (a partial stop may have happened)", async () => {
    const w = new FakeWorld();
    w.handlers.stop = [only("s1", fail(1))];
    await go(w);
    expect(w.onHost("start").map((c) => c.server)).toEqual(["s1"]);
  });
});

describe("AppMoveRunnerService — user deploys during PRECHECK", () => {
  it("a RUNNING user deploy is waited out (bounded) and the move then proceeds; QUEUED ones were never a blocker", async () => {
    const w = new FakeWorld();
    const dep = { id: "u1", appId: APP_ID, status: "RUNNING", idempotencyKey: null };
    w.deployments.push(dep, { id: "u2", appId: APP_ID, status: "QUEUED", idempotencyKey: null });
    // the user's deploy ends while the move waits for it: on the runner's first wait sleep (an event, not a 15 ms timer racing the bound)
    w.timingOverride = { userDeployWaitMs: 600_000 };
    const r = w.build() as unknown as { sleep: (ms: number) => Promise<void>; run: (id: string) => Promise<void> };
    const sleep = r.sleep.bind(r);
    r.sleep = async (ms: number) => {
      dep.status = "SUCCESS";
      return sleep(ms);
    };
    await r.run(MOVE_ID);
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.move.logTail).toContain("waiting for a running deployment");
  });

  it("one that never ends fails the PRECHECK at the wait's bound with a clear reason, before anything on the source is touched", async () => {
    const w = new FakeWorld();
    w.deployments.push({ id: "u1", appId: APP_ID, status: "RUNNING", idempotencyKey: null });
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "preflight_changed", failurePhase: "PRECHECK" });
    expect(w.onHost("stop")).toEqual([]);
  });
});

describe("AppMoveRunnerService — retries, backoff, cancel, deadline", () => {
  it("a part that fails twice and then succeeds is retried (3 attempts) without failing the move", async () => {
    const w = new FakeWorld();
    w.transferResults = [badTransfer, badTransfer];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.transferCalls).toBe(2 + 3); // 2 failed attempts + 3 parts
    expect(w.move.logTail).toContain("part 0 of volume 0 failed (attempt 1)");
  });

  it("a busy relay seat waits with backoff and does NOT consume attempts", async () => {
    const w = new FakeWorld();
    w.transferResults = Array(8).fill({ ok: false, busy: true, sendExit: null, recvExit: null, detail: "relay busy" });
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.transferCalls).toBe(8 + 3);
  });

  it("a stalled link is retried beyond the usual three attempts and each retry gets a bigger time budget, then the move rolls back with the named reason transfer_stalled", async () => {
    const w = new FakeWorld();
    w.transferResults = Array(10).fill({ ...badTransfer, stalled: true, detail: "stalled: no bytes moved for 120 s" });
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "transfer_stalled", failurePhase: "TRANSFERRING" });
    expect(w.transferCalls).toBe(6);
    const budgets = w.transferLog.map((r) => (r.maxTimeSec as number | undefined) ?? 0);
    expect(budgets[0]).toBe(0); // the first attempt runs on the defaults
    expect(budgets).toEqual([...budgets].sort((a, b) => a - b));
    expect(budgets[5]).toBeGreaterThan(budgets[1]);
    expect(w.move.logTail).toContain("attempt 1, stalled");
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
  });

  it("a slow part that finally gets through resumes where it was: parts the target already confirmed are never sent again", async () => {
    const w = new FakeWorld();
    // part 0 ok, part 1 stalls twice, then everything goes through
    w.transferResults = [{ ok: true, bytes: 1024 }, { ...badTransfer, stalled: true }, { ...badTransfer, stalled: true }];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.transferLog.map((r) => r.part)).toEqual([0, 1, 1, 1, 2]);
    expect(w.onHost("pack")).toHaveLength(1); // never packed again
  });

  it.each(["prepare", "stop", "pack", "stat", "apply"])("cancel injected during %s: rolls back with reason `cancelled`, app restored", async (kind) => {
    const w = new FakeWorld();
    const g = guard(w);
    const base = w.beforeCommand;
    w.beforeCommand = async (rec) => {
      await base?.(rec);
      if (rec.kind === kind) {
        w.move.cancelRequested = true;
        w.runner.requestCancel(MOVE_ID);
      }
    };
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "cancelled" });
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(g.violations).toEqual([]);
    expect(w.deployments).toEqual([]);
  });

  it("cancel racing the cutover: the cutover transaction's compare-and-set loses -> nothing moved, rolled back", async () => {
    const w = new FakeWorld({ app: { hostPort: 8080 }, plan: { hostPort: { from: 8080, to: 8080 } } });
    w.portAlloc.probeUsedPorts = async () => {
      w.move.cancelRequested = true; // lands between the last checkpoint and the transaction
      return new Set<number>();
    };
    // keep the checkpoint before the cutover quiet: the flag is set only AFTER it ran
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "cancelled" });
    expect(w.app.serverId).toBe("s1");
    expect(w.logDrains.find((d) => d.id === "ld1")!.serverId).toBe("s1");
    expect(w.volumeBackups.every((b) => b.hostServerId === null)).toBe(true);
  });

  it("the deadline passing mid-transfer rolls back with deadline_exceeded", async () => {
    const w = new FakeWorld();
    w.handlers.stat = [() => { w.move.deadlineAt = new Date(Date.now() - 1000); return undefined; }];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "deadline_exceeded" });
  });

  it("heartbeat + ownership: the row is owned by this boot while it runs, heartbeats, and is released at the end", async () => {
    const w = new FakeWorld();
    let owner: unknown;
    w.handlers.pack = [() => { owner = w.move.ownerId; return undefined; }];
    const base = w.beforeCommand;
    w.beforeCommand = async (rec) => {
      await base?.(rec);
      if (rec.kind === "pack") await new Promise((r) => setTimeout(r, 25)); // long enough for several 5 ms heartbeats
    };
    await go(w);
    expect(owner).toBe("boot-1");
    expect(w.move.heartbeatAt).toBeTruthy();
    expect(w.move.ownerId).toBeNull();
  });

  it("a second run() of the same move is a no-op while one is active, and run() of a terminal move does nothing", async () => {
    const w = new FakeWorld();
    const r = w.build();
    await Promise.all([r.run(MOVE_ID), r.run(MOVE_ID)]);
    expect(w.onHost("prepare")).toHaveLength(1);
    const before = w.commands.length;
    await r.run(MOVE_ID); // already COMPLETED
    expect(w.commands.length).toBe(before);
  });
});

// ───────────────────────────── after the cutover ─────────────────────────────

describe("AppMoveRunnerService — failure after the cutover rolls back from the snapshot", () => {
  const rich = (): WorldOptions => ({
    app: { hostPort: 8080, domain: "blog-ab12cd.1-2-3-4.sslip.io", domainKind: "magic" },
    acks: { hostPortChanged: true, domainChanges: true },
    plan: { hostPort: { from: 8080, to: 20001 }, domain: { kind: "magic", from: "blog-ab12cd.1-2-3-4.sslip.io", to: "blog-ab12cd.5-6-7-8.sslip.io" } },
  });
  const worldWithBusyPort = (o: WorldOptions): FakeWorld => {
    const w = new FakeWorld(o);
    w.otherApps.push({ id: "other", serverId: "s2", hostPort: 8080, portMappings: null, extraPorts: null });
    return w;
  };

  it("target deploy FAILED (RUNNING origin): serverId, domain, hostPort and log drains are restored; the target container removed; the source restarted", async () => {
    const w = worldWithBusyPort(rich());
    const g = guard(w);
    w.deployOutcomes.move = "FAILED";
    await go(w);
    expect(w.phases).toEqual(["PRECHECK", "STOPPING_SOURCE", "TRANSFERRING", "DEPLOYING", "ROLLING_BACK", "ROLLED_BACK"]);
    expectRolledBack(w, "deploy_failed", "DEPLOYING");
    expect(w.app).toMatchObject({ serverId: "s1", hostPort: 8080, domain: "blog-ab12cd.1-2-3-4.sslip.io", domainKind: "magic" });
    expect(w.logDrains.find((d) => d.id === "ld1")!.serverId).toBe("s1");
    expect(w.onHost("remove").map((c) => c.server)).toEqual(["s2"]); // the target's container; its volumes go through the label-checked cleanup
    expect(g.violations).toEqual([]);
    // the stamps are CORRECT (they say where that data physically lives) and are not reversed
    expect(w.volumeBackups.find((b) => b.id === "vb-local")!.hostServerId).toBe("s1");
  });

  it("the cutover pre-image round-trips: after a rollback the app row equals what it was before the move", async () => {
    const w = worldWithBusyPort(rich());
    const before = { ...w.app };
    w.deployOutcomes.move = "FAILED";
    await go(w);
    for (const k of ["serverId", "hostPort", "domain", "domainKind", "composeFile", "cpusetCpus", "gpus", "dockerOptions", "allowPrivilegedDockerOptions"]) expect(w.app[k]).toEqual(before[k]);
  });

  it("the move's queued deploy is cancelled so it can never run on the wrong server; waiting deploys resume afterwards", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "HANG";
    const orig = w.apps.submitMoveDeploy;
    w.apps.submitMoveDeploy = async (...a: unknown[]) => {
      const r = await orig(...a);
      w.move.deadlineAt = new Date(Date.now() - 1); // the wait for the deploy times out
      return r;
    };
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "deploy_timeout", failurePhase: "DEPLOYING" });
    expect(w.deployments[0].status).toBe("CANCELLED");
    expect(w.app.serverId).toBe("s1");
    expect(w.drains).toEqual([APP_ID]);
  });

  it("when `docker start` on the source fails (container gone) a normal deploy `move:<id>:rb` brings the app back", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    w.handlers.start = [only("s1", fail(1, "No such container"))];
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    const rb = w.deployments.find((d) => d.idempotencyKey === `move:${MOVE_ID}:rb`)!;
    expect(rb).toBeDefined();
    expect(rb.status).toBe("SUCCESS");
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
  });

  it("source restart impossible (start fails AND the rollback deploy fails): FAILED + app FAILED + a CRITICAL notification; the source data is untouched", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    w.deployOutcomes.rb = "FAILED";
    w.handlers.start = [only("s1", fail(1))];
    await go(w);
    expect(w.move).toMatchObject({ phase: "FAILED", failureReason: "deploy_failed", ownerId: null });
    expect(w.app.status).toBe("FAILED");
    expect(w.events.map((e) => e.type)).toEqual(["app_move_failed"]);
    expect(w.audits.map((a) => a.action)).toContain("app.move.fail");
    expect(w.commands.filter((c) => c.server === "s1" && /docker volume rm/.test(c.script))).toEqual([]);
  });

  it("FAILED because the source could not be restarted: needs attention (neither purge stamp set, even though the target cleanup succeeded) and a critical notification", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    w.deployOutcomes.rb = "FAILED";
    w.handlers.start = [only("s1", fail(1))];
    await go(w);
    expect(w.onHost("cleanup").some((c) => c.server === "s2")).toBe(true); // the target WAS cleaned...
    expect(w.move).toMatchObject({ phase: "FAILED", sourcePurgedAt: null, targetPurgedAt: null }); // ...but that must not read as "handled"
    // the predicate every consumer (view, preflight blocker, banner) keys on
    expect(w.move.phase === "FAILED" && !w.move.sourcePurgedAt && !w.move.targetPurgedAt).toBe(true);
    expect(w.events.map((e) => e.type)).toEqual(["app_move_failed"]);
  });

  it("the rollback fallback deploy gets its OWN time budget: a rollback for deploy_timeout (move deadline already spent) still waits for it and succeeds", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "HANG";
    w.deployDelayMs = 25;
    w.timingOverride = { rollbackDeployWaitMs: 60_000 }; // the rollback's own budget, wide enough for a busy machine
    w.handlers.start = [only("s1", fail(1, "No such container"))];
    const orig = w.apps.submitMoveDeploy;
    w.apps.submitMoveDeploy = async (...a: unknown[]) => {
      const r = await orig(...a);
      w.move.deadlineAt = new Date(Date.now() - 1); // spent for good: every poll of the forward wait says TIMEOUT
      return r;
    };
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "deploy_timeout" });
    expect(w.deployments.find((d) => d.idempotencyKey === `move:${MOVE_ID}:rb`)!.status).toBe("SUCCESS");
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
  });

  it("...and that wait is bounded: an rb deploy that never ends fails the rollback at its own budget (FAILED, needs attention)", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "HANG";
    w.deployOutcomes.rb = "HANG";
    w.handlers.start = [only("s1", fail(1, "No such container"))];
    const orig = w.apps.submitMoveDeploy;
    w.apps.submitMoveDeploy = async (...a: unknown[]) => {
      const r = await orig(...a);
      w.move.deadlineAt = new Date(Date.now() - 1);
      return r;
    };
    await go(w);
    expect(w.move).toMatchObject({ phase: "FAILED", sourcePurgedAt: null, targetPurgedAt: null });
    expect(w.app.status).toBe("FAILED");
  });

  it("a rollback that finds the app on NEITHER server refuses to guess: FAILED (needs a human)", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    const base = w.beforeCommand;
    w.beforeCommand = async (rec) => {
      await base?.(rec);
      if (rec.kind === "remove" && rec.phase === "ROLLING_BACK") w.app.serverId = "s9";
    };
    // make the restore step see the foreign value: flip it as soon as the rollback starts
    const orig = w.apps.cancelMoveDeployment;
    w.apps.cancelMoveDeployment = async (...a: unknown[]) => {
      w.app.serverId = "s9";
      return orig(...a);
    };
    w.deployments.push({ id: "stuck", appId: APP_ID, status: "QUEUED", idempotencyKey: `move:${MOVE_ID}` });
    await go(w);
    expect(w.move.phase).toBe("FAILED");
    expect(w.app.serverId).toBe("s9"); // untouched
  });

  it("source offline when the rollback needs to restart it: the move stays ROLLING_BACK (released for recovery); the next run finishes it exactly once", async () => {
    const w = new FakeWorld();
    w.deployOutcomes.move = "FAILED";
    const r = w.build();
    w.online.s1 = true;
    // the source drops off right after the target container is removed
    w.handlers.remove = [(n, server) => { if (server === "s2" && n === 1) w.online.s1 = false; return undefined; }];
    await r.run(MOVE_ID);
    expect(w.move.phase).toBe("ROLLING_BACK");
    expect(w.move.ownerId).toBeNull();
    expect(w.events).toEqual([]);
    // later: the agent is back; recovery (a fresh run) completes the rollback — idempotently
    w.online.s1 = true;
    const restores = JSON.stringify(w.move.snapshotBefore);
    await r.run(MOVE_ID);
    await new Promise((x) => setImmediate(x));
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.events.map((e) => e.type)).toEqual(["app_move_rolled_back"]);
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(w.running).toEqual({ s1: true, s2: false });
    expect(JSON.stringify(w.move.snapshotBefore)).toBe(restores);
  });
});

describe("AppMoveRunnerService — the temporary address is probed before any DNS step (row 72)", () => {
  it("after the app's own deploy on the target, the new server is asked once for the app's name by address; the answer is in the report; DNS is written only afterwards", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4" });
    let dnsWrittenAtProbe = -1;
    let phaseAtProbe = "";
    let runsOnAtProbe = "";
    w.handlers["temp-probe"] = [
      (_n, server, script) => {
        dnsWrittenAtProbe = w.provider.applied.length;
        phaseAtProbe = String(w.move.phase);
        runsOnAtProbe = server;
        expect(script).toContain("--resolve 'blog.example.com:443:5.6.7.8'");
        return { exitCode: 0, output: "TUGRA_TEMP_PROBE 200 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" };
      },
    ];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("temp-probe")).toHaveLength(1);
    expect(runsOnAtProbe).toBe("s2"); // the target server
    expect(phaseAtProbe).toBe("FINALIZING"); // after the deploy
    expect(dnsWrittenAtProbe).toBe(0); // before any DNS record was written
    expect(w.provider.applied.length).toBeGreaterThan(0); // and the DNS step did happen afterwards
    const dom = (w.move.domainsReport as { domains: Array<{ hostname: string; probe?: unknown }> }).domains.find((x) => x.hostname === "blog.example.com")!;
    expect(dom.probe).toMatchObject({ address: "5.6.7.8", status: 200, ok: true });
    expect((w.move.warnings as Array<{ code: string }>).map((x) => x.code)).not.toContain("temp_probe_failed");
  });

  it("a failed probe is a warning with the status, never a reason to roll the move back", async () => {
    const w = new FakeWorld({ repointDns: false });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 502 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" })];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.move.warnings).toEqual(expect.arrayContaining([{ code: "temp_probe_failed", details: { hostname: "blog.example.com", status: 502 } }]));
  });

  it("a probe that failed holds the automatic DNS repoint back: the names stay where they are, the report says why (with the probe's status), and the owner is told", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4" });
    w.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 503 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" })];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED"); // the app is on the new server; the decision about its name is the owner's
    expect(w.provider.applied).toHaveLength(0); // no DNS record was written
    expect(w.provider.records[0].content).toBe("1.2.3.4"); // the name still points at the old server
    const dom = (w.move.domainsReport as { domains: Array<{ hostname: string; probe?: { ok: boolean; status: number | null }; dns?: { outcome: string; reason?: string; records: unknown[] } }> }).domains.find((x) => x.hostname === "blog.example.com")!;
    expect(dom.probe).toMatchObject({ ok: false, status: 503 });
    expect(dom.dns).toMatchObject({ outcome: "review", reason: "target_not_serving", records: [] });
    const codes = (w.move.warnings as Array<{ code: string }>).map((x) => x.code);
    expect(codes).toEqual(expect.arrayContaining(["temp_probe_failed", "dns_review_required"]));
  });

  it("a failed probe also keeps the source container exactly as it is (and its uploaded certificate): said in a warning, recorded on the move, and left for the archive purge", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 503 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" })];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.commands.filter((c) => c.kind === "remove" && c.server === "s1")).toHaveLength(0); // nothing was removed from the old server
    expect((w.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBe(true);
    expect((w.move.warnings as Array<{ code: string }>).map((x) => x.code)).toContain("source_container_kept");
    // the archive clock runs for it even though no volume moved, and the move is not marked as having nothing left on the source
    expect(w.move.archiveUntil).toBeInstanceOf(Date);
    expect(w.move.sourcePurgedAt ?? null).toBeNull();
  });

  it("with the repoint left to the owner (repointDns off) a failed probe keeps the container as well: the names still point at the old server", async () => {
    const w = new FakeWorld({ repointDns: false });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 000 28\nTUGRA_TEMP_PROBE_CONTROL differs\n" })];
    await go(w);
    expect(w.commands.filter((c) => c.kind === "remove" && c.server === "s1")).toHaveLength(0);
    expect((w.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBe(true);
  });

  it("a probe that answered keeps today's behaviour: the old container is removed, nothing is marked kept", async () => {
    const w = new FakeWorld({ repointDns: false });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    await go(w);
    expect(w.commands.filter((c) => c.kind === "remove" && c.server === "s1").length).toBeGreaterThan(0);
    expect((w.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBeUndefined();
    expect((w.move.warnings as Array<{ code: string }>).map((x) => x.code)).not.toContain("source_container_kept");
  });

  it("a probe whose result cannot be stored counts as failed for the rest of the run: no DNS written, the old container kept", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4" });
    w.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 503 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" })];
    // the database refuses exactly the write that would keep the probe's result
    const update = (w.prisma as { appMove: { update: (a: { data: Record<string, unknown> }) => Promise<unknown> } }).appMove.update.bind((w.prisma as { appMove: object }).appMove);
    (w.prisma as { appMove: { update: unknown } }).appMove.update = async (a: { data: { domainsReport?: { domains?: Array<{ probe?: unknown }> } } }) => {
      if (a.data.domainsReport?.domains?.some((x) => x.probe)) throw new Error("db write failed");
      return update(a as never);
    };
    await go(w);
    expect(w.provider.applied).toHaveLength(0);
    expect(w.provider.records[0].content).toBe("1.2.3.4");
    expect(w.commands.filter((c) => c.kind === "remove" && c.server === "s1")).toHaveLength(0);
    expect((w.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBe(true);
  });

  it("the proxy answering in the app's place (its answer identical to the one for a name nobody serves) holds DNS and keeps the source container (acceptance E2)", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4" });
    w.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 404 0\nTUGRA_TEMP_PROBE_CONTROL same\n" })];
    await go(w);
    expect(w.provider.applied).toHaveLength(0);
    expect(w.provider.records[0].content).toBe("1.2.3.4");
    expect(w.commands.filter((c) => c.kind === "remove" && c.server === "s1")).toHaveLength(0);
    expect((w.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBe(true);
    const dom = (w.move.domainsReport as { domains: Array<{ hostname: string; probe?: { ok: boolean; status: number | null } }> }).domains.find((x) => x.hostname === "blog.example.com")!;
    expect(dom.probe).toMatchObject({ ok: false, status: 404 });
  });

  it("a probe that answered lets the DNS repoint go ahead as before (the hold is for a failed probe only)", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4" });
    await go(w);
    expect(w.provider.records[0].content).toBe("5.6.7.8");
  });

  it("an app with no name (a worker) is not probed", async () => {
    const w = new FakeWorld({});
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("temp-probe")).toHaveLength(0);
  });
});

describe("AppMoveRunnerService — a writer a project move stopped: its domain work waits for the project (evening review)", () => {
  const setup = (over: ConstructorParameters<typeof FakeWorld>[0] = {}) => {
    const w = new FakeWorld({ repointDns: true, status: "STOPPED", plan: { deferDomains: true }, ...over });
    w.app.domain = "blog.example.com";
    w.app.domainKind = "custom";
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4" });
    return w;
  };

  it("a move marked as deferred finishes without the probe and without any DNS step", async () => {
    const w = setup();
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("temp-probe")).toHaveLength(0);
    expect(w.provider.applied).toHaveLength(0);
    // what the move read before it started (the names as they were) is there; nothing was asked or written for them
    const doms = ((w.move.domainsReport ?? { domains: [] }) as { domains: Array<{ probe?: unknown; dns?: unknown }> }).domains;
    expect(doms.filter((x) => x.probe || x.dns)).toEqual([]);
  });

  it("finishing the deferred domain work asks the new server first (the app runs there by now), and only then writes DNS", async () => {
    const w = setup();
    const runner = w.build();
    await runner.run(MOVE_ID);
    let dnsAtProbe = -1;
    w.handlers["temp-probe"] = [
      () => {
        dnsAtProbe = w.provider.applied.length;
        return { exitCode: 0, output: "TUGRA_TEMP_PROBE 200 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" };
      },
    ];
    await runner.finishDeferredDomains(MOVE_ID);
    expect(w.onHost("temp-probe")).toHaveLength(1);
    expect(dnsAtProbe).toBe(0);
    expect(w.provider.records[0].content).toBe("5.6.7.8");
    const dom = (w.move.domainsReport as { domains: Array<{ hostname: string; probe?: { ok: boolean } }> }).domains.find((x) => x.hostname === "blog.example.com")!;
    expect(dom.probe).toMatchObject({ ok: true });
  });

  it("the old container is not removed until the probe has been read: not by the deferred move's own finalize, and then removed only for a probe that answered", async () => {
    const ok = setup();
    const r1 = ok.build();
    await r1.run(MOVE_ID);
    expect(ok.commands.filter((c) => c.kind === "remove" && c.server === "s1")).toHaveLength(0);
    await r1.finishDeferredDomains(MOVE_ID);
    expect(ok.commands.filter((c) => c.kind === "remove" && c.server === "s1").length).toBeGreaterThan(0);
    expect((ok.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBeUndefined();
    const bad = setup();
    const r2 = bad.build();
    await r2.run(MOVE_ID);
    bad.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 503 0\nTUGRA_TEMP_PROBE_CONTROL differs\n" })];
    await r2.finishDeferredDomains(MOVE_ID);
    expect(bad.commands.filter((c) => c.kind === "remove" && c.server === "s1")).toHaveLength(0);
    expect((bad.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBe(true);
    expect(bad.move.archiveUntil).toBeInstanceOf(Date); // the move had finished already: the archive clock starts now for the kept container
    expect(bad.move.sourcePurgedAt ?? null).toBeNull();
  });

  it("a writer that never started (the project says so) is recorded as a failed probe without asking the proxy: DNS held, container kept", async () => {
    const w = setup();
    const runner = w.build();
    await runner.run(MOVE_ID);
    await runner.finishDeferredDomains(MOVE_ID, { notServing: true });
    expect(w.onHost("temp-probe")).toHaveLength(0); // an answer from the proxy for a name with no app behind it would prove nothing
    expect(w.provider.applied).toHaveLength(0);
    expect(w.commands.filter((c) => c.kind === "remove" && c.server === "s1")).toHaveLength(0);
    const dom = (w.move.domainsReport as { domains: Array<{ hostname: string; probe?: { ok: boolean; status: number | null }; dns?: { outcome: string; reason?: string } }> }).domains.find((x) => x.hostname === "blog.example.com")!;
    expect(dom.probe).toMatchObject({ ok: false, status: null });
    expect(dom.dns).toMatchObject({ outcome: "review", reason: "target_not_serving" });
    expect((w.move.plan as { sourceContainerKept?: boolean }).sourceContainerKept).toBe(true);
  });

  it("and when that probe fails, the names are held where they are", async () => {
    const w = setup();
    const runner = w.build();
    await runner.run(MOVE_ID);
    w.handlers["temp-probe"] = [() => ({ exitCode: 0, output: "TUGRA_TEMP_PROBE 000 28\nTUGRA_TEMP_PROBE_CONTROL differs\n" })];
    await runner.finishDeferredDomains(MOVE_ID);
    expect(w.provider.applied).toHaveLength(0);
    expect(w.provider.records[0].content).toBe("1.2.3.4");
  });
});

describe("AppMoveRunnerService — when the app stopped and when it served again are recorded on the move (evening review)", () => {
  it("a running app: the source's stop and the target's serving are stored in the move's plan, in that order", async () => {
    const w = new FakeWorld({});
    await go(w);
    const plan = w.move.plan as { sourceStoppedAt?: string; targetServedAt?: string };
    expect(plan.sourceStoppedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(plan.targetServedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Date.parse(plan.targetServedAt!)).toBeGreaterThanOrEqual(Date.parse(plan.sourceStoppedAt!));
  });

  it("an app that was not running stopped nothing and served nothing: neither time is stored", async () => {
    const w = new FakeWorld({ status: "STOPPED" });
    await go(w);
    const plan = w.move.plan as { sourceStoppedAt?: string; targetServedAt?: string };
    expect(plan.sourceStoppedAt).toBeUndefined();
    expect(plan.targetServedAt).toBeUndefined();
  });
});

describe("AppMoveRunnerService — finalize is best-effort per step", () => {
  it("DNS repoint, source cleanup and staging cleanup failures become warnings; the move still COMPLETES, and the failed name says why", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.credentials = ["c1"];
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4" });
    w.provider.failWriteAt = 0;
    w.handlers.remove = [only("s1", fail(1))];
    w.handlers.cleanup = [() => fail(1)];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    const codes = (w.move.warnings as { code: string }[]).map((x) => x.code);
    expect(codes).toEqual(expect.arrayContaining(["dns_repoint_failed", "source_cleanup_failed", "staging_cleanup_failed"]));
    expect(w.move.warnings).toEqual(expect.arrayContaining([{ code: "dns_repoint_failed", details: { hostnames: ["blog.example.com"] } }]));
    expect((w.move.domainsReport as { domains: Array<{ hostname: string; dns: { outcome: string; reason: string } }> }).domains[0].dns).toMatchObject({ outcome: "failed", reason: "provider_error" });
    expect(w.events.map((e) => e.type)).toEqual(["app_move_completed"]);
  });

  it("names nobody changed for you are reported with the NEW address and the record to type; with repointDns off nothing is written", async () => {
    const on = new FakeWorld({ repointDns: true });
    on.domains.push({ id: "d1", applicationId: APP_ID, hostname: "manual.example.com", mode: "manual", dnsCredentialId: null, recordIds: null });
    on.publicDns["manual.example.com"] = ["1.2.3.4"];
    await go(on);
    expect(on.move.warnings).toEqual(expect.arrayContaining([{ code: "dns_manual_repoint", details: { ip: "5.6.7.8", hostnames: ["manual.example.com"] } }]));
    expect((on.move.domainsReport as { domains: Array<{ dns: { records: unknown[] } }> }).domains[0].dns.records).toEqual([{ type: "A", name: "manual.example.com", oldValue: "1.2.3.4", newValue: "5.6.7.8", proxied: null, ttl: null }]);
    const off = new FakeWorld({ repointDns: false });
    off.provider.credentials = ["c"];
    off.provider.add({ type: "A", name: "x.example.com", content: "1.2.3.4" });
    off.domains.push({ id: "d1", applicationId: APP_ID, hostname: "x.example.com", mode: "auto", dnsCredentialId: "c", recordIds: null });
    await go(off);
    expect(off.provider.applied).toHaveLength(0);
    expect(off.provider.records[0].content).toBe("1.2.3.4");
  });

  it("repointDns with a connected provider repoints every name (proxied flag kept) and records the proof", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.provider.credentials = ["c1"];
    w.extraDomains = ["www.example.com"];
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.provider.add({ type: "A", name: "blog.example.com", content: "1.2.3.4", proxied: true, ttl: 1 });
    w.provider.add({ type: "A", name: "www.example.com", content: "1.2.3.4", ttl: 120 });
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.provider.records).toEqual([expect.objectContaining({ name: "blog.example.com", content: "5.6.7.8", proxied: true }), expect.objectContaining({ name: "www.example.com", content: "5.6.7.8", ttl: 120 })]);
    const report = w.move.domainsReport as { domains: Array<{ hostname: string; dns: { outcome: string } }> };
    expect(report.domains.map((d) => `${d.hostname}:${d.dns.outcome}`).sort()).toEqual(["blog.example.com:repointed", "www.example.com:repointed"]);
  });

  it("a rolled-back move that wrote no DNS says which names already point at the new server, writes nothing, and gives nothing to copy", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.provider.credentials = ["c1"];
    w.domains.push({ id: "d1", applicationId: APP_ID, hostname: "blog.example.com", mode: "auto", dnsCredentialId: "c1", recordIds: null });
    w.domains.push({ id: "d2", applicationId: APP_ID, hostname: "manual.example.com", mode: "manual", dnsCredentialId: null, recordIds: null });
    w.provider.add({ type: "A", name: "blog.example.com", content: "5.6.7.8" }); // switched early at the provider
    w.publicDns["blog.example.com"] = ["5.6.7.8"];
    w.publicDns["manual.example.com"] = ["5.6.7.8"]; // switched early by hand, no provider holds it
    w.transferResults = [badTransfer, badTransfer, badTransfer];
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.provider.writes).toHaveLength(0); // nothing of ours to put back: the owner's own change is the owner's
    expect(w.move.warnings).toEqual(expect.arrayContaining([{ code: "dns_points_at_target", details: { hostnames: ["blog.example.com", "manual.example.com"] } }]));
    const rep = w.move.domainsReport as { domains: Array<{ hostname: string; dns: { outcome: string; records: unknown[] } }> };
    for (const d of rep.domains.filter((x) => x.dns)) expect(d.dns).toMatchObject({ outcome: "points_at_target", records: [] });
  });

  it("item 3: the rollback's DNS work runs while the move still holds the active-move lock (before the row turns terminal)", async () => {
    const w = new FakeWorld({ repointDns: true });
    w.domains.push({ id: "d2", applicationId: APP_ID, hostname: "manual.example.com", mode: "manual", dnsCredentialId: null, recordIds: null });
    w.publicDns["manual.example.com"] = ["5.6.7.8"];
    w.transferResults = [badTransfer, badTransfer, badTransfer];
    const phasesAtDnsWork: string[] = [];
    const r = w.build();
    const lookup = (r.domainOverrides as { lookup: { observe: (h: string, t: string) => Promise<unknown> } }).lookup;
    const inner = lookup.observe;
    lookup.observe = async (h, t) => (phasesAtDnsWork.push(String(w.move.phase)), inner(h, t));
    await r.run(MOVE_ID);
    await new Promise((x) => setImmediate(x));
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(phasesAtDnsWork.length).toBeGreaterThan(0);
    // every look after the rollback started happened while the row was still ROLLING_BACK
    const rollbackLooks = phasesAtDnsWork.filter((p) => p === "ROLLING_BACK" || p === "ROLLED_BACK");
    expect(rollbackLooks.length).toBeGreaterThan(0);
    expect(rollbackLooks.every((p) => p === "ROLLING_BACK")).toBe(true);
  });

  it("retainDays 0: the archive is purged right away (source volumes removed ONLY after COMPLETED) and sourcePurgedAt stamped", async () => {
    const w = new FakeWorld({ retainDays: 0 });
    await go(w);
    const purge = w.onHost("archive-purge");
    expect(purge).toHaveLength(1);
    expect(purge[0]).toMatchObject({ server: "s1", phase: "COMPLETED" });
    expect(purge[0].script).toContain(`docker volume rm '${SRC_VOL}'`);
    expect(w.move.sourcePurgedAt).toBeTruthy();
  });

  it("post-cutover sync failures are recorded as a warning, not a failure", async () => {
    const w = new FakeWorld();
    w.apps.syncAfterMove = async () => ["tunnel"];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.move.warnings).toEqual(expect.arrayContaining([{ code: "post_cutover_sync_failed", details: { steps: ["tunnel"] } }]));
  });

  it("warnings are recorded once", async () => {
    const w = new FakeWorld();
    w.apps.syncAfterMove = async () => ["tunnel"];
    await go(w);
    expect((w.move.warnings as { code: string }[]).filter((x) => x.code === "post_cutover_sync_failed")).toHaveLength(1);
  });
});

describe("AppMoveRunnerService — the log tail", () => {
  it("is scrubbed (no relay paths) and capped at 16 KiB", async () => {
    const w = new FakeWorld();
    w.transferResults = [{ ok: false, sendExit: 22, recvExit: 0, detail: `curl: (22) https://hub.example.com/api/v1/agent-vx/t/AAAAAAAAAAAAAAAAAAAAAAAA?exp=1&sig=BBBBBBBBBBBBBBBBBBBBBBBB ${"x".repeat(20_000)}` }];
    await go(w);
    expect(w.move.logTail).not.toMatch(/agent-vx|sig=/);
    expect(w.move.logTail.length).toBeLessThanOrEqual(16 * 1024);
  });
});

describe("AppMoveRunnerService — unexpected errors", () => {
  it("the re-check inside a move knows whether the move is an undo", async () => {
    for (const [plan, undo] of [[{}, false], [{ undoOf: "mvFWD" }, true]] as const) {
      const w = new FakeWorld({ plan });
      const check = jest.fn().mockRejectedValue(new Error("stop here"));
      w.preflights.computePreflight = check;
      await go(w);
      expect(check.mock.calls[0][6]).toEqual({ undo });
    }
  });

  it("an unexpected exception inside a step is an internal_error rollback (never an unhandled crash)", async () => {
    const w = new FakeWorld();
    w.preflights.computePreflight = jest.fn().mockRejectedValue(new Error("db exploded at /etc/tugra/secret"));
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "internal_error", failurePhase: "PRECHECK" });
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
  });

  it("an exception OUTSIDE the abort paths (the final write of the rollback fails) releases the move for recovery instead of leaving it owned by a dead run", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => fail(71)];
    const update = w.prisma.appMove.update;
    let blew = false;
    w.prisma.appMove.update = async (a: { where: { id: string }; data: Record<string, unknown> }) => {
      if (a.data.phase === "ROLLED_BACK" && !blew) {
        blew = true;
        throw new Error("connection reset");
      }
      return update(a);
    };
    await go(w);
    expect(blew).toBe(true);
    expect(w.move.phase).toBe("ROLLING_BACK"); // not terminal: recovery will finish it (every rollback step is idempotent)
    expect(w.move.ownerId).toBeNull();
    expect(w.move.logTail).toContain("internal error");
    // and recovery does finish it, exactly once
    await w.build().run(MOVE_ID);
    await new Promise((r) => setImmediate(r));
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.events.map((e) => e.type)).toEqual(["app_move_rolled_back"]);
  });

  it("failNeedsAttention marks FAILED once, never for a terminal move", async () => {
    const w = new FakeWorld();
    w.move.phase = "ROLLING_BACK";
    w.move.failureReason = "hub_restarted";
    const r = w.build();
    await r.failNeedsAttention(MOVE_ID, "deadline_exceeded");
    expect(w.move).toMatchObject({ phase: "FAILED", failureReason: "hub_restarted" }); // the ORIGINAL reason is kept
    expect(w.app.status).toBe("FAILED");
    const events = w.events.length;
    await r.failNeedsAttention(MOVE_ID, "deadline_exceeded");
    expect(w.events).toHaveLength(events);
  });
});

// ───────────────────────────── pinned build + pre-build on the target ─────────────────────────────

describe("AppMoveRunnerService — a Git app is built at the commit it runs, on the target, BEFORE the source is stopped", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const git = (extra: WorldOptions = {}): FakeWorld => new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA, ...extra });

  it("the build runs on the target after the preflight and before the stop; the post-freeze deploy gets the pin and no second build is issued", async () => {
    const w = git();
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    const order = kinds(w);
    // the target is asked first whether a project move already built this commit (it did not), then it builds
    expect(order.slice(0, 5)).toEqual(["prepare@s2", "prebuild-staged@s2", "prebuild@s2", "stop@s1", "verify@s1"]);
    expect(order.indexOf("prebuild@s2")).toBeLessThan(order.indexOf("stop@s1"));
    // exactly one build for the whole move, and none after the freeze
    expect(w.onHost("prebuild")).toHaveLength(1);
    expect(w.commands.filter((c) => /docker build/.test(c.script))).toHaveLength(1);
    expect(w.onHost("prebuild")[0].phase).toBe("PRECHECK");
    expect(w.onHost("prebuild")[0].appServerId).toBe("s1"); // still the source's app row
    expect(w.onHost("prebuild")[0].script).toContain(`tugra_${APP_ID}:mv${MOVE_ID}`);
    // the deploy that starts it carries the commit; the app row keeps tracking its branch
    expect(w.deployPins[`move:${MOVE_ID}`]).toEqual({ sha: SHA, message: "subject" });
    expect(w.app.gitCommit).toBeNull();
    expect(w.move.warnings).toEqual([]);
  });

  it("waits for a cleanup that runs on one of the two servers before it makes the image, and can be cancelled meanwhile", async () => {
    const w = git();
    let held = 3;
    w.prisma.$queryRaw = async () => {
      expect(w.move.phase === "PRECHECK" ? w.onHost("prebuild") : []).toEqual([]);
      return [{ held: held-- > 0 }];
    };
    await go(w);
    expect(held).toBeLessThan(0);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("prebuild")).toHaveLength(1);

    const c = git();
    c.prisma.$queryRaw = async () => {
      c.move.cancelRequested = true;
      return [{ held: true }];
    };
    await go(c);
    expect(c.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "cancelled", failurePhase: "PRECHECK" });
    expect(c.onHost("prebuild")).toEqual([]);
    expect(c.running).toEqual({ s1: true, s2: false });
  });

  it("the images of a project move wait for a cleanup too, until the project move is cancelled", async () => {
    const w = git();
    w.projectMoves.push({ id: "pm1", cancelRequested: false });
    let looks = 0;
    w.prisma.$queryRaw = async () => {
      if (++looks === 3) w.projectMoves[0].cancelRequested = true;
      return [{ held: true }];
    };
    const runner = w.build();
    await expect(runner.stagePrebuild(APP_ID, "s1", "s2", "pm1", 0)).rejects.toMatchObject({ reason: "cancelled" });
    expect(looks).toBe(3);
    expect(w.onHost("prebuild")).toEqual([]);

    w.projectMoves[0].cancelRequested = false;
    w.prisma.$queryRaw = async () => [{ held: false }];
    expect(await runner.stagePrebuild(APP_ID, "s1", "s2", "pm1", 0)).toBe("built");
    expect(w.onHost("prebuild")).toHaveLength(1);
  });

  it("volumes that travel while the app still serves come after the image, and the move says that the image is there", async () => {
    for (const precopy of [true, false]) {
      const w = git();
      w.move.plan = { ...(w.move.plan as object), precopy };
      await go(w);
      expect(w.move.phase).toBe("COMPLETED");
      expect(typeof (w.move.plan as { imageReadyAt?: string }).imageReadyAt).toBe(precopy ? "string" : "undefined");
    }
  });

  it("a failed pre-build rolls back without the source ever being stopped, and the target's image is removed", async () => {
    const w = git();
    const g = guard(w);
    w.handlers.prebuild = [() => fail(1, "npm ERR! build failed\n")];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "prebuild_failed", failurePhase: "PRECHECK" });
    expect(w.onHost("stop")).toEqual([]);
    expect(w.onHost("start")).toEqual([]);
    expect(w.onHost("verify")).toEqual([]);
    expect(w.running).toEqual({ s1: true, s2: false });
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(w.deployments).toEqual([]);
    expect(w.onHost("prebuild-rm").map((c) => c.server)).toEqual(["s2"]);
    expect(w.onHost("prebuild-rm")[0].script).toContain(`tugra_${APP_ID}:mv${MOVE_ID}`);
    expect(w.move.targetPurgedAt).toBeTruthy();
    expect(g.violations).toEqual([]);
    expect(w.events.map((e) => e.type)).toEqual(["app_move_rolled_back"]);
  });

  it("a build of a different commit than the one the app runs aborts the move before the stop", async () => {
    const w = git();
    w.handlers.prebuild = [() => ({ exitCode: 0, output: `TUGRA_COMMIT=${"f".repeat(40)}\nTUGRA_COMMIT_MSG_B64=\n` })];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "prebuild_failed", failurePhase: "PRECHECK" });
    expect(w.onHost("stop")).toEqual([]);
  });

  it("a build that reports no commit marker aborts the move before the stop", async () => {
    const w = git();
    w.handlers.prebuild = [() => ({ exitCode: 0, output: "built\n" })];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "prebuild_failed" });
    expect(w.onHost("stop")).toEqual([]);
  });

  it("an offline target during the build is agent_offline, with the source untouched", async () => {
    const w = git();
    w.handlers.prebuild = [() => { w.online.s2 = false; throw new Error("agent offline"); }];
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "agent_offline", failurePhase: "PRECHECK" });
    expect(w.onHost("stop")).toEqual([]);
    expect(w.running.s1).toBe(true);
  });

  it("a cancel during the build rolls back as cancelled with the source never stopped", async () => {
    const w = git();
    const base = w.beforeCommand;
    w.beforeCommand = async (rec) => {
      await base?.(rec);
      if (rec.kind === "prebuild") {
        w.move.cancelRequested = true;
        w.runner.requestCancel(MOVE_ID);
      }
    };
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "cancelled" });
    expect(w.onHost("stop")).toEqual([]);
    expect(w.running).toEqual({ s1: true, s2: false });
    expect(w.deployments).toEqual([]);
  });

  it("a build that cannot even be scripted (e.g. unreadable env flags) aborts with prebuild_failed", async () => {
    const w = git();
    w.apps.moveBuildScript = async () => {
      throw new Error("TUGRA: env flags unreadable for app x");
    };
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "prebuild_failed" });
    expect(w.onHost("stop")).toEqual([]);
  });

  it("no known running commit: today's behaviour (no pre-build, the deploy builds the branch head) and the move says so", async () => {
    const w = git({ commit: null });
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("prebuild")).toEqual([]);
    expect(kinds(w).slice(0, 3)).toEqual(["prepare@s2", "stop@s1", "verify@s1"]);
    expect(w.deployPins[`move:${MOVE_ID}`]).toBeNull();
    expect(w.move.warnings).toEqual([{ code: "move_build_unpinned" }]);
  });

  it("an IMAGE app is unchanged: no pre-build, no pin, no warning", async () => {
    const w = new FakeWorld();
    await go(w);
    expect(w.onHost("prebuild")).toEqual([]);
    expect(w.deployPins[`move:${MOVE_ID}`]).toBeNull();
    expect(w.move.warnings).toEqual([]);
    expect(w.onHost("prebuild-rm")).toEqual([]);
  });

  it("a NEW (cheap) Git app has nothing to build: no command at all", async () => {
    const w = git({ status: "NEW" });
    await go(w);
    expect(w.commands).toEqual([]);
    expect(w.move.warnings).toEqual([]);
  });

  it("a deploy failure after the cutover rolls back, removes the pre-built image on the target, and the rollback's own deploy is pinned too", async () => {
    const w = git();
    w.deployOutcomes.move = "FAILED";
    w.handlers.start = [only("s1", fail(1))]; // docker start fails -> the source is redeployed through the queue
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "deploy_failed", failurePhase: "DEPLOYING" });
    expect(w.onHost("prebuild-rm").map((c) => c.server)).toEqual(["s2"]);
    expect(w.deployPins[`move:${MOVE_ID}`]).toEqual({ sha: SHA, message: "subject" });
    expect(w.deployPins[`move:${MOVE_ID}:rb`]).toEqual({ sha: SHA, message: "subject" });
  });
});


describe("AppMoveRunnerService — an image a project move built before anything stopped is used as built", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  it("names the staged image as the move's and builds nothing", async () => {
    const w = new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA });
    w.handlers["prebuild-staged"] = [() => ({ exitCode: 0, output: "TUGRA_STAGED_OK\n" })];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("prebuild")).toHaveLength(0);
    expect(w.commands.filter((c) => /docker build/.test(c.script))).toHaveLength(0);
    expect(w.commands.some((c) => c.kind === "prebuild-staged" && c.script.includes(":pre0123456789ab'"))).toBe(true);
  });
});


describe("AppMoveRunnerService — the image strategy is asked again at move time (M3: decideImageStrategy and the platform)", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const GB = 1024 ** 3;
  const IMG = `sha256:${"c".repeat(64)}`;
  const world = (srcArch: string, dstArch: string, runningArch: string = srcArch, facts?: string) => {
    const w = new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA });
    // a small target: by memory alone the SOURCE would build and the image would travel
    w.servers.s1.memTotalBytes = BigInt(16 * GB);
    w.servers.s2.memTotalBytes = BigInt(Math.round(3.8 * GB));
    const carried: Array<{ ref: string; srcServerId: string; dstServerId: string }> = [];
    w.images = { ensureOnTarget: jest.fn(async (i: { ref: string; srcServerId: string; dstServerId: string }) => { carried.push(i); return { transferred: true, imageId: "x", sizeBytes: 1 }; }) };
    w.handlers.other = [
      (_n, server, script) =>
        script.includes("TUGRA_RUNNING_FACTS")
          ? { exitCode: 0, output: facts ?? `TUGRA_RUNNING_FACTS ${IMG} ${runningArch} 123456789\n` }
          : script.includes("TUGRA_ARCH")
            ? { exitCode: 0, output: `TUGRA_ARCH ${server === "s1" ? srcArch : dstArch}\n` }
            : script.includes("TUGRA_BUILT_ID")
              ? { exitCode: 0, output: `TUGRA_BUILT_ID sha256:${"ab12cd34ef56".padEnd(64, "0")}\n` }
              : undefined,
    ];
    return { w, carried };
  };

  it("a running image built for another CPU than the target's never travels: the TARGET builds it (not the bigger source), before the source stops", async () => {
    const { w, carried } = world("arm64", "x86_64");
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.commands.some((c) => c.script.includes("TUGRA_RUNNING_TAGGED"))).toBe(false); // the running image is not even named for travel
    const build = w.commands.find((c) => c.kind === "prebuild")!;
    expect(build.server).toBe("s2");
    expect(carried).toEqual([]);
    expect(w.commands.findIndex((c) => c.kind === "prebuild")).toBeLessThan(w.commands.findIndex((c) => c.kind === "stop"));
    expect(w.move.logTail).toContain("built for another CPU than the target's");
  });

  it("an image the source cannot describe decides nothing: on the same CPUs the running image is still carried by its id, as before", async () => {
    const { w } = world("amd64", "amd64", "amd64", "TUGRA_RUNNING_UNREADABLE\n");
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.commands.some((c) => c.script.includes("TUGRA_RUNNING_TAGGED"))).toBe(true);
  });

  it("a carry that was allowed (an amd64 image running emulated on an arm64 source, for an amd64 target) but failed is rebuilt on the TARGET, never on the source of the other CPU", async () => {
    const { w } = world("arm64", "amd64", "amd64");
    (w.images as { ensureOnTarget: jest.Mock }).ensureOnTarget.mockImplementationOnce(async () => { throw new Error("relay down"); });
    guard(w);
    await go(w);
    const build = w.commands.find((c) => c.kind === "prebuild");
    expect(build?.server).toBe("s2");
  });

  it("the same CPU on both sides: the running image travels as it is, nothing is built", async () => {
    const { w } = world("amd64", "amd64");
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.commands.some((c) => c.script.includes("TUGRA_RUNNING_TAGGED"))).toBe(true);
  });
});

describe("AppMoveRunnerService — a small target: the source builds, the image travels", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const GB = 1024 ** 3;
  it("builds on the source, carries the exact-tagged image, names it on the target, and the source is stopped only after", async () => {
    const w = new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA });
    w.servers.s1.memTotalBytes = BigInt(16 * GB);
    w.servers.s1.name = "big";
    w.servers.s2.memTotalBytes = BigInt(Math.round(3.8 * GB));
    w.servers.s2.name = "small";
    const carried: Array<{ ref: string; srcServerId: string; dstServerId: string }> = [];
    w.images = { ensureOnTarget: jest.fn(async (i: { ref: string; srcServerId: string; dstServerId: string }) => { carried.push(i); return { transferred: true, imageId: "x", sizeBytes: 1 }; }) };
    w.handlers.other = [(_n, _s, script) => (script.includes("TUGRA_BUILT_ID") ? { exitCode: 0, output: `TUGRA_BUILT_ID sha256:${"ab12cd34ef56".padEnd(64, "0")}\n` } : undefined)];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    const build = w.commands.find((c) => c.kind === "prebuild")!;
    expect(build.server).toBe("s1"); // the source built
    expect(carried).toEqual([expect.objectContaining({ srcServerId: "s1", dstServerId: "s2", ref: expect.stringMatching(/^localhost\/tugra-exact\/app-[a-z0-9]+:ab12cd34ef56$/) })]);
    const adopt = w.commands.findIndex((c) => c.server === "s2" && c.script.includes("docker tag 'localhost/tugra-exact/"));
    const stop = w.commands.findIndex((c) => c.kind === "stop");
    expect(adopt).toBeGreaterThan(-1);
    expect(adopt).toBeLessThan(stop);
    expect(w.move.logTail).toContain("on the source (the target has 3.8 GB of memory, the source 16.0 GB)");
  });

  it("an out-of-memory build says so in the move record when the build host reported it, and the source was never stopped", async () => {
    const w = new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA });
    w.servers.s2.name = "small";
    w.servers.s2.memTotalBytes = BigInt(Math.round(3.8 * GB));
    w.handlers.prebuild = [() => ({ exitCode: 137, output: `nest build\nKilled\nTUGRA_FAILURE=build_oom:${MOVE_BUILD_NONCE}\n` })];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("prebuild_failed");
    expect(w.move.logTail).toContain("the build ran out of memory on small (3.8 GB RAM)");
    expect(w.commands.some((c) => c.kind === "stop")).toBe(false);
  });

  it("a SIGKILL line in a failed build's output is not taken for an out-of-memory build (only the host's nonce-checked marker is)", async () => {
    const w = new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA });
    w.handlers.prebuild = [() => ({ exitCode: 1, output: 'nest build\nCommand failed with signal "SIGKILL"\nTUGRA_FAILURE=build_oom\n' })];
    guard(w);
    await go(w);
    expect(w.move.failureReason).toBe("prebuild_failed");
    expect(w.move.logTail).not.toMatch(/ran out of memory|killed for memory/);
  });

  it("a process killed for memory during a build that failed another way is reported as that, not as the cause", async () => {
    const w = new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA });
    w.handlers.prebuild = [() => ({ exitCode: 1, output: `tsc error TS2304\nTUGRA_EVIDENCE=oom_kill:${MOVE_BUILD_NONCE}\n` })];
    guard(w);
    await go(w);
    expect(w.move.logTail).toContain("a process was killed for memory during the build");
    expect(w.move.logTail).not.toContain("the build ran out of memory");
  });
});

describe("AppMoveRunnerService — the wait for the deploy that restarts the source in a rollback", () => {
  it("outlasts the longest deploy an app can have, so it never gives up on a deploy that is still running", () => {
    const { ROLLBACK_DEPLOY_WAIT_MS } = jest.requireActual("./app-move-runner.service") as typeof import("./app-move-runner.service");
    const { DISPATCH_DEADLINE_SLACK_MS } = jest.requireActual("../applications/applications.service") as typeof import("../applications/applications.service");
    expect(ROLLBACK_DEPLOY_WAIT_MS).toBeGreaterThan(3600_000 + DISPATCH_DEADLINE_SLACK_MS); // the DTO's maximum deployTimeoutSec
  });
});

describe("AppMoveRunnerService — an agent that drops or reboots mid-move (rows 82 and 84)", () => {
  /**
   * The agent of `server` is gone from now on and comes back on the runner's next sleep: an event, not a race between a timer and the
   * reconnect wait (a 10 ms drop under a 40 ms wait rolled the move back on a loaded machine). The wait's own bound is left wide here;
   * the test that a wait ends on its bound sets a short one and never brings the agent back.
   */
  const comingBack = new WeakMap<FakeWorld, Set<string>>();
  const dropFor = (w: FakeWorld, server: string): void => {
    w.online[server] = false;
    if (!comingBack.has(w)) comingBack.set(w, new Set());
    comingBack.get(w)!.add(server);
  };
  const go = async (w: FakeWorld): Promise<void> => {
    w.timingOverride = { agentReconnectWaitMs: 60_000, ...w.timingOverride };
    const r = w.build() as unknown as { sleep: (ms: number) => Promise<void>; run: (id: string) => Promise<void> };
    const sleep = r.sleep.bind(r);
    r.sleep = async (ms: number) => {
      for (const s of comingBack.get(w) ?? []) w.online[s] = true;
      comingBack.get(w)?.clear();
      return sleep(ms);
    };
    await r.run(MOVE_ID);
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
  };
  const offlineErr = (): never => {
    throw new Error("agent disconnected");
  };

  it("the source's agent drops while a part is being measured: the move waits for it and goes on with the same step (no restart, no rollback)", async () => {
    const w = new FakeWorld();
    w.handlers.stat = [(n) => (n === 2 ? (dropFor(w, "s1"), offlineErr()) : undefined)];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.phases).not.toContain("ROLLING_BACK");
    expect(w.onHost("pack")).toHaveLength(1); // the volume was not packed again
    expect(w.onHost("stat")).toHaveLength(4); // the interrupted measure ran twice
    expect(w.transferLog.map((r) => r.part)).toEqual([0, 1, 2]);
    expect(w.move.logTail).toContain("waiting for a server's agent to reconnect");
    expect(w.move.logTail).toContain("the agent is back");
  });

  it("the stop is repeated after a drop (it is idempotent) and the pack is repeated from an empty staging dir", async () => {
    const w = new FakeWorld();
    w.handlers.stop = [(n, server) => (server === "s1" && n === 1 ? (dropFor(w, "s1"), offlineErr()) : undefined)];
    w.handlers.pack = [(n) => (n === 1 ? (dropFor(w, "s1"), offlineErr()) : undefined)];
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("stop").filter((c) => c.server === "s1")).toHaveLength(2);
    expect(w.onHost("pack")).toHaveLength(2);
  });

  it("a part whose transfer met a dropped agent is sent again once it is back, without spending one of its attempts (4 drops would have used up 3 attempts)", async () => {
    const w = new FakeWorld();
    w.transferResults = Array(4).fill({ ...badTransfer, agentOffline: true, detail: "target: agent disconnected" });
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.transferLog.map((r) => r.part)).toEqual([0, 0, 0, 0, 0, 1, 2]);
  });

  it("the TARGET reboots in the middle of a part: the move waits for it, sends the part again, and the later parts and the apply are unaffected", async () => {
    const w = new FakeWorld();
    const orig = w.transfers.transfer;
    let n = 0;
    w.transfers.transfer = async (req: Record<string, unknown>, h: never) => {
      if (req.part === 1 && n++ === 0) {
        dropFor(w, "s2"); // rebooting: back in a moment
        w.transferCalls++;
        w.transferLog.push({ ...req });
        return { ...badTransfer, agentOffline: true, detail: "target: agent disconnected" };
      }
      return orig(req, h);
    };
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.onHost("apply")).toHaveLength(1);
    expect(w.transferLog.map((r) => r.part)).toEqual([0, 1, 1, 2]);
  });

  it("an agent that never comes back ends the wait (bounded) and rolls the move back with the named reason agent_offline, source restarted, nothing left running", async () => {
    const w = new FakeWorld();
    w.timingOverride = { agentReconnectWaitMs: 40 }; // it never comes back: the wait ends on its bound
    w.transferResults = [{ ...badTransfer, agentOffline: true, detail: "target: agent offline" }];
    w.handlers.pack = [() => ((w.online.s2 = false), undefined)]; // the target goes away once the transfer is under way
    await go(w);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "agent_offline", failurePhase: "TRANSFERRING", ownerId: null });
    expect(w.app).toMatchObject({ serverId: "s1", status: "RUNNING" });
    expect(w.running).toEqual({ s1: true, s2: false });
    expect(w.move.targetPurgedAt).toBeNull(); // the target's leftovers are the sweeper's once it is reachable
  });

  it("an apply that loses its agent is NEVER repeated (it changes the target's data in place): the move rolls back", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => (dropFor(w, "s2"), offlineErr())];
    await go(w);
    expect(w.onHost("apply")).toHaveLength(1);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "agent_offline" });
  });

  it("a prepare that loses its agent is NEVER repeated either (a second run would report the volumes it already made as pre-existing)", async () => {
    const w = new FakeWorld();
    w.handlers.prepare = [() => (dropFor(w, "s2"), offlineErr())];
    await go(w);
    expect(w.onHost("prepare")).toHaveLength(1);
    expect(w.move).toMatchObject({ phase: "ROLLED_BACK", failureReason: "agent_offline" });
  });

  it("a target that is down when the rollback starts is waited for, so its volumes and staging are removed now instead of being left for the sweeper", async () => {
    const w = new FakeWorld();
    w.handlers.apply = [() => ((w.online.s2 = false), fail(71))];
    // the target reconnects while the rollback is waiting for it: on the runner's first wait sleep (an event, not a race with a timer)
    const r = w.build() as unknown as { sleep: (ms: number) => Promise<void>; run: (id: string) => Promise<void> };
    const sleep = r.sleep.bind(r);
    let waitedForTarget = false;
    r.sleep = async (ms: number) => {
      if (w.online.s2 === false) ((waitedForTarget = true), (w.online.s2 = true));
      return sleep(ms);
    };
    await r.run(MOVE_ID);
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
    expect(waitedForTarget).toBe(true);
    expect(w.move.logTail).toContain("waiting for a server's agent to reconnect");
    expect(w.move.logTail).toContain("the agent is back");
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.onHost("cleanup").map((c) => c.server).sort()).toEqual(["s1", "s2"]);
    expect(w.move.targetPurgedAt).toBeTruthy();
  });

  it("a drop that never ends does not hold the move for ever: the whole wait is bounded by agentReconnectWaitMs", async () => {
    const w = new FakeWorld();
    w.timingOverride = { agentReconnectWaitMs: 25 };
    w.handlers.stat = [() => (w.online.s1 = false, offlineErr())];
    const t0 = Date.now();
    await go(w);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(w.move.phase).not.toBe("TRANSFERRING");
    expect(["ROLLED_BACK", "ROLLING_BACK", "FAILED"]).toContain(w.move.phase); // never left "running"
  });
});


describe("AppMoveRunnerService — a compose app's running images travel before the source stops", () => {
  const H = (c: string) => `sha256:${c.repeat(64)}`;
  const composeApp = { source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx:1.25\n  worker:\n    image: acme/worker:2\n" };
  const listing = (script: string) => (script.includes("com.docker.compose.project") ? { exitCode: 0, output: `TUGRA_CIMG web ${H("a")} nginx:1.25\nTUGRA_CIMG worker ${H("b")} acme/worker:2\n` } : undefined);

  it("carries each service's image under the move's own exact tag and checks it is on the target, all before the stop", async () => {
    const w = new FakeWorld({ app: composeApp });
    const carried: Array<{ ref: string; srcServerId: string; dstServerId: string }> = [];
    w.images = { ensureOnTarget: jest.fn(async (i: { ref: string; srcServerId: string; dstServerId: string }) => { carried.push(i); return { transferred: true, imageId: "x", sizeBytes: 1 }; }) };
    w.handlers.other = [(_n, _s, script) => listing(script)];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(carried.map((c) => [c.srcServerId, c.dstServerId])).toEqual([["s1", "s2"], ["s1", "s2"]]);
    expect(carried.map((c) => c.ref)).toEqual([`localhost/tugra-exact/app-${APP_ID}:aaaaaaaaaaaa`, `localhost/tugra-exact/app-${APP_ID}:bbbbbbbbbbbb`]);
    const holds = w.commands.findIndex((c) => c.server === "s2" && c.script.includes("docker image inspect") && c.script.includes(`localhost/tugra-exact/app-${APP_ID}:aaaaaaaaaaaa`));
    const stop = w.commands.findIndex((c) => c.kind === "stop");
    expect(holds).toBeGreaterThan(-1);
    expect(holds).toBeLessThan(stop);
  });

  it("a hub without the image carrier, or a stack with nothing running, moves exactly as before (the target pulls)", async () => {
    const none = new FakeWorld({ app: composeApp });
    none.handlers.other = [(_n, _s, script) => listing(script)];
    guard(none);
    await go(none);
    expect(none.move.phase).toBe("COMPLETED");
    expect(none.commands.some((c) => c.script.includes("TUGRA_CIMG"))).toBe(false);

    const idle = new FakeWorld({ app: composeApp });
    idle.images = { ensureOnTarget: jest.fn() };
    guard(idle);
    await go(idle);
    expect(idle.move.phase).toBe("COMPLETED");
    expect((idle.images as { ensureOnTarget: jest.Mock }).ensureOnTarget).not.toHaveBeenCalled();
  });

  it("the carried images keep their move-owned refs: no shared ref is tagged, and the move records which ref each service must run", async () => {
    const w = new FakeWorld({ app: composeApp });
    w.images = { ensureOnTarget: jest.fn(async () => ({ transferred: true, imageId: "x", sizeBytes: 1 })) };
    w.handlers.other = [(_n, _s, script) => listing(script)];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.commands.some((c) => c.server === "s2" && /docker tag [^\n]*'(nginx:1\.25|acme\/worker:2)'/.test(c.script))).toBe(false);
    const rec = { web: { exact: `localhost/tugra-exact/app-${APP_ID}:aaaaaaaaaaaa`, original: "nginx:1.25" }, worker: { exact: `localhost/tugra-exact/app-${APP_ID}:bbbbbbbbbbbb`, original: "acme/worker:2" } };
    // the move's own record marks what IT created on the target; the app keeps only the refs
    expect(w.move.composeCarry).toEqual({ web: { ...rec.web, created: true }, worker: { ...rec.worker, created: true } });
    // the carry outlives the move: once it completed, EVERY later deploy of the app on the target applies it (durable, on the app)
    expect(w.app.composeCarry).toEqual({ serverId: "s2", services: rec });
  });

  it("COMPLETED and the app's carry record are one commit: a failed record write never leaves a completed move without it", async () => {
    const w = new FakeWorld({ app: composeApp });
    w.images = { ensureOnTarget: jest.fn(async () => ({ transferred: true, imageId: "x", sizeBytes: 1 })) };
    w.handlers.other = [(_n, _s, script) => listing(script)];
    guard(w);
    const appUpdate = w.prisma.application.update;
    w.prisma.application.update = jest.fn(async (a: { data: Row }) => {
      if ("composeCarry" in a.data) throw new Error("db write failed");
      return appUpdate(a);
    });
    await go(w);
    expect(w.move.phase === "COMPLETED" && !w.app.composeCarry).toBe(false); // either both are there, or the move is not completed
  });

  it("a rolled-back move removes only the tags IT created on the target, not exact tags that were there before", async () => {
    const exact = (c: string) => `localhost/tugra-exact/app-${APP_ID}:${c.repeat(12)}`;
    const w = new FakeWorld({
      app: composeApp,
      moveRow: { composeCarry: { web: { exact: exact("a"), original: "nginx:1.25", created: true }, worker: { exact: exact("b"), original: "acme/worker:2" } } },
    });
    w.deployOutcomes = { move: "FAILED" };
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    const drops = w.commands.filter((c) => c.server === "s2" && /docker rmi/.test(c.script) && c.script.includes("localhost/tugra-exact/"));
    expect(drops.map((c) => c.script).join("\n")).toContain(exact("a"));
    expect(drops.map((c) => c.script).join("\n")).not.toContain(exact("b"));
  });

  it("a move that carried nothing leaves the app with no carry record (a stale one would pin images that are no longer there)", async () => {
    const w = new FakeWorld({ app: { ...composeApp, composeCarry: { serverId: "s1", services: { web: { exact: `localhost/tugra-exact/app-${APP_ID}:aaaaaaaaaaaa`, original: "nginx:1.25" } } } } });
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.app.composeCarry ?? null).toBeNull();
  });

  it("an agent that goes offline while carrying rolls the move back with the source untouched", async () => {
    const w = new FakeWorld({ app: composeApp });
    w.images = { ensureOnTarget: jest.fn(async () => { throw Object.assign(new Error("offline"), { name: "ImageCarryError", reason: "agent_offline" }); }) };
    w.handlers.other = [(_n, _s, script) => listing(script)];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(w.move.failureReason).toBe("agent_offline");
    expect(w.commands.some((c) => c.kind === "stop")).toBe(false);
  });
});


describe("AppMoveRunnerService — a short outage: the volumes travel while the app runs, only the delta after the stop (matrix row 97)", () => {
  const shortOutage = (o: ConstructorParameters<typeof FakeWorld>[0] = {}) => {
    const w = new FakeWorld(o);
    w.move.plan = { ...(w.move.plan as object), precopy: true };
    return w;
  };
  const idx = (w: FakeWorld, kind: string) => w.commands.findIndex((c) => c.kind === kind);
  const after = (w: FakeWorld, kind: string, ref: string) => w.commands.filter((c, i) => c.kind === kind && i > idx(w, ref));

  it("the volume is packed, carried and applied BEFORE the source stops; after the stop only the delta is packed and applied, never the full pack", async () => {
    const w = shortOutage();
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(idx(w, "precopy")).toBeGreaterThan(-1);
    expect(idx(w, "precopy")).toBeLessThan(idx(w, "stop"));
    const preApply = w.commands.findIndex((c) => c.kind === "apply" && c.script.includes("_0_pre"));
    expect(preApply).toBeGreaterThan(-1);
    expect(preApply).toBeLessThan(idx(w, "stop"));
    expect(after(w, "delta-pack", "stop")).toHaveLength(1);
    expect(after(w, "delta-apply", "stop")).toHaveLength(1);
    expect(after(w, "pack", "stop")).toHaveLength(0);
    expect(w.move.logTail).toContain("2 changed and 1 deleted paths sent after the stop");
  });

  it("a delta that does not prove equal (69) is never accepted: the full copy runs, with the source still stopped", async () => {
    const w = shortOutage();
    w.handlers["delta-apply"] = [() => ({ exitCode: 69, output: "the volume does not match the source after the delta" })];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(after(w, "pack", "stop")).toHaveLength(1);
    expect(w.commands.filter((c, i) => c.kind === "apply" && !c.script.includes("_0_pre") && i > idx(w, "stop"))).toHaveLength(1);
    expect(w.move.logTail).toContain("did not prove equal");
  });

  it("a volume that cannot be pre-copied (75) is copied in full after the stop; nothing is pre-copied for a volume that replaces an earlier move's archive", async () => {
    const w = shortOutage();
    w.handlers.precopy = [() => ({ exitCode: 75, output: "a name in the volume holds a newline: no delta copy" })];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(idx(w, "delta-pack")).toBe(-1);
    expect(after(w, "pack", "stop")).toHaveLength(1);

    const a = shortOutage();
    a.handlers.prepare = [() => ({ exitCode: 0, output: "TUGRA_VX_CREATED tugra_appv_ckappabcdefghijklmnopqrstu_data 0\n" })];
    guard(a);
    await go(a);
    expect(idx(a, "precopy")).toBe(-1);
  });

  it("before the full copy replaces a pre-copied volume, that volume is emptied (no room for two copies)", async () => {
    const w = shortOutage();
    w.handlers["delta-apply"] = [() => ({ exitCode: 69, output: "the volume does not match the source after the delta" })];
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    const drop = idx(w, "precopy-drop");
    expect(drop).toBeGreaterThan(idx(w, "delta-apply"));
    expect(drop).toBeLessThan(w.commands.findIndex((c, i) => c.kind === "pack" && i > idx(w, "stop")));
  });

  it("a delta apply that does not answer (its helper may still write) is never followed by a full copy: the move rolls back", async () => {
    const w = shortOutage();
    w.handlers["delta-apply"] = [() => { throw new Error("command timed out"); }];
    guard(w);
    await go(w);
    expect(w.move.phase).not.toBe("COMPLETED");
    expect(after(w, "pack", "stop")).toHaveLength(0);
    expect(w.move.failureReason).toBe("apply_failed");
  });

  it("without the option nothing changes: no pre-copy, the full copy after the stop", async () => {
    const w = new FakeWorld();
    guard(w);
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(idx(w, "precopy")).toBe(-1);
    expect(idx(w, "delta-pack")).toBe(-1);
    expect(after(w, "pack", "stop")).toHaveLength(1);
  });
});

// ───────────────────────────── the optional build after the move ─────────────────────────────

describe("AppMoveRunnerService — the build on the new server after a move", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const asked = { state: "asked", at: "2026-01-01T00:00:00.000Z" };
  const git = (extra: WorldOptions = {}): FakeWorld => new FakeWorld({ app: { source: "GIT", gitBranch: "main", gitCommit: null }, commit: SHA, moveRow: { warmBuild: asked }, ...extra });
  const warm = (w: FakeWorld): CommandRecord[] => w.commands.filter((c) => c.script.includes(`:warm${MOVE_ID}`));

  it("nothing is built when it was not asked for", async () => {
    const w = git({ moveRow: {} });
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(warm(w)).toEqual([]);
    expect(w.move.warmBuild ?? null).toBeNull();
  });

  it("the running commit is built on the new server once the move is over, and only its image is removed again", async () => {
    const w = git();
    await go(w);
    expect(warm(w).map((c) => [c.server, c.kind, c.phase])).toEqual([["s2", "prebuild", "COMPLETED"], ["s2", "prebuild-rm", "COMPLETED"]]);
    expect(warm(w)[0].script).toContain(SHA);
    expect(w.move.warmBuild).toMatchObject({ state: "done" });
    expect(w.deployments).toHaveLength(1); // no second deploy
    expect(w.audits.map((a) => a.action)).toContain("app.move.warm_build");
  });

  it("a build that fails leaves the finished move as it is and says so", async () => {
    const w = git();
    w.beforeCommand = async (rec) => {
      if (rec.kind === "prebuild" && rec.script.includes(":warm")) w.handlers.prebuild = [() => fail(1, "npm ERR! build failed\n")];
    };
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(w.app.serverId).toBe("s2");
    expect(w.app.status).toBe("RUNNING");
    expect(w.move.failureReason).toBeNull();
    expect(w.move.warmBuild).toMatchObject({ state: "failed", reason: "build_failed" });
    expect(w.move.logTail).toContain("build failed");
    expect(warm(w).at(-1)!.kind).toBe("prebuild-rm");
  });

  it("an app that is not built there, or builds without a cache, is left out with the reason", async () => {
    const image = new FakeWorld({ moveRow: { warmBuild: asked } });
    await go(image);
    expect(image.move.warmBuild).toMatchObject({ state: "skipped", reason: "not_built_here" });
    const off = git({ app: { source: "GIT", gitBranch: "main", gitCommit: null, disableBuildCache: true } });
    await go(off);
    expect(off.move.warmBuild).toMatchObject({ state: "skipped", reason: "cache_off" });
    expect(warm(off)).toEqual([]);
  });

  it("a move that was rolled back builds nothing", async () => {
    const w = git();
    w.handlers.pack = [() => fail(1)];
    await go(w);
    expect(w.move.phase).toBe("ROLLED_BACK");
    expect(warm(w)).toEqual([]);
  });

  it("an app of a project move waits until the project says so; it is built once", async () => {
    const w = git({ moveRow: { warmBuild: asked, parentId: "pm1" } });
    await go(w);
    expect(w.move.phase).toBe("COMPLETED");
    expect(warm(w)).toEqual([]);
    w.runner!.startWarmBuild(w.move as never);
    w.runner!.startWarmBuild(w.move as never);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(warm(w).filter((c) => c.kind === "prebuild")).toHaveLength(1);
    expect(w.move.warmBuild).toMatchObject({ state: "done" });
  });

  const until = async (ok: () => boolean): Promise<void> => {
    for (let n = 0; n < 500 && !ok(); n++) await new Promise((r) => setTimeout(r, 2));
    expect(ok()).toBe(true);
  };
  const state = (w: FakeWorld): unknown => (w.move.warmBuild as { state: string }).state;
  const build = { status: "RUNNING", kind: "DEPLOY", buildFinishedAt: null, idempotencyKey: null };

  it("waits while another app builds on that server, then takes the server and drives its queue again when it is done", async () => {
    const w = git();
    w.timingOverride = { warmBuildWaitMs: 60_000 };
    const other = { id: "d-other", appId: "other", ...build };
    w.beforeCommand = async (rec) => {
      if (rec.kind === "prebuild" && !rec.script.includes(":warm")) w.deployments.push(other);
      if (rec.script.includes(":warm") && rec.kind === "prebuild") expect(w.move.warmBuild).toMatchObject({ state: "running", owner: "boot-1" });
    };
    await go(w);
    expect(state(w)).toBe("asked");
    expect(warm(w)).toEqual([]);
    other.status = "SUCCESS";
    await until(() => state(w) === "done");
    expect(w.redrives).toEqual(["s2:done"]); // never while the row still says running: the queue would wait on
  });

  it("is left out when the server stays busy", async () => {
    const w = git();
    w.beforeCommand = async (rec) => {
      if (rec.kind === "prebuild" && !rec.script.includes(":warm")) w.projectMoves.push({ id: "pm9", sourceServerId: "s2", targetServerId: "s3", phase: "MOVING" });
    };
    await go(w);
    await until(() => state(w) === "skipped");
    expect(w.move.warmBuild).toMatchObject({ reason: "server_busy" });
    expect(warm(w)).toEqual([]);
  });

  it("gives way to a deploy that asks for the server while it builds", async () => {
    const w = git();
    let stop: () => void = () => undefined;
    w.agentWs.cancelCommand = jest.fn(() => (stop(), true));
    w.beforeCommand = async (rec) => {
      if (rec.kind !== "prebuild" || !rec.script.includes(":warm")) return;
      w.deployments.push({ id: "d-new", appId: "other", ...build, status: "QUEUED", waitReason: null });
      w.handlers.prebuild = [() => fail(1, "")];
      await new Promise<void>((r) => (stop = r));
    };
    await go(w);
    await until(() => state(w) === "skipped");
    expect(w.agentWs.cancelCommand).toHaveBeenCalled();
    expect(w.move.warmBuild).toMatchObject({ reason: "server_busy" });
    expect(w.redrives).toEqual(["s2:skipped"]);
    await until(() => warm(w).at(-1)!.kind === "prebuild-rm");
  });

  it("does not start when the server is short of disk space", async () => {
    const w = git();
    w.metrics.push({ id: "m1", serverId: "s2", ts: new Date(), diskUsed: 98n * 1024n ** 3n, diskTotal: 100n * 1024n ** 3n });
    await go(w);
    await until(() => state(w) === "skipped");
    expect(w.move.warmBuild).toMatchObject({ reason: "disk_short" });
    expect(warm(w)).toEqual([]);
  });

  it("a failed build is quoted in the move's log without the app's secrets", async () => {
    const w = git();
    w.hidden = "hunter2-value";
    w.beforeCommand = async (rec) => {
      if (rec.kind === "prebuild" && rec.script.includes(":warm")) w.handlers.prebuild = [() => fail(1, "npm ERR! build failed with hunter2-value\n")];
    };
    await go(w);
    await until(() => state(w) === "failed");
    await until(() => String(w.move.logTail).includes("build failed"));
    expect(w.move.logTail).not.toContain("hunter2-value");
  });

  it("a server that drops out during the build keeps it open until it can be stopped there", async () => {
    const w = git();
    w.beforeCommand = async (rec) => {
      if (rec.kind !== "prebuild" || !rec.script.includes(":warm")) return;
      w.online.s2 = false;
      throw new Error("agent offline");
    };
    await go(w);
    await until(() => !!(w.move.warmBuild as { reqId?: string }).reqId);
    await new Promise((r) => setTimeout(r, 10));
    await w.runner.settleWarmBuilds();
    expect(state(w)).toBe("running");
    w.online.s2 = true;
    await w.runner.settleWarmBuilds();
    expect(w.move.warmBuild).toMatchObject({ state: "failed", reason: "interrupted" });
    expect(w.redrives).toEqual(["s2:failed"]);
    expect(warm(w).at(-1)!.kind).toBe("prebuild-rm");
  });

  describe("settled by the recovery loop", () => {
    const ended = { phase: "COMPLETED", finishedAt: new Date(), parentId: null };
    const settle = async (extra: Record<string, unknown>, arrange: (w: FakeWorld) => void = () => undefined): Promise<FakeWorld> => {
      const w = git({ app: { source: "GIT", gitBranch: "main", gitCommit: null, serverId: "s2" }, moveRow: { ...ended, ...extra } });
      arrange(w);
      await w.build().settleWarmBuilds();
      return w;
    };

    it("one that a restart of the hub left waiting is built", async () => {
      const w = await settle({ warmBuild: asked });
      await until(() => state(w) === "done");
    });

    it("one that a restart cut off is marked so, and its image removed", async () => {
      const w = await settle({ warmBuild: { state: "running", at: new Date().toISOString(), owner: "boot-0", reqId: "req-old" } });
      expect(w.agentWs.cancelCommand).toHaveBeenCalledWith("s2", "req-old"); // the server may still be building
      expect(w.move.warmBuild).toMatchObject({ state: "failed", reason: "interrupted" });
      expect(w.redrives).toEqual(["s2:failed"]);
      expect(warm(w).map((c) => c.kind)).toEqual(["prebuild-rm"]);
    });

    it.each([
      ["MOVING", "asked", undefined],
      ["FAILED", "skipped", "move_unfinished"],
      ["ROLLED_BACK", "skipped", "move_unfinished"],
    ])("an app of a project move that is %s: %s", async (phase, want, reason) => {
      const w = await settle({ warmBuild: asked, parentId: "pm1" }, (x) => x.projectMoves.push({ id: "pm1", phase, sourceServerId: "s1", targetServerId: "s2" }));
      expect(state(w)).toBe(want);
      expect((w.move.warmBuild as { reason?: string }).reason).toBe(reason);
      expect(warm(w)).toEqual([]);
    });
  });
});
