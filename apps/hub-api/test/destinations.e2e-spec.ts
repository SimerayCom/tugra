import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { waitForCommand } from "./helpers/waits";

describe("Backup destinations + offsite (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let port: number;
  const email = `dest-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";
  let agent: WebSocket;
  let serverId = "";
  let dbId = "";
  let destId = "";
  const commands: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    port = (app.getHttpServer().address() as AddressInfo).port;

    const reg = await request(app.getHttpServer())
      .post("/auth/register")
      .send({ email, password, name: "DEST" })
      .expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;

    const created = await request(app.getHttpServer())
      .post("/servers")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "dest-node", teamId })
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
          // a backup script reports its stored size under the run's own nonce (written into the script by the hub): answer as an agent running it would
          const nonce = /TUGRA_BACKUP_SIZE\.([0-9a-f]+)=/.exec(msg.command)?.[1];
          agent.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output: nonce ? `TUGRA_BACKUP_SIZE.${nonce}=40960` : "40960" }));
        }
      });
    });

    const dbRes = await request(app.getHttpServer())
      .post("/databases")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "appdb", serverId, engine: "POSTGRES" })
      .expect(201);
    dbId = dbRes.body.id;
  });

  afterAll(async () => {
    agent?.close();
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("creates an encrypted S3 destination and never returns the secret", async () => {
    const res = await request(app.getHttpServer())
      .post("/backup-destinations")
      .set("Authorization", `Bearer ${token}`)
      .send({
        teamId,
        name: "prod-s3",
        type: "S3",
        s3Bucket: "my-bucket",
        s3Region: "us-east-1",
        s3Endpoint: "s3.amazonaws.com",
        s3AccessKey: "AKIAEXAMPLE",
        s3SecretKey: "topsecret",
        s3Prefix: "tugra",
        encryptionEnabled: true,
      })
      .expect(201);
    destId = res.body.id;
    expect(res.body.encryptionEnabled).toBe(true);
    expect(res.body.hasCredentials).toBe(true);
    expect(res.body).not.toHaveProperty("s3SecretKey");
    // stored encrypted, not plaintext
    const row = await prisma.backupDestination.findUnique({ where: { id: destId } });
    expect(row?.s3SecretKey).not.toBe("topsecret");
  });

  it("encrypts by default when the flag is omitted: recoveryKey is returned once on POST and never on GET; explicit false opts out", async () => {
    const body = { teamId, type: "S3", s3Bucket: "b2", s3Endpoint: "s3.example.com", s3AccessKey: "AK", s3SecretKey: "SK" };
    const def = await request(app.getHttpServer())
      .post("/backup-destinations")
      .set("Authorization", `Bearer ${token}`)
      .send({ ...body, name: "default-enc" })
      .expect(201);
    expect(def.body.encryptionEnabled).toBe(true);
    expect(typeof def.body.recoveryKey).toBe("string");
    expect(def.headers["cache-control"]).toBe("no-store");
    const got = await request(app.getHttpServer())
      .get(`/backup-destinations/${def.body.id}`)
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(got.body).not.toHaveProperty("recoveryKey");
    expect(JSON.stringify(got.body)).not.toContain(def.body.recoveryKey);
    const row = await prisma.backupDestination.findUnique({ where: { id: def.body.id } });
    expect(row?.encryptionKey).not.toBe(def.body.recoveryKey); // stored encrypted

    const off = await request(app.getHttpServer())
      .post("/backup-destinations")
      .set("Authorization", `Bearer ${token}`)
      .send({ ...body, name: "opt-out", encryptionEnabled: false })
      .expect(201);
    expect(off.body.encryptionEnabled).toBe(false);
    expect(off.body.recoveryKey).toBeNull();
  });

  it("validates S3 destinations require bucket + creds", async () => {
    await request(app.getHttpServer())
      .post("/backup-destinations")
      .set("Authorization", `Bearer ${token}`)
      .send({ teamId, name: "bad", type: "S3" })
      .expect(400);
  });

  it("backs up to S3 via mc pipe when the database points at the destination", async () => {
    await request(app.getHttpServer())
      .put(`/databases/${dbId}/backup-config`)
      .set("Authorization", `Bearer ${token}`)
      .send({ enabled: false, destinationId: destId })
      .expect(200);

    commands.length = 0;
    const res = await request(app.getHttpServer())
      .post(`/databases/${dbId}/backups`)
      .set("Authorization", `Bearer ${token}`)
      .expect(201);
    expect(res.body.status).toBe("SUCCESS");
    expect(res.body.sizeBytes).toBe("40960"); // parsed from mc stat --json
    await waitForCommand(commands, "mc --quiet pipe");

    const sent = commands.join("\n");
    expect(sent).toContain("mc --quiet pipe tdest/my-bucket/tugra/");
    expect(sent).toContain("MC_HOST_tdest=");
    expect(sent).toContain("gpg"); // destination has encryption enabled
    expect(sent).toContain("pg_dump");
  });

  it("lists destinations for the team", async () => {
    const list = await request(app.getHttpServer())
      .get("/backup-destinations")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(list.body.some((d: { id: string }) => d.id === destId)).toBe(true);
  });
});
