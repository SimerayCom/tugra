import { bootWorld, makeApp, makeProject, type Responder, type World } from "./helpers/move-world";

/**
 * Rows 60 and 61, through the real HTTP API, the real project-move runner, real Prisma and a real Postgres. A project with a database and two
 * apps is moved for real: one app reaches the database through a LINK (row 60), the other by its own connection string in its environment
 * (row 61). The agents are fakes that answer the hub's scripts by their markers; everything else is the product's code.
 */
const QUIET: Responder = (_s, script) => {
  // "prove nothing of it runs": every such check finds the container gone
  if (script.includes("TUGRA_VX_QUIESCED")) return { exitCode: 0, output: "TUGRA_VX_QUIESCED\n" };
  // the target reaches the backup storage over HTTPS
  if (script.includes("TUGRA_REACH")) return { exitCode: 0, output: "TUGRA_REACH 200\n" };
  if (script.includes("TUGRA_VX_FENCE_READ_DONE")) {
    const names = [...script.matchAll(/name=\^\/(tugra_[A-Za-z0-9]+)/g)].map((m) => m[1]);
    return { exitCode: 0, output: [...new Set(names)].map((n) => `TUGRA_VX_FENCE ${n} unless-stopped`).join("\n") + "\nTUGRA_VX_FENCE_READ_DONE\n" };
  }
  if (script.includes("TUGRA_VX_FENCE_RESTORED")) return { exitCode: 0, output: "TUGRA_VX_FENCE_RESTORED\n" };
  if (script.includes("TUGRA_VX_FENCE_DONE")) return { exitCode: 0, output: "TUGRA_VX_FENCE_DONE\n" };
  if (script.includes("TUGRA_VX_CLEANUP_DONE")) return { exitCode: 0, output: "TUGRA_VX_CLEANUP_DONE\n" };
  return undefined;
};

