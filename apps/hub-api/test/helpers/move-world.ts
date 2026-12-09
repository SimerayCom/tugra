import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../../src/app.module";
import { PrismaService } from "../../src/prisma/prisma.service";
import { AGENT_FEATURE_HUB_ORIGIN_ENV } from "@tugra/shared";
import { AgentWsServer } from "../../src/agent-gateway/agent-ws.server";

/**
 * A real hub (Nest, HTTP, Prisma, Postgres) with two servers whose agents are fakes. The fake agent answers each command by the markers the
 * hub's own scripts carry (the same markers the hub parses), so everything between the HTTP request and the agent is the product's code.
 * Every command is recorded (server, capability, script); a command no responder knows is answered with success and nothing, and listed.
 */
export interface Sent {
  serverId: string;
  cap: string;
  script: string;
}
export type Responder = (serverId: string, script: string, cap: string, world: World) => { exitCode: number; output: string } | undefined | Promise<{ exitCode: number; output: string } | undefined>;

export interface World {
  app: INestApplication;
  prisma: PrismaService;
  token: string;
  teamId: string;
  userId: string;
  s1: string;
  s2: string;
  sent: Sent[];
  unhandled: Sent[];
  /** Extra responders, asked first (a test's own scenario). */
  responders: Responder[];
  /** While set, every command that is not a read-only probe waits for it (a move held in flight). */
  hold: Promise<void> | null;
  auth(): { Authorization: string };
  http(): ReturnType<typeof request>;
  close(): Promise<void>;
}

const PROBE_MARKERS = ["TUGRA_FIT_END", "TUGRA_PROBE_END", "TUGRA_DISK_END"];

