import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createHmac, generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { ApplicationsService } from "../src/applications/applications.service";
import { deploysEnded, until, waitForCommand } from "./helpers/waits";

describe("Webhooks / auto-deploy (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port: number;
  const email = `wh-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";
  let agent: WebSocket;
  let serverId = "";
  let appId = "";
  let webhookToken = "";
  let webhookSecret = "";
  const commands: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    prisma = app.get(PrismaService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    const reg = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email, password, name: "WH" })
      .expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;

    const created = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "wh-node", teamId })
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
          commands.push(msg.command);
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output: "Up 2 seconds" }));
        }
      });
    });

    const appRes = await request(app.getHttpServer())
      .post("/apps")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "gitapp", serverId, source: "GIT", gitUrl: "https://github.com/u/r.git", gitBranch: "main" })
      .expect(201);
    appId = appRes.body.id;
    webhookToken = appRes.body.webhookToken;
    webhookSecret = appRes.body.webhookSecret;
  });

  afterAll(async () => {
    agent?.close();
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("exposes a webhook token + secret to the owner", () => {
    expect(webhookToken).toMatch(/^tugra_wh_/);
    expect(typeof webhookSecret).toBe("string");
    expect(webhookSecret.length).toBeGreaterThan(20);
  });

  it("rejects a push with the wrong secret (401)", async () => {
    await request(app.getHttpServer())
      .post(`/webhooks/deploy/${webhookToken}`)
      .set("X-Gitlab-Token", "wrong-secret")
      .send({ ref: "refs/heads/main" })
      .expect(401);
  });

  // A webhook answers before its deploy starts, so "no deploy" cannot be read off right after the answer. A push that does deploy is sent
  // next: once that one has ended, it must be the only deployment that came.
  const onlyTheNextPushDeploys = async (before: number) => {
    const res = await request(app.getHttpServer()).post(`/webhooks/deploy/${webhookToken}`).set("X-Gitlab-Token", webhookSecret).send({ ref: "refs/heads/main" }).expect(202);
    expect(res.body.deployed).toBe(true);
    await deploysEnded(prisma, appId, before + 1);
    expect(await prisma.deployment.count({ where: { appId } })).toBe(before + 1);
  };

  it("ignores a push to a non-tracked branch (202, no deploy)", async () => {
    const before = await prisma.deployment.count({ where: { appId } });
    const res = await request(app.getHttpServer())
      .post(`/webhooks/deploy/${webhookToken}`)
      .set("X-Gitlab-Token", webhookSecret)
      .send({ ref: "refs/heads/other" })
      .expect(202);
    expect(res.body.deployed).toBe(false);
    await onlyTheNextPushDeploys(before);
  });

  it("deploys on a GitLab-token push to the tracked branch", async () => {
    commands.length = 0;
    const res = await request(app.getHttpServer())
      .post(`/webhooks/deploy/${webhookToken}`)
      .set("X-Gitlab-Token", webhookSecret)
      .send({ ref: "refs/heads/main" })
      .expect(202);
    expect(res.body.deployed).toBe(true);
    // The webhook returned 202 before the fire-and-forget deploy ran; wait for the clone command, then poll
    // the deployments until it records SUCCESS (no fixed-sleep race on a slow CI runner).
    await waitForCommand(commands, "git clone");
    let status = "";
    await until("the deploy to succeed", async () => {
      const r = await request(app.getHttpServer()).get(`/apps/${appId}/deployments`).set("Authorization", `Bearer ${token}`).expect(200);
      status = r.body[0]?.status ?? "";
      return status === "SUCCESS";
    });
    expect(status).toBe("SUCCESS");
    expect(commands.join("\n")).toContain("git clone");
  });

  it("skips the deploy when the head commit has [skip ci]", async () => {
    const before = await prisma.deployment.count({ where: { appId } });
    const res = await request(app.getHttpServer())
      .post(`/webhooks/deploy/${webhookToken}`)
      .set("X-Gitlab-Token", webhookSecret)
      .send({ ref: "refs/heads/main", head_commit: { message: "docs: tweak [skip ci]" } })
      .expect(202);
    expect(res.body.deployed).toBe(false);
    await onlyTheNextPushDeploys(before);
  });

  it("deploys on a valid GitHub HMAC signature", async () => {
    commands.length = 0;
    const payload = { ref: "refs/heads/main" };
    const body = JSON.stringify(payload);
    const sig = "sha256=" + createHmac("sha256", webhookSecret).update(body).digest("hex");
    const res = await request(app.getHttpServer())
      .post(`/webhooks/deploy/${webhookToken}`)
      .set("X-Hub-Signature-256", sig)
      .set("Content-Type", "application/json")
      .send(body)
      .expect(202);
    expect(res.body.deployed).toBe(true);
    await waitForCommand(commands, "git clone");
    expect(commands.join("\n")).toContain("git clone");
  });

  describe("preview deployments (PR events)", () => {
    let pvId = "";
    let pvToken = "";
    let pvSecret = "";
    const auth = () => ["Authorization", `Bearer ${token}`] as const;
    const prBody = (action: string, number: number, ref: string) =>
      JSON.stringify({
        action,
        pull_request: { number, head: { ref, sha: "e59094b8de0f2f91abbe4760a52d9137260252d8", repo: { full_name: "u/r" } }, base: { repo: { full_name: "u/r" } } },
      });
    const ghSig = (secret: string, body: string) =>
      "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

    beforeAll(async () => {
      const res = await request(app.getHttpServer())
        .post("/apps")
        .set(...auth())
        .send({ name: "pvapp", serverId, source: "GIT", gitUrl: "https://github.com/u/r.git", domain: "app.example.com" })
        .expect(201);
      pvId = res.body.id;
      pvToken = res.body.webhookToken;
      pvSecret = res.body.webhookSecret;
      await request(app.getHttpServer())
        .put(`/apps/${pvId}/preview-config`)
        .set(...auth())
        .send({ enabled: true })
        .expect(200);
    });

    it("refuses enabling previews on an app without a domain (400)", async () => {
      await request(app.getHttpServer())
        .put(`/apps/${appId}/preview-config`)
        .set(...auth())
        .send({ enabled: true })
        .expect(400);
    });

    it("creates a preview clone on PR opened, under pr<n>.<domain>", async () => {
      commands.length = 0;
      const body = prBody("opened", 7, "feature-7");
      const res = await request(app.getHttpServer())
        .post(`/webhooks/deploy/${pvToken}`)
        .set("X-GitHub-Event", "pull_request")
        .set("X-Hub-Signature-256", ghSig(pvSecret, body))
        .set("Content-Type", "application/json")
        .send(body)
        .expect(202);
      expect(res.body.deployed).toBe(true);
      // The clone command can only fire after the async chain has created the preview app, so waiting for
      // it also guarantees the preview record is persisted before the assertions below (no fixed-sleep race).
      await waitForCommand(commands, "git clone");

      const previews = await request(app.getHttpServer())
        .get(`/apps/${pvId}/previews`)
        .set(...auth())
        .expect(200);
      expect(previews.body).toHaveLength(1);
      expect(previews.body[0].prNumber).toBe(7);
      expect(previews.body[0].isPreview).toBe(true);
      expect(previews.body[0].gitBranch).toBe("feature-7");
      expect(previews.body[0].domain).toBe("pr7.app.example.com");
      expect(commands.join("\n")).toContain("git clone");
      // Preview apps never appear in the top-level app list.
      const list = await request(app.getHttpServer()).get("/apps").set(...auth()).expect(200);
      expect(list.body.some((a: { prNumber?: number }) => a.prNumber === 7)).toBe(false);
    });

    it("tears the preview down on PR closed", async () => {
      const body = prBody("closed", 7, "feature-7");
      await request(app.getHttpServer())
        .post(`/webhooks/deploy/${pvToken}`)
        .set("X-GitHub-Event", "pull_request")
        .set("X-Hub-Signature-256", ghSig(pvSecret, body))
        .set("Content-Type", "application/json")
        .send(body)
        .expect(202);
      // the webhook answers 202 before the preview is gone
      await until("the preview to go", async () => (await request(app.getHttpServer()).get(`/apps/${pvId}/previews`).set(...auth()).expect(200)).body.length === 0);
    });

    // Waits for the preview row for `n` to exist / vanish (the webhook answers 202 before its fire-and-forget work).
    const previewsOf = async () =>
      (await request(app.getHttpServer()).get(`/apps/${pvId}/previews`).set(...auth()).expect(200)).body as { prNumber: number; prProvider: string | null; prHeadSha: string | null; name: string }[];
    const SHA = "e59094b8de0f2f91abbe4760a52d9137260252d8";

    it("GitLab: an MR open creates a preview (prProvider gitlab) and a merge removes it", async () => {
      commands.length = 0;
      const mr = (action: string) =>
        JSON.stringify({
          object_kind: "merge_request",
          project: { path_with_namespace: "u/r" },
          object_attributes: {
            iid: 21, action, source_branch: "feature/mr", target_branch: "main", source_project_id: 5, target_project_id: 5,
            last_commit: { id: SHA }, target: { path_with_namespace: "u/r" },
          },
        });
      const post = (action: string) =>
        request(app.getHttpServer())
          .post(`/webhooks/deploy/${pvToken}`)
          .set("X-Gitlab-Event", "Merge Request Hook")
          .set("X-Gitlab-Token", pvSecret)
          .set("Content-Type", "application/json")
          .send(mr(action))
          .expect(202);
      expect((await post("open")).body.deployed).toBe(true);
      await until("preview 21", async () => (await previewsOf()).some((p) => p.prNumber === 21));
      const pv = (await previewsOf()).find((p) => p.prNumber === 21)!;
      expect(pv.prProvider).toBe("gitlab");
      expect(pv.prHeadSha).toBe(SHA);
      expect(pv.name).toContain("MR !21");
      await waitForCommand(commands, "git clone");
      await post("merge");
      await until("preview 21 to go", async () => !(await previewsOf()).some((p) => p.prNumber === 21));
    });

    it("Gitea: a synchronized event redeploys the existing preview (still one row)", async () => {
      const ev = (action: string) =>
        JSON.stringify({
          action, number: 31,
          pull_request: {
            number: 31,
            head: { ref: "feat-gitea", sha: SHA, repo: { id: 8, full_name: "u/r" } },
            base: { ref: "main", repo: { id: 8, full_name: "u/r" } },
          },
        });
      const post = (action: string) => {
        const b = ev(action);
        return request(app.getHttpServer())
          .post(`/webhooks/deploy/${pvToken}`)
          .set("X-Gitea-Event", "pull_request")
          .set("X-Gitea-Signature", createHmac("sha256", pvSecret).update(b).digest("hex"))
          .set("Content-Type", "application/json")
          .send(b)
          .expect(202);
      };
      await post("opened");
      await until("preview 31", async () => (await previewsOf()).some((p) => p.prNumber === 31));
      const { id } = await prisma.application.findFirstOrThrow({ where: { parentAppId: pvId, prNumber: 31 }, select: { id: true } });
      await deploysEnded(prisma, id); // the deploy of "opened"
      expect((await post("synchronized")).body.deployed).toBe(true);
      await deploysEnded(prisma, id, 2);
      const rows = (await previewsOf()).filter((p) => p.prNumber === 31);
      expect(rows).toHaveLength(1);
      expect(rows[0].prProvider).toBe("gitea");
      await post("closed");
      await until("preview 31 to go", async () => !(await previewsOf()).some((p) => p.prNumber === 31));
    });

    it("Bitbucket Cloud: pullrequest:created (X-Hub-Signature sha256) creates a preview and fulfilled removes it", async () => {
      const ev = (state: string) =>
        JSON.stringify({
          pullrequest: {
            id: 41, state,
            source: { branch: { name: "feature/bb" }, commit: { hash: SHA }, repository: { full_name: "u/r", uuid: "{x}" } },
            destination: { branch: { name: "main" }, repository: { full_name: "u/r", uuid: "{x}" } },
          },
        });
      const post = (key: string, state: string) => {
        const b = ev(state);
        return request(app.getHttpServer())
          .post(`/webhooks/deploy/${pvToken}`)
          .set("X-Event-Key", key)
          .set("X-Hub-Signature", ghSig(pvSecret, b))
          .set("Content-Type", "application/json")
          .send(b)
          .expect(202);
      };
      expect((await post("pullrequest:created", "OPEN")).body.deployed).toBe(true);
      await until("preview 41", async () => (await previewsOf()).some((p) => p.prNumber === 41));
      expect((await previewsOf()).find((p) => p.prNumber === 41)!.prProvider).toBe("bitbucket");
      await post("pullrequest:fulfilled", "MERGED");
      await until("preview 41 to go", async () => !(await previewsOf()).some((p) => p.prNumber === 41));
    });

    it("a fork PR answers 202 deployed:false and creates nothing", async () => {
      const post = (action: string, number: number, head: { ref: string; repo: { id: number; full_name: string } }) => {
        const b = JSON.stringify({ action, number, pull_request: { number, head: { ...head, sha: SHA }, base: { ref: "main", repo: { id: 8, full_name: "u/r" } } } });
        return request(app.getHttpServer())
          .post(`/webhooks/deploy/${pvToken}`)
          .set("X-Gitea-Event", "pull_request")
          .set("X-Gitea-Signature", createHmac("sha256", pvSecret).update(b).digest("hex"))
          .set("Content-Type", "application/json")
          .send(b)
          .expect(202);
      };
      const res = await post("opened", 51, { ref: "evil", repo: { id: 99, full_name: "fork/r" } });
      expect(res.body).toEqual({ deployed: false, reason: "fork pull request (ignored)" });
      // the answer comes before a preview does, so a PR that gets one is sent next: when that one is there, the fork's would be too
      const own = { ref: "feature-52", repo: { id: 8, full_name: "u/r" } };
      expect((await post("opened", 52, own)).body.deployed).toBe(true);
      await until("preview 52", async () => (await previewsOf()).some((p) => p.prNumber === 52));
      expect((await previewsOf()).some((p) => p.prNumber === 51)).toBe(false);
      await post("closed", 52, own);
      await until("preview 52 to go", async () => !(await previewsOf()).some((p) => p.prNumber === 52));
    });

    it("a PR event with a bad signature is rejected (401)", async () => {
      const b = prBody("opened", 61, "feature-61");
      await request(app.getHttpServer())
        .post(`/webhooks/deploy/${pvToken}`)
        .set("X-Gitea-Event", "pull_request")
        .set("X-Gitea-Signature", "0".repeat(64))
        .set("Content-Type", "application/json")
        .send(b)
        .expect(401);
    });

    it("ignores PR events when previews are disabled on the app", async () => {
      const body = prBody("opened", 9, "feature-9");
      const res = await request(app.getHttpServer())
        .post(`/webhooks/deploy/${webhookToken}`)
        .set("X-GitHub-Event", "pull_request")
        .set("X-Hub-Signature-256", ghSig(webhookSecret, body))
        .set("Content-Type", "application/json")
        .send(body)
        .expect(202);
      expect(res.body.deployed).toBe(false);
    });

    // Near the end of the file, so no other test waits for a clone the deploys it queues may still send; the one after it lets them end.
    it("deliveries that arrive together make one preview per PR, none failing: eight of one PR and four other PRs of the same app", async () => {
      const created = await request(app.getHttpServer())
        .post("/apps")
        .set(...auth())
        .send({ name: "pvlock", serverId, source: "GIT", gitUrl: "https://github.com/u/r.git", domain: "lock.example.com" })
        .expect(201);
      await request(app.getHttpServer()).put(`/apps/${created.body.id}/preview-config`).set(...auth()).send({ enabled: true }).expect(200);
      const parent = await prisma.application.findUniqueOrThrow({ where: { id: created.body.id } });
      const svc = app.get(ApplicationsService);
      const prs = [9041, 9041, 9041, 9041, 9041, 9041, 9041, 9041, 9042, 9043, 9044, 9045];
      const ofThese = { application: { OR: [{ id: parent.id }, { parentAppId: parent.id }] } };
      try {
        const settled = await Promise.allSettled(prs.map((n, i) => svc.upsertPreview(parent, n, `feature-${n}`, { headSha: String(i).padStart(40, "0") })));
        expect(settled.filter((r) => r.status === "rejected")).toEqual([]); // every delivery is answered, none fails
        const rows = await prisma.application.findMany({ where: { parentAppId: created.body.id, isPreview: true }, select: { prNumber: true } });
        expect(rows.map((r) => r.prNumber).sort()).toEqual([9041, 9042, 9043, 9044, 9045]);
      } finally {
        // the previews wait for build slots and drain in the background: leave none queued or running for the team's removal and later files
        await until("the previews' deploys to end", async () => {
          await prisma.deployment.updateMany({ where: { ...ofThese, status: "QUEUED" }, data: { status: "CANCELLED", exitCode: -1 } });
          return (await prisma.deployment.count({ where: { ...ofThese, status: { in: ["QUEUED", "RUNNING"] } } })) === 0;
        }, 60_000);
      }
    }, 120_000);

    it("a delivery that arrives while a deploy of the same preview writes its result does not deadlock with it", async () => {
      const parent = await prisma.application.findFirstOrThrow({ where: { name: "pvlock", teamId, isPreview: false } });
      const preview = await prisma.application.findFirstOrThrow({ where: { parentAppId: parent.id, prNumber: 9045 } });
      let delivery: Promise<unknown> | undefined;
      // the deploys of the test before this one end first: one of them could hold the preview's row in the delivery's place
      await until("the deploys of the test before", async () => (await prisma.deployment.count({ where: { application: { parentAppId: parent.id }, status: { in: ["QUEUED", "RUNNING"] } } })) === 0, 15_000);
      // What the end of a deploy does: the preview's row locked, its status written, then what serves.
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Application" WHERE id = ${preview.id} FOR UPDATE`;
          await tx.application.update({ where: { id: preview.id }, data: { status: preview.status } });
          const [me] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          delivery = app.get(ApplicationsService).upsertPreview(parent, 9045, "feature-9045", { headSha: "f".repeat(40) });
          delivery.catch(() => undefined); // looked at below
          await until("the delivery to wait for the locked row", async () => (await prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_stat_activity WHERE ${me.pid} = ANY (pg_blocking_pids(pid)) AND query LIKE 'UPDATE%Application%'`).length > 0);
          await tx.application.update({ where: { id: preview.id }, data: { servingDeploymentId: preview.servingDeploymentId } });
        },
        { timeout: 20_000 },
      );
      await delivery;
      expect((await prisma.application.findUniqueOrThrow({ where: { id: preview.id } })).prHeadSha).toBe("f".repeat(40));
    });
  });
});
