import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { loadForeignRepos, rememberUsedImage } from "../src/deploy/private-images";
import { CLOUDFLARE_RANGES_TAG } from "@tugra/shared";
import { OriginLockRefreshService } from "../src/applications/origin-lock-refresh.service";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Poll the shared mock-agent command buffer until `needle` appears. A deploy is fire-and-forget (the HTTP
// call returns before the async claim→execute→sendCommand chain runs), so a fixed sleep raced it on a slow
// CI runner. Use this for a positive "the command was sent" assertion instead of a fixed sleep.
const waitForCommand = async (commands: string[], needle: string, timeoutMs = 8000): Promise<void> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (commands.join("\n").includes(needle)) return;
    await sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for a command containing ${JSON.stringify(needle)}`);
};

describe("Applications / deploy (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port: number;
  const email = `app-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";
  let agent: WebSocket;
  let serverId = "";
  const commands: string[] = [];
  const logStarts: { streamId: string; target: string; tail: number; follow: boolean; since?: string; sig?: string }[] = [];
  let nextExit = 0; // mock-agent exit code for the next command (reset per use)

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    const reg = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email, password, name: "App" })
      .expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;
  });

  afterAll(async () => {
    agent?.close();
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("creates an app, deploys it via the agent, and records a successful deployment", async () => {
    const created = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "deploy-node", teamId })
      .expect(201);
    serverId = created.body.server.id;
    const enrollToken = created.body.enrollToken;
    const { publicKey } = generateKeyPairSync("ed25519");
    const spkiB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");

    agent = new WebSocket(`ws://127.0.0.1:${port}/agent`);
    await new Promise<void>((resolve, reject) => {
      agent.on("error", reject);
      agent.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "challenge") {
          agent.send(JSON.stringify({ type: "enroll", protocol: 2, token: enrollToken, publicKey: spkiB64, agentVersion: "e2e", hostname: "h", fingerprint: "f", features: ["cmd_sensitive_v1"] }));
        } else if (msg.type === "enrolled") {
          resolve();
        } else if (msg.type === "command") {
          // capture + simulate a docker deploy, streaming a live log chunk before the final result
          // (exercises command_log → SSE). `nextExit` models the DEPLOY health gate, so only the
          // health-gated deploy command (it carries the TUGRA_ROLLOUT marker) honours it; infra
          // commands (proxy setup — which now fails loud — cleanup, image prep) always succeed, so a
          // failed-gate test exercises the rollback path instead of tripping on proxy setup.
          commands.push(msg.command);
          agent.send(JSON.stringify({ type: "command_log", reqId: msg.reqId, chunk: "live-build-line\n" }));
          const exitCode = nextExit !== 0 && !msg.command.includes("TUGRA_ROLLOUT") ? 0 : nextExit;
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode, output: "Up 2 seconds" }));
        } else if (msg.type === "log_start") {
          // Simulate `docker logs`: stream one line then exit (exercises the full
          // log_start → log_chunk → log_exit → SSE round-trip).
          logStarts.push(msg);
          agent.send(JSON.stringify({ type: "log_chunk", streamId: msg.streamId, chunk: "live-log-line-1" }));
          agent.send(JSON.stringify({ type: "log_exit", streamId: msg.streamId, exitCode: 0 }));
        }
      });
    });

    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "web", serverId, image: "nginx:alpine", hostPort: 8080 })
      .expect(201);
    const appId = appRes.body.id;
    expect(appRes.body.status).toBe("NEW");

    // RESFLOW: an app created without an environment lands in the team's default
    // environment, never orphaned with a null environmentId.
    const persisted = await prisma.application.findUnique({
      where: { id: appId },
      select: { environmentId: true },
    });
    const defEnv = await prisma.environment.findFirst({
      where: { isDefault: true, project: { teamId, isDefault: true } },
      select: { id: true },
    });
    expect(persisted?.environmentId).toBeTruthy();
    expect(persisted?.environmentId).toBe(defEnv?.id);

    // SOAK DEFAULT: a new app created through the service starts with the 30 s post-cutover soak, and the migration
    // only moved the column default (existing rows were not backfilled).
    const soakRow = await prisma.application.findUnique({ where: { id: appId }, select: { postCutoverSoakSec: true } });
    expect(soakRow?.postCutoverSoakSec).toBe(30);
    const colDefault = await prisma.$queryRaw<{ column_default: string }[]>`SELECT column_default FROM information_schema.columns WHERE table_name = 'Application' AND column_name = 'postCutoverSoakSec'`;
    expect(colDefault[0]?.column_default).toBe("30");
    // a row written with an explicit 0 (an existing opt-out) stays 0
    await prisma.application.update({ where: { id: appId }, data: { postCutoverSoakSec: 0 } });
    expect((await prisma.application.findUnique({ where: { id: appId }, select: { postCutoverSoakSec: true } }))?.postCutoverSoakSec).toBe(0);

    await request(app.getHttpServer())
      .post(`/apps/${appId}/deploy`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    await sleep(200);

    const deployments = await request(app.getHttpServer())
      .get(`/apps/${appId}/deployments`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(deployments.body[0].status).toBe("SUCCESS");
    expect(deployments.body[0].logs).toContain("Up");
    expect(deployments.body[0].hasLogs).toBe(true);

    // The detail endpoint: the same row with derived facts; ?slim=1 keeps the list light; the SSE stream
    // route is NOT shadowed by the new :depId route (declared after it).
    const one = await request(app.getHttpServer())
      .get(`/apps/${appId}/deployments/${deployments.body[0].id}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(one.body).toMatchObject({ id: deployments.body[0].id, status: "SUCCESS", isCurrent: true, cancellable: false, note: null, actor: { kind: "user" } });
    expect(one.body.logs).toContain("Up");
    expect(one.body.finishedAt).toBeTruthy();
    const slim = await request(app.getHttpServer())
      .get(`/apps/${appId}/deployments?slim=1`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(slim.body[0].logs).toBeNull();
    expect(slim.body[0].hasLogs).toBe(true);
    await request(app.getHttpServer())
      .get(`/apps/${appId}/deployments/does-not-exist`)
      .set("Authorization", `Bearer ${token}`)
      .expect(404);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.status).toBe("RUNNING");

    // AI analysis is opt-in: with no ANTHROPIC_API_KEY in the test env it 503s
    // (proves the wiring without any external call).
    await request(app.getHttpServer())
      .post(`/apps/${appId}/deployments/${deployments.body[0].id}/analyze`)
      .set("Authorization", `Bearer ${token}`)
      .expect(503);

    // Runtime container logs run docker logs on the agent.
    commands.length = 0;
    const logs = await request(app.getHttpServer())
      .get(`/apps/${appId}/logs?tail=50`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(typeof logs.body.output).toBe("string");
    expect(commands.join("\n")).toContain(`docker logs --tail 50 tugra_${appId}`);

    // Restart is a lifecycle action (no rebuild): docker restart + RUNNING.
    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/restart`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(60);
    expect(commands.join("\n")).toContain(`docker restart tugra_${appId}`);
    const after = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(after.body.status).toBe("RUNNING");

    // Rename (display-only; no redeploy).
    await request(app.getHttpServer()).put(`/apps/${appId}/name`).set("Authorization", `Bearer ${token}`).send({ name: "renamed-web" }).expect(200);
    const renamed = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(renamed.body.name).toBe("renamed-web");
  });

  it("deploys an app with a domain → proxy setup + Traefik labels", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "site", serverId, image: "nginx:alpine", domain: "site.example.com" })
      .expect(201);
    expect(appRes.body.domain).toBe("site.example.com");
    expect(appRes.body.url).toBe("https://site.example.com");

    commands.length = 0;
    await request(app.getHttpServer())
      .post(`/apps/${appRes.body.id}/deploy`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    await sleep(300);

    // proxy setup + run-with-labels were sent to the agent
    expect(commands.some((c) => c.includes("traefik:v3."))).toBe(true);
    expect(commands.some((c) => c.includes("Host(`site.example.com`)"))).toBe(true);
    expect(commands.some((c) => c.includes("--network tugra-proxy"))).toBe(true);
  });

  it("auto-creates an uptime monitor for a domained app, editable + removed on delete", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "monsite", serverId, image: "nginx:alpine", domain: "mon.example.com" })
      .expect(201);
    const appId = appRes.body.id;
    await sleep(150);

    const list = await request(app.getHttpServer()).get("/monitors").set("Authorization", `Bearer ${token}`).expect(200);
    const auto = list.body.find((m: { appId?: string }) => m.appId === appId);
    expect(auto).toBeTruthy();
    expect(auto.auto).toBe(true);
    expect(auto.type).toBe("HTTP");
    expect(auto.target).toBe("https://mon.example.com");

    // editable
    await request(app.getHttpServer())
      .put(`/monitors/${auto.id}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ intervalSec: 60 })
      .expect(200);
    const got = await request(app.getHttpServer()).get(`/monitors/${auto.id}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(got.body.intervalSec).toBe(60);

    // removed when the app is deleted
    await request(app.getHttpServer()).delete(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(150);
    const after = await request(app.getHttpServer()).get("/monitors").set("Authorization", `Bearer ${token}`).expect(200);
    expect(after.body.some((m: { id: string }) => m.id === auto.id)).toBe(false);
  });

  it("deploys a GIT app → clone + nixpacks build", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "gitapp", serverId, source: "GIT", gitUrl: "https://github.com/u/r.git", gitBranch: "main" })
      .expect(201);
    expect(appRes.body.source).toBe("GIT");

    commands.length = 0;
    await request(app.getHttpServer())
      .post(`/apps/${appRes.body.id}/deploy`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    // Deploy is fire-and-forget (the POST returns before the async claim→execute→sendCommand runs), so poll
    // for the build step instead of a fixed sleep that races a slow CI runner.
    await waitForCommand(commands, "nixpacks build");

    const all = commands.join("\n");
    expect(all).toContain("git clone");
    expect(all).toContain("nixpacks build");
    expect(all).not.toContain("docker pull");
  });

  it("deploys a GIT app with STATIC build → clone + docker build (nginx)", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "spaapp", serverId, source: "GIT", gitUrl: "https://github.com/u/spa.git", buildType: "STATIC", buildCommand: "npm run build", outputDir: "dist" })
      .expect(201);
    expect(appRes.body.buildType).toBe("STATIC");
    expect(appRes.body.buildCommand).toBe("npm run build");

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appRes.body.id}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    // Fire-and-forget deploy → poll for the build step rather than a fixed sleep (which raced on CI).
    await waitForCommand(commands, "docker build $TUGRA_CGP");
    const all = commands.join("\n");
    expect(all).toContain("git clone");
    expect(all).toContain("Dockerfile.tugra");
    // the build caches are the app's own
    expect(all).toMatch(/docker build \$TUGRA_CGP--build-arg 'BUILDKIT_CACHE_MOUNT_NS=[0-9a-f]{32}' -t /);
    expect(all).not.toContain("nixpacks");
  });

  it("manages env vars (encrypted) and injects them via --env-file on deploy", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "envapp", serverId, image: "nginx:alpine", hostPort: 8090 })
      .expect(201);
    const appId = appRes.body.id;
    expect(appRes.body.envCount).toBe(0);

    await request(app.getHttpServer())
      .put(`/apps/${appId}/env`)
      .set("Authorization", `Bearer ${token}`)
      .send({ env: { FOO: "bar", SECRET: "s3cr3t" } })
      .expect(200);

    const got = await request(app.getHttpServer())
      .get(`/apps/${appId}/env`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(got.body).toEqual({ FOO: "bar", SECRET: "s3cr3t" });

    commands.length = 0;
    await request(app.getHttpServer())
      .post(`/apps/${appId}/deploy`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    // Poll for the deploy command instead of a fixed sleep: the deploy is fire-and-forget (claim → execute
    // → resolve env → sendCommand) and on a slow runner the command can arrive after a short sleep, which
    // flaked this assertion. waitForCommand resolves as soon as the env-file command is sent.
    await waitForCommand(commands, "--env-file /etc/tugra/env/");

    const sent = commands.join("\n");
    expect(sent).toContain("--env-file /etc/tugra/env/");
    expect(sent).not.toContain("-e 'FOO"); // secrets not on the command line
    const m = sent.match(/printf %s '([A-Za-z0-9+/=]+)'/);
    expect(m).toBeTruthy();
    expect(Buffer.from(m![1], "base64").toString()).toContain("SECRET=s3cr3t");
  });

  it("per-variable env flags: PUT {env,flags} then GET env-flags round-trips; a newline needs the multiline flag", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "envflagsapp", serverId, image: "nginx:alpine", hostPort: 8091 })
      .expect(201);
    const appId = appRes.body.id;
    const pem = "-----BEGIN KEY-----\nabc\n-----END KEY-----\n";

    // a line break without the flag is rejected with the legacy message
    const bad = await request(app.getHttpServer())
      .put(`/apps/${appId}/env`)
      .set("Authorization", `Bearer ${token}`)
      .send({ env: { PEM_KEY: pem } })
      .expect(400);
    expect(JSON.stringify(bad.body)).toContain("environment value must not contain a newline");

    await request(app.getHttpServer())
      .put(`/apps/${appId}/env`)
      .set("Authorization", `Bearer ${token}`)
      .send({ env: { PEM_KEY: pem, A: "1" }, flags: { PEM_KEY: { multiline: true } } })
      .expect(200);

    // GET /env still returns the newline value; GET /env-flags returns the typed flag view
    const env = await request(app.getHttpServer()).get(`/apps/${appId}/env`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(env.body.PEM_KEY).toBe(pem);
    const flags = await request(app.getHttpServer()).get(`/apps/${appId}/env-flags`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(flags.body.flags).toEqual({ PEM_KEY: { buildTime: false, runtime: true, literal: false, multiline: true } });
    expect(flags.body.applicable).toEqual({ buildTime: false, literal: false });

    // an old client that sends only {env} keeps the flags (pruned to surviving keys)
    await request(app.getHttpServer())
      .put(`/apps/${appId}/env`)
      .set("Authorization", `Bearer ${token}`)
      .send({ env: { PEM_KEY: pem, A: "2" } })
      .expect(200);
    const kept = await request(app.getHttpServer()).get(`/apps/${appId}/env-flags`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(Object.keys(kept.body.flags)).toEqual(["PEM_KEY"]);
  });

  it("rolls back to a previous deployment's image without rebuilding", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "rbapp", serverId, image: "nginx:alpine", hostPort: 8095 })
      .expect(201);
    const appId = appRes.body.id;

    const deployOnce = async () => {
      await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
      await sleep(120);
    };
    await deployOnce(); // dep1
    await deployOnce(); // dep2 (current)

    const list = await request(app.getHttpServer())
      .get(`/apps/${appId}/deployments`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    // newest first; the oldest is the rollback target
    const target = list.body[list.body.length - 1];
    expect(target.imageTag).toBeTruthy();

    commands.length = 0;
    const rb = await request(app.getHttpServer())
      .post(`/apps/${appId}/rollback/${target.id}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(rb.body.status).toBe("SUCCESS");
    await sleep(120);

    const sent = commands.join("\n");
    expect(sent).toContain(`tugra_${appId}:${target.id}`);
    expect(sent).not.toContain("docker pull");
  });

  it("rejects rollback to an unknown deployment", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "rbapp2", serverId, image: "nginx:alpine" })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/apps/${appRes.body.id}/rollback/nonexistent`)
      .set("Authorization", `Bearer ${token}`)
      .expect(404);
  });

  it("deploys a Docker Compose app as a project and stops it via compose", async () => {
    const compose = "services:\n  web:\n    image: nginx:alpine\n    ports:\n      - 8099:80";
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "stack", serverId, source: "COMPOSE", composeFile: compose })
      .expect(201);
    const appId = appRes.body.id;
    expect(appRes.body.source).toBe("COMPOSE");
    expect(appRes.body.composeFile).toContain("services:");

    commands.length = 0;
    const dep = await request(app.getHttpServer())
      .post(`/apps/${appId}/deploy`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(dep.body.status).toBe("SUCCESS");
    expect(dep.body.imageTag).toBeNull(); // compose → no single rollback image
    await sleep(150);

    const sent = commands.join("\n");
    expect(sent).toContain(`docker compose -p tugra_${appId}`);
    expect(sent).toContain("up -d --pull never --remove-orphans");
    expect(sent).not.toContain("docker run -d");

    commands.length = 0;
    await request(app.getHttpServer())
      .post(`/apps/${appId}/stop`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    await sleep(80);
    expect(commands.join("\n")).toContain(`docker compose -p tugra_${appId}`);
  });

  it("a tenant compose is resolved and validated in full at deploy: a bind outside the app's data folder fails the deploy, naming it, until the owner grants the override", async () => {
    const compose = 'services:\n  web:\n    image: nginx:alpine\n    volumes:\n      - "/data/media:/media"';
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "bindstack", serverId, source: "COMPOSE", composeFile: compose })
      .expect((r) => { if (r.status !== 201) throw new Error(`create: ${r.status} ${JSON.stringify(r.body)}`); });
    const appId = appRes.body.id;
    commands.length = 0;
    const failed = await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(failed.body.status).toBe("FAILED");
    expect(commands.join("\n")).not.toContain("up -d"); // never reached the agent
    const logs = await request(app.getHttpServer()).get(`/apps/${appId}/deployments`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(JSON.stringify(logs.body)).toContain("host bind /data/media");
    // a token cannot grant the override (it is session + instance-owner only)...
    await request(app.getHttpServer()).put(`/apps/${appId}/allow-privileged-docker-options`).set("Authorization", `Bearer ${token}`).send({ allow: true }).expect(403);
    // ...the instance owner's grant (the same per-app flag the owner endpoint sets) lets the next deploy run
    await prisma.application.update({ where: { id: appId }, data: { allowPrivilegedDockerOptions: true } });
    commands.length = 0;
    const ok = await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(ok.body.status).toBe("SUCCESS");
    await sleep(150);
    expect(commands.join("\n")).toContain("up -d --pull never --remove-orphans");
  });

  it("applies resource limits + health-check at deploy", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "limapp", serverId, image: "nginx:alpine", hostPort: 8131 })
      .expect(201);
    const appId = appRes.body.id;

    await request(app.getHttpServer())
      .put(`/apps/${appId}/limits`)
      .set("Authorization", `Bearer ${token}`)
      .send({ memoryMb: 256, cpus: 0.5 })
      .expect(200);

    // health-check config lives on its own endpoint (type CMD → container --health-cmd)
    await request(app.getHttpServer())
      .put(`/apps/${appId}/health-check`)
      .set("Authorization", `Bearer ${token}`)
      .send({ type: "CMD", command: "curl -fsS http://localhost:80/ || exit 1" })
      .expect(200);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.memoryMb).toBe(256);
    expect(detail.body.cpus).toBe(0.5);
    expect(detail.body.healthCheckType).toBe("CMD");
    expect(detail.body.healthCmd).toBe("curl -fsS http://localhost:80/ || exit 1");

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(150);
    const sent = commands.join("\n");
    expect(sent).toContain("--memory 256m");
    expect(sent).toContain("--cpus 0.5");
    expect(sent).toContain("--health-cmd");
  });

  it("extra limits: PUT/GET round-trip sets and clears each field, reaches the docker run line, and is refused for compose / swap without memory", async () => {
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "xlimapp", serverId, image: "nginx:alpine", hostPort: 8147 })
      .expect(201);
    const lid = created.body.id;
    const put = (body: Record<string, unknown>) => request(app.getHttpServer()).put(`/apps/${lid}/limits`).set("Authorization", `Bearer ${token}`).send(body);
    const get = async () => (await request(app.getHttpServer()).get(`/apps/${lid}`).set("Authorization", `Bearer ${token}`).expect(200)).body;

    await put({ memorySwapMb: 512 }).expect(400); // swap without a memory limit
    await put({ memoryMb: 256, memorySwapMb: 128 }).expect(400); // swap below memory
    await put({ pidsLimit: 0 }).expect(400);
    await put({ memoryMb: 256, memorySwapMb: 512, pidsLimit: 100, shmSizeMb: 64, cpuShares: 512, cpusetCpus: "0-1" }).expect(200);
    expect(await get()).toMatchObject({ memoryMb: 256, memorySwapMb: 512, pidsLimit: 100, shmSizeMb: 64, cpuShares: 512, cpusetCpus: "0-1" });
    await put({ memoryMb: null }).expect(400); // would leave a stored swap without memory

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${lid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await waitForCommand(commands, "--memory-swap 512m");
    const sent = commands.join("\n");
    expect(sent).toContain("--cpu-shares 512 --cpuset-cpus '0-1' --pids-limit 100 --shm-size 64m");

    await put({ memorySwapMb: null, pidsLimit: null, shmSizeMb: null, cpuShares: null, cpusetCpus: "" }).expect(200);
    expect(await get()).toMatchObject({ memoryMb: 256, memorySwapMb: null, pidsLimit: null, shmSizeMb: null, cpuShares: null, cpusetCpus: null });

    await prisma.application.update({ where: { id: lid }, data: { source: "COMPOSE" } });
    await put({ pidsLimit: 10 }).expect(400); // a compose file owns these
    await put({ pidsLimit: null }).expect(200); // clearing is always allowed
  });

  it("custom container labels: PUT then GET round-trips, reaches the docker run line before Tugra's labels, refuses reserved keys, and reset clears them", async () => {
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "labelsapp", serverId, image: "nginx:alpine", hostPort: 8149 })
      .expect(201);
    const lid = created.body.id;
    const put = (labels: Record<string, string>) => request(app.getHttpServer()).put(`/apps/${lid}/custom-labels`).set("Authorization", `Bearer ${token}`).send({ labels });
    const getLabels = async () => (await request(app.getHttpServer()).get(`/apps/${lid}/labels`).set("Authorization", `Bearer ${token}`).expect(200)).body;
    const getApp = async () => (await request(app.getHttpServer()).get(`/apps/${lid}`).set("Authorization", `Bearer ${token}`).expect(200)).body;

    await put({ "traefik.enable": "true" }).expect(400);
    await put({ "Tugra.role": "gpu-probe" }).expect(400);
    await put({ Foo: "1", foo: "2" }).expect(400);
    await put({ team: "core", env: "prod" }).expect(200);
    expect((await getApp()).customLabels).toEqual({ env: "prod", team: "core" });
    const view = await getLabels();
    expect(view).toMatchObject({ engine: "docker", editable: true, applyMode: "next_deploy" });
    expect(view.custom).toEqual([{ key: "env", value: "prod" }, { key: "team", value: "core" }]);
    expect(view.reservedPrefixes).toContain("traefik.");

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${lid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await waitForCommand(commands, "--label 'team=core'");
    expect(commands.join("\n")).toContain("--label 'env=prod' --label 'team=core'");

    await put({}).expect(200); // Reset to defaults
    expect((await getApp()).customLabels).toBeNull();
    expect((await getLabels()).custom).toEqual([]);

    await prisma.application.update({ where: { id: lid }, data: { source: "COMPOSE" } });
    await put({ a: "1" }).expect(400); // compose declares labels in its own YAML
  });

  it("edits the container port after create and re-emits it on the next deploy; rejects COMPOSE", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "portedit", serverId, image: "nginx:alpine", hostPort: 8137 }) // containerPort defaults to 80
      .expect(201);
    const appId = appRes.body.id;
    expect(appRes.body.containerPort).toBe(80);

    await request(app.getHttpServer())
      .put(`/apps/${appId}/container-port`)
      .set("Authorization", `Bearer ${token}`)
      .send({ containerPort: 3000 })
      .expect(200);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.containerPort).toBe(3000);

    // out-of-range is rejected by the DTO
    await request(app.getHttpServer())
      .put(`/apps/${appId}/container-port`)
      .set("Authorization", `Bearer ${token}`)
      .send({ containerPort: 70000 })
      .expect(400);

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await waitForCommand(commands, "-p 8137:3000"); // the published mapping now targets the edited port

    // a COMPOSE app's port comes from its YAML → the setter refuses it
    const stackRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "portstack", serverId, source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx:alpine\n    ports:\n      - 8098:80" })
      .expect(201);
    await request(app.getHttpServer())
      .put(`/apps/${stackRes.body.id}/container-port`)
      .set("Authorization", `Bearer ${token}`)
      .send({ containerPort: 3000 })
      .expect(400);
  });

  it("rejects a CMD health check with no command (400)", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "hcapp", serverId, image: "nginx:alpine", hostPort: 8136 })
      .expect(201);
    await request(app.getHttpServer())
      .put(`/apps/${appRes.body.id}/health-check`)
      .set("Authorization", `Bearer ${token}`)
      .send({ type: "CMD", command: null })
      .expect(400);
  });

  it("creates a registry (password never returned) and pushes the built image on deploy", async () => {
    const regRes = await request(app.getHttpServer())
      .post("/registries")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "myreg", teamId, type: "generic", url: "reg.example.com", username: "bot", password: "s3cr3t", imagePrefix: "org" })
      .expect(201);
    expect(regRes.body).not.toHaveProperty("passwordEnc");
    expect(regRes.body).not.toHaveProperty("password");
    expect(regRes.body).toMatchObject({ username: "bot", url: "reg.example.com", canWrite: true });
    const registryId = regRes.body.id;

    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "pushapp", serverId, image: "nginx:alpine", hostPort: 8137 })
      .expect(201);
    const rid = created.body.id;

    await request(app.getHttpServer())
      .put(`/apps/${rid}/build-config`)
      .set("Authorization", `Bearer ${token}`)
      .send({ registryId, pushToRegistry: true })
      .expect(200);
    const detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.registryId).toBe(registryId);
    expect(detail.body.pushToRegistry).toBe(true);

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${rid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const sent = commands.join("\n");
    expect(sent).toContain(`docker push 'reg.example.com/org/tugra_${rid}:`);
    // stdin login (token never inlined into the script)
    expect(sent).toContain("docker --config \"$sd\" login 'reg.example.com' -u 'bot' --password-stdin");
    expect(sent).not.toContain("s3cr3t");
  });

  it("rolls back by pulling the registry image after the local tag is pruned", async () => {
    const regRes = await request(app.getHttpServer())
      .post("/registries")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "rbreg", teamId, type: "generic", url: "reg.example.com", username: "bot", password: "pw", imagePrefix: "org" })
      .expect(201);
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "rbpush", serverId, image: "nginx:alpine", hostPort: 8140 })
      .expect(201);
    const rid = created.body.id;
    await request(app.getHttpServer())
      .put(`/apps/${rid}/build-config`)
      .set("Authorization", `Bearer ${token}`)
      .send({ registryId: regRes.body.id, pushToRegistry: true })
      .expect(200);

    // deploy → records the portable registry image on the deployment
    nextExit = 0;
    await request(app.getHttpServer()).post(`/apps/${rid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const dep = await prisma.deployment.findFirst({ where: { appId: rid, status: "SUCCESS" }, orderBy: { createdAt: "desc" } });
    expect(dep!.registryImage).toBe(`reg.example.com/org/tugra_${rid}:${dep!.id}`);

    // simulate a local prune: the versioned image tag is gone from the host
    await prisma.deployment.update({ where: { id: dep!.id }, data: { imageTag: null } });

    // rollback must now PULL the registry image (not rely on the pruned local tag)
    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${rid}/rollback/${dep!.id}`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const sent = commands.join("\n");
    expect(sent).toContain(`docker pull 'reg.example.com/org/tugra_${rid}:${dep!.id}'`);
    expect(sent).toContain(`docker tag 'reg.example.com/org/tugra_${rid}:${dep!.id}' tugra_${rid}:${dep!.id}`);
  });

  it("rejects build-config with an unknown/other-team registry (400)", async () => {
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "nocfg", serverId, image: "nginx:alpine", hostPort: 8138 })
      .expect(201);
    await request(app.getHttpServer())
      .put(`/apps/${created.body.id}/build-config`)
      .set("Authorization", `Bearer ${token}`)
      .send({ registryId: "does-not-exist", pushToRegistry: true })
      .expect(400);
  });

  it("exposes + updates deploy strategy and reflects real zero-downtime eligibility", async () => {
    // a domain-routed app with no host port → rolling-eligible → really zero-downtime
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "zdapp", serverId, image: "nginx:alpine", domain: "zd.example.com" })
      .expect(201);
    const rid = created.body.id;
    let detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.deployStrategy).toBe("ROLLING");
    expect(detail.body.rollbackOnFailure).toBe(true);
    expect(detail.body.zeroDowntime).toBe(true);

    // switch to RECREATE + disable rollback → no longer zero-downtime
    await request(app.getHttpServer())
      .put(`/apps/${rid}/deploy-settings`)
      .set("Authorization", `Bearer ${token}`)
      .send({ deployStrategy: "RECREATE", rollbackOnFailure: false })
      .expect(200);
    detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.deployStrategy).toBe("RECREATE");
    expect(detail.body.rollbackOnFailure).toBe(false);
    expect(detail.body.zeroDowntime).toBe(false);
  });

  it("PUT /apps/:id/build stores the git/build toggles, exposes them on the app view, keeps them when omitted, and refuses invalid combinations", async () => {
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "gbsettings", serverId, source: "GIT", gitUrl: "https://github.com/u/gb.git", buildType: "DOCKERFILE" })
      .expect(201);
    const rid = created.body.id;
    // defaults
    expect(created.body).toMatchObject({ gitSubmodules: false, gitLfs: false, gitShallowClone: true, disableBuildCache: false, injectEnvAsBuildArgs: false, sourceCommitMode: "RUNTIME" });

    const all = { gitSubmodules: true, gitLfs: true, gitShallowClone: false, disableBuildCache: true, injectEnvAsBuildArgs: true, sourceCommitMode: "BUILD" };
    await request(app.getHttpServer()).put(`/apps/${rid}/build`).set("Authorization", `Bearer ${token}`).send({ buildType: "DOCKERFILE", ...all }).expect(200);
    let detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body).toMatchObject(all);

    // omitted = keep (old client / importer)
    await request(app.getHttpServer()).put(`/apps/${rid}/build`).set("Authorization", `Bearer ${token}`).send({ buildType: "DOCKERFILE" }).expect(200);
    detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body).toMatchObject(all);

    // injectEnvAsBuildArgs=true is Dockerfile-only; disableBuildCache=true is refused for Railpack
    await request(app.getHttpServer()).put(`/apps/${rid}/build`).set("Authorization", `Bearer ${token}`).send({ buildType: "NIXPACKS", injectEnvAsBuildArgs: true }).expect(400);
    await request(app.getHttpServer()).put(`/apps/${rid}/build`).set("Authorization", `Bearer ${token}`).send({ buildType: "RAILPACK", disableBuildCache: true }).expect(400);
    // persisted disableBuildCache blocks a switch to Railpack
    await request(app.getHttpServer()).put(`/apps/${rid}/build`).set("Authorization", `Bearer ${token}`).send({ buildType: "RAILPACK" }).expect(400);

    // leaving Dockerfile clears injectEnvAsBuildArgs
    await request(app.getHttpServer()).put(`/apps/${rid}/build`).set("Authorization", `Bearer ${token}`).send({ buildType: "NIXPACKS" }).expect(200);
    detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.injectEnvAsBuildArgs).toBe(false);
    expect(detail.body.gitLfs).toBe(true);

    // a user outside the team cannot change them
    const email2 = `app-gb-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
    const reg2 = await request(app.getHttpServer()).post("/auth/register").send({ email: email2, password, name: "Outsider" }).expect(201);
    const denied = await request(app.getHttpServer()).put(`/apps/${rid}/build`).set("Authorization", `Bearer ${reg2.body.tokens.accessToken}`).send({ buildType: "NIXPACKS", gitLfs: false });
    expect([403, 404]).toContain(denied.status);
    detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.gitLfs).toBe(true);
    const m2 = await prisma.membership.findFirst({ where: { userId: reg2.body.user.id } });
    await prisma.membership.deleteMany({ where: { userId: reg2.body.user.id } }).catch(() => undefined);
    if (m2) await prisma.team.deleteMany({ where: { id: m2.teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: email2 } }).catch(() => undefined);
  });

  it("container ops + networking: sets networks/alias/stop-grace/drain/retries and reflects them (with internalHost) on GET", async () => {
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "netapp", serverId, image: "nginx:alpine" })
      .expect(201);
    const rid = created.body.id;
    const put = (path: string, body: Record<string, unknown>) =>
      request(app.getHttpServer()).put(`/apps/${rid}/${path}`).set("Authorization", `Bearer ${token}`).send(body);

    await put("networks", { networks: ["backend", "tugra-apps"], containerAlias: `e2e-${rid.slice(-6).toLowerCase()}` }).expect(200);
    await put("deploy-settings", { stopGracePeriodSec: 45, drainSec: 5 }).expect(200);
    await put("restart-policy", { restartPolicy: "on-failure", maxRetries: 4 }).expect(200);

    const detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body).toMatchObject({ stopGracePeriodSec: 45, drainSec: 5, restartMaxRetries: 4, networks: ["backend", "tugra-apps"] });
    expect(detail.body.containerAlias).toMatch(/^e2e-/);
    expect(detail.body.internalHost).toEqual({
      host: `tugra_${rid}`,
      port: expect.any(Number),
      networks: ["tugra-apps", "backend"],
      aliases: [detail.body.containerAlias],
    });

    // leaving on-failure drops the retry cap; null clears the stop grace
    await put("restart-policy", { restartPolicy: "always" }).expect(200);
    await put("deploy-settings", { stopGracePeriodSec: null }).expect(200);
    const after = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(after.body.restartMaxRetries).toBeNull();
    expect(after.body.stopGracePeriodSec).toBeNull();
  });

  it("container ops + networking: 400 for a reserved network, a compose app, and a retry cap with another policy; 409 for a duplicate alias on the server", async () => {
    const mkApp = async (name: string) =>
      (await request(app.getHttpServer()).post("/apps").set("Authorization", `Bearer ${token}`).send({ name, serverId, image: "nginx:alpine" }).expect(201)).body.id as string;
    const a = await mkApp("alias-a");
    const b = await mkApp("alias-b");
    const put = (id: string, path: string, body: Record<string, unknown>) =>
      request(app.getHttpServer()).put(`/apps/${id}/${path}`).set("Authorization", `Bearer ${token}`).send(body);

    await put(a, "networks", { networks: ["tugra-net"] }).expect(400); // reserved (DTO)
    await put(a, "networks", { networks: ["bridge"] }).expect(400);
    await put(a, "restart-policy", { restartPolicy: "always", maxRetries: 3 }).expect(400);

    await prisma.application.update({ where: { id: b }, data: { source: "COMPOSE" } });
    await put(b, "networks", { networks: ["x"] }).expect(400); // compose declares its own networks
    await put(b, "deploy-settings", { stopGracePeriodSec: 30 }).expect(400);
    await prisma.application.update({ where: { id: b }, data: { source: "IMAGE" } });

    await put(a, "networks", { containerAlias: "shared-name" }).expect(200);
    await put(b, "networks", { containerAlias: "shared-name" }).expect(409); // (serverId, containerAlias) unique index
    await put(b, "network-aliases", { aliases: ["shared-name"] }).expect(400); // the old setter can't bypass it
  });

  it("delete cleanup: ?pruneNetworks=1&pruneBuildCache=1 sends the label-gated network rm and a builder prune; the default delete sends neither; bad combinations are 400", async () => {
    const mkApp = async (name: string, body: Record<string, unknown> = {}) =>
      (await request(app.getHttpServer()).post("/apps").set("Authorization", `Bearer ${token}`).send({ name, serverId, image: "nginx:alpine", ...body }).expect(201)).body.id as string;
    const del = (id: string, qs = "") => request(app.getHttpServer()).delete(`/apps/${id}${qs}`).set("Authorization", `Bearer ${token}`);

    const gitApp = async (name: string, nets: string[]) => {
      const id = await mkApp(name);
      await prisma.application.update({ where: { id }, data: { source: "GIT", networks: nets } });
      return id;
    };
    const a = await gitApp("prune-a", ["e2e-own"]);
    const b = await gitApp("prune-b", ["e2e-b"]);

    commands.length = 0;
    await del(b).expect(200); // default: nothing network/builder related
    expect(commands.join("\n")).not.toMatch(/network rm|builder prune/);

    commands.length = 0;
    await del(a, "?pruneNetworks=1&pruneBuildCache=1").expect(200).expect({ ok: true });
    const sent = commands.join("\n");
    expect(sent).toContain(`docker network inspect -f '{{index .Labels "tugra.managed"}}' 'e2e-own'`);
    expect(sent).toContain("docker network rm 'e2e-own'");
    // The build-cache prune is dispatched DETACHED after the delete returns, so it reaches the agent a moment later.
    for (let i = 0; i < 50 && !commands.some((c) => c.includes("docker builder prune -f")); i++) await new Promise((r) => setTimeout(r, 40));
    expect(commands.join("\n")).toContain("docker builder prune -f");
  });

  it("delete cleanup: a network another app still lists is kept, and refused combinations return 400 with nothing sent", async () => {
    const mk = async (name: string, data: Record<string, unknown>) => {
      const id = (await request(app.getHttpServer()).post("/apps").set("Authorization", `Bearer ${token}`).send({ name, serverId, image: "nginx:alpine" }).expect(201)).body.id as string;
      await prisma.application.update({ where: { id }, data });
      return id;
    };
    const del = (id: string, qs = "") => request(app.getHttpServer()).delete(`/apps/${id}${qs}`).set("Authorization", `Bearer ${token}`);
    const x = await mk("keep-x", { source: "GIT", networks: ["e2e-keep", "e2e-gone"] });
    const y = await mk("keep-y", { source: "GIT", networks: ["e2e-keep"] });
    commands.length = 0;
    await del(x, "?pruneNetworks=1").expect(200);
    expect(commands.join("\n")).toContain("docker network rm 'e2e-gone'");
    expect(commands.join("\n")).not.toContain("docker network rm 'e2e-keep'");

    const img = await mk("img", { source: "IMAGE" });
    const cmp = await mk("cmp", { source: "COMPOSE" });
    commands.length = 0;
    await del(img, "?pruneBuildCache=1").expect(400);
    await del(cmp, "?pruneNetworks=1").expect(400);
    expect(commands).toHaveLength(0);
    await del(y).expect(200);
    await del(img).expect(200);
    await del(cmp).expect(200);
  });

  it("configures a build server: without a registry the hub carries the image (push stays off); with one, push is forced on", async () => {
    const regRes = await request(app.getHttpServer())
      .post("/registries")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "bsreg", teamId, type: "generic", url: "reg.example.com", username: "bot", password: "pw", imagePrefix: "org" })
      .expect(201);
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "bsapp", serverId, image: "nginx:alpine", hostPort: 8141 })
      .expect(201);
    const rid = created.body.id;

    // a build server without a registry is accepted: the hub carries the built image to the deploy server itself (push stays off)
    await request(app.getHttpServer())
      .put(`/apps/${rid}/build-config`)
      .set("Authorization", `Bearer ${token}`)
      .send({ buildServerId: serverId })
      .expect(200);
    const carry = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(carry.body.buildServerId).toBe(serverId);
    expect(carry.body.pushToRegistry).toBe(false);

    // with a registry it's accepted, and push is forced on (the deploy server pulls the image)
    await request(app.getHttpServer())
      .put(`/apps/${rid}/build-config`)
      .set("Authorization", `Bearer ${token}`)
      .send({ registryId: regRes.body.id, buildServerId: serverId })
      .expect(200);
    const detail = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.buildServerId).toBe(serverId);
    expect(detail.body.pushToRegistry).toBe(true);
  });

  it("rejects a health-check path with shell metacharacters (400) — no injection into the probe URL", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "hcinj", serverId, image: "nginx:alpine", domain: "hcinj.example.com" })
      .expect(201);
    await request(app.getHttpServer())
      .put(`/apps/${appRes.body.id}/health-check`)
      .set("Authorization", `Bearer ${token}`)
      .send({ type: "HTTP", path: "/h&reboot" })
      .expect(400);
  });

  it("sets and normalizes tags on an app", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "tagapp", serverId, image: "nginx:alpine", tags: ["Web"] })
      .expect(201);
    const appId = appRes.body.id;
    expect(appRes.body.tags).toEqual(["web"]); // normalized at create

    await request(app.getHttpServer())
      .put(`/apps/${appId}/tags`)
      .set("Authorization", `Bearer ${token}`)
      .send({ tags: ["Prod", "api", "prod", " API "] })
      .expect(200);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.tags).toEqual(["api", "prod"]);
  });

  it("lists templates (metadata only) and creates an app from one", async () => {
    const list = await request(app.getHttpServer())
      .get("/apps/templates")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    const wp = list.body.find((tpl: { slug: string }) => tpl.slug === "wordpress");
    expect(wp).toBeTruthy();
    expect(wp).not.toHaveProperty("composeFile"); // gallery metadata only
    expect(wp).not.toHaveProperty("secrets");

    const created = await request(app.getHttpServer())
      .post("/apps/templates/wordpress")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "myblog", serverId })
      .expect(201);
    expect(created.body.source).toBe("COMPOSE");
    expect(created.body.composeFile).toContain("services:");

    // the generated DB secret landed in the (writer-visible) env
    const env = await request(app.getHttpServer())
      .get(`/apps/${created.body.id}/env`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(env.body.DB_PASSWORD).toBeTruthy();
  });

  it("rejects an unknown template slug (404)", async () => {
    await request(app.getHttpServer())
      .post("/apps/templates/does-not-exist")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "x", serverId })
      .expect(404);
  });

  it("serves a secret-safe template manifest (typed fields, no compose without write context)", async () => {
    const res = await request(app.getHttpServer())
      .get("/apps/templates/wordpress")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(res.body.slug).toBe("wordpress");
    expect(Array.isArray(res.body.fields)).toBe(true); // typed field definitions
    expect(res.body).not.toHaveProperty("secrets");
    expect(res.body.composeFile).toBeUndefined(); // no ?serverId → compose withheld
    // with a server the caller can write to, the compose is included
    const withCompose = await request(app.getHttpServer())
      .get(`/apps/templates/wordpress?serverId=${serverId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(withCompose.body.composeFile).toContain("services:");

    await request(app.getHttpServer())
      .get("/apps/templates/does-not-exist")
      .set("Authorization", `Bearer ${token}`)
      .expect(404);
  });

  it("rejects a template install whose compose override would escape the container", async () => {
    await request(app.getHttpServer())
      .post("/apps/templates/wordpress")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "evil", serverId, composeOverride: "services:\n  x:\n    image: nginx\n    privileged: true\n" })
      .expect(400);
  });

  it("refuses a reserved name on every path a tenant has to name a container (the ingress proxy answers to tugra-proxy)", async () => {
    const auth = { Authorization: `Bearer ${token}` };
    const bodies: Array<[string, string]> = [
      ["hostname", "services:\n  web:\n    image: nginx\n    hostname: tugra-proxy\n"],
      ["service name", "services:\n  tugra-proxy:\n    image: nginx\n"],
      ["network alias", "services:\n  web:\n    image: nginx\n    networks:\n      default:\n        aliases: [tugra-proxy]\n"],
      ["link", "services:\n  web:\n    image: nginx\n    links: ['db:tugra-proxy']\n"],
    ];
    for (const [what, composeFile] of bodies) {
      const res = await request(app.getHttpServer()).post("/apps").set(auth).send({ name: `rn-${what.replace(" ", "-")}`, serverId, source: "COMPOSE", composeFile }).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/reserved name/);
    }
    const ok = await request(app.getHttpServer())
      .post("/apps")
      .set(auth)
      .send({ name: "rn-fine", serverId, source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx\n    hostname: web-one\n" })
      .expect(201);
    const id = ok.body.id;
    // the same gate on the update paths: the stored compose and the app's docker options
    await request(app.getHttpServer()).put(`/apps/${id}/compose-file`).set(auth).send({ composeFile: bodies[0][1] }).expect(400);
    for (const dockerOptions of ["--hostname tugra-proxy", "-h tugra-proxy", "--network-alias tugra-proxy", "--link x:tugra-proxy", "--network name=n,alias=tugra-proxy"]) {
      const res = await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions }).expect(400);
      expect(JSON.stringify(res.body)).toMatch(/reserved name/);
    }
    await request(app.getHttpServer()).put(`/apps/${id}/network-aliases`).set(auth).send({ aliases: ["TUGRA-proxy"] }).expect(400);
    await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions: "--hostname web-one --network-alias api" }).expect(200);
  });

  it("stores private registry credentials without exposing the token", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "privimg", serverId, image: "reg.io/team/app:1" })
      .expect(201);
    const id = appRes.body.id;

    await request(app.getHttpServer())
      .put(`/apps/${id}/credentials`)
      .set("Authorization", `Bearer ${token}`)
      .send({ registry: { url: "reg.io", user: "robot", token: "supersecret" } })
      .expect(200);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${id}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.registryUrl).toBe("reg.io");
    expect(detail.body.registryUser).toBe("robot");
    expect(JSON.stringify(detail.body)).not.toContain("supersecret");

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${id}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(150);
    const sent = commands.join("\n");
    expect(sent).toContain("--password-stdin");
    expect(sent).not.toContain("supersecret");
  });

  it("a Git app builds with the login of a team registry, and no answer or script shows its password", async () => {
    const http = () => request(app.getHttpServer());
    const auth = { Authorization: `Bearer ${token}` };
    const registry = (await http().post("/registries").set(auth).send({ name: "basereg", teamId, type: "generic", url: "base.example.com", username: "puller", password: "basesecret-1" }).expect(201)).body;
    const id = (await http().post("/apps").set(auth).send({ name: "privbase", serverId, source: "GIT", gitUrl: "https://github.com/acme/public.git", gitBranch: "main" }).expect(201)).body.id;
    await http().put(`/apps/${id}/credentials`).set(auth).send({ registry: { registryId: "nope" } }).expect(404);
    const saved = await http().put(`/apps/${id}/credentials`).set(auth).send({ registry: { registryId: registry.id } }).expect(200);
    const detail = await http().get(`/apps/${id}`).set(auth).expect(200);
    expect(detail.body).toMatchObject({ registryUrl: "base.example.com", registryUser: "puller" });
    expect(JSON.stringify([saved.body, detail.body])).not.toContain("basesecret-1");
    // a new password of the registry is the app's too
    await http().put(`/registries/${registry.id}`).set(auth).send({ password: "basesecret-2" }).expect(200);

    commands.length = 0;
    await http().post(`/apps/${id}/deploy`).set(auth).expect(200);
    await sleep(150);
    const sent = commands.join("\n");
    expect(sent).toContain("login 'base.example.com' -u 'puller' --password-stdin");
    expect(sent).toContain(Buffer.from("basesecret-2").toString("base64"));
    expect(sent).not.toMatch(/basesecret-[12]/);
  });

  it("stores a private git token and uses GIT_ASKPASS on deploy", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "privrepo", serverId, source: "GIT", gitUrl: "https://github.com/acme/private.git", gitBranch: "main" })
      .expect(201);
    const id = appRes.body.id;

    await request(app.getHttpServer())
      .put(`/apps/${id}/credentials`)
      .set("Authorization", `Bearer ${token}`)
      .send({ gitToken: "ghp_supersecret" })
      .expect(200);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${id}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.hasGitToken).toBe(true);
    expect(JSON.stringify(detail.body)).not.toContain("ghp_supersecret");

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${id}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(150);
    const sent = commands.join("\n");
    expect(sent).toContain("GIT_ASKPASS");
    expect(sent).toContain("x-access-token@github.com");
    expect(sent).not.toContain("ghp_supersecret");
  });

  it("mounts a persistent volume at deploy", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "volapp", serverId, image: "nginx:alpine", hostPort: 8133 })
      .expect(201);
    const appId = appRes.body.id;

    await request(app.getHttpServer())
      .put(`/apps/${appId}/volumes`)
      .set("Authorization", `Bearer ${token}`)
      .send({ volumes: [{ name: "data", path: "/app/data" }] })
      .expect(200);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.volumes).toEqual([{ name: "data", path: "/app/data" }]);

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(150);
    expect(commands.join("\n")).toContain(`-v tugra_appv_${appId}_data:/app/data`);
  });

  it("rejects an invalid volume path (400)", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "volapp2", serverId, image: "nginx:alpine" })
      .expect(201);
    await request(app.getHttpServer())
      .put(`/apps/${appRes.body.id}/volumes`)
      .set("Authorization", `Bearer ${token}`)
      .send({ volumes: [{ name: "data", path: "relative/path" }] })
      .expect(400);
  });

  it("locks an app to Cloudflare and publishes an extra port on 127.0.0.1, both reaching the deploy command", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "cflock", serverId, image: "nginx:alpine", domain: "cf.example.com" })
      .expect(201);
    const appId = appRes.body.id;
    for (const bad of [["Cloudflare"], ["cf"], ["cloudflare.com"]]) {
      await request(app.getHttpServer()).put(`/apps/${appId}/domain-options`).set("Authorization", `Bearer ${token}`).send({ ipAllowlist: bad }).expect(400);
    }
    await request(app.getHttpServer())
      .put(`/apps/${appId}/domain-options`)
      .set("Authorization", `Bearer ${token}`)
      .send({ ipAllowlist: ["cloudflare", "203.0.113.7"] })
      .expect(200);
    await request(app.getHttpServer())
      .put(`/apps/${appId}/extra-ports`)
      .set("Authorization", `Bearer ${token}`)
      .send({ ports: [{ hostPort: 19090, containerPort: 9090, bind: "loopback" }, { hostPort: 19091, containerPort: 9091, protocol: "udp" }] })
      .expect(200);
    await request(app.getHttpServer())
      .put(`/apps/${appId}/extra-ports`)
      .set("Authorization", `Bearer ${token}`)
      .send({ ports: [{ hostPort: 19092, containerPort: 9092, bind: "0.0.0.0" }] })
      .expect(400);
    const detail = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.ipAllowlist).toEqual(["cloudflare", "203.0.113.7"]);
    expect(detail.body.extraPorts).toEqual([
      { hostPort: 19090, containerPort: 9090, protocol: "tcp", bind: "loopback" },
      { hostPort: 19091, containerPort: 9091, protocol: "udp" },
    ]);

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const sent = commands.join("\n");
    // the labels name the proxy's file middlewares (this app's own allowlist: it also admits an operator address); the ranges and the
    // header removal are in the files the proxy reconcile wrote before the deploy
    expect(sent).toContain(`tugra-origin-${appId}-ip@file,tugra-cloudflare-headers@file`);
    expect(sent).not.toContain("ipallowlist.sourcerange=173.245.48.0/20");
    const fileBody = (name: string) => Buffer.from(new RegExp(`printf %s '([A-Za-z0-9+/=]+)' \\| base64 -d > /etc/tugra/proxy-dynamic/\\.${name.replace(/\./g, "\\.")}\\.tmp`).exec(sent)![1], "base64").toString();
    const own = fileBody(`tugra-origin-${appId}.yml`);
    expect(own).toContain('- "173.245.48.0/20"');
    expect(own).toContain('- "203.0.113.7"');
    const shared = fileBody("tugra-cloudflare.yml");
    expect(shared).toContain('"True-Client-IP": ""');
    expect(shared).toContain('"CF_Connecting_IP": ""');
    expect(sent).toContain("-p 127.0.0.1:19090:9090 -p 19091:9091/udp");
  });

  it("publishes a domainless app's host port on 127.0.0.1 only when asked, and on every interface by default", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "hp-lo", serverId, image: "nginx:alpine", exposeMode: "port", hostPort: 18181, containerPort: 80, hostPortBind: "loopback" })
      .expect(201);
    const appId = appRes.body.id as string;
    expect(appRes.body.hostPortBind).toBe("loopback");
    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await waitForCommand(commands, "18181:80");
    expect(commands.join("\n")).toContain("-p 127.0.0.1:18181:80");

    await request(app.getHttpServer()).put(`/apps/${appId}/host-port`).set("Authorization", `Bearer ${token}`).send({ bind: "0.0.0.0" }).expect(400);
    await request(app.getHttpServer()).put(`/apps/${appId}/host-port`).set("Authorization", `Bearer ${token}`).send({ bind: "public" }).expect(200);
    expect((await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200)).body.hostPortBind).toBe("public");
    for (let i = 0; i < 80 && (await prisma.deployment.count({ where: { appId, status: { in: ["QUEUED", "RUNNING"] } } })) > 0; i++) await sleep(100);
    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await waitForCommand(commands, "18181:80");
    const sent = commands.join("\n");
    expect(sent).toContain("-p 18181:80");
    expect(sent).not.toContain("127.0.0.1:18181");

    // an app without a host port has nothing to bind
    const plain = await request(app.getHttpServer()).post("/apps").set("Authorization", `Bearer ${token}`).send({ name: "hp-none", serverId, image: "nginx:alpine" }).expect(201);
    expect(plain.body.hostPortBind).toBe("public");
    await request(app.getHttpServer()).put(`/apps/${plain.body.id}/host-port`).set("Authorization", `Bearer ${token}`).send({ bind: "loopback" }).expect(400);
  });

  it("names, in the app detail only, the ports a compose file publishes on every address of the server", async () => {
    const compose = 'services:\n  web:\n    image: nginx:alpine\n    ports:\n      - "18282:80"\n      - "127.0.0.1:18283:80"\n';
    const created = await request(app.getHttpServer()).post("/apps").set("Authorization", `Bearer ${token}`).send({ name: "open-ports", serverId, source: "COMPOSE", composeFile: compose }).expect(201);
    const detail = await request(app.getHttpServer()).get(`/apps/${created.body.id}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(detail.body.composeOpenPorts).toEqual([{ service: "web", published: "18282", target: "80" }]);
    const list = await request(app.getHttpServer()).get("/apps").set("Authorization", `Bearer ${token}`).expect(200);
    const rows = (Array.isArray(list.body) ? list.body : list.body.items) as { id: string; composeOpenPorts?: unknown }[];
    const row = rows.find((a) => a.id === created.body.id);
    expect(row).toBeDefined();
    expect(row!.composeOpenPorts).toBeUndefined();
  });

  it("marks a lock turned on after the last deploy as outdated until a deploy applies it, and records the ranges it went live with", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "cflock-late", serverId, image: "nginx:alpine", domain: "cf-late.example.com" })
      .expect(201);
    const appId = appRes.body.id as string;
    const get = async () => (await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200)).body;
    const deployed = async () => {
      await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
      for (let i = 0; i < 80; i++) {
        const row = await prisma.application.findUnique({ where: { id: appId }, select: { servingDeploymentId: true, status: true } });
        const d = row?.servingDeploymentId ? await prisma.deployment.findUnique({ where: { id: row.servingDeploymentId }, select: { status: true } }) : null;
        if (d?.status === "SUCCESS" && (await prisma.deployment.count({ where: { appId, status: { in: ["QUEUED", "RUNNING"] } } })) === 0) return;
        await sleep(100);
      }
      throw new Error("deploy did not finish");
    };
    await deployed();
    expect((await get()).originLockOutdated).toBe(false);
    expect((await prisma.application.findUnique({ where: { id: appId } }))!.originLockRanges).toBeNull();

    await request(app.getHttpServer()).put(`/apps/${appId}/domain-options`).set("Authorization", `Bearer ${token}`).send({ ipAllowlist: ["cloudflare"] }).expect(200);
    expect((await get()).originLockOutdated).toBe(true); // the running container is not locked yet: the panel says so

    await deployed();
    expect((await get()).originLockOutdated).toBe(false);
    expect((await prisma.application.findUnique({ where: { id: appId } }))!.originLockRanges).toBe(CLOUDFLARE_RANGES_TAG);

    // a release with other ranges: the record no longer matches, the app shows outdated (the refresh re-applies it)
    await prisma.application.update({ where: { id: appId }, data: { originLockRanges: "00000000" } });
    expect((await get()).originLockOutdated).toBe(true);
  });

  it("origin-lock refresh: new Cloudflare ranges are written into the server's proxy file in place (no deploy, no restart); a deploy writes them too", async () => {
    const refresh = app.get(OriginLockRefreshService);
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "cflock-refresh", serverId, image: "nginx:alpine", domain: "cf-refresh.example.com" })
      .expect(201);
    const appId = appRes.body.id as string;
    const get = async () => (await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200)).body;
    const settle = async () => {
      for (let i = 0; i < 100; i++) {
        const row = await prisma.application.findUnique({ where: { id: appId }, select: { servingDeploymentId: true } });
        if (row?.servingDeploymentId && (await prisma.deployment.count({ where: { appId, status: { in: ["QUEUED", "RUNNING"] } } })) === 0) return;
        await sleep(100);
      }
      throw new Error("deploy did not finish");
    };
    await request(app.getHttpServer()).put(`/apps/${appId}/domain-options`).set("Authorization", `Bearer ${token}`).send({ ipAllowlist: ["cloudflare"] }).expect(200);
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await settle();
    expect((await prisma.application.findUnique({ where: { id: appId } }))!.originLockRanges).toBe(CLOUDFLARE_RANGES_TAG);
    // the other apps of this suite whose record is stale on purpose (the earlier lock tests) are not this test's business
    await prisma.application.updateMany({ where: { originLockRanges: { not: null }, id: { not: appId } }, data: { originLockRanges: CLOUDFLARE_RANGES_TAG } });
    const rows = () => prisma.deployment.count({ where: { appId } });
    const before = { rows: await rows(), commands: commands.length };

    // the locked app's labels name the proxy's file middlewares; the ranges are not in them
    const deployCmds = commands.join("\n");
    expect(deployCmds).toContain("tugra-cloudflare-ip@file,tugra-cloudflare-headers@file");
    expect(deployCmds).toContain("/etc/tugra/proxy-dynamic/tugra-cloudflare.yml");
    expect(deployCmds).not.toContain(`tugra_${appId}-ip.ipallowlist`);

    // 1. the ranges did not change: nothing is sent, nothing is written, no warning
    expect(await refresh.runOnce()).toEqual({ stale: 0, refreshed: 0, failedServers: 0 });
    expect((await get()).originLockOutdated).toBe(false);
    expect(await rows()).toBe(before.rows);
    expect(commands.length).toBe(before.commands);

    // 2. a release with other ranges: ONE command rewrites the server's file in place; no deployment row, no container or proxy touched
    await prisma.application.update({ where: { id: appId }, data: { originLockRanges: "00000000" } });
    expect((await get()).originLockOutdated).toBe(true);
    expect(await refresh.runOnce()).toEqual({ stale: 1, refreshed: 1, failedServers: 0 });
    const sent = commands.slice(before.commands);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("/etc/tugra/proxy-dynamic/tugra-cloudflare.yml");
    expect(Buffer.from(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/tugra\/proxy-dynamic\/\.tugra-cloudflare\.yml\.tmp/.exec(sent[0])![1], "base64").toString()).toContain('- "173.245.48.0/20"');
    expect(sent[0]).not.toMatch(/docker (run|rm|restart|stop)/);
    expect(await rows()).toBe(before.rows);
    expect((await prisma.application.findUnique({ where: { id: appId } }))!.status).toBe("RUNNING");
    expect((await prisma.application.findUnique({ where: { id: appId } }))!.originLockRanges).toBe(CLOUDFLARE_RANGES_TAG);
    expect((await get()).originLockOutdated).toBe(false);
    expect(await refresh.runOnce()).toEqual({ stale: 0, refreshed: 0, failedServers: 0 }); // done: nothing more is sent
    expect(commands.length).toBe(before.commands + 1);

    // 3. Apply now = the normal deploy: its proxy reconcile writes the same file before the app starts
    await prisma.application.update({ where: { id: appId }, data: { originLockRanges: "00000000" } });
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await settle();
    expect(commands.slice(before.commands + 1).join("\n")).toContain("/etc/tugra/proxy-dynamic/tugra-cloudflare.yml");
    expect((await prisma.application.findUnique({ where: { id: appId } }))!.originLockRanges).toBe(CLOUDFLARE_RANGES_TAG);
    expect((await get()).originLockOutdated).toBe(false);
    expect(await refresh.runOnce()).toEqual({ stale: 0, refreshed: 0, failedServers: 0 });
  });

  it("never lets a locked app reach a topology where the lock would refuse everyone, and drops it from a clone onto such a server", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "cflock-topo", serverId, image: "nginx:alpine" })
      .expect(201);
    const appId = appRes.body.id as string;
    await request(app.getHttpServer()).put(`/apps/${appId}/domain-options`).set("Authorization", `Bearer ${token}`).send({ ipAllowlist: ["cloudflare", "203.0.113.7"] }).expect(200);

    // the server's proxy can no longer leave the public ports while the app is locked
    const bind = await request(app.getHttpServer()).put(`/servers/${serverId}/network`).set("Authorization", `Bearer ${token}`).send({ proxyBind: "loopback" }).expect(400);
    expect(String(bind.body.message)).toContain("cflock-topo");
    expect((await prisma.server.findUnique({ where: { id: serverId }, select: { proxyBind: true } }))!.proxyBind).toBe("public");

    // a clone on the same server keeps the lock; on a server whose proxy is dark it gets the rest of the allowlist and a warning
    const same = await request(app.getHttpServer()).post(`/apps/${appId}/clone`).set("Authorization", `Bearer ${token}`).send({ name: "cflock-topo-same" }).expect(201);
    expect(same.body.warnings).not.toContain("cloudflare_lock_dropped");
    expect((await prisma.application.findUnique({ where: { id: same.body.app.id } }))!.ipAllowlist).toEqual(["cloudflare", "203.0.113.7"]);
    const dark = await request(app.getHttpServer()).post("/servers").set("Authorization", `Bearer ${token}`).send({ name: "dark-node", teamId }).expect(201);
    const darkId = dark.body.server.id as string;
    try {
      await prisma.server.update({ where: { id: darkId }, data: { proxyBind: "none" } });
      const cross = await request(app.getHttpServer()).post(`/apps/${appId}/clone`).set("Authorization", `Bearer ${token}`).send({ name: "cflock-topo-dark", serverId: darkId }).expect(201);
      expect(cross.body.warnings).toContain("cloudflare_lock_dropped");
      expect((await prisma.application.findUnique({ where: { id: cross.body.app.id } }))!.ipAllowlist).toEqual(["203.0.113.7"]);
      await prisma.application.deleteMany({ where: { id: cross.body.app.id } });
    } finally {
      await prisma.server.deleteMany({ where: { id: darkId } }).catch(() => undefined);
    }

    // removing the lock lifts the refusal
    await prisma.application.updateMany({ where: { serverId, ipAllowlist: { has: "cloudflare" } }, data: { ipAllowlist: [] } });
    await request(app.getHttpServer()).put(`/servers/${serverId}/network`).set("Authorization", `Bearer ${token}`).send({ proxyBind: "loopback" }).expect(200);
    await request(app.getHttpServer()).put(`/servers/${serverId}/network`).set("Authorization", `Bearer ${token}`).send({ proxyBind: "public" }).expect(200);
  });

  it("sets domain options (redirect + security headers) applied as Traefik labels", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "domapp", serverId, image: "nginx:alpine", domain: "dom.example.com" })
      .expect(201);
    const appId = appRes.body.id;

    await request(app.getHttpServer())
      .put(`/apps/${appId}/domain-options`)
      .set("Authorization", `Bearer ${token}`)
      .send({ domainRedirect: "root", securityHeaders: true })
      .expect(200);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.domainRedirect).toBe("root");
    expect(detail.body.securityHeaders).toBe(true);

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${appId}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const sent = commands.join("\n");
    expect(sent).toContain("redirectregex");
    expect(sent).toContain("Host(`www.dom.example.com`)");
    expect(sent).toContain("-sec.headers.stsSeconds");

    // central domains overview lists this domain (ssl probe best-effort)
    const dom = await request(app.getHttpServer())
      .get("/apps/domains")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    const row = dom.body.find((d: { domain: string }) => d.domain === "dom.example.com");
    expect(row).toBeTruthy();
    expect(row.ssl).toHaveProperty("state");
  });

  it("remembers the template slug and exposes its logo after install", async () => {
    const listRes = await request(app.getHttpServer())
      .get("/apps/templates")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    const slug = listRes.body[0].slug as string;

    const appRes = await request(app.getHttpServer())
      .post(`/apps/templates/${slug}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "from-tpl", serverId })
      .expect(201);

    const detail = await request(app.getHttpServer())
      .get(`/apps/${appRes.body.id}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.templateSlug).toBe(slug);
    expect(detail.body.templateLogo).toBeTruthy();
  });

  it("assigns, exposes url for, and clears a domain after creation", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "latecomer", serverId, image: "nginx:alpine" })
      .expect(201);
    const appId = appRes.body.id;
    expect(appRes.body.url).toBeNull();

    // invalid domain rejected
    await request(app.getHttpServer())
      .put(`/apps/${appId}/domain`)
      .set("Authorization", `Bearer ${token}`)
      .send({ domain: "http://nope" })
      .expect(400);

    // assign → url is derived from the domain
    await request(app.getHttpServer())
      .put(`/apps/${appId}/domain`)
      .set("Authorization", `Bearer ${token}`)
      .send({ domain: "late.example.com" })
      .expect(200);
    let detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.domain).toBe("late.example.com");
    expect(detail.body.url).toBe("https://late.example.com");

    // clear → url gone
    await request(app.getHttpServer())
      .put(`/apps/${appId}/domain`)
      .set("Authorization", `Bearer ${token}`)
      .send({ domain: null })
      .expect(200);
    detail = await request(app.getHttpServer())
      .get(`/apps/${appId}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(detail.body.domain).toBeNull();
    expect(detail.body.url).toBeNull();
  });

  it("streams live build logs over SSE (agent command_log → hub → client)", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logapp", serverId, image: "nginx:alpine", hostPort: 8132 })
      .expect(201);
    const appId = appRes.body.id;

    // Deploy completes (agent replies); the stream entry is retained briefly so
    // a subscriber replays the buffered chunks + the terminal done event.
    await request(app.getHttpServer())
      .post(`/apps/${appId}/deploy`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);

    const stream = await request(app.getHttpServer())
      .get(`/apps/${appId}/deployments/stream`)
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .expect(200);

    expect(stream.text).toContain("live-build-line");
    expect(stream.text).toContain('"type":"done"');
    expect(stream.text).toContain('"status":"SUCCESS"');
  });

  it("streams live container logs over SSE (signed log_start → log_chunk → log_exit)", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logstream", serverId, image: "nginx:alpine", hostPort: 8141 })
      .expect(201);
    const appId = appRes.body.id;
    // Container logs exist only once the app has been deployed (a NEW app answers 409).
    await request(app.getHttpServer())
      .get(`/apps/${appId}/logs/stream?follow=0`)
      .set("Authorization", `Bearer ${token}`)
      .expect(409);
    await prisma.application.update({ where: { id: appId }, data: { status: "RUNNING" } });

    logStarts.length = 0;
    // follow=0 → the mock agent emits one line then exits, so the SSE completes and buffers cleanly.
    const stream = await request(app.getHttpServer())
      .get(`/apps/${appId}/logs/stream?follow=0&tail=100`)
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .expect(200);

    expect(stream.text).toContain("live-log-line-1");
    // The hub derived + signed the log_start for THIS app's container over the "logs" capability.
    expect(logStarts).toHaveLength(1);
    expect(logStarts[0].target).toBe(`tugra_${appId}`);
    expect(logStarts[0].tail).toBe(100);
    expect(logStarts[0].follow).toBe(false);
    expect(typeof logStarts[0].sig).toBe("string"); // ed25519 signature attached
  });

  it("normalizes a non-numeric ?tail to a signed default (no NaN → no signature mismatch / hung stream)", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logtail", serverId, image: "nginx:alpine", hostPort: 8144 })
      .expect(201);
    await prisma.application.update({ where: { id: appRes.body.id }, data: { status: "RUNNING" } });
    logStarts.length = 0;
    const stream = await request(app.getHttpServer())
      .get(`/apps/${appRes.body.id}/logs/stream?follow=0&tail=abc`)
      .set("Authorization", `Bearer ${token}`)
      .buffer(true)
      .expect(200);
    // tail=abc → NaN would be signed as "NaN" but wired as null → agent would reject; the guard
    // normalizes it to 200 so the signature verifies and the stream actually emits + completes.
    expect(logStarts).toHaveLength(1);
    expect(logStarts[0].tail).toBe(200);
    expect(stream.text).toContain("live-log-line-1");
  });

  it("downloads the whole log as a file: no line cap, `since` honoured, streamed from the agent", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logdl", serverId, image: "nginx:alpine", hostPort: 8146 })
      .expect(201);
    const appId = appRes.body.id;
    await prisma.application.update({ where: { id: appId }, data: { status: "RUNNING" } });
    logStarts.length = 0;
    const res = await request(app.getHttpServer())
      .get(`/apps/${appId}/logs/download?since=1h`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="logdl-\d{8}-\d{6}\.log"/);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(logStarts).toHaveLength(1);
    expect(logStarts[0]).toMatchObject({ target: `tugra_${appId}`, follow: false, since: "1h" });
    expect(logStarts[0].tail).toBeGreaterThanOrEqual(100_000_000); // everything, not a tail
    expect(res.text).toBe("live-log-line-1\n");
  });

  it("'since the last deploy' starts at that deploy", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logdl2", serverId, image: "nginx:alpine", hostPort: 8147 })
      .expect(201);
    const appId = appRes.body.id;
    await prisma.application.update({ where: { id: appId }, data: { status: "RUNNING" } });
    const at = new Date("2026-12-05T08:00:00Z");
    await prisma.deployment.create({ data: { appId, status: "SUCCESS", startedAt: at, createdAt: at } });
    logStarts.length = 0;
    await request(app.getHttpServer()).get(`/apps/${appId}/logs/download?since=deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(logStarts[0].since).toBe(String(at.getTime() / 1000));
  });

  it("rejects a compose container name with shell metacharacters on download (no command injection)", async () => {
    const composeApp = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logstack", serverId, source: "COMPOSE", composeFile: "services:\n  web:\n    image: nginx" })
      .expect(201);
    const cid = composeApp.body.id;
    await prisma.application.update({ where: { id: cid }, data: { status: "RUNNING" } });
    commands.length = 0;
    // Belongs to the tugra_<id> project by prefix, but carries shell metacharacters → must 400.
    await request(app.getHttpServer())
      .get(`/apps/${cid}/logs/download?container=${encodeURIComponent(`tugra_${cid}-web; rm -rf /`)}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(400);
    expect(commands.join("\n")).not.toContain("rm -rf"); // nothing reached the agent
  });

  it("forbids container-log streaming for a non-member (403, awaited authz → real status)", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logsecure", serverId, image: "nginx:alpine", hostPort: 8142 })
      .expect(201);
    const email2 = `app-out-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
    const reg2 = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email: email2, password, name: "Outsider" })
      .expect(201);
    await request(app.getHttpServer())
      .get(`/apps/${appRes.body.id}/logs/stream?follow=0`)
      .set("Authorization", `Bearer ${reg2.body.tokens.accessToken}`)
      .expect(403);
    const m2 = await prisma.membership.findFirst({ where: { userId: reg2.body.user.id } });
    await prisma.membership.deleteMany({ where: { userId: reg2.body.user.id } }).catch(() => undefined);
    if (m2) await prisma.team.deleteMany({ where: { id: m2.teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: email2 } }).catch(() => undefined);
  });

  it("serves per-container metrics for the app (own containers only) and 403s a non-member", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "metricsapp", serverId, image: "nginx:alpine", hostPort: 8145 })
      .expect(201);
    const appId = appRes.body.id;
    const now = Date.now();
    const base = { serverId, containerId: "abc", cpu: 1, memUsed: 1n, memTotal: 2n, memPct: 50, netRx: 0n, netTx: 0n, blkRead: 0n, blkWrite: 0n };
    await prisma.containerMetric.createMany({
      data: [
        { ...base, containerName: `tugra_${appId}`, ts: new Date(now - 1000) },
        { ...base, containerName: `tugra_${appId}`, ts: new Date(now) },
        // a DIFFERENT app's container on the same server must NOT leak into this app's metrics.
        { ...base, containerName: "tugra_someotherapp", ts: new Date(now) },
      ],
    });
    const res = await request(app.getHttpServer())
      .get(`/apps/${appId}/metrics/containers?range=1h`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(res.body.containers).toHaveLength(1);
    expect(res.body.containers[0].name).toBe(`tugra_${appId}`);
    expect(res.body.containers[0].samples.length).toBe(2);
    expect(typeof res.body.containers[0].samples[0].netRx).toBe("number");

    // A non-member gets a clean 403 (read-authz still enforces team membership).
    const email3 = `app-m-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
    const reg3 = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email: email3, password, name: "Mout" })
      .expect(201);
    await request(app.getHttpServer())
      .get(`/apps/${appId}/metrics/containers?range=1h`)
      .set("Authorization", `Bearer ${reg3.body.tokens.accessToken}`)
      .expect(403);
    const m3 = await prisma.membership.findFirst({ where: { userId: reg3.body.user.id } });
    await prisma.membership.deleteMany({ where: { userId: reg3.body.user.id } }).catch(() => undefined);
    if (m3) await prisma.team.deleteMany({ where: { id: m3.teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: email3 } }).catch(() => undefined);
  });

  it("status honesty: GET /apps/:id and GET /apps expose container health from fresh ContainerState rows only", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "healthapp", serverId, image: "nginx:alpine", hostPort: 8146 })
      .expect(201);
    const appId = appRes.body.id;
    expect(appRes.body.containerHealth).toMatchObject({ state: "unknown", containers: 0 });
    const row = { serverId, containerId: "c1", exitCode: 0, oomKilled: false, restartCount: 0 };
    await prisma.containerState.createMany({
      data: [
        { ...row, containerName: `tugra_${appId}`, status: "running", health: "healthy" },
        { ...row, containerName: `tugra_${appId}__rollout`, status: "running", health: "unhealthy" }, // not live: ignored
        { ...row, containerName: "tugra_someotherapp", status: "running", health: "unhealthy" }, // another app: ignored
      ],
    });
    const one = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(one.body.containerHealth).toMatchObject({ state: "healthy", checkType: "NONE", containers: 1 });
    const list = await request(app.getHttpServer()).get("/apps").set("Authorization", `Bearer ${token}`).expect(200);
    expect(list.body.find((a: { id: string }) => a.id === appId).containerHealth.state).toBe("healthy");

    // A crash-looping container no longer reads as plain running.
    await prisma.containerState.update({ where: { serverId_containerName: { serverId, containerName: `tugra_${appId}` } }, data: { status: "restarting", health: null } });
    const loop = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(loop.body.containerHealth.state).toBe("unhealthy");

    // Stale data (agent offline / lagging) never alarms: it reads unknown.
    await prisma.$executeRaw`UPDATE "ContainerState" SET "updatedAt" = (now() at time zone 'utc') - interval '10 minutes' WHERE "serverId" = ${serverId}`;
    const stale = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(stale.body.containerHealth.state).toBe("unknown");

    // Another team cannot read it.
    const email4 = `app-h-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
    const reg4 = await request(app.getHttpServer()).post("/auth/register").send({ email: email4, password, name: "Hout" }).expect(201);
    const other = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${reg4.body.tokens.accessToken}`);
    expect([403, 404]).toContain(other.status);
    const m4 = await prisma.membership.findFirst({ where: { userId: reg4.body.user.id } });
    await prisma.membership.deleteMany({ where: { userId: reg4.body.user.id } }).catch(() => undefined);
    if (m4) await prisma.team.deleteMany({ where: { id: m4.teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: email4 } }).catch(() => undefined);
  });

  it("returns 503 for container-log streaming when the agent is offline", async () => {
    const srv = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "no-agent", teamId })
      .expect(201);
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "logoffline", serverId: srv.body.server.id, image: "nginx:alpine", hostPort: 8143 })
      .expect(201);
    await prisma.application.update({ where: { id: appRes.body.id }, data: { status: "RUNNING" } });
    await request(app.getHttpServer())
      .get(`/apps/${appRes.body.id}/logs/stream?follow=0`)
      .set("Authorization", `Bearer ${token}`)
      .expect(503);
  });

  it("404s rollback to an unknown deployment for a compose app", async () => {
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "stack2", serverId, source: "COMPOSE", composeFile: "services: {}" })
      .expect(201);
    // Compose rollback IS supported (restores the target deploy's captured YAML snapshot), so an
    // unknown deployment id is a 404 ("no rollbackable compose configuration"), not a 400.
    await request(app.getHttpServer())
      .post(`/apps/${appRes.body.id}/rollback/whatever`)
      .set("Authorization", `Bearer ${token}`)
      .expect(404);
  });

  it("generates an instantly-reachable magic domain when the server has a public IP", async () => {
    // The e2e agent dials in from loopback, so no public IP is observed — set one
    // directly to exercise the magic-domain path end to end.
    await prisma.server.update({ where: { id: serverId }, data: { publicIp: "203.0.113.7" } });
    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Magic Web", serverId, image: "nginx:alpine" }) // exposeMode defaults to "magic"
      .expect(201);
    expect(appRes.body.domainKind).toBe("magic");
    expect(appRes.body.certType).toBe("http");
    expect(appRes.body.domain).toMatch(/^magic-web-[0-9a-f]{6}\.203-0-113-7\.sslip\.io$/);
    expect(appRes.body.url).toBe(`http://${appRes.body.domain}`);
  });

  it("re-exposes an existing app via PUT /apps/:id/expose", async () => {
    // The server has a public IP (set in the test above). Create domainless, then expose as magic.
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Reexpose Me", serverId, image: "nginx:alpine", exposeMode: "none" })
      .expect(201);
    expect(created.body.domain).toBeNull();
    const exposed = await request(app.getHttpServer())
      .put(`/apps/${created.body.id}/expose`)
      .set("Authorization", `Bearer ${token}`)
      .send({ mode: "magic" })
      .expect(200);
    expect(exposed.body.domainKind).toBe("magic");
    expect(exposed.body.url).toMatch(/^http:\/\/reexpose-me-[0-9a-f]{6}\.203-0-113-7\.sslip\.io$/);
    // custom mode requires a domain
    await request(app.getHttpServer())
      .put(`/apps/${created.body.id}/expose`)
      .set("Authorization", `Bearer ${token}`)
      .send({ mode: "custom" })
      .expect(400);
  });

  it("deploys a routed app zero-downtime (rolling) and auto-rolls-back on a failed health gate (exit 3)", async () => {
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Rolling", serverId, image: "nginx:alpine", domain: "rolling.example.com" })
      .expect(201);
    const rid = created.body.id;

    // healthy deploy → the rolling builder (temp __rollout container + health gate)
    commands.length = 0;
    nextExit = 0;
    await request(app.getHttpServer()).post(`/apps/${rid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const sent = commands.join("\n");
    expect(sent).toContain(`docker run -d --name tugra_${rid}__rollout`);
    expect(sent).toContain("TUGRA_ROLLOUT"); // the health gate / cutover logic is present
    expect(sent).toContain(`docker rename tugra_${rid}__rollout tugra_${rid}`);

    // failed health gate (exit 3) → previous version kept: app stays RUNNING, deployment AUTO_ROLLBACK
    nextExit = 3;
    await request(app.getHttpServer()).post(`/apps/${rid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    nextExit = 0; // reset for any later tests
    const appAfter = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(appAfter.body.status).toBe("RUNNING");
    const deps = await request(app.getHttpServer()).get(`/apps/${rid}/deployments`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(deps.body[0].kind).toBe("AUTO_ROLLBACK");
    expect(deps.body[0].status).toBe("FAILED");
  });

  it("raw sockets: every container Tugra runs for an app drops NET_RAW; only the instance owner's switch brings it back", async () => {
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request(app.getHttpServer()).post("/apps").set(auth).send({ name: "rawless", serverId, image: "nginx:alpine", hostPort: 8137 }).expect(201);
    const id = created.body.id;
    commands.length = 0;
    nextExit = 0;
    await request(app.getHttpServer()).post(`/apps/${id}/deploy`).set(auth).expect(200);
    await sleep(200);
    const runLine = () => commands.join("\n").split("\n").find((l) => l.includes(`docker run -d --name tugra_${id}`)) ?? "";
    expect(runLine()).toContain("--cap-drop NET_RAW");
    // a member (a token) cannot take it back by asking for the capability
    const res = await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions: "--cap-add NET_RAW" }).expect(400);
    expect(JSON.stringify(res.body)).toMatch(/NET_RAW/);
    await request(app.getHttpServer()).put(`/apps/${id}/allow-privileged-docker-options`).set(auth).send({ allow: true }).expect(403);
    // the owner's switch (what that endpoint sets): the app keeps Docker's default capabilities again, and the capability can be asked for
    await prisma.application.update({ where: { id }, data: { allowPrivilegedDockerOptions: true } });
    await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions: "--cap-add NET_RAW" }).expect(200);
    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${id}/deploy`).set(auth).expect(200);
    await sleep(200);
    expect(runLine()).not.toContain("--cap-drop NET_RAW");
    expect(runLine()).toContain("--cap-add");
  });

  it("traefik.* labels: a member cannot add them or grant them; the owner's per-app grant lets them reach docker run", async () => {
    const auth = { Authorization: `Bearer ${token}` };
    const created = await request(app.getHttpServer()).post("/apps").set(auth).send({ name: "proxylabels", serverId, image: "nginx:alpine", hostPort: 8138 }).expect(201);
    const id = created.body.id;
    expect(created.body.allowProxyLabels).toBe(false);
    const route = "--label traefik.http.routers.extra.rule=Host(`extra.example.com`)";
    const refused = await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions: route }).expect(400);
    expect(JSON.stringify(refused.body)).toMatch(/traefik/);
    // a token never grants it (session + instance owner only), and the privileged grant does not include it
    await request(app.getHttpServer()).put(`/apps/${id}/allow-proxy-labels`).set(auth).send({ allow: true }).expect(403);
    await prisma.application.update({ where: { id }, data: { allowPrivilegedDockerOptions: true } });
    await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions: route }).expect(400);
    // the owner's grant (what that endpoint sets): the label is accepted and reaches the run line; tugra.* stays refused
    await prisma.application.update({ where: { id }, data: { allowProxyLabels: true } });
    await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions: "--label tugra.role=x" }).expect(400);
    await request(app.getHttpServer()).put(`/apps/${id}/docker-options`).set(auth).send({ dockerOptions: route }).expect(200);
    const view = await request(app.getHttpServer()).get(`/apps/${id}`).set(auth).expect(200);
    expect(view.body.allowProxyLabels).toBe(true);
    commands.length = 0;
    nextExit = 0;
    await request(app.getHttpServer()).post(`/apps/${id}/deploy`).set(auth).expect(200);
    await sleep(200);
    const runLine = commands.join("\n").split("\n").find((l) => l.includes(`docker run -d --name tugra_${id}`)) ?? "";
    expect(runLine).toContain("traefik.http.routers.extra.rule");
  });

  it("deploys a host-port app via recreate and auto-rolls-back on a failed health gate (exit 3)", async () => {
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Recreate", serverId, image: "nginx:alpine", hostPort: 8134 })
      .expect(201);
    const rid = created.body.id;

    // healthy first deploy → recreate on the canonical name (NO temp rollout) + records a
    // SUCCESS deployment whose image becomes the rollback target for the next attempt.
    commands.length = 0;
    nextExit = 0;
    await request(app.getHttpServer()).post(`/apps/${rid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const sent = commands.join("\n");
    expect(sent).toContain(`docker run -d --name tugra_${rid}`);
    expect(sent).not.toContain("__rollout"); // host-port → recreate, not rolling
    expect(sent).toContain("TUGRA_ROLLOUT"); // health gate present

    // failed health gate (exit 3) with a previous version → auto-rollback, app stays RUNNING
    nextExit = 3;
    await request(app.getHttpServer()).post(`/apps/${rid}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    nextExit = 0; // reset for any later tests
    const appAfter = await request(app.getHttpServer()).get(`/apps/${rid}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(appAfter.body.status).toBe("RUNNING");
    const deps = await request(app.getHttpServer()).get(`/apps/${rid}/deployments`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(deps.body[0].kind).toBe("AUTO_ROLLBACK");
    expect(deps.body[0].status).toBe("FAILED");
  });

  it("gives a one-click Compose/template app an instant magic domain routed via a label override", async () => {
    // server already has publicIp 203.0.113.7 from the earlier magic test
    const inst = await request(app.getHttpServer())
      .post("/apps/templates/wordpress")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Blog", serverId })
      .expect(201);
    expect(inst.body.source).toBe("COMPOSE");
    expect(inst.body.domainKind).toBe("magic");
    expect(inst.body.domain).toMatch(/^blog-[0-9a-f]{6}\.203-0-113-7\.sslip\.io$/);

    commands.length = 0;
    await request(app.getHttpServer()).post(`/apps/${inst.body.id}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    // Fire-and-forget deploy: wait for the override-layered compose command to land (not a fixed sleep).
    await waitForCommand(commands, `/etc/tugra/compose/${inst.body.id}/docker-compose.tugra.yml`);
    const sent = commands.join("\n");
    // the compose deploy layers a Traefik label override joining the web service to the proxy; `up` runs on the NEXT artifact, which is
    // published (renamed to docker-compose.yml, hash-marked) only after it succeeded
    expect(sent).toContain(
      `-f /etc/tugra/compose/${inst.body.id}/docker-compose.next.yml -f /etc/tugra/compose/${inst.body.id}/docker-compose.tugra.yml`,
    );
    expect(sent).toContain(`mv -f '/etc/tugra/compose/${inst.body.id}/docker-compose.next.yml' '/etc/tugra/compose/${inst.body.id}/docker-compose.yml'`);
    // decode the override file to confirm the router labels + proxy network
    const m = sent.match(
      new RegExp(`printf %s '([A-Za-z0-9+/=]+)' \\| base64 -d > /etc/tugra/compose/${inst.body.id}/docker-compose\\.tugra\\.yml`),
    );
    expect(m).toBeTruthy();
    const yaml = Buffer.from(m![1], "base64").toString();
    expect(yaml).toContain("traefik.enable=true");
    expect(yaml).toContain(`Host(\`${inst.body.domain}\`)`);
    expect(yaml).toContain("- tugra-proxy");
  });

  // Runs LAST — it mutates the shared server's capabilities and restores them at the end.
  it("enforces per-server capability grants (deploy blocked when revoked) + rejects invalid caps", async () => {
    // a server created via POST /servers defaults to all-except-terminal (least privilege)
    const d0 = await request(app.getHttpServer()).get(`/servers/${serverId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(d0.body.capabilities).not.toContain("terminal");

    // an unknown capability is rejected
    await request(app.getHttpServer())
      .put(`/servers/${serverId}/capabilities`)
      .set("Authorization", `Bearer ${token}`)
      .send({ capabilities: ["bogus"] })
      .expect(400);

    // revoke deploy → a deploy to this server is refused hub-side (never signed/sent)
    await request(app.getHttpServer())
      .put(`/servers/${serverId}/capabilities`)
      .set("Authorization", `Bearer ${token}`)
      .send({ capabilities: ["backup", "cleanup"] })
      .expect(200);
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "capblock", serverId, image: "nginx:alpine", hostPort: 8142 })
      .expect(201);
    nextExit = 0;
    await request(app.getHttpServer()).post(`/apps/${created.body.id}/deploy`).set("Authorization", `Bearer ${token}`).expect(200);
    await sleep(200);
    const deps = await request(app.getHttpServer()).get(`/apps/${created.body.id}/deployments`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(deps.body[0].status).toBe("FAILED");
    expect((deps.body[0].logs ?? "").toLowerCase()).toContain("capability");

    // restore full capabilities (stored verbatim — [] would mean deny-all, not "all") so
    // nothing else is affected
    await request(app.getHttpServer())
      .put(`/servers/${serverId}/capabilities`)
      .set("Authorization", `Bearer ${token}`)
      .send({ capabilities: ["deploy", "database", "backup", "cleanup", "bulk", "terminal", "schedule", "patch"] })
      .expect(200);
    const restored = await request(app.getHttpServer()).get(`/servers/${serverId}`).set("Authorization", `Bearer ${token}`).expect(200);
    expect(restored.body.capabilities).toContain("terminal");
    expect(restored.body.capabilities).toHaveLength(8);
  });
  it("clones into another environment of the same team, and refuses an environment from another team", async () => {
    const srcRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "clone-src", serverId, image: "nginx:alpine" })
      .expect(201);
    const srcEnvId = (await prisma.application.findUnique({ where: { id: srcRes.body.id }, select: { environmentId: true } }))!.environmentId!;
    const project = await prisma.project.findFirstOrThrow({ where: { teamId, isDefault: true } });
    const added = await request(app.getHttpServer())
      .post(`/projects/${project.id}/environments`)
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "staging" })
      .expect(201);
    const stagingId = (added.body.environments as { id: string; name: string }[]).find((e) => e.name === "staging")!.id;
    expect(stagingId).not.toBe(srcEnvId);

    const cloned = await request(app.getHttpServer())
      .post(`/apps/${srcRes.body.id}/clone`)
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "clone-staging", environmentId: stagingId })
      .expect(201);
    const landed = await prisma.application.findUnique({ where: { id: cloned.body.app.id }, select: { environmentId: true } });
    expect(landed?.environmentId).toBe(stagingId);

    // another team's environment is refused with a 4xx and creates nothing
    const otherEmail = `app-other-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
    const other = await request(app.getHttpServer()).post("/auth/register").send({ email: otherEmail, password, name: "Other" }).expect(201);
    const otherTeamId = (await prisma.membership.findFirst({ where: { userId: other.body.user.id } }))!.teamId;
    try {
      // New teams start without a project: give the other team one so it has an environment to target.
      const foreignProject = await prisma.project.create({ data: { name: "other-p", teamId: otherTeamId } });
      const foreignEnv = await prisma.environment.create({ data: { name: "production", projectId: foreignProject.id } });
      const refused = await request(app.getHttpServer())
        .post(`/apps/${srcRes.body.id}/clone`)
        .set("Authorization", `Bearer ${token}`)
        .send({ name: "clone-foreign", environmentId: foreignEnv.id });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      expect(await prisma.application.count({ where: { name: "clone-foreign" } })).toBe(0);
    } finally {
      await prisma.team.deleteMany({ where: { id: otherTeamId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { email: otherEmail } }).catch(() => undefined);
    }
  });
  it("a private image one project's deploy used is closed to other projects, also after that project is gone", async () => {
    const env = async (name: string) => {
      const project = await prisma.project.create({ data: { name, teamId } });
      return { projectId: project.id, id: (await prisma.environment.create({ data: { name: "production", projectId: project.id } })).id };
    };
    const [own, other] = [await env("img-own"), await env("img-other")];
    const created = await request(app.getHttpServer()).post("/apps").set("Authorization", `Bearer ${token}`).send({ name: "img-git", serverId, environmentId: own.id, source: "GIT", gitUrl: "https://git.example.com/a/b.git", buildType: "DOCKERFILE" }).expect(201);
    const repo = `ghcr.io/acme/base-${Date.now()}`;
    const plain = { decrypt: (x: string) => x };
    const closed = async (environmentId: string) => (await loadForeignRepos(prisma, plain, { environmentId })).includes(repo);
    try {
      expect(await closed(other.id)).toBe(false);
      for (let i = 0; i < 2; i += 1) await rememberUsedImage(prisma, created.body.id, { repo, isPrivate: true });
      expect(await prisma.privateImage.count({ where: { repo } })).toBe(1);
      expect([await closed(other.id), await closed(own.id)]).toEqual([true, false]);
      await rememberUsedImage(prisma, created.body.id, { repo, isPrivate: false }); // the repository turned public
      expect(await closed(other.id)).toBe(false);
      await rememberUsedImage(prisma, created.body.id, { repo, isPrivate: true });
      await prisma.application.delete({ where: { id: created.body.id } });
      expect(await closed(other.id)).toBe(true);
      await prisma.project.delete({ where: { id: own.projectId } });
      expect(await closed(other.id)).toBe(true);
    } finally {
      await prisma.privateImage.deleteMany({ where: { repo } });
      await prisma.project.deleteMany({ where: { id: { in: [own.projectId, other.projectId] } } });
    }
  });
  it("a read-only member sees a compose app's per-service links on GET, while the service-domains endpoint stays forbidden", async () => {
    const compose = "services:\n  web:\n    image: nginx:alpine\n  api:\n    image: nginx:alpine\n";
    const created = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "links-stack", serverId, source: "COMPOSE", composeFile: compose })
      .expect(201);
    const appId = created.body.id as string;
    await request(app.getHttpServer())
      .put(`/apps/${appId}/service-domains`)
      .set("Authorization", `Bearer ${token}`)
      .send({ domains: [{ service: "api", hostname: "api.links-e2e.example.com", port: 80 }] })
      .expect(200);

    // invite a second user to the team as a VIEWER
    const viewerEmail = `app-viewer-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
    const reg = await request(app.getHttpServer()).post("/auth/register").send({ email: viewerEmail, password, name: "Viewer" }).expect(201);
    const viewerToken = reg.body.tokens.accessToken as string;
    try {
      const inv = await request(app.getHttpServer())
        .post(`/teams/${teamId}/members/invite`)
        .set("Authorization", `Bearer ${token}`)
        .send({ email: viewerEmail, role: "VIEWER" })
        .expect(201);
      await request(app.getHttpServer()).post(`/teams/invitations/${inv.body.token}/accept`).set("Authorization", `Bearer ${viewerToken}`).expect(200);

      const view = await request(app.getHttpServer()).get(`/apps/${appId}`).set("Authorization", `Bearer ${viewerToken}`).expect(200);
      expect(view.body.canWrite).toBe(false);
      expect(view.body.links).toEqual(expect.arrayContaining([{ kind: "service", url: "https://api.links-e2e.example.com", host: "api.links-e2e.example.com", label: "api" }]));
      const list = await request(app.getHttpServer()).get("/apps").set("Authorization", `Bearer ${viewerToken}`).expect(200);
      const listed = (list.body as { id: string; links: { kind: string }[] }[]).find((a) => a.id === appId);
      expect(listed?.links.some((l) => l.kind === "service")).toBe(true);

      await request(app.getHttpServer()).get(`/apps/${appId}/service-domains`).set("Authorization", `Bearer ${viewerToken}`).expect(403);
    } finally {
      await prisma.user.deleteMany({ where: { email: viewerEmail } }).catch(() => undefined);
    }
  });
});
