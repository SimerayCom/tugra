import { bootWorld, makeApp, makeProject, type World } from "./helpers/move-world";

/**
 * Project-move matrix rows 54, 62, 73, 74, 87, 93 through the hub's real HTTP API on a real Postgres. The hub, its guards, Prisma and the
 * preflights are the product's own; only the agents are fakes (they answer the read-only probes the way a healthy empty host does). What is
 * asserted is what the owner is shown (status code, blockers, warnings, the plan's items) and what the database holds afterwards.
 */
/** The generated address of an app changes with its server: the owner accepts that, as the web does. */
const ACK = { domainChanges: true };

describe("Project move matrix (e2e): rows 54, 62, 73, 74, 87, 93", () => {
  let w: World;
  beforeAll(async () => {
    w = await bootWorld("pm-matrix");
  });
  afterAll(async () => {
    w.hold = null;
    await w.close();
  });

  const preview = (projectId: string, over: Record<string, unknown> = {}) => w.http().post("/project-moves/preview").set(w.auth()).send({ projectId, targetServerId: w.s2, acknowledge: ACK, ...over });
  const start = (projectId: string, name: string, over: Record<string, unknown> = {}) => w.http().post("/project-moves").set(w.auth()).send({ projectId, targetServerId: w.s2, acknowledge: ACK, confirmName: name, retainDays: 0, ...over });

  it("a project of plain apps previews clean: nothing blocks, every app is an item of the plan (sanity for the rows below)", async () => {
    const p = await makeProject(w, "sanity");
    const env = Object.values(p.envs)[0];
    await makeApp(w, "web", w.s1, env);
    const r = await preview(p.projectId).expect(200);
    expect(r.body.blockers).toEqual([]);
    expect(r.body.items.map((i: { name: string }) => i.name)).toEqual(["web"]);
    expect(r.body).toMatchObject({ projectName: "sanity", sourceServerId: w.s1, targetServerId: w.s2 });
  });

  it("row 73: every environment of the project moves together: the plan lists the apps of all of them", async () => {
    const p = await makeProject(w, "all-envs", ["staging", "qa"]);
    expect(Object.keys(p.envs).sort()).toEqual(expect.arrayContaining(["qa", "staging"]));
    const prod = Object.entries(p.envs).find(([n]) => n !== "staging" && n !== "qa")![1];
    await makeApp(w, "web-prod", w.s1, prod);
    await makeApp(w, "web-staging", w.s1, p.envs.staging);
    await makeApp(w, "web-qa", w.s1, p.envs.qa);
    // an app of ANOTHER project on the same server is not part of this move
    const other = await makeProject(w, "other-project");
    await makeApp(w, "bystander", w.s1, Object.values(other.envs)[0]);
    const r = await preview(p.projectId).expect(200);
    expect(r.body.blockers).toEqual([]);
    expect(r.body.items.map((i: { name: string }) => i.name).sort()).toEqual(["web-prod", "web-qa", "web-staging"]);
    // what a started move stores: all three, each pending, in the move's own row
    const s = await start(p.projectId, "all-envs").expect(202);
    const row = await w.prisma.projectMove.findUnique({ where: { id: s.body.moveId } });
    const items = row!.items as Array<{ kind: string; name: string }>;
    expect(items.map((i) => i.name).sort()).toEqual(["web-prod", "web-qa", "web-staging"]);
    expect(Object.keys((row!.plan as { apps: Record<string, unknown> }).apps)).toHaveLength(3);
    await w.http().post(`/project-moves/${s.body.moveId}/cancel`).set(w.auth());
  });

  it("row 54: a swarm service is never moved: the preview says so by name, the plan holds only the plain apps, and the service row is untouched", async () => {
    const p = await makeProject(w, "swarm-proj");
    const env = Object.values(p.envs)[0];
    const cluster = await w.prisma.cluster.create({ data: { teamId: w.teamId, name: "c-54" } });
    await makeApp(w, "plain", w.s1, env);
    const svc = await makeApp(w, "swarm-svc", w.s1, env, { clusterId: cluster.id, replicas: 1 });
    const r = await preview(p.projectId).expect(200);
    expect(r.body.warnings).toEqual(expect.arrayContaining([{ code: "swarm_service_not_moved", ref: "swarm-svc" }]));
    expect(r.body.items.map((i: { name: string }) => i.name)).toEqual(["plain"]);
    expect(r.body.blockers).toEqual([]);
    expect((await w.prisma.application.findUnique({ where: { id: svc } }))!.serverId).toBe(w.s1);
  });

  it("row 54 (only a swarm service in the project): nothing is left to move, the preview blocks as an empty project", async () => {
    const p = await makeProject(w, "swarm-only");
    const cluster = await w.prisma.cluster.create({ data: { teamId: w.teamId, name: "c-54b" } });
    await makeApp(w, "only-svc", w.s1, Object.values(p.envs)[0], { clusterId: cluster.id, replicas: 2 });
    const r = await preview(p.projectId).expect(200);
    expect(r.body.blockers.map((b: { code: string }) => b.code)).toContain("empty_project");
    expect(r.body.warnings).toEqual(expect.arrayContaining([{ code: "swarm_service_not_moved", ref: "only-svc" }]));
    const s = await start(p.projectId, "swarm-only").expect(409);
    expect(s.body.code).toBe("preflight_failed");
  });

  it("row 62: an app scaled over a swarm cluster (several replicas) is refused as a move of its own, with its reason, and no move row is written", async () => {
    const p = await makeProject(w, "scaled");
    const cluster = await w.prisma.cluster.create({ data: { teamId: w.teamId, name: "c-62" } });
    const id = await makeApp(w, "scaled-app", w.s1, Object.values(p.envs)[0], { clusterId: cluster.id, replicas: 3 });
    const pf = await w.http().post(`/apps/${id}/move/preflight`).set(w.auth()).send({ targetServerId: w.s2 }).expect(200);
    expect(pf.body.ok).toBe(false);
    expect(pf.body.blockers).toEqual(expect.arrayContaining([expect.objectContaining({ code: "cluster_app", message: expect.stringMatching(/swarm\/cluster apps cannot be moved/i) })]));
    const st = await w.http().post(`/apps/${id}/move`).set(w.auth()).send({ targetServerId: w.s2, confirmName: "scaled-app" }).expect(409);
    expect(st.body.code).toBe("preflight_failed");
    expect(st.body.preflight.blockers.map((b: { code: string }) => b.code)).toContain("cluster_app");
    expect(await w.prisma.appMove.count({ where: { appId: id } })).toBe(0);
    expect((await w.prisma.application.findUnique({ where: { id } }))!).toMatchObject({ serverId: w.s1, replicas: 3, clusterId: cluster.id });
  });

  it("row 74: preview deployments are not moved by themselves; the parent that has them is refused with the pull requests listed, and a preview cannot be moved alone", async () => {
    const p = await makeProject(w, "with-previews");
    const env = Object.values(p.envs)[0];
    const parent = await makeApp(w, "site", w.s1, env);
    for (const pr of [12, 40]) await makeApp(w, `site-pr-${pr}`, w.s1, env, { isPreview: true, parentAppId: parent, prNumber: pr });
    const r = await preview(p.projectId).expect(200);
    // the previews are not items (they follow their parent); the parent's own preflight names them
    expect(r.body.items.map((i: { name: string }) => i.name)).toEqual(["site"]);
    const b = r.body.blockers.find((x: { code: string }) => x.code === "app_preflight_failed");
    expect(b).toMatchObject({ ref: "site", codes: expect.arrayContaining(["previews_exist"]) });
    const finding = b.items.find((f: { code: string }) => f.code === "previews_exist");
    expect(finding.details).toMatchObject({ count: 2 });
    expect([...finding.details.prs].sort((a: number, b2: number) => a - b2)).toEqual([12, 40]);
    await start(p.projectId, "with-previews").expect(409);
    const pv = await w.prisma.application.findFirst({ where: { parentAppId: parent, prNumber: 12 } });
    const alone = await w.http().post(`/apps/${pv!.id}/move/preflight`).set(w.auth()).send({ targetServerId: w.s2 }).expect(200);
    expect(alone.body.blockers.map((x: { code: string }) => x.code)).toContain("app_is_preview");
  });

  it("row 87: two moves of the same project started at once: one is accepted, the other is refused 409 with its code, and the first is unaffected", async () => {
    const p = await makeProject(w, "twice");
    await makeApp(w, "web", w.s1, Object.values(p.envs)[0]);
    let release!: () => void;
    w.hold = new Promise<void>((r) => (release = r)); // the accepted move stays in flight
    const [a, b] = await Promise.all([start(p.projectId, "twice"), start(p.projectId, "twice")]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([202, 409]);
    const accepted = a.status === 202 ? a : b;
    const refused = a.status === 202 ? b : a;
    expect(["project_move_active", "preflight_failed"]).toContain(refused.body.code);
    if (refused.body.code === "preflight_failed") expect(refused.body.blockers.map((x: { code: string }) => x.code)).toContain("project_move_active");
    // a later attempt, while the first still runs, is refused the same way
    const later = await start(p.projectId, "twice").expect(409);
    expect(later.body.blockers.map((x: { code: string }) => x.code)).toContain("project_move_active");
    // exactly one row, still live, and its items intact
    const rows = await w.prisma.projectMove.findMany({ where: { projectId: p.projectId } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(accepted.body.moveId);
    expect(["QUEUED", "PRECHECK", "MOVING"]).toContain(rows[0].phase);
    expect(rows[0].failureReason).toBeNull();
    const view = await w.http().get(`/project-moves/${accepted.body.moveId}`).set(w.auth()).expect(200);
    expect(view.body.items.map((i: { name: string }) => i.name)).toEqual(["web"]);
    // the preview of a project with a live move says so as well
    const pv = await preview(p.projectId).expect(200);
    expect(pv.body.blockers.map((x: { code: string }) => x.code)).toContain("project_move_active");
    await w.http().post(`/project-moves/${accepted.body.moveId}/cancel`).set(w.auth());
    release();
    w.hold = null;
    // the cancelled move ends on its own; wait for it so nothing runs into the next test
    for (let i = 0; i < 100; i++) {
      const row = await w.prisma.projectMove.findUnique({ where: { id: accepted.body.moveId } });
      if (row && ["COMPLETED", "ROLLED_BACK", "FAILED"].includes(row.phase)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 60_000);

  it("row 93: the project's move history is dated: a finished move and a new one both show, newest first, with when each was created and finished", async () => {
    const p = await makeProject(w, "history");
    await makeApp(w, "web", w.s1, Object.values(p.envs)[0]);
    // a move that finished a while ago (written as the runner leaves it)
    const done = await w.prisma.projectMove.create({
      data: { teamId: w.teamId, actorId: w.userId, projectId: p.projectId, sourceServerId: w.s2, targetServerId: w.s1, phase: "COMPLETED", plan: { v: 1, acks: {}, repointDns: false, confirmName: "history", dbs: {}, apps: {}, frozen: [], targetIp: null, warnings: [] }, items: [], retainDays: 0, repointDns: false, createdAt: new Date("2026-12-01T10:00:00Z"), finishedAt: new Date("2026-12-01T10:07:00Z") },
    });
    let release!: () => void;
    w.hold = new Promise<void>((r) => (release = r));
    const s = await start(p.projectId, "history").expect(202);
    const list = (await w.http().get(`/project-moves/project/${p.projectId}`).set(w.auth()).expect(200)).body as Array<{ id: string; createdAt: string; finishedAt: string | null; phase: string }>;
    expect(list.map((m) => m.id)).toEqual([s.body.moveId, done.id]);
    expect(list[0]).toMatchObject({ phase: expect.stringMatching(/QUEUED|PRECHECK|MOVING/), finishedAt: null });
    expect(Date.parse(list[0].createdAt)).toBeGreaterThan(Date.parse(list[1].createdAt));
    expect(list[1]).toMatchObject({ phase: "COMPLETED", createdAt: "2026-12-01T10:00:00.000Z", finishedAt: "2026-12-01T10:07:00.000Z" });
    await w.http().post(`/project-moves/${s.body.moveId}/cancel`).set(w.auth());
    release();
    w.hold = null;
    for (let i = 0; i < 100; i++) {
      const row = await w.prisma.projectMove.findUnique({ where: { id: s.body.moveId } });
      if (row && ["COMPLETED", "ROLLED_BACK", "FAILED"].includes(row.phase)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 60_000);
});
