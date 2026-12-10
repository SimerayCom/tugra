import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";

/**
 * 10 Dec 2026 (beta.92 P0): apps taken over from Coolify still join the network Coolify made (named after a Coolify resource id, no Tugra
 * label). Against a real hub + Postgres with a fake agent that records the deploy script: the network is offered to the server only with
 * Tugra's own record for THIS project (a takeover item that is that Coolify resource and became an app of the same team and project), and
 * the script then lets only this project's containers be on it. A record of another project gives the refusal, never an attach.
 */
describe("A network Coolify made, adopted only on Tugra's record for this project (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const email = `adopt-${stamp}@tugra.test`;
  let token = "";
  let userId = "";
  let teamId = "";
  let serverId = "";
  let agent: WebSocket;
  const commands: string[] = [];
  const NET = "t4kkwgcwwc840g0ocskgo00c";
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const http = () => app.getHttpServer();
  const envOf = async (projectName: string) => {
    const p = await request(http()).post("/projects").set(auth()).send({ teamId, name: projectName }).expect(201);
    const env = await prisma.environment.findFirst({ where: { projectId: p.body.id } });
    return env!.id;
  };
  const imageApp = async (name: string, environmentId: string) => {
    const r = await request(http()).post("/apps").set(auth()).send({ name, serverId, source: "IMAGE", image: "nginx:alpine", containerPort: 80, exposeMode: "none", environmentId });
    if (r.status !== 201) throw new Error(`create ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.id as string;
  };
  /** The deploy script the hub sent for this run (the one that names the app's container). */
  const deployScript = async (appId: string): Promise<string> => {
    commands.length = 0;
    await request(http()).post(`/apps/${appId}/deploy`).set(auth()).expect(200);
    return commands.find((c) => c.includes(`tugra_${appId}`) && c.includes(NET)) ?? commands.join("\n----\n");
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    const port = (http().address() as AddressInfo).port;
    const r = await request(http()).post("/auth/register").send({ email, password: "supersecret123", name: "adopt" }).expect(201);
    token = r.body.tokens.accessToken;
    userId = r.body.user.id;
    teamId = (await prisma.membership.findFirst({ where: { userId } }))!.teamId;
    const created = await request(http()).post("/servers").set(auth()).send({ name: "adopt-node", teamId }).expect(201);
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
    await prisma.coolifyTakeover.deleteMany({ where: { serverId } }).catch(() => undefined);
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("the record of THIS project's resource: the script attaches it only with this project's containers on it, and names the record", async () => {
    const envA = await envOf(`proj-a-${stamp}`);
    const api = await imageApp(`api-${stamp}`, envA);
    const gotenberg = await imageApp(`gotenberg-${stamp}`, envA);
    const envB = await envOf(`proj-b-${stamp}`);
    const foreign = await imageApp(`foreign-${stamp}`, envB);
    // the import joined the app to the Coolify service's network; the takeover recorded that service as this project's gotenberg
    await prisma.application.update({ where: { id: api }, data: { networks: [NET] } });
    await prisma.coolifyTakeover.create({ data: { teamId, serverId, actorId: userId, status: "VERIFIED", items: [{ itemRef: `service:srv:${NET}`, appId: gotenberg, name: "gotenberg", state: "switched" }] } });

    const script = await deployScript(api);
    expect(script).toContain(NET);
    expect(script).toContain(`was made by Coolify for this project (takeover`);
    expect(script).toContain(`/tugra_${gotenberg}||`); // this project's members are allowed (exact name, no compose label)
    expect(script).toContain(`/tugra_${api}||`);
    expect(script).not.toContain(`tugra_${foreign}`); // another project's never are
    expect(script).toContain("also holds a container of another project or team, so it was not attached");
    expect(script).toContain("changed before the attach"); // and the check runs again right before the connect
  });

  it("a record that maps the Coolify resource to ANOTHER project's app gives no proof: the script refuses the network", async () => {
    const envC = await envOf(`proj-c-${stamp}`);
    const api2 = await imageApp(`api2-${stamp}`, envC);
    const envD = await envOf(`proj-d-${stamp}`);
    const otherSvc = await imageApp(`othersvc-${stamp}`, envD);
    const NET2 = "e8800gkosk8w0wco8sswckog";
    await prisma.application.update({ where: { id: api2 }, data: { networks: [NET2] } });
    await prisma.coolifyTakeover.create({ data: { teamId, serverId, actorId: userId, status: "VERIFIED", items: [{ itemRef: `service:srv:${NET2}`, appId: otherSvc, name: "othersvc", state: "switched" }] } });
    commands.length = 0;
    await request(http()).post(`/apps/${api2}/deploy`).set(auth()).expect(200);
    const script = commands.find((c) => c.includes(NET2)) ?? "";
    expect(script).toContain(NET2);
    expect(script).toContain("no Tugra takeover record ties it to this project");
    expect(script).not.toContain("was made by Coolify for this project");
  });
});
