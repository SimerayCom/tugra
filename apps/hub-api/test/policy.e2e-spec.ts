import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { deploysEnded } from "./helpers/waits";

const DAY = 86_400_000;
const SOCKET_COMPOSE = 'services:\n  web:\n    image: nginx:alpine\n    volumes:\n      - "/var/run/docker.sock:/var/run/docker.sock"';
const OK_COMPOSE = "services:\n  web:\n    image: nginx:alpine\n    ports:\n      - 8097:80";

/**
 * The compose / tenant-isolation policy against a real hub: new apps are strict, existing ones carry the recorded grace and the
 * time-boxed instance-admin exceptions, the impact analysis only reads, and a team's resources answer an outsider uniformly.
 */
describe("Compose policy: enforcement, exceptions, impact analysis, collaboration (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const password = "supersecret123";
  const emails = { owner: `pol-owner-${stamp}@tugra.test`, admin: `pol-admin-${stamp}@tugra.test`, viewer: `pol-viewer-${stamp}@tugra.test`, other: `pol-other-${stamp}@tugra.test` };
  const tok: Record<keyof typeof emails, string> = { owner: "", admin: "", viewer: "", other: "" };
  const uid: Record<keyof typeof emails, string> = { owner: "", admin: "", viewer: "", other: "" };
  let teamId = "";
  let otherTeamId = "";
  let serverId = "";
  let agent: WebSocket;
  const commands: string[] = [];
  const auth = (who: keyof typeof emails) => ({ Authorization: `Bearer ${tok[who]}` });
  let prevOwnerId: string | undefined;
  const http = () => app.getHttpServer();

  const createApp = (name: string, composeFile: string, who: keyof typeof emails = "owner") =>
    request(http()).post("/apps").set(auth(who)).send({ name, serverId, source: "COMPOSE", composeFile });
  const deploy = (appId: string, who: keyof typeof emails = "owner") => request(http()).post(`/apps/${appId}/deploy`).set(auth(who));
  const deployLog = async (appId: string) => JSON.stringify((await request(http()).get(`/apps/${appId}/deployments`).set(auth("owner")).expect(200)).body);
  /** A compose app that predates the policy: stored compose written directly, flagged legacy like the migration would. */
  const legacyApp = async (name: string, composeFile: string) => {
    const created = await createApp(name, OK_COMPOSE).then((r) => {
      if (r.status !== 201) throw new Error(`create ${r.status} ${JSON.stringify(r.body)}`);
      return r;
    });
    await prisma.application.update({ where: { id: created.body.id }, data: { composeFile, policyLegacy: true } });
    return created.body.id as string;
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    const port = (http().address() as AddressInfo).port;

    for (const k of Object.keys(emails) as (keyof typeof emails)[]) {
      const r = await request(http()).post("/auth/register").send({ email: emails[k], password, name: k }).expect(201);
      tok[k] = r.body.tokens.accessToken;
      uid[k] = r.body.user.id;
    }
    // this suite's owner is the instance owner for the admin routes (restored in afterAll)
    prevOwnerId = (await prisma.user.findFirst({ where: { isInstanceOwner: true }, select: { id: true } }))?.id;
    await prisma.user.updateMany({ data: { isInstanceOwner: false } });
    await prisma.user.update({ where: { id: uid.owner }, data: { isInstanceOwner: true } });

    teamId = (await prisma.membership.findFirst({ where: { userId: uid.owner } }))!.teamId;
    otherTeamId = (await prisma.membership.findFirst({ where: { userId: uid.other } }))!.teamId;
    await prisma.membership.create({ data: { userId: uid.admin, teamId, role: "ADMIN" } });
    await prisma.membership.create({ data: { userId: uid.viewer, teamId, role: "VIEWER" } });

    const created = await request(http()).post("/servers").set(auth("owner")).send({ name: "policy-node", teamId }).expect(201);
    serverId = created.body.server.id;
    const { publicKey } = generateKeyPairSync("ed25519");
    const spkiB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    agent = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    await new Promise<void>((resolve, reject) => {
      agent.on("error", reject);
      agent.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "challenge") agent.send(JSON.stringify({ type: "enroll", protocol: 2, token: created.body.enrollToken, publicKey: spkiB64, agentVersion: "e2e", hostname: "h", fingerprint: "f", features: ["cmd_sensitive_v1"] }));
        else if (msg.type === "enrolled") resolve();
        else if (msg.type === "command") {
          commands.push(msg.command);
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output: "Up 2 seconds" }));
        }
      });
    });
  });

  afterAll(async () => {
    agent?.close();
    await prisma.policyException.deleteMany({ where: { grantedBy: uid.owner } }).catch(() => undefined);
    await prisma.team.deleteMany({ where: { id: { in: [teamId, otherTeamId] } } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { in: Object.values(emails) } } }).catch(() => undefined);
    await prisma.user.updateMany({ data: { isInstanceOwner: false } }).catch(() => undefined);
    if (prevOwnerId) await prisma.user.update({ where: { id: prevOwnerId }, data: { isInstanceOwner: true } }).catch(() => undefined);
    await app.close();
  });

  describe("a NEW app is strict from its first deploy, with no opt-out", () => {
    it("blocks a docker.sock mount before anything reaches the server, names the rule and the fix, and flags the app as not legacy", async () => {
      const created = await createApp("sock-new", SOCKET_COMPOSE);
      // refused at creation or at the first deploy; either way never run
      let appId: string | undefined = created.body.id;
      commands.length = 0;
      if (created.status === 201) {
        expect(created.body.policyLegacy ?? false).toBe(false);
        const dep = await deploy(appId!).expect(200);
        expect(dep.body.status).toBe("FAILED");
        const log = await deployLog(appId!);
        expect(log).toContain("docker-socket");
        expect(log).toMatch(/fix|Remove/i);
      } else {
        expect(created.status).toBe(400);
        expect(JSON.stringify(created.body)).toContain("docker");
        appId = undefined;
      }
      expect(commands.join("\n")).not.toContain("up -d");
      expect(commands.join("\n")).not.toContain("docker.sock");
    });

    it("has no exception path: an instance-admin exception for a new app is refused", async () => {
      const ok = await createApp("fresh-ok", OK_COMPOSE).expect(201);
      const row = await prisma.application.findUnique({ where: { id: ok.body.id }, select: { policyLegacy: true } });
      expect(row?.policyLegacy).toBe(false);
      await request(http()).post("/admin/policy/exceptions").set(auth("owner")).send({ appId: ok.body.id, rules: ["docker-socket"], reason: "needed for the vendor agent", days: 7 }).expect(400);
    });
  });

  describe("an EXISTING app stays untouched until its next deploy, then critical rules block unless excepted", () => {
    it("blocks a critical rule on the next deploy, naming rule and fix, and runs nothing on the server", async () => {
      const id = await legacyApp("legacy-sock", SOCKET_COMPOSE);
      commands.length = 0;
      const dep = await deploy(id).expect(200);
      expect(dep.body.status).toBe("FAILED");
      const log = await deployLog(id);
      expect(log).toContain("docker-socket");
      expect(commands.join("\n")).not.toContain("up -d");
    });

    it("an instance-admin exception (30 days max, reason, audit, visible expiry) lets exactly that rule through until it ends or is revoked", async () => {
      const id = await legacyApp("legacy-exc", SOCKET_COMPOSE);
      const grant = (days: number, extra: object = {}) => request(http()).post("/admin/policy/exceptions").set(auth("owner")).send({ appId: id, rules: ["docker-socket"], reason: "vendor monitoring agent, until it is replaced", days, ...extra });
      await grant(31).expect(400); // the cap is 30 days
      await grant(0).expect(400);
      await grant(7, { reason: "short" }).expect(400);
      await grant(7, { rules: ["unknown-key"] }).expect(400); // warnings have the grace window, not exceptions
      await request(http()).post("/admin/policy/exceptions").set(auth("admin")).send({ appId: id, rules: ["docker-socket"], reason: "an admin of the team is not the instance admin", days: 7 }).expect(403);

      const ex = await grant(7).expect(201);
      expect(ex.body.status).toBe("active");
      expect(Date.parse(ex.body.expiresAt) - Date.now()).toBeLessThanOrEqual(7 * DAY + 5000);
      const audit = await prisma.auditLog.findFirst({ where: { action: "policy.exception.granted", target: id } });
      expect(audit).toBeTruthy();
      const listed = await request(http()).get("/admin/policy/exceptions").set(auth("owner")).expect(200);
      expect(listed.body.some((e: { id: string; expiresAt: string }) => e.id === ex.body.id && !!e.expiresAt)).toBe(true);

      commands.length = 0;
      const ok = await deploy(id).expect(200);
      if (ok.body.status !== "SUCCESS") throw new Error(await deployLog(id));
      expect(ok.body.status).toBe("SUCCESS");
      await deploysEnded(prisma, id);
      expect(commands.join("\n")).toContain("up -d");

      // an exception for one rule does not excuse another critical rule
      await prisma.application.update({ where: { id }, data: { composeFile: 'services:\n  web:\n    image: nginx:alpine\n    privileged: true\n    volumes:\n      - "/var/run/docker.sock:/var/run/docker.sock"' } });
      commands.length = 0;
      expect((await deploy(id).expect(200)).body.status).toBe("FAILED");
      expect(commands.join("\n")).not.toContain("up -d");

      // revoke -> blocked again; an expired exception does not count either
      await prisma.application.update({ where: { id }, data: { composeFile: SOCKET_COMPOSE } });
      await request(http()).delete(`/admin/policy/exceptions/${ex.body.id}`).set(auth("owner")).expect(200);
      expect((await deploy(id).expect(200)).body.status).toBe("FAILED");
      const expired = await prisma.policyException.create({ data: { appId: id, rules: ["docker-socket"], reason: "already over", grantedBy: uid.owner, grantedAt: new Date(Date.now() - 9 * DAY), expiresAt: new Date(Date.now() - DAY) } });
      expect((await deploy(id).expect(200)).body.status).toBe("FAILED");
      const after = await request(http()).get("/admin/policy/exceptions").set(auth("owner")).expect(200);
      expect(after.body.find((e: { id: string }) => e.id === expired.id)?.status).toBe("expired");
    });

    it("a warning passes only inside the recorded grace date; after it the same compose is blocked", async () => {
      const warn = "services:\n  web:\n    image: nginx:alpine\n    some_future_key: 1";
      const id = await legacyApp("legacy-warn", warn);
      await prisma.instanceSettings.update({ where: { id: "singleton" }, data: { policyGraceEndsAt: new Date(Date.now() + 10 * DAY) } });
      expect((await deploy(id).expect(200)).body.status).toBe("SUCCESS");
      // a reserved container NAME is no warning: Docker's DNS answers it, so the grace window does not carry it
      const squat = await legacyApp("legacy-squat", "services:\n  web:\n    image: nginx:alpine\n    container_name: tugra-fixed");
      expect((await deploy(squat).expect(200)).body.status).toBe("FAILED");
      expect(await deployLog(squat)).toContain("reserved-name");
      await prisma.instanceSettings.update({ where: { id: "singleton" }, data: { policyGraceEndsAt: new Date(Date.now() - DAY) } });
      const blocked = await deploy(id).expect(200);
      expect(blocked.body.status).toBe("FAILED");
      expect(await deployLog(id)).toContain("unknown-key");
      await prisma.instanceSettings.update({ where: { id: "singleton" }, data: { policyGraceEndsAt: null } });
    });

    it("a blocked rollback leaves the running version untouched", async () => {
      const id = await legacyApp("legacy-rb", OK_COMPOSE);
      expect((await deploy(id).expect(200)).body.status).toBe("SUCCESS");
      const good = await prisma.deployment.findFirst({ where: { appId: id, status: "SUCCESS" }, orderBy: { createdAt: "desc" } });
      expect(good).toBeTruthy();
      // the older version was deployed before the policy existed: its stored snapshot carries the docker.sock bind
      const snap = (good!.configSnapshot ?? {}) as Record<string, unknown>;
      await prisma.deployment.update({ where: { id: good!.id }, data: { configSnapshot: { ...snap, composeFile: SOCKET_COMPOSE } } });
      commands.length = 0;
      const res = await request(http()).post(`/apps/${id}/rollback/${good!.id}`).set(auth("owner")).send({});
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("FAILED");
      await deploysEnded(prisma, id);
      expect(commands.join("\n")).not.toContain("docker.sock");
      expect(commands.join("\n")).not.toContain("down");
      expect(commands.join("\n")).not.toContain("up -d");
      expect(await deployLog(id)).toContain("docker-socket");
      // the compose the app runs from is still the one that was deployed
      expect((await prisma.application.findUnique({ where: { id }, select: { composeFile: true } }))?.composeFile).toBe(OK_COMPOSE);
    });
  });

  describe("the impact analysis is read-only and says what each app needs", () => {
    it("classifies compliant / needs change / critical with rule, field and fix; writes nothing and reaches no server", async () => {
      const okId = await legacyApp("impact-ok", OK_COMPOSE);
      const warnId = await legacyApp("impact-warn", "services:\n  web:\n    image: nginx:alpine\n    some_future_key: 1");
      const critId = await legacyApp("impact-crit", SOCKET_COMPOSE);
      const before = await prisma.application.findMany({ where: { id: { in: [okId, warnId, critId] } }, orderBy: { id: "asc" } });
      commands.length = 0;
      const res = await request(http()).get("/admin/policy/impact").set(auth("owner")).expect(200);
      const by = (id: string) => res.body.apps.find((a: { appId: string }) => a.appId === id);
      expect(by(okId).status).toBe("compliant");
      expect(by(warnId).status).toBe("needs_change");
      expect(by(critId).status).toBe("critical");
      const v = by(critId).violations.find((x: { rule: string }) => x.rule === "docker-socket");
      expect(v).toMatchObject({ severity: "critical" });
      expect(v.field).toBeTruthy();
      expect(v.fix).toBeTruthy();
      expect(res.body.summary.critical).toBeGreaterThanOrEqual(1);
      expect(commands).toHaveLength(0);
      const after = await prisma.application.findMany({ where: { id: { in: [okId, warnId, critId] } }, orderBy: { id: "asc" } });
      expect(JSON.stringify(after)).toBe(JSON.stringify(before));
      const one = await request(http()).get(`/admin/policy/impact?appId=${critId}`).set(auth("owner")).expect(200);
      expect(one.body.apps).toHaveLength(1);
      // instance admin only
      await request(http()).get("/admin/policy/impact").set(auth("admin")).expect(403);
      await request(http()).get("/admin/policy/impact").set(auth("other")).expect(403);
      // the network report of a server: the same reader, the same promise
      const reach = await request(http()).get(`/admin/policy/network-reach?serverId=${serverId}`).set(auth("owner")).expect(200);
      expect(reach.body).toMatchObject({ serverId, projectNetworks: false });
      expect(reach.body.apps.map((a: { appId: string }) => a.appId)).toEqual(expect.arrayContaining([okId, warnId, critId]));
      expect(commands).toHaveLength(0);
      await request(http()).get("/admin/policy/network-reach").set(auth("owner")).expect(404);
      await request(http()).get(`/admin/policy/network-reach?serverId=${serverId}`).set(auth("admin")).expect(403);
      // the per-app preflight is readable by a team member, and answers an outsider like a missing app
      const pre = await request(http()).get(`/apps/${critId}/policy`).set(auth("viewer")).expect(200);
      expect(pre.body.status).toBe("critical");
      const outsider = await request(http()).get(`/apps/${critId}/policy`).set(auth("other"));
      const missing = await request(http()).get(`/apps/does-not-exist/policy`).set(auth("other"));
      expect(outsider.status).toBe(missing.status);
      expect(outsider.body).toEqual(missing.body);
    });
  });

  describe("collaboration: the right role in the same team works, another team learns nothing", () => {
    let appId = "";
    beforeAll(async () => {
      appId = (await createApp("collab", OK_COMPOSE).expect(201)).body.id;
    });

    it("a team ADMIN deploys and edits the app; a VIEWER reads but cannot change or deploy", async () => {
      const dep = await deploy(appId, "admin").expect(200);
      expect(dep.body.status).toBe("SUCCESS");
      await request(http()).put(`/apps/${appId}/description`).set(auth("admin")).send({ description: "edited by a team admin" }).expect(200);
      await request(http()).get(`/apps/${appId}`).set(auth("viewer")).expect(200);
      await request(http()).get(`/apps/${appId}/env`).set(auth("viewer")).expect((r) => {
        if (![200, 403].includes(r.status)) throw new Error(`viewer env ${r.status}`);
      });
      await deploy(appId, "viewer").expect(403);
      await request(http()).put(`/apps/${appId}/description`).set(auth("viewer")).send({ description: "nope" }).expect(403);
    });

    it("a member of another team gets only 403/404 (no data, no write) for this team's app, secrets, files, networks and server routes", async () => {
      const routes: { method: "get" | "put" | "post"; path: (id: string) => string; body?: object }[] = [
        { method: "get", path: (id) => `/apps/${id}` },
        { method: "get", path: (id) => `/apps/${id}/env` },
        { method: "put", path: (id) => `/apps/${id}/env`, body: { env: { A: "1" } } },
        { method: "get", path: (id) => `/apps/${id}/secret-refs` },
        { method: "get", path: (id) => `/apps/${id}/files` },
        { method: "get", path: (id) => `/apps/${id}/compose-networks` },
        { method: "put", path: (id) => `/apps/${id}/networks`, body: { networks: ["shared-net"] } },
        { method: "put", path: (id) => `/apps/${id}/compose-file`, body: { composeFile: SOCKET_COMPOSE } },
        { method: "post", path: (id) => `/apps/${id}/deploy` },
        { method: "get", path: (id) => `/servers/${id}` },
        { method: "put", path: (id) => `/servers/${id}/network`, body: { publicIp: "203.0.113.9" } },
        { method: "put", path: (id) => `/servers/${id}/name`, body: { name: "taken-over" } },
        { method: "get", path: (id) => `/servers/${id}/install` },
        { method: "post", path: (id) => `/servers/${id}/reissue` },
      ];
      const diffs: unknown[] = [];
      for (const r of routes) {
        const real = r.path(r.path("x").startsWith("/servers") ? serverId : appId);
        const fake = r.path("does-not-exist");
        const send = (p: string) => {
          const q = request(http())[r.method](p).set(auth("other"));
          return r.body ? q.send(r.body) : q;
        };
        const a = await send(real);
        const b = await send(fake);
        const got = { route: `${r.method} ${r.path("<id>")}`, status: a.status, body: a.body.message };
        const want = { route: got.route, status: b.status, body: b.body.message };
        // never data, never a write, never a server error; 403 for a team you are not in and 404 for no such id are the only answers
        if (![403, 404].includes(a.status) || ![403, 404].includes(b.status) || JSON.stringify(a.body).includes("collab")) diffs.push({ got, want });
      }
      expect(diffs).toEqual([]);
      // nothing of it landed
      const row = await prisma.application.findUnique({ where: { id: appId }, select: { composeFile: true, description: true } });
      expect(row?.composeFile).toBe(OK_COMPOSE);
      expect((await prisma.server.findUnique({ where: { id: serverId } }))?.name).toBe("policy-node");
    });

    it("another team cannot create on this team's server, and a network grant belongs to its own server and team", async () => {
      await request(http()).post("/apps").set(auth("other")).send({ name: "intruder", serverId, source: "COMPOSE", composeFile: OK_COMPOSE }).expect((r) => {
        if (![403, 404].includes(r.status)) throw new Error(`other-team create ${r.status}`);
      });
      const mine = await request(http()).put(`/apps/${appId}/networks`).set(auth("owner")).send({ networks: ["team-a-net"] });
      expect([200, 400]).toContain(mine.status);
      const otherServer = await request(http()).post("/servers").set(auth("other")).send({ name: "other-node", teamId: otherTeamId }).expect(201);
      const otherApp = await request(http()).post("/apps").set(auth("other")).send({ name: "o-app", serverId: otherServer.body.server.id, image: "nginx:alpine", hostPort: 8191 }).expect(201);
      // same name on ANOTHER server is a different network; the grant is per server and per team
      const o = await request(http()).put(`/apps/${otherApp.body.id}/networks`).set(auth("other")).send({ networks: ["team-a-net"] });
      expect([200, 400]).toContain(o.status);
      const grants = await prisma.hubNetwork.findMany({ where: { name: "team-a-net", serverId: { in: [serverId, otherServer.body.server.id] } } });
      for (const g of grants) expect(g.teamId).toBe(g.serverId === serverId ? teamId : otherTeamId);
    });
  });
});