/** The answer of a healthy, empty host to the read-only probes of the move preflights. */
export function probeAnswer(script: string): { exitCode: number; output: string } | undefined {
  if (script.includes("TUGRA_FIT_END")) {
    const out: string[] = ["TUGRA_FIT_DOCKER 27.3.1", "TUGRA_FIT_ARCH amd64"];
    for (const t of new Set([...script.matchAll(/echo "TUGRA_FIT_TOOL (\S+) 1"/g)].map((m) => m[1]))) out.push(`TUGRA_FIT_TOOL ${t} 1`);
    if (script.includes("TUGRA_FIT_RUNNING")) out.push("TUGRA_FIT_RUNNING NONE");
    for (const m of script.matchAll(/TUGRA_FIT_IMG (\S+) \$o"/g)) out.push(`TUGRA_FIT_IMG ${m[1]} ABSENT`);
    for (const m of script.matchAll(/echo "TUGRA_FIT_REG (\S+) \$\(/g)) out.push(`TUGRA_FIT_REG ${m[1]} OK`);
    if (/^net_check hub /m.test(script) || script.includes("TUGRA_FIT_NET hub")) out.push("TUGRA_FIT_NET hub 200 0");
    for (const m of script.matchAll(/^net_check (?!hub )(\S+) /gm)) out.push(`TUGRA_FIT_NET ${m[1]} 200 0`);
    out.push("TUGRA_FIT_END");
    return { exitCode: 0, output: out.join("\n") + "\n" };
  }
  if (script.includes("TUGRA_PROBE_END")) {
    const out = ["TUGRA_DF /var/lib/docker 900000000 1", "TUGRA_DF /etc/tugra/app-moves 900000000 2"];
    for (const t of ["curl", "split", "sha256sum", "gzip", "helper"]) out.push(`TUGRA_TOOL ${t} 1`);
    for (const m of new Set([...script.matchAll(/echo "TUGRA_VOL (\S+) ABSENT"/g)].map((x) => x[1]))) out.push(`TUGRA_VOL ${m} ABSENT`);
    out.push("TUGRA_PORT 22");
    for (const m of new Set([...script.matchAll(/echo "TUGRA_HOSTPATH (\S+) /g)].map((x) => x[1]))) out.push(`TUGRA_HOSTPATH ${m} 1`);
    out.push("TUGRA_PROBE_END");
    return { exitCode: 0, output: out.join("\n") + "\n" };
  }
  if (script.includes("TUGRA_DISK_END")) {
    const out = ["TUGRA_DISK_DF /var/lib/docker 900000000 1", "TUGRA_DISK_DF /etc/tugra/app-moves 900000000 2"];
    for (const m of new Set([...script.matchAll(/echo "TUGRA_DISK_VOL (\S+) ABSENT"/g)].map((x) => x[1]))) out.push(`TUGRA_DISK_VOL ${m} EXISTS 1024`);
    out.push("TUGRA_DISK_END");
    return { exitCode: 0, output: out.join("\n") + "\n" };
  }
  return undefined;
}

export async function bootWorld(tag: string): Promise<World> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication();
  const prisma = app.get(PrismaService);
  const agent = app.get(AgentWsServer);
  const world = { app, prisma, sent: [], unhandled: [], responders: [], hold: null } as unknown as World;

  jest.spyOn(agent, "isOnline").mockReturnValue(true);
  // the legacy command path (no durable dispatch journal): only the hub-origin feature the move preflight asks about is claimed
  jest.spyOn(agent, "agentSupports").mockImplementation((_id: string, feature: string) => feature === AGENT_FEATURE_HUB_ORIGIN_ENV);
  jest.spyOn(agent, "sendCommand").mockImplementation((async (serverId: string, script: string, cap: string) => {
    const rec: Sent = { serverId, cap, script };
    world.sent.push(rec);
    const isProbe = PROBE_MARKERS.some((m) => script.includes(m));
    if (!isProbe && world.hold) await world.hold;
    for (const r of world.responders) {
      const a = await r(serverId, script, cap, world);
      if (a) return a;
    }
    const p = probeAnswer(script);
    if (p) return p;
    world.unhandled.push(rec);
    return { exitCode: 0, output: "" };
  }) as never);

  await app.listen(0);
  const email = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const reg = await request(app.getHttpServer()).post("/auth/register").send({ email, password: "supersecret123", name: "M" }).expect(201);
  world.token = reg.body.tokens.accessToken;
  world.userId = reg.body.user.id;
  world.teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;
  const auth = () => ({ Authorization: `Bearer ${world.token}` });
  world.auth = auth;
  world.http = () => request(app.getHttpServer());
  const mk = async (name: string, ip: string): Promise<string> => {
    const id = (await world.http().post("/servers").set(auth()).send({ name, teamId: world.teamId }).expect(201)).body.server.id as string;
    await prisma.server.update({ where: { id }, data: { status: "ONLINE", agentVersion: "0.1.0-beta.89", arch: "amd64", publicIp: ip, capabilities: ["deploy", "backup", "database", "schedule", "proxy", "files", "terminal"], memTotalBytes: BigInt(16 * 1024 ** 3), cpuCores: 4 } });
    return id;
  };
  world.s1 = await mk("node-a", "1.2.3.4");
  world.s2 = await mk("node-b", "5.6.7.8");
  world.close = async () => {
    await prisma.projectMove.deleteMany({ where: { teamId: world.teamId } }).catch(() => undefined);
    await prisma.appMove.deleteMany({ where: { teamId: world.teamId } }).catch(() => undefined);
    await prisma.team.deleteMany({ where: { id: world.teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  };
  return world;
}

/** A project with the given environments, created through the HTTP API; returns ids by environment name. */
export async function makeProject(w: World, name: string, envNames: string[] = []): Promise<{ projectId: string; envs: Record<string, string> }> {
  const p = (await w.http().post("/projects").set(w.auth()).send({ name, teamId: w.teamId }).expect(201)).body;
  const projectId = p.id as string;
  for (const n of envNames) await w.http().post(`/projects/${projectId}/environments`).set(w.auth()).send({ name: n }).expect(201);
  const envs: Record<string, string> = {};
  for (const e of await w.prisma.environment.findMany({ where: { projectId } })) envs[e.name] = e.id;
  return { projectId, envs };
}

/** An image app on a server, in an environment, created through the HTTP API; its status is set directly (no deploy runs in these tests). */
export async function makeApp(w: World, name: string, serverId: string, environmentId: string, over: Record<string, unknown> = {}): Promise<string> {
  const id = (await w.http().post("/apps").set(w.auth()).send({ name, serverId, environmentId, image: "nginx:alpine" }).expect(201)).body.id as string;
  await w.prisma.application.update({ where: { id }, data: { status: "RUNNING", ...over } as never });
  return id;
}
