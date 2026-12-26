import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SECRET = "log-search-secret-value";

/** A log search over the real routes and database, against an agent that runs the hub's own script on a real directory of stored logs. */
describe("Log search across deployments (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let agent: WebSocket;
  let jwt = "";
  let teamId = "";
  let appId = "";
  let old = "";
  let bad = "";
  let live = "";
  const store = mkdtempSync(join(tmpdir(), "log-search-"));
  const email = `logs-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const viewerEmail = `v-${email}`;
  let viewer = "";
  const T0 = Date.now();
  const ago = (ms: number) => new Date(T0 - ms);

  const http = () => app.getHttpServer();
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });
  const search = async (q: Record<string, string>, t = jwt) => (await request(http()).get(`/apps/${appId}/logs/history`).query({ since: ago(6 * HOUR).toISOString(), ...q }).set(as(t)).expect(200)).body;
  const shape = (r: { sections: { deploymentId: string; build: { text: string }[]; run: number }[] }) => r.sections.map((s) => [s.deploymentId, s.build.map((b) => b.text), s.run]);
  const write = (dir: string, lines: [number, string][]) => {
    mkdirSync(join(store, dir), { recursive: true });
    const days = new Map<string, string>();
    for (const [ms, text] of lines) {
      const at = ago(ms).toISOString().replace("Z", "456789Z"); // the store writes nanoseconds
      days.set(at.slice(0, 10), `${days.get(at.slice(0, 10)) ?? ""}${at} stdout ${text}\n`);
    }
    for (const [day, text] of days) writeFileSync(join(store, dir, `${day}.log`), text);
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    const port = (http().address() as AddressInfo).port;
    const reg = await request(http()).post("/auth/register").send({ email, password: "supersecret123", name: "Logs" }).expect(201);
    jwt = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirstOrThrow({ where: { userId: reg.body.user.id } })).teamId;
    const other = await request(http()).post("/auth/register").send({ email: viewerEmail, password: "supersecret123", name: "V" }).expect(201);
    viewer = other.body.tokens.accessToken;
    await prisma.membership.create({ data: { userId: other.body.user.id, teamId, role: "VIEWER" } });
    const created = await request(http()).post("/servers").set(as(jwt)).send({ name: "logs-node", teamId }).expect(201);
    const spki = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).toString("base64");
    agent = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    await new Promise<void>((resolve, reject) => {
      agent.on("error", reject);
      agent.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "challenge") agent.send(JSON.stringify({ type: "enroll", protocol: 2, token: created.body.enrollToken, publicKey: spki, agentVersion: "e2e", hostname: "h", fingerprint: "f", features: ["cmd_sensitive_v1"] }));
        else if (msg.type === "enrolled") resolve();
        else if (msg.type === "command") {
          const ours = msg.command.includes("TUGRA_LOGSTORE");
          const output = ours ? execFileSync("bash", ["-c", msg.command.replace("R='/etc/tugra/app-logs'", `R='${store}'`)], { encoding: "utf8" }).slice(0, 64 * 1024) : "";
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output }));
        }
      });
    });
    const made = await request(http()).post("/apps").set(as(jwt)).send({ name: "logs-app", serverId: created.body.server.id, source: "IMAGE", image: "nginx:alpine", containerPort: 80, exposeMode: "none", env: { API_TOKEN: SECRET } });
    if (made.status !== 201) throw new Error(`create ${made.status} ${JSON.stringify(made.body)}`);
    appId = made.body.id;
    await prisma.application.update({ where: { id: appId }, data: { source: "GIT" } }); // its deployments build first
    const row = (data: object) => prisma.deployment.create({ data: { appId, status: "SUCCESS", ...data } as never }).then((d) => d.id);
    old = await row({ createdAt: ago(5 * HOUR), startedAt: ago(5 * HOUR), buildFinishedAt: ago(5 * HOUR - 2 * MIN), liveAt: ago(5 * HOUR - 3 * MIN), durationMs: 3 * MIN, commitSha: "1111111aaaa", commitMessage: "First", logs: "Step 1\nerror? none\n" });
    bad = await row({ status: "FAILED", createdAt: ago(3 * HOUR), startedAt: ago(3 * HOUR), durationMs: 2 * MIN, failureReason: "build_failed", commitSha: "2222222bbbb", commitMessage: `Use ${SECRET}`, logs: `cloning\nerror: token ${SECRET} refused\n` });
    live = await row({ createdAt: ago(HOUR), startedAt: ago(HOUR), buildFinishedAt: ago(58 * MIN), liveAt: ago(57 * MIN), durationMs: 3 * MIN, commitSha: "3333333cccc", logs: "done\n" });
    write(`tugra_${appId}`, [[4 * HOUR, "error in the first"], [2 * HOUR, `error with ${SECRET}`], ...Array.from({ length: 40 }, (_, i): [number, string] => [50 * MIN - i * 1000, `tick ${i}`]), [30 * MIN, "error in the third"]]);
    write(`tugra_${appId}-worker-1`, [[90 * MIN, "error in the worker"]]);
  });

  afterAll(async () => {
    agent?.close();
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { in: [email, viewerEmail] } } }).catch(() => undefined);
    await app.close();
    rmSync(store, { recursive: true, force: true });
  });

  it("puts every match under the deployment it belongs to, with its values hidden on demand", async () => {
    const r = await search({ q: "error", source: "run,build", mask: "1" });
    expect(shape(r)).toEqual([
      [old, ["error? none"], 1],
      [bad, ["error: token •••• refused"], 0],
      [old, [], 2], // the build failed, so the first version served on
      [live, [], 1],
    ]);
    expect(r).toMatchObject({ stored: true, more: false, offline: false, containers: ["_", "worker-1"] });
    expect(r.deployments.map((d: { id: string; status: string }) => [d.id, d.status])).toEqual([[live, "SUCCESS"], [bad, "FAILED"], [old, "SUCCESS"]]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("answers an old client as before, and one container or one deployment on demand", async () => {
    const plain = await search({ q: "error" });
    expect(plain.output.trimEnd().split("\n").map((l: string) => l.split(" stdout ")[1])).toEqual(["error in the first", `error with ${SECRET}`, "error in the worker", "error in the third"]);
    expect(plain.sections.every((s: { build: unknown[] }) => s.build.length === 0)).toBe(true);
    expect((await search({ q: "error", container: "worker-1" })).output).toContain("in the worker");
    const one = (await request(http()).get(`/apps/${appId}/logs/history`).query({ deployment: live, source: "run,build", q: "error" }).set(as(jwt)).expect(200)).body;
    expect(shape(one)).toEqual([[live, [], 1]]);
    expect(await search({ limit: "2" })).toMatchObject({ more: true });
  });

  it("gives the lines around a match", async () => {
    const hit = (await search({ q: "tick 20" })).output.trimEnd();
    const c = (await request(http()).get(`/apps/${appId}/logs/history/context`).query({ at: hit.split(" ")[0] }).set(as(jwt)).expect(200)).body;
    expect(c.lines).toHaveLength(21);
    expect(c.lines[c.match]).toBe(hit);
    expect(c.lines[0]).toContain("tick 10");
    const b = (await request(http()).get(`/apps/${appId}/logs/history/context`).query({ deployment: bad, line: "2", mask: "1" }).set(as(jwt)).expect(200)).body;
    expect(b).toEqual({ lines: ["cloning", "error: token •••• refused"], match: 1 });
    await request(http()).get(`/apps/${appId}/logs/history/context`).query({ at: "x'; id; '" }).set(as(jwt)).expect(400);
  });

  it("a token that may read logs but not secrets never sees a value and cannot probe one; a viewer reads nothing", async () => {
    const pat = (await request(http()).post("/api-tokens").set(as(jwt)).send({ name: "logs", scopes: ["read:logs"] }).expect(201)).body.token as string;
    const all = await search({ source: "run,build" }, pat);
    expect(JSON.stringify(all)).not.toContain(SECRET);
    expect(all.output).toContain("error with ••••");
    for (const q of [SECRET, SECRET.slice(0, 9)]) {
      const guess = await search({ q, source: "run,build" }, pat);
      const wrong = await search({ q: `${q.slice(0, 5)}-not-there`, source: "run,build" }, pat);
      expect(guess).toEqual(wrong);
      expect(guess.sections).toEqual([]);
    }
    for (const path of ["logs/history", "logs/history/context?at=2026-12-01T00:00:00Z"]) await request(http()).get(`/apps/${appId}/${path}`).set(as(viewer)).expect(403);
  });

  it("with the server offline: the build lines and that the rest is missing", async () => {
    agent.close();
    await new Promise((r) => setTimeout(r, 300));
    const r = await search({ q: "error", source: "run,build", mask: "1" });
    expect(r).toMatchObject({ offline: true, output: "" });
    expect(shape(r)).toEqual([[old, ["error? none"], 0], [bad, ["error: token •••• refused"], 0]]);
    const alone = await request(http()).get(`/apps/${appId}/logs/history`).set(as(jwt));
    expect(alone.status).toBe(503);
  });
});