describe("Project move: the apps keep reaching their database (e2e, rows 60 and 61)", () => {
  let w: World;
  beforeAll(async () => {
    w = await bootWorld("pm-dblinks");
    w.responders.push(QUIET);
  });
  afterAll(async () => {
    await w.close();
  });

  it("moves a project with a database, an app linked to it and an app that names it in its environment", async () => {
    const p = await makeProject(w, "dbproj");
    const env = Object.values(p.envs)[0];
    const db = (await w.http().post("/databases").set(w.auth()).send({ name: "store", serverId: w.s1, engine: "CLICKHOUSE", environmentId: env }).expect(201)).body.id as string;
    const dest = (await w.http().post("/backup-destinations").set(w.auth()).send({ teamId: w.teamId, name: "dest", type: "S3", s3Bucket: "bk", s3Endpoint: "https://s3.example.com", s3AccessKey: "ak", s3SecretKey: "sk", encryptionEnabled: false }).expect(201)).body.id as string;
    await w.prisma.database.update({ where: { id: db }, data: { status: "RUNNING", backupDestinationId: dest } });
    const linked = await makeApp(w, "linked-app", w.s1, env);
    const byEnv = await makeApp(w, "env-app", w.s1, env);
    await w.http().post(`/apps/${linked}/database-links`).set(w.auth()).send({ databaseId: db }).expect(201);
    // the second app names the database itself, by the container name the source answers to (no link)
    const sourceName = `tugra_db_${db}`;
    await w.http().put(`/apps/${byEnv}/env`).set(w.auth()).send({ env: { CLICKHOUSE_URL: `http://tugra:secret@${sourceName}:8123/store` } }).expect(200);
    const before = (await w.prisma.database.findUnique({ where: { id: db } }))!;
    const linkBefore = (await w.prisma.appDatabaseLink.findFirst({ where: { appId: linked } }))!;
    const envBefore = (await w.prisma.application.findUnique({ where: { id: byEnv } }))!.envEnc;
    const dump = () => w.unhandled.map((u) => `${u.serverId === w.s1 ? "s1" : "s2"} ${u.cap}: ${u.script.split("\n").filter((l) => /TUGRA_|echo/.test(l)).slice(0, 6).join(" | ").slice(0, 600)} [${u.script.length}]`).join("\n");

    // the preview of this project: no blocker, and the app that uses the database by its own string is not flagged (it moves along)
    const pv = await w.http().post("/project-moves/preview").set(w.auth()).send({ projectId: p.projectId, targetServerId: w.s2, acknowledge: { domainChanges: true } }).expect(200);
    if (pv.body.blockers.length) throw new Error(`preview blocked: ${JSON.stringify(pv.body.blockers).slice(0, 1500)}`);
    expect(pv.body.items.map((i: { kind: string; name: string }) => `${i.kind}:${i.name}`).sort()).toEqual(["application:env-app", "application:linked-app", "database:store"]);
    expect(pv.body.warnings).toEqual(expect.arrayContaining([{ code: "app_redeploy_after_relink", ref: "linked-app" }]));

    const s = await w.http().post("/project-moves").set(w.auth()).send({ projectId: p.projectId, targetServerId: w.s2, acknowledge: { domainChanges: true }, confirmName: "dbproj", retainDays: 0 });
    if (s.status !== 202) throw new Error(`start refused ${s.status}: ${JSON.stringify(s.body).slice(0, 1500)}`);
    let row = await w.prisma.projectMove.findUnique({ where: { id: s.body.moveId } });
    for (let i = 0; i < 300 && !["COMPLETED", "ROLLED_BACK", "FAILED"].includes(row!.phase); i++) {
      await new Promise((r) => setTimeout(r, 200));
      row = await w.prisma.projectMove.findUnique({ where: { id: s.body.moveId } });
    }
    const summary = `phase=${row!.phase} failure=${row!.failureReason} info=${JSON.stringify((row!.plan as { failureInfo?: unknown }).failureInfo)}\nUNHANDLED:\n${dump()}\nSENT:\n${w.sent.map((u) => `${u.serverId === w.s1 ? "s1" : "s2"} ${u.cap}: ${u.script.split("\n")[0].slice(0, 100)}`).join("\n")}`;
    if (row!.phase !== "COMPLETED") throw new Error(summary);

    const view = (await w.http().get(`/project-moves/${s.body.moveId}`).set(w.auth()).expect(200)).body;
    const failing = view.report.checks.filter((c: { ok: boolean; blocking?: boolean }) => !c.ok && c.blocking !== false);
    expect(failing).toEqual([]);
    const plan = row!.plan as { dbs: Record<string, { targetDbId: string }> };
    const copyId = plan.dbs[db].targetDbId;
    expect(copyId).toBeTruthy();
    expect(copyId).not.toBe(db);

    // row 60: the link now points at the copy, which runs on the target; the same variable name; the source database is set aside
    const links = await w.prisma.appDatabaseLink.findMany({ where: { appId: linked } });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ databaseId: copyId, envVar: linkBefore.envVar });
    const copy = (await w.prisma.database.findUnique({ where: { id: copyId } }))!;
    expect(copy).toMatchObject({ serverId: w.s2, status: "RUNNING", name: "store", engine: "CLICKHOUSE" });
    const source = (await w.prisma.database.findUnique({ where: { id: db } }))!;
    expect(source).toMatchObject({ serverId: w.s1, status: "STOPPED" });
    expect(source.name).toMatch(/^store \(before move /);
    expect(await w.prisma.appDatabaseLink.count({ where: { databaseId: db } })).toBe(0);
    expect(view.report.checks).toEqual(expect.arrayContaining([expect.objectContaining({ code: "db_relinked", ok: true }), expect.objectContaining({ code: "app_running", itemRef: linked, ok: true })]));
    expect(await w.prisma.application.findUnique({ where: { id: linked } })).toMatchObject({ serverId: w.s2 });

    // row 61: the app that names the database by its own string keeps working: the copy has the same login and answers to the source's name
    expect(copy.credentials).toBe(before.credentials);
    expect(copy.networkAliases).toContain(sourceName);
    const envApp = (await w.prisma.application.findUnique({ where: { id: byEnv } }))!;
    expect(envApp.serverId).toBe(w.s2);
    expect(envApp.envEnc).toBe(envBefore); // its variables were not touched
    expect(await w.prisma.appDatabaseLink.count({ where: { appId: byEnv } })).toBe(0);
  }, 120_000);
});
