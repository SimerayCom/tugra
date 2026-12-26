import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "@tugra/shared";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { CopyListener, copyKey } from "./copy-tunnel";
import { FrontDoor } from "./front-door";

const KEY = copyKey("0123456789abcdef");
const LO = "127.0.0.1";

/** The part of a hub an agent talks to: the real gateway on an HTTP server that is reached through the copies' port only. */
async function leader(epoch: number) {
  const known: Record<string, unknown> = {
    enroll: jest.fn(async () => ({ serverId: "s1", seal: "seal" })),
    grantedCapabilities: jest.fn(async () => ["deploy", "backup"]),
  };
  const servers = new Proxy(known, { get: (t, k: string) => (t[k] ??= jest.fn(async () => undefined)) });
  const server = http.createServer((_req, res) => res.end("ok"));
  const sign = { sign: () => "SIG", publicKeySpkiBase64: "HUBKEY" };
  const gateway = new AgentWsServer({ httpAdapter: { getHttpServer: () => server } } as never, servers as never, {} as never, {} as never, sign as never, {} as never);
  gateway.onApplicationBootstrap();
  const listener = new CopyListener(KEY, epoch, (s) => server.emit("connection", s));
  const port = await listener.listen(0, LO);
  return {
    gateway,
    enroll: known.enroll as jest.Mock,
    target: { host: LO, port, epoch },
    end: async () => {
      listener.close();
      await gateway.onModuleDestroy();
    },
  };
}

/** An agent that enrolls and answers every command. */
function agent(port: number) {
  const ws = new WebSocket(`ws://${LO}:${port}/agent`);
  const ran: string[] = [];
  const closed = new Promise<void>((r) => ws.once("close", () => r()));
  const ready = new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; reqId?: string; command?: string };
      if (msg.type === "challenge") {
        ws.send(JSON.stringify({ type: "enroll", protocol: PROTOCOL_VERSION, token: "t", publicKey: "k", agentVersion: "e2e", hostname: "h", fingerprint: "f", features: [] }));
      } else if (msg.type === "enrolled") resolve();
      else if (msg.type === "command") {
        ran.push(msg.command as string);
        ws.send(JSON.stringify({ type: "command_result", reqId: msg.reqId, exitCode: 0, output: `did ${msg.command}` }));
      }
    });
  });
  return { ws, ran, ready, closed };
}

describe("an agent that is connected to a waiting copy", () => {
  let door: FrontDoor;
  let port: number;
  const open: { end: () => Promise<void> }[] = [];
  beforeEach(async () => {
    door = new FrontDoor(KEY);
    port = await door.listen(0, LO);
  });
  afterEach(async () => {
    await door.close();
    for (const l of open.splice(0)) await l.end();
  });

  it("is online in the copy that runs the hub and runs its commands", async () => {
    const one = await leader(1);
    open.push(one);
    door.setLeader(one.target);
    const a = agent(port);
    await a.ready;
    expect(one.gateway.isOnline("s1")).toBe(true);
    expect(one.enroll).toHaveBeenCalledWith(expect.objectContaining({ observedIp: expect.stringContaining(LO) }));
    await expect(one.gateway.sendCommand("s1", "backup", "backup", 5_000)).resolves.toEqual({ exitCode: 0, output: "did backup" });
    a.ws.close();
    await a.closed;
  });

  it("loses the connection when the leader changes, and the next one reaches the new leader through the same address", async () => {
    const one = await leader(1);
    const two = await leader(2);
    open.push(one, two);
    door.setLeader(one.target);
    const before = agent(port);
    await before.ready;

    door.setLeader(two.target); // the first copy is gone; nothing closed the agent's connection
    await before.closed;
    const after = agent(port);
    await after.ready;
    expect(two.gateway.isOnline("s1")).toBe(true);
    await expect(two.gateway.sendCommand("s1", "deploy", "deploy", 5_000)).resolves.toEqual({ exitCode: 0, output: "did deploy" });
    expect(before.ran).toEqual([]);
    expect(after.ran).toEqual(["deploy"]);
    after.ws.close();
    await after.closed;
  });

  it("is refused with 503 while no copy runs the hub, so it tries its next address", async () => {
    const ws = new WebSocket(`ws://${LO}:${port}/agent`);
    ws.on("error", () => undefined);
    const status = await new Promise((r) => ws.once("unexpected-response", (_req, res) => r(res.statusCode)));
    expect(status).toBe(503);
    ws.terminate();
  });

  it("an open port without a hub behind it is not mistaken for one", async () => {
    const other = http.createServer((_q, s) => s.end("something else"));
    await new Promise<void>((r) => other.listen(0, LO, r));
    door.setLeader({ host: LO, port: (other.address() as AddressInfo).port, epoch: 1 });
    const res = await new Promise<http.IncomingMessage>((r, x) => http.get({ host: LO, port, agent: false }, r).on("error", x));
    res.resume();
    expect(res.statusCode).toBe(503);
    other.closeAllConnections();
    await new Promise((r) => other.close(r));
  }, 15_000);
});
