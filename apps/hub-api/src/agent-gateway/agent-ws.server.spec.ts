import { ForbiddenException, HttpException, ServiceUnavailableException } from "@nestjs/common";
import { canonicalCommand, canonicalCommandSensitive, canonicalOp, canonicalCoolifySecrets, canonicalLogDrains, canonicalFs2, fs2RequiredCapabilities, canonicalHubEndpoints, canonicalHubProof, canonicalCoolifySsh, COMMAND_STATE_BUSY } from "@tugra/shared";
import { FsRemoteException } from "../files/fs-errors";
import { AgentWsServer, CoolifySecretsRemoteException, MAX_AGENT_FEATURES } from "./agent-ws.server";
import { leaderFence } from "../ha/leader-fence";
import { AgentCommandTimeoutException, AgentDisconnectedException, AgentOfflineException, AgentUpdateRequiredException } from "./agent-offline.exception";

/**
 * Unit-level coverage of command/log/result correlation. The full agent
 * round-trip (real WebSocket) is exercised by the e2e suites.
 */
const hubSign = { sign: jest.fn().mockReturnValue("SIG"), publicKeySpkiBase64: "HUBKEY" } as any;

// sendCommand awaits the hub-side capability grant check (a DB read) before it signs + sends,
// so flush the microtask/macrotask queue before asserting on the outbound message.
const flush = () => new Promise((r) => setImmediate(r));

const ALL_CAPS = ["deploy", "database", "backup", "cleanup", "bulk", "terminal", "schedule", "patch", "logs"];

function harness() {
  const servers = { markOffline: jest.fn(), markOnline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(ALL_CAPS), touch: jest.fn() } as any;
  const metrics = { ingest: jest.fn() } as any;
  const containerMetrics = { ingest: jest.fn() } as any;
  const server = new AgentWsServer({} as any, servers, metrics, containerMetrics, hubSign, {} as any);
  const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any; // 1 === WebSocket.OPEN
  (server as any).state.set(socket, { nonce: "n", serverId: "s1", authed: true, features: new Set() });
  (server as any).sockets.set("s1", socket);
  const lastSent = () => JSON.parse(socket.send.mock.calls.at(-1)![0]);
  const deliver = (msg: object) => (server as any).onMessage(socket, JSON.stringify(msg));
  return { server, socket, lastSent, deliver, metrics, containerMetrics, servers };
}

describe("AgentWsServer command streaming", () => {
  it("routes command_log chunks to the sendCommand onChunk callback", async () => {
    const { server, lastSent, deliver } = harness();
    const chunks: string[] = [];
    const p = server.sendCommand("s1", "echo hi", "deploy", 5000, (c) => chunks.push(c));
    await flush();
    const sent = lastSent();
    expect(sent.type).toBe("command");
    expect(sent.capability).toBe("deploy");
    expect(sent.timeoutMs).toBe(5000); // per-command timeout sent to the agent
    const reqId = sent.reqId;

    await deliver({ type: "command_log", reqId, chunk: "building…\n" });
    await deliver({ type: "command_log", reqId, chunk: "done\n" });
    expect(chunks).toEqual(["building…\n", "done\n"]);

    await deliver({ type: "command_result", reqId, exitCode: 0, output: "ok" });
    await expect(p).resolves.toEqual({ exitCode: 0, output: "ok" });
  });

  it("exposes the reqId via onStart and cancels it with a signed command_cancel", async () => {
    const { server, socket, lastSent, deliver } = harness();
    let startedReqId = "";
    const p = server.sendCommand("s1", "sleep 99", "deploy", 5000, undefined, (reqId) => { startedReqId = reqId; });
    await flush();
    const sent = lastSent();
    expect(sent.type).toBe("command");
    expect(startedReqId).toBe(sent.reqId); // onStart got the same reqId that went on the wire

    server.cancelCommand("s1", startedReqId);
    const cancelMsg = JSON.parse(socket.send.mock.calls.at(-1)![0]);
    expect(cancelMsg.type).toBe("command_cancel");
    expect(cancelMsg.reqId).toBe(startedReqId);
    expect(cancelMsg.sig).toBe("SIG"); // signOutbound stamped canonicalCommandCancel

    // The agent kills the process group → command_result (non-zero) → the original promise resolves.
    await deliver({ type: "command_result", reqId: startedReqId, exitCode: 137, output: "killed" });
    await expect(p).resolves.toEqual({ exitCode: 137, output: "killed" });
  });

  it("sends nothing to an agent once this hub copy lost its lease", async () => {
    const { server, socket } = harness();
    const lost = jest.fn();
    leaderFence.arm(() => false, lost);
    try {
      const settled = jest.fn(); // no failure either: a deploy marked as failed here may be running fine under the next copy
      void server.sendCommand("s1", "echo hi", "deploy", 5000).then(settled, settled);
      server.sendToAgent("s1", { type: "capabilities", capabilities: [] });
      await flush();
      expect(settled).not.toHaveBeenCalled();
    } finally {
      leaderFence.disarm();
    }
    expect(socket.send).not.toHaveBeenCalled();
    expect(lost).toHaveBeenCalled();
  });

  it("cancelCommand is a no-op when the agent is offline (no throw)", () => {
    const { server } = harness();
    expect(() => server.cancelCommand("nope", "r1")).not.toThrow();
  });

  it("sendCommand throws a typed AgentOfflineException (503) when the agent is offline — an HTTP-reached caller gets a clean 503, not a masked 500", async () => {
    const { server } = harness(); // only "s1" is registered
    const err = await server.sendCommand("ghost", "echo hi", "deploy", 5000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentOfflineException);
    expect(err).toBeInstanceOf(ServiceUnavailableException); // subclass → existing 503 pre-check assertions still hold
    expect(err).toBeInstanceOf(Error); // still an Error → schedulers' .catch and message-reading runners unaffected
    expect((err as AgentOfflineException).getStatus()).toBe(503);
    expect((err as AgentOfflineException).message).toMatch(/offline/); // keeps the substring the /offline/ tests match
  });

  it("refuses to sign a command for a capability the server hasn't granted", async () => {
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(["deploy", "database"]) } as any;
    const server = new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (server as any).sockets.set("s1", socket);
    // "terminal" is not in the granted set → rejected BEFORE any signing/send
    await expect(server.sendCommand("s1", "sh", "terminal", 5000)).rejects.toThrow(/not granted/);
    expect(socket.send).not.toHaveBeenCalled();
    // a granted capability goes through
    server.sendCommand("s1", "deploy.sh", "deploy", 5000).catch(() => undefined);
    await flush();
    expect(socket.send).toHaveBeenCalled();
  });

  it("fail-safe: an empty grant denies every capability (never means 'all')", async () => {
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue([]) } as any;
    const server = new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (server as any).sockets.set("s1", socket);
    await expect(server.sendCommand("s1", "deploy.sh", "deploy", 5000)).rejects.toThrow(/not granted/);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("swallows command_log for an unknown reqId", async () => {
    const { deliver } = harness();
    await expect(deliver({ type: "command_log", reqId: "bogus", chunk: "x" })).resolves.toBeUndefined();
  });

  it("stops delivering chunks after the result arrives (listener cleaned up)", async () => {
    const { server, lastSent, deliver } = harness();
    const chunks: string[] = [];
    const p = server.sendCommand("s1", "echo", "deploy", 5000, (c) => chunks.push(c));
    await flush();
    const reqId = lastSent().reqId;
    await deliver({ type: "command_result", reqId, exitCode: 0, output: "ok" });
    await p;
    await deliver({ type: "command_log", reqId, chunk: "late" });
    expect(chunks).toEqual([]);
  });

  it("rejects pending commands when the agent disconnects mid-stream", async () => {
    const { server } = harness();
    const p = server.sendCommand("s1", "sleep 999", "deploy", 300_000, () => undefined);
    await flush();
    (server as any).rejectPendingFor("s1");
    await expect(p).rejects.toThrow(/disconnected/);
    expect((server as any).chunkListeners.size).toBe(0);
    expect((server as any).pending.size).toBe(0);
  });
});

describe("AgentWsServer terminal relay", () => {
  it("forwards term_output/term_exit to the terminal delegate", async () => {
    const { server, deliver } = harness();
    const delegate = { handleAgentTerminal: jest.fn(), handleServerDisconnect: jest.fn() };
    server.setTerminalDelegate(delegate);
    const out = { type: "term_output", sessionId: "x", data: "aGk=" };
    await deliver(out);
    expect(delegate.handleAgentTerminal).toHaveBeenCalledWith("s1", out);
    const exit = { type: "term_exit", sessionId: "x", exitCode: 0 };
    await deliver(exit);
    expect(delegate.handleAgentTerminal).toHaveBeenCalledWith("s1", exit);
  });

  it("signs outbound command messages with the hub key", async () => {
    const { server, lastSent } = harness();
    // never resolved here → guard the unhandled rejection AND clear the pending
    // timeout timer so it can't fire after the suite (this crashed CI).
    server.sendCommand("s1", "echo hi", "deploy", 5000).catch(() => undefined);
    await flush();
    const sent = lastSent();
    expect(sent.type).toBe("command");
    expect(sent.sig).toBe("SIG"); // signOutbound attached the hub signature
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (server as any).rejectPendingFor("s1");
  });

  it("sendToAgent returns true when online, false when offline", () => {
    const { server } = harness();
    expect(server.sendToAgent("s1", { type: "term_close", sessionId: "x" })).toBe(true);
    expect(server.sendToAgent("ghost", { type: "term_close", sessionId: "x" })).toBe(false);
  });

  it("isOnline reflects connected agents", () => {
    const { server } = harness();
    expect(server.isOnline("s1")).toBe(true);
    expect(server.isOnline("ghost")).toBe(false);
  });

  describe("sendAgentUpdate", () => {
    it("signs + sends an agent_update when the deploy capability is granted", async () => {
      const { server, lastSent } = harness();
      const ok = await server.sendAgentUpdate("s1", "0.2.0", "ghcr.io/simeraycom/tugra-agent:0.2.0", "abc123");
      expect(ok).toBe(true);
      const sent = lastSent();
      expect(sent.type).toBe("agent_update");
      expect(sent).toMatchObject({
        targetVersion: "0.2.0",
        image: "ghcr.io/simeraycom/tugra-agent:0.2.0",
        sha256: "abc123",
        capability: "deploy",
        sig: "SIG", // signOutbound stamped the hub signature over canonicalAgentUpdate
      });
      expect(typeof sent.reqId).toBe("string");
    });

    it("returns false (no send) when the deploy capability is not granted (fail-closed)", async () => {
      const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(["logs"]) } as any;
      const server = new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, {} as any);
      const socket = { readyState: 1, send: jest.fn() } as any;
      (server as any).sockets.set("s1", socket);
      expect(await server.sendAgentUpdate("s1", "0.2.0", "img", "sha")).toBe(false);
      expect(socket.send).not.toHaveBeenCalled();
    });

    it("returns false when the agent is offline", async () => {
      const { server } = harness();
      expect(await server.sendAgentUpdate("ghost", "0.2.0", "img", "sha")).toBe(false);
    });
  });
});

describe("AgentWsServer live container-log streams", () => {
  it("signs log_start (canonicalLogStart) and sends it after the capability check", async () => {
    const { server, lastSent } = harness();
    const listener = { onChunk: jest.fn(), onExit: jest.fn() };
    const streamId = await server.startLogStream("s1", { target: "tugra_app1", tail: 200, follow: true, since: "1h", search: "err" }, listener);
    const sent = lastSent();
    expect(sent.type).toBe("log_start");
    expect(sent.streamId).toBe(streamId);
    expect(sent.target).toBe("tugra_app1");
    expect(sent.tail).toBe(200);
    expect(sent.follow).toBe(true);
    expect(sent.since).toBe("1h"); // threaded into the outbound message
    expect(sent.search).toBe("err");
    expect(sent.capability).toBe("logs");
    expect(sent.sig).toBe("SIG"); // signOutbound stamped the log_start signature
  });

  it("defaults omitted since/search to '' in the outbound message", async () => {
    const { server, lastSent } = harness();
    await server.startLogStream("s1", { target: "c", tail: 50, follow: false }, { onChunk: jest.fn(), onExit: jest.fn() });
    const sent = lastSent();
    expect(sent.since).toBe("");
    expect(sent.search).toBe("");
  });

  it("refuses to start a log stream when the 'logs' capability is not granted", async () => {
    // A server whose granted set excludes "logs".
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(["deploy"]) } as any;
    const s2 = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, hubSign, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (s2 as any).sockets.set("s1", socket);
    await expect(
      s2.startLogStream("s1", { target: "c", tail: 1, follow: true }, { onChunk: jest.fn(), onExit: jest.fn() }),
    ).rejects.toThrow(/logs/);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("routes log_chunk/log_exit to the matching streamId listener (isolation)", async () => {
    const { server, deliver } = harness();
    const a = { onChunk: jest.fn(), onExit: jest.fn() };
    const b = { onChunk: jest.fn(), onExit: jest.fn() };
    const idA = await server.startLogStream("s1", { target: "a", tail: 1, follow: true }, a);
    const idB = await server.startLogStream("s1", { target: "b", tail: 1, follow: true }, b);
    await deliver({ type: "log_chunk", streamId: idA, chunk: "for-a" });
    expect(a.onChunk).toHaveBeenCalledWith("for-a");
    expect(b.onChunk).not.toHaveBeenCalled();
    await deliver({ type: "log_exit", streamId: idB, exitCode: 0 });
    expect(b.onExit).toHaveBeenCalledWith(0);
    expect(a.onExit).not.toHaveBeenCalled();
  });

  it("ends live log streams for a server on disconnect (onExit -1) and drops the listener", async () => {
    const { server } = harness();
    const listener = { onChunk: jest.fn(), onExit: jest.fn() };
    const id = await server.startLogStream("s1", { target: "c", tail: 1, follow: true }, listener);
    (server as any).failLogStreamsFor("s1");
    expect(listener.onExit).toHaveBeenCalledWith(-1);
    expect((server as any).logListeners.has(id)).toBe(false);
  });

  it("ends the stream at once if the agent drops during the capability await (no 30-min listener leak)", async () => {
    let resolveCaps!: (v: string[]) => void;
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn(() => new Promise<string[]>((r) => (resolveCaps = r))) } as any;
    const s = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, hubSign, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (s as any).sockets.set("s1", socket);
    const listener = { onChunk: jest.fn(), onExit: jest.fn() };
    const p = s.startLogStream("s1", { target: "c", tail: 1, follow: true }, listener);
    (s as any).sockets.delete("s1"); // agent flaps offline mid-await
    resolveCaps(["logs"]);
    await p;
    expect(socket.send).not.toHaveBeenCalled(); // delivery failed
    expect(listener.onExit).toHaveBeenCalledWith(-1); // stream ended immediately, not after 30 min
    expect((s as any).logListeners.size).toBe(0);
  });
});

describe("AgentWsServer file ops", () => {
  // A server whose granted set includes "files" (default-off capability).
  function fsHarness(caps: string[] = [...ALL_CAPS, "files"]) {
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(caps) } as any;
    const server = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, hubSign, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(socket, { nonce: "n", serverId: "s1", authed: true });
    (server as any).sockets.set("s1", socket);
    const lastSent = () => JSON.parse(socket.send.mock.calls.at(-1)![0]);
    const deliver = (msg: object) => (server as any).onMessage(socket, JSON.stringify(msg));
    return { server, socket, lastSent, deliver };
  }

  it("signs fs_req (canonicalFs) and resolves on fs_result", async () => {
    const { server, lastSent, deliver } = fsHarness();
    const p = server.sendFsReq("s1", "list", "tugra_appv_x_data", "sub/dir");
    await flush();
    const sent = lastSent();
    expect(sent.type).toBe("fs_req");
    expect(sent.op).toBe("list");
    expect(sent.volume).toBe("tugra_appv_x_data");
    expect(sent.path).toBe("sub/dir");
    expect(sent.capability).toBe("files");
    expect(sent.sig).toBe("SIG"); // signOutbound stamped canonicalFs
    await deliver({ type: "fs_result", reqId: sent.reqId, ok: true, entries: [{ name: "a", type: "file", size: 1, mode: "rw-r--r--", mtime: 2 }], truncated: true });
    await expect(p).resolves.toEqual({ entries: [{ name: "a", type: "file", size: 1, mode: "rw-r--r--", mtime: 2 }], truncated: true });
  });

  it("rejects when the fs_result reports an error", async () => {
    const { server, lastSent, deliver } = fsHarness();
    const p = server.sendFsReq("s1", "list", "tugra_appv_x_data", "");
    await flush();
    await deliver({ type: "fs_result", reqId: lastSent().reqId, ok: false, error: "not a directory" });
    await expect(p).rejects.toThrow(/not a directory/);
  });

  it("refuses to sign fs_req when 'files' is not granted (fail-closed, default-off)", async () => {
    const { server, socket } = fsHarness(ALL_CAPS); // ALL_CAPS deliberately excludes "files"
    await expect(server.sendFsReq("s1", "list", "tugra_appv_x_data", "")).rejects.toThrow(/not granted/);
    expect(socket.send).not.toHaveBeenCalled();
  });

  it("rejects when the agent is offline", async () => {
    const { server } = fsHarness();
    await expect(server.sendFsReq("ghost", "list", "v", "")).rejects.toThrow(/offline/);
    // Typed so an HTTP-reached caller (GET /apps/:id/files) surfaces a clean 503, not a masked 500.
    const err = await server.sendFsReq("ghost", "list", "v", "").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentOfflineException);
    expect((err as AgentOfflineException).getStatus()).toBe(503);
  });

  it("ignores an fs_result whose serverId doesn't match the pending request (cross-agent isolation)", async () => {
    const { server, lastSent, deliver } = fsHarness();
    const p = server.sendFsReq("s1", "list", "v", "");
    await flush();
    const reqId = lastSent().reqId;
    // A reply arriving on a DIFFERENT authed socket must not resolve s1's pending op.
    const other = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(other, { nonce: "n", serverId: "s2", authed: true });
    await (server as any).onMessage(other, JSON.stringify({ type: "fs_result", reqId, ok: true, entries: [] }));
    expect((server as any).fsPending.has(reqId)).toBe(true); // still pending — foreign reply ignored
    // the legitimate reply resolves it
    await deliver({ type: "fs_result", reqId, ok: true, entries: [], truncated: false });
    await expect(p).resolves.toEqual({ entries: [], truncated: false });
  });

  it("rejects a pending fs op when the agent disconnects", async () => {
    const { server } = fsHarness();
    const p = server.sendFsReq("s1", "list", "v", "");
    await flush();
    (server as any).rejectPendingFor("s1");
    await expect(p).rejects.toThrow(/disconnected/);
    expect((server as any).fsPending.size).toBe(0);
  });
});

describe("AgentWsServer container metrics ingest", () => {
  const batch = {
    type: "container_metrics",
    ts: 1_700_000_000_000,
    samples: [{ id: "abc", name: "web", cpu: 1, memUsed: 1, memTotal: 2, memPct: 50, netRx: 0, netTx: 0, blkRead: 0, blkWrite: 0 }],
  };

  it("ingests a container_metrics batch from an authed agent", async () => {
    const { deliver, containerMetrics } = harness();
    await deliver(batch);
    expect(containerMetrics.ingest).toHaveBeenCalledWith("s1", expect.objectContaining({ type: "container_metrics", ts: batch.ts }));
  });

  it("rejects container_metrics from an unauthed socket (never ingests)", async () => {
    const { server, socket, containerMetrics } = harness();
    (server as any).state.set(socket, { nonce: "n", authed: false }); // no serverId, not authed
    await (server as any).onMessage(socket, JSON.stringify(batch));
    expect(containerMetrics.ingest).not.toHaveBeenCalled();
  });
});

describe("AgentWsServer capability delivery (agent fail-closed)", () => {
  it("seeds the agent's allowlist by putting the granted set in the enrolled payload", async () => {
    const servers = {
      markOffline: jest.fn(), healOnline: jest.fn(),
      enroll: jest.fn().mockResolvedValue({ serverId: "s1", seal: "SEAL" }),
      grantedCapabilities: jest.fn().mockResolvedValue(["deploy", "backup"]),
    } as any;
    const server = new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (server as any).state.set(socket, { nonce: "n", authed: false });
    await (server as any).onMessage(socket, JSON.stringify({ type: "enroll", protocol: 2, token: "t", publicKey: "pk", agentVersion: "1", hostname: "h" }));
    const sent = JSON.parse(socket.send.mock.calls.at(-1)![0]);
    expect(sent.type).toBe("enrolled");
    expect(sent.capabilities).toEqual(["deploy", "backup"]);
  });

  it("registers a pusher that live-sends the granted set as a 'capabilities' message", () => {
    const setCapabilityPusher = jest.fn();
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), setCapabilityPusher, setTeamChangeListener: jest.fn() } as any;
    const fakeHttp = { on: jest.fn() };
    const httpAdapterHost = { httpAdapter: { getHttpServer: () => fakeHttp } } as any;
    const server = new AgentWsServer(httpAdapterHost, servers, {} as any, {} as any, hubSign, {} as any);
    server.onApplicationBootstrap();
    expect(setCapabilityPusher).toHaveBeenCalledTimes(1);
    // The registered pusher forwards to the connected agent as an unsigned "capabilities" message.
    const socket = { readyState: 1, send: jest.fn() } as any;
    (server as any).sockets.set("s1", socket);
    (setCapabilityPusher.mock.calls[0][0] as (id: string, caps: string[]) => void)("s1", ["deploy"]);
    expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toEqual({ type: "capabilities", capabilities: ["deploy"] });
    void server.onModuleDestroy(); // close the WS server created by bootstrap (no lingering handle)
  });
});

describe("AgentWsServer hub endpoint list + identity proof (hub_endpoints_v1)", () => {
  const signing = { sign: jest.fn((m: string) => `SIG(${m})`), publicKeySpkiBase64: "HUBKEY" } as any;
  function ws(servers: Record<string, unknown> = {}) {
    const svc = {
      markOffline: jest.fn(), healOnline: jest.fn(), markOnline: jest.fn(),
      enroll: jest.fn().mockResolvedValue({ serverId: "s1", seal: "SEAL" }),
      authenticate: jest.fn().mockResolvedValue("ok"),
      grantedCapabilities: jest.fn().mockResolvedValue(["deploy"]),
      ...servers,
    } as any;
    const server = new AgentWsServer({} as any, svc, {} as any, {} as any, signing, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(socket, { nonce: "chal-1", authed: false, features: new Set() });
    const sent = () => socket.send.mock.calls.map((c: [string]) => JSON.parse(c[0]));
    return { server, socket, sent, deliver: (m: object) => (server as any).onMessage(socket, JSON.stringify(m)) };
  }
  const NONCE = "agent-nonce-0123456789abcdef";
  const authMsg = (extra: object = {}) => ({ type: "auth", protocol: 2, serverId: "s1", signature: "x", agentVersion: "1.0.0", ...extra });
  const enrollMsg = (extra: object = {}) => ({ type: "enroll", protocol: 2, token: "t", publicKey: "pk", agentVersion: "1.0.0", hostname: "h", ...extra });

  it("auth_ok tells the agent this hub counts each traffic window id once (so the agent may resend one it is not sure arrived)", async () => {
    const { deliver, sent } = ws();
    await deliver(authMsg({ hubNonce: NONCE }));
    const ok = sent().find((m: any) => m.type === "auth_ok");
    expect(ok.hubFeatures).toContain("traffic_window_ids");
  });

  it("auth_ok carries a hubProof over (the challenge, the agent's nonce) — fresh per connection", async () => {
    const { deliver, sent } = ws();
    await deliver(authMsg({ hubNonce: NONCE }));
    const ok = sent().find((m: any) => m.type === "auth_ok");
    expect(ok.hubKey).toBe("HUBKEY");
    expect(ok.hubProof).toBe(`SIG(${canonicalHubProof("chal-1", NONCE)})`);
  });

  it("enrolled carries it too, so the very first connection can already be proven", async () => {
    const { deliver, sent } = ws();
    await deliver(enrollMsg({ hubNonce: NONCE }));
    expect(sent().find((m: any) => m.type === "enrolled").hubProof).toBe(`SIG(${canonicalHubProof("chal-1", NONCE)})`);
  });

  it("an older agent (no / malformed hubNonce) gets the reply exactly as before — no proof field at all", async () => {
    for (const extra of [{}, { hubNonce: "short" }, { hubNonce: "x".repeat(200) }, { hubNonce: 5 }]) {
      const { deliver, sent } = ws();
      await deliver(authMsg(extra));
      expect(sent().find((m: any) => m.type === "auth_ok")).not.toHaveProperty("hubProof");
    }
  });

  it("calls the endpoint hook after EVERY successful auth/enroll with the authenticated server id", async () => {
    const onConnect = jest.fn();
    const a = ws();
    a.server.setHubEndpointsHooks({ onConnect, onState: jest.fn() });
    await a.deliver(authMsg());
    expect(onConnect).toHaveBeenCalledWith("s1");
    const b = ws();
    b.server.setHubEndpointsHooks({ onConnect, onState: jest.fn() });
    await b.deliver(enrollMsg());
    expect(onConnect).toHaveBeenCalledTimes(2);
    const bad = ws({ authenticate: jest.fn().mockResolvedValue("bad") });
    bad.server.setHubEndpointsHooks({ onConnect, onState: jest.fn() });
    await bad.deliver(authMsg());
    expect(onConnect).toHaveBeenCalledTimes(2); // an unauthenticated peer triggers nothing
  });

  it("hub_endpoint_state is delivered with the AUTHENTICATED server id (never one from the body), and ignored before auth", async () => {
    const onState = jest.fn();
    const h = harness();
    h.server.setHubEndpointsHooks({ onConnect: jest.fn(), onState });
    await h.deliver({ type: "hub_endpoint_state", serverId: "someone-else", rev: 1, active: "wss://a/agent", primary: "wss://a/agent", accepted: true });
    expect(onState).toHaveBeenCalledWith("s1", expect.objectContaining({ active: "wss://a/agent" }));
    const raw = ws();
    raw.server.setHubEndpointsHooks({ onConnect: jest.fn(), onState });
    onState.mockClear();
    await raw.deliver({ type: "hub_endpoint_state", rev: 1, active: "x", primary: "y", accepted: true });
    expect(onState).not.toHaveBeenCalled();
  });

  it("signs hub_endpoints with canonicalHubEndpoints (server id inside the signature); works without a hook registered", () => {
    const h = harness();
    const server = new AgentWsServer({} as any, {} as any, {} as any, {} as any, signing, {} as any);
    const socket = { readyState: 1, send: jest.fn() } as any;
    (server as any).sockets.set("s1", socket);
    const json = '[{"url":"wss://new.example.com/agent"}]';
    expect(server.sendToAgent("s1", { type: "hub_endpoints", serverId: "s1", rev: 42, endpointsJson: json })).toBe(true);
    const m = JSON.parse(socket.send.mock.calls.at(-1)![0]);
    expect(m.sig).toBe(`SIG(${canonicalHubEndpoints("s1", 42, json)})`);
    expect(m.sig).not.toBe(`SIG(${canonicalHubEndpoints("s2", 42, json)})`); // bound to the server
    expect(h.server.connectedServerIds()).toEqual(["s1"]);
  });
});

describe("AgentWsServer keepalive sweep (half-open detection)", () => {
  const makeServer = () =>
    new AgentWsServer({} as any, { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn(), touch: jest.fn() } as any, {} as any, {} as any, hubSign, {} as any);

  it("one missed pong is tolerated (a path blip), the second in a row closes the socket", () => {
    const server = makeServer();
    (server as any).logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    const s = { terminate: jest.fn(), ping: jest.fn() } as any;
    (server as any).state.set(s, { nonce: "n", authed: true, serverId: "far", isAlive: false });
    (server as any).wss = { clients: new Set([s]) };
    (server as any).keepaliveSweep(); // first miss: ping again, keep it
    expect(s.terminate).not.toHaveBeenCalled();
    expect(s.ping).toHaveBeenCalledTimes(1);
    (server as any).keepaliveSweep(); // second miss in a row: dead or half-open
    expect(s.terminate).toHaveBeenCalled();
    expect((server as any).logger.warn).toHaveBeenCalledWith(expect.stringContaining("far"));
  });

  it("a pong between misses resets the count", () => {
    const server = makeServer();
    const s = { terminate: jest.fn(), ping: jest.fn() } as any;
    (server as any).state.set(s, { nonce: "n", authed: true, serverId: "x", isAlive: false, missedPongs: 1 });
    (server as any).wss = { clients: new Set([s]) };
    (server as any).state.get(s).isAlive = true; // the pong handler
    (server as any).state.get(s).missedPongs = 0;
    (server as any).keepaliveSweep();
    (server as any).keepaliveSweep(); // one miss only
    expect(s.terminate).not.toHaveBeenCalled();
  });

  it("terminates a socket that missed its pongs (dead/half-open) and pings a live one", () => {
    const server = makeServer();
    (server as any).logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    const dead = { terminate: jest.fn(), ping: jest.fn() } as any;
    const live = { terminate: jest.fn(), ping: jest.fn() } as any;
    (server as any).state.set(dead, { nonce: "n", authed: true, serverId: "d", isAlive: false, missedPongs: 1 });
    (server as any).state.set(live, { nonce: "n", authed: true, serverId: "l", isAlive: true });
    (server as any).wss = { clients: new Set([dead, live]) };
    (server as any).keepaliveSweep();
    expect(dead.terminate).toHaveBeenCalled();
    expect(dead.ping).not.toHaveBeenCalled();
    expect(live.terminate).not.toHaveBeenCalled();
    expect(live.ping).toHaveBeenCalled();
    expect((server as any).state.get(live).isAlive).toBe(false); // now pending the next pong
  });

  it("a socket whose pong arrived between sweeps survives (never terminated)", () => {
    const server = makeServer();
    const s = { terminate: jest.fn(), ping: jest.fn() } as any;
    (server as any).state.set(s, { nonce: "n", authed: true, serverId: "x", isAlive: true });
    (server as any).wss = { clients: new Set([s]) };
    (server as any).keepaliveSweep(); // isAlive→false, ping sent
    (server as any).state.get(s).isAlive = true; // pong handler would set this
    (server as any).keepaliveSweep(); // still alive → ping again, no terminate
    expect(s.terminate).not.toHaveBeenCalled();
    expect(s.ping).toHaveBeenCalledTimes(2);
  });
});

describe("AgentWsServer auth-rejection signaling (no agent self-brick)", () => {
  const mockSocket = () => ({ readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn(), terminate: jest.fn() }) as any;
  const serverWith = (authResult: "ok" | "unknown" | "bad_signature") =>
    new AgentWsServer(
      {} as any,
      { authenticate: jest.fn().mockResolvedValue(authResult), grantedCapabilities: jest.fn().mockResolvedValue([]), markOffline: jest.fn(), healOnline: jest.fn() } as any,
      {} as any,
      {} as any,
      hubSign,
      {} as any,
    );
  const drive = async (authResult: "unknown" | "bad_signature") => {
    const server = serverWith(authResult);
    const sock = mockSocket();
    (server as any).onConnection(sock, { socket: { remoteAddress: "1.2.3.4" }, headers: {} });
    await (server as any).onMessage(sock, JSON.stringify({ type: "auth", protocol: 2, serverId: "s1", signature: "sig" }));
    // onConnection sends the challenge first; the rejection is the last frame written.
    const sent = String(sock.send.mock.calls.at(-1)?.[0] ?? "");
    return { sent, sock };
  };

  it("sends code 'reenroll' ONLY when the identity is unknown (server gone / never enrolled)", async () => {
    const { sent, sock } = await drive("unknown");
    expect(sent).toContain('"type":"error"');
    expect(sent).toContain('"code":"reenroll"');
    expect(sock.close).toHaveBeenCalled();
  });

  it("a bad signature on a KNOWN server is a generic rejection with NO reenroll code (agent keeps identity)", async () => {
    const { sent, sock } = await drive("bad_signature");
    expect(sent).toContain('"type":"error"');
    expect(sent).not.toContain("reenroll");
    expect(sock.close).toHaveBeenCalled();
  });
});

describe("AgentWsServer pre-auth handshake deadline", () => {
  const mockSocket = () => ({ readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn(), terminate: jest.fn() }) as any;
  const makeServer = (authenticate = jest.fn().mockResolvedValue("ok")) =>
    new AgentWsServer({} as any, { authenticate, grantedCapabilities: jest.fn().mockResolvedValue([]), markOffline: jest.fn(), healOnline: jest.fn() } as any, {} as any, {} as any, hubSign, {} as any);

  it("closes a socket still unauthenticated when the deadline fires (1008)", () => {
    const server = makeServer();
    const sock = mockSocket();
    (server as any).state.set(sock, { nonce: "n", authed: false, isAlive: true });
    (server as any).closeIfUnauthed(sock);
    expect(sock.close).toHaveBeenCalledWith(1008, "auth timeout");
  });

  it("leaves an already-authenticated socket alone at the deadline", () => {
    const server = makeServer();
    const sock = mockSocket();
    (server as any).state.set(sock, { nonce: "n", authed: true, serverId: "s1", isAlive: true });
    (server as any).closeIfUnauthed(sock);
    expect(sock.close).not.toHaveBeenCalled();
  });

  it("schedules the close on connect, and a successful auth clears it so it never fires", async () => {
    jest.useFakeTimers();
    try {
      const server = makeServer();
      // never authenticates → timer fires → closed
      const dead = mockSocket();
      (server as any).onConnection(dead, { socket: { remoteAddress: "1.2.3.4" }, headers: {} });
      jest.advanceTimersByTime(10_000);
      expect(dead.close).toHaveBeenCalledWith(1008, "auth timeout");

      // authenticates before the deadline → timer cleared → never closed
      const live = mockSocket();
      (server as any).onConnection(live, { socket: { remoteAddress: "1.2.3.4" }, headers: {} });
      await (server as any).onMessage(live, JSON.stringify({ type: "auth", protocol: 2, serverId: "s1", signature: "sig", agentVersion: "1" }));
      jest.advanceTimersByTime(10_000);
      expect(live.close).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("AgentWsServer traffic_metrics routing", () => {
  const mockSocket = () => ({ readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn(), terminate: jest.fn() }) as any;
  const make = () => {
    const traffic = { ingest: jest.fn().mockResolvedValue(undefined) };
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue([]) } as any;
    const server = new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, traffic as any);
    return { server, traffic };
  };
  const body = { type: "traffic_metrics", ts: 1, windowSec: 60, domains: [{ host: "a.com", requests: 1, s2xx: 1, s3xx: 0, s4xx: 0, s5xx: 0, bytes: 1, paths: [] }], serverId: "attacker-chosen" };

  it("ingests with the AUTHENTICATED socket's serverId, never one from the message body", async () => {
    const { server, traffic } = make();
    const sock = mockSocket();
    (server as any).state.set(sock, { nonce: "n", authed: true, serverId: "real-server", isAlive: true });
    await (server as any).onMessage(sock, JSON.stringify(body));
    expect(traffic.ingest).toHaveBeenCalledTimes(1);
    expect(traffic.ingest.mock.calls[0][0]).toBe("real-server");
  });

  it("rejects (and ingests nothing) from an unauthenticated socket", async () => {
    const { server, traffic } = make();
    const sock = mockSocket();
    (server as any).state.set(sock, { nonce: "n", authed: false, isAlive: true });
    await (server as any).onMessage(sock, JSON.stringify(body));
    expect(traffic.ingest).not.toHaveBeenCalled();
  });
});

describe("AgentWsServer agent compatibility gate", () => {
  const mockSocket = () => ({ readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() }) as any;
  const make = () => {
    const servers = {
      markOffline: jest.fn(), healOnline: jest.fn(),
      enroll: jest.fn().mockResolvedValue({ serverId: "s1", seal: "SEAL" }),
      authenticate: jest.fn().mockResolvedValue("ok"),
      grantedCapabilities: jest.fn().mockResolvedValue(["deploy"]),
    } as any;
    const server = new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, {} as any);
    const socket = mockSocket();
    (server as any).state.set(socket, { nonce: "n", authed: false });
    const lastSent = () => JSON.parse(socket.send.mock.calls.at(-1)![0]);
    return { server, servers, socket, lastSent };
  };
  const enroll = (over: object = {}) => ({ type: "enroll", protocol: 2, token: "t", publicKey: "pk", agentVersion: "0.1.0", hostname: "h", ...over });
  const auth = (over: object = {}) => ({ type: "auth", protocol: 2, serverId: "s1", signature: "sig", agentVersion: "0.1.0", ...over });

  it("enrolls a compatible agent (protocol gate passes)", async () => {
    const { server, servers, socket, lastSent } = make();
    await (server as any).onMessage(socket, JSON.stringify(enroll()));
    expect(servers.enroll).toHaveBeenCalledTimes(1);
    expect(lastSent().type).toBe("enrolled");
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("rejects a too-old protocol on enroll WITHOUT consuming the token (never calls enroll)", async () => {
    const { server, servers, socket, lastSent } = make();
    await (server as any).onMessage(socket, JSON.stringify(enroll({ protocol: 1 })));
    expect(servers.enroll).not.toHaveBeenCalled(); // one-time token preserved for a retry with an updated agent
    const sent = lastSent();
    expect(sent.type).toBe("error");
    expect(sent.code).toBe("agent_incompatible");
    expect(socket.close).toHaveBeenCalledWith(1008, "agent_incompatible");
    expect((server as any).state.get(socket).authed).toBe(false);
    expect((server as any).sockets.has("s1")).toBe(false);
  });

  it("rejects an agent below HUB_MIN_AGENT_VERSION as incompatible", async () => {
    const prev = process.env.HUB_MIN_AGENT_VERSION;
    process.env.HUB_MIN_AGENT_VERSION = "0.1.0-beta.7";
    try {
      const { server, servers, socket, lastSent } = make();
      await (server as any).onMessage(socket, JSON.stringify(enroll({ agentVersion: "0.1.0-beta.3" })));
      expect(servers.enroll).not.toHaveBeenCalled();
      expect(lastSent().code).toBe("agent_incompatible");
    } finally {
      if (prev === undefined) delete process.env.HUB_MIN_AGENT_VERSION;
      else process.env.HUB_MIN_AGENT_VERSION = prev;
    }
  });

  it("rejects a too-old protocol on auth WITHOUT flipping the server online (never calls authenticate)", async () => {
    const { server, servers, socket, lastSent } = make();
    await (server as any).onMessage(socket, JSON.stringify(auth({ protocol: 1 })));
    expect(servers.authenticate).not.toHaveBeenCalled();
    expect(lastSent().code).toBe("agent_incompatible");
    expect(socket.close).toHaveBeenCalledWith(1008, "agent_incompatible");
    expect((server as any).state.get(socket).authed).toBe(false);
  });

  it("warns-and-ACCEPTS a newer protocol (hub rollback must not strand a self-updated agent)", async () => {
    const { server, servers, socket, lastSent } = make();
    await (server as any).onMessage(socket, JSON.stringify(auth({ protocol: 99 })));
    expect(servers.authenticate).toHaveBeenCalledTimes(1); // accepted, not rejected
    expect(lastSent().type).toBe("auth_ok");
    expect(socket.close).not.toHaveBeenCalled();
  });
});

describe("AgentWsServer deploy re-drive on (re)connect", () => {
  const mockSocket = () => ({ readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() }) as any;
  const make = (authResult: "ok" | "unknown" | "bad_signature" = "ok") => {
    const servers = {
      markOffline: jest.fn(), healOnline: jest.fn(),
      enroll: jest.fn().mockResolvedValue({ serverId: "s1", seal: "SEAL" }),
      authenticate: jest.fn().mockResolvedValue(authResult),
      grantedCapabilities: jest.fn().mockResolvedValue(["deploy"]),
    } as any;
    const server = new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, {} as any);
    const socket = mockSocket();
    (server as any).state.set(socket, { nonce: "n", authed: false });
    return { server, socket };
  };
  const enroll = (over: object = {}) => ({ type: "enroll", protocol: 2, token: "t", publicKey: "pk", agentVersion: "0.1.0", hostname: "h", ...over });
  const auth = (over: object = {}) => ({ type: "auth", protocol: 2, serverId: "s1", signature: "sig", agentVersion: "0.1.0", ...over });

  it("fires the registered re-drive provider with the serverId on a successful ENROLL", async () => {
    const { server, socket } = make();
    const reDrive = jest.fn();
    server.setDeployReDriveProvider(reDrive);
    await (server as any).onMessage(socket, JSON.stringify(enroll()));
    expect(reDrive).toHaveBeenCalledWith("s1");
    // the hook runs AFTER sockets.set, so the server is already online when the callback sees it
    expect(server.isOnline("s1")).toBe(true);
  });

  it("fires the registered re-drive provider with the serverId on a successful AUTH (every reconnect)", async () => {
    const { server, socket } = make("ok");
    const reDrive = jest.fn();
    server.setDeployReDriveProvider(reDrive);
    await (server as any).onMessage(socket, JSON.stringify(auth()));
    expect(reDrive).toHaveBeenCalledWith("s1");
    expect(server.isOnline("s1")).toBe(true);
  });

  it("does NOT fire the re-drive provider on a REJECTED auth (bad signature → agent never comes online)", async () => {
    const { server, socket } = make("bad_signature");
    const reDrive = jest.fn();
    server.setDeployReDriveProvider(reDrive);
    await (server as any).onMessage(socket, JSON.stringify(auth()));
    expect(reDrive).not.toHaveBeenCalled();
    expect(server.isOnline("s1")).toBe(false);
  });

  it("does NOT fire the re-drive provider on an incompatible agent (rejected before authenticate)", async () => {
    const { server, socket } = make("ok");
    const reDrive = jest.fn();
    server.setDeployReDriveProvider(reDrive);
    await (server as any).onMessage(socket, JSON.stringify(auth({ protocol: 1 })));
    expect(reDrive).not.toHaveBeenCalled();
  });
});

describe("AgentWsServer stale-socket supersede + reconnect (C1)", () => {
  const mockSocket = () => ({ readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn(), terminate: jest.fn() }) as any;
  const req = { socket: { remoteAddress: "1.2.3.4" }, headers: {} } as any;
  const closeCb = (sock: any) => sock.on.mock.calls.find((c: any[]) => c[0] === "close")![1] as () => void;
  const makeServer = () => {
    const servers = {
      authenticate: jest.fn().mockResolvedValue("ok"),
      grantedCapabilities: jest.fn().mockResolvedValue(["patch"]),
      markOffline: jest.fn(), markOnline: jest.fn(), healOnline: jest.fn(), touch: jest.fn(),
    } as any;
    return { server: new AgentWsServer({} as any, servers, {} as any, {} as any, hubSign, {} as any), servers };
  };
  const auth = async (server: any, sock: any) => {
    (server as any).onConnection(sock, req);
    await (server as any).onMessage(sock, JSON.stringify({ type: "auth", protocol: 2, serverId: "s1", signature: "sig" }));
  };

  it("a reconnect supersedes the old socket (terminates it) and the OLD socket's late close is inert", async () => {
    const { server, servers } = makeServer();
    const a = mockSocket();
    await auth(server, a);
    expect((server as any).sockets.get("s1")).toBe(a);

    const b = mockSocket();
    await auth(server, b);
    expect(a.terminate).toHaveBeenCalled(); // old socket superseded
    expect((server as any).sockets.get("s1")).toBe(b); // new socket is current

    // The old (superseded) socket's close finally fires ~60s later — it must NOT flip the live agent OFFLINE.
    closeCb(a)();
    expect(servers.markOffline).not.toHaveBeenCalled();
    expect((server as any).sockets.get("s1")).toBe(b); // still routable on the new socket

    // The CURRENT socket's close is the only one that marks offline, exactly once.
    closeCb(b)();
    expect(servers.markOffline).toHaveBeenCalledTimes(1);
    expect(servers.markOffline).toHaveBeenCalledWith("s1");
  });

  it("superseding rejects the old socket's in-flight command (so it never hangs to timeout)", async () => {
    const { server } = makeServer();
    const a = mockSocket();
    await auth(server, a);
    // a command is in flight on the OLD socket
    const p = (server as any).sendCommand("s1", "sleep 99", "patch", 600000).catch((e: any) => e);
    await flush(); // let the pending register (after the capability-grant await) before superseding
    const b = mockSocket();
    await auth(server, b); // supersede → rejectPendingFor runs
    const err = await p;
    expect(err).toBeInstanceOf(AgentDisconnectedException);
  });

  it("a heartbeat on the current socket touches lastSeenAt and self-heals a stale OFFLINE status", async () => {
    const { server, deliver, } = harness();
    await deliver({ type: "heartbeat" });
    const servers = (server as any).servers;
    expect(servers.touch).toHaveBeenCalledWith("s1");
    expect(servers.healOnline).toHaveBeenCalledWith("s1");
  });

  it("a heartbeat does NOT heal if the socket stopped being current during the touch round-trip (no resurrecting a dead server)", async () => {
    const { server, socket, deliver } = harness();
    const servers = (server as any).servers;
    // Simulate the socket's close landing mid-touch: it removes itself from the sockets map.
    servers.touch.mockImplementation(async () => { if ((server as any).sockets.get("s1") === socket) (server as any).sockets.delete("s1"); });
    await deliver({ type: "heartbeat" });
    expect(servers.touch).toHaveBeenCalledWith("s1");
    expect(servers.healOnline).not.toHaveBeenCalled(); // re-check after the await prevented the resurrection
  });

  it("a reconnect re-asserts ONLINE (healOnline) after adopting the new socket, closing the markOnline/close race window", async () => {
    const { server, servers } = makeServer();
    await auth(server, mockSocket());
    expect(servers.healOnline).toHaveBeenCalledWith("s1", { force: true }); // runs after adoptSocket on every auth, bypassing the steady-state skip
  });
});

describe("AgentWsServer typed mid-flight errors (C2: clean 503/504, not a masked 500)", () => {
  it("a command timeout rejects with AgentCommandTimeoutException (GatewayTimeout → 504)", async () => {
    const { server } = harness();
    // Real short timeout: no command_result is ever delivered, so the timer fires and rejects.
    const err = await server.sendCommand("s1", "slow", "patch", 25).catch((e: any) => e);
    expect(err).toBeInstanceOf(AgentCommandTimeoutException);
    expect((err as Error).message).toBe("command timed out");
  });

  it("an agent drop mid-command rejects pending with AgentDisconnectedException (ServiceUnavailable → 503)", async () => {
    const { server } = harness();
    const p = server.sendCommand("s1", "work", "patch", 600000).catch((e: any) => e);
    await flush();
    (server as any).rejectPendingFor("s1");
    const err = await p;
    expect(err).toBeInstanceOf(AgentDisconnectedException);
    expect((err as Error).message).toBe("agent disconnected");
  });
});

describe("AgentWsServer durable commands + adoption (cmd_journal_v1)", () => {
  const { AgentDisconnectedException: Disconnected } = jest.requireActual("./agent-offline.exception") as typeof import("./agent-offline.exception");
  function harness2(features: string[] = ["cmd_journal_v1"]) {
    const servers = { markOffline: jest.fn(), markOnline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(ALL_CAPS), touch: jest.fn() } as any;
    const server = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, hubSign, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(socket, { nonce: "n", serverId: "s1", authed: true, features: new Set(features) });
    (server as any).sockets.set("s1", socket);
    const sent = () => socket.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
    const lastSent = () => sent().at(-1);
    const deliver = (msg: object) => (server as any).onMessage(socket, JSON.stringify(msg));
    return { server, socket, sent, lastSent, deliver };
  }

  it("agentSupports reflects the features the agent advertised; offline or legacy agents → false", () => {
    const { server } = harness2();
    expect(server.agentSupports("s1", "cmd_journal_v1")).toBe(true);
    expect(server.agentSupports("s1", "other")).toBe(false);
    expect(server.agentSupports("ghost", "cmd_journal_v1")).toBe(false);
    expect(harness2([]).server.agentSupports("s1", "cmd_journal_v1")).toBe(false);
  });

  it("auth records the advertised features (bounded, strings only)", async () => {
    const { server } = harness2([]);
    const servers = (server as any).servers;
    servers.authenticate = jest.fn().mockResolvedValue("ok");
    servers.grantedCapabilities = jest.fn().mockResolvedValue(["deploy"]);
    const sock = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(sock, { nonce: "n2", authed: false, isAlive: true, features: new Set() });
    await (server as any).onMessage(sock, JSON.stringify({ type: "auth", protocol: 2, serverId: "s2", signature: "x", features: ["cmd_journal_v1", 42, "x".repeat(100)] }));
    expect(server.agentSupports("s2", "cmd_journal_v1")).toBe(true);
    expect((server as any).state.get(sock).features.size).toBe(1);
  });

  it("an agent's operation catalog fits in the features read: fifty ops after the protocol features are all known, the list stays bounded", async () => {
    const { server } = harness2([]);
    const servers = (server as any).servers;
    servers.authenticate = jest.fn().mockResolvedValue("ok");
    servers.grantedCapabilities = jest.fn().mockResolvedValue(["deploy"]);
    const sock = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(sock, { nonce: "n3", authed: false, isAlive: true, features: new Set() });
    const base = Array.from({ length: 20 }, (_, i) => `feature_${i}_v1`);
    const ops = Array.from({ length: 50 }, (_, i) => `op:test.op${i}`);
    await (server as any).onMessage(sock, JSON.stringify({ type: "auth", protocol: 2, serverId: "s3", signature: "x", features: [...base, "op_catalog_v1", ...ops, ...Array.from({ length: 200 }, (_, i) => `extra_${i}`)] }));
    expect(server.agentSupports("s3", "op:test.op49")).toBe(true);
    expect((server as any).state.get(sock).features.size).toBe(MAX_AGENT_FEATURES);
  });

  describe("the sensitive flag (cmd_sensitive_v1)", () => {
    const signedWith = () => (hubSign.sign as jest.Mock).mock.calls.at(-1)![0] as string;
    it("a sensitive command to an agent that supports it carries the flag AND is signed in the sensitive form (the flag is inside the signature)", async () => {
      const { server, lastSent } = harness2(["cmd_journal_v1", "cmd_sensitive_v1"]);
      server.sendCommand("s1", "deploy.sh", "deploy", 5000, undefined, undefined, { reqId: "r1", sensitive: true }).catch(() => undefined);
      await flush();
      const frame = lastSent();
      expect(frame).toMatchObject({ type: "command", reqId: "r1", sensitive: true, sig: "SIG" });
      expect(signedWith()).toBe(canonicalCommandSensitive("r1", "deploy.sh", 5000, "deploy"));
      expect(signedWith()).not.toBe(canonicalCommand("r1", "deploy.sh", 5000, "deploy"));
    });

    it("a command that is not sensitive is signed exactly as before and carries no flag", async () => {
      const { server, lastSent } = harness2(["cmd_journal_v1", "cmd_sensitive_v1"]);
      server.sendCommand("s1", "docker image prune -f", "cleanup", 5000, undefined, undefined, { reqId: "r2" }).catch(() => undefined);
      await flush();
      expect(lastSent()).not.toHaveProperty("sensitive");
      expect(signedWith()).toBe(canonicalCommand("r2", "docker image prune -f", 5000, "cleanup"));
    });

    it("a sensitive command to an agent that does not advertise cmd_sensitive_v1 is REFUSED before beforeSend, with a typed error that says to update the agent: never downgraded to a plain frame", async () => {
      const { server, sent } = harness2(["cmd_journal_v1"]);
      const beforeSend = jest.fn().mockResolvedValue(undefined);
      const err = await server.sendCommand("s1", "deploy.sh", "deploy", 5000, undefined, undefined, { reqId: "r3", sensitive: true, beforeSend }).catch((e) => e);
      expect(err).toBeInstanceOf(AgentUpdateRequiredException);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: "agent_update_required" });
      expect(String(err.message)).toMatch(/update the agent/i);
      expect(beforeSend).not.toHaveBeenCalled();
      expect(sent()).toEqual([]); // nothing reached the wire, signed or not
    });

    it("…and again AFTER beforeSend: an agent that reconnected as an older one while the hook ran does not get the script", async () => {
      const { server, socket, sent } = harness2(["cmd_journal_v1", "cmd_sensitive_v1"]);
      const beforeSend = jest.fn(async () => { (server as any).state.get(socket).features = new Set(["cmd_journal_v1"]); });
      const err = await server.sendCommand("s1", "deploy.sh", "deploy", 5000, undefined, undefined, { reqId: "r3b", durable: true, sensitive: true, beforeSend }).catch((e) => e);
      expect(err).toBeInstanceOf(AgentUpdateRequiredException);
      expect(beforeSend).toHaveBeenCalledTimes(1);
      expect(sent()).toEqual([]);
    });

    it("an explicit sensitive:false still goes to an old agent (the updater path: an old agent must always be updatable), with the plain signature and no flag", async () => {
      const { server, lastSent } = harness2(["cmd_journal_v1"]);
      server.sendCommand("s1", 'GIT_ASKPASS="$sd/x" refresh.sh', "deploy", 5000, undefined, undefined, { reqId: "r3c", sensitive: false }).catch(() => undefined);
      await flush();
      expect(lastSent()).not.toHaveProperty("sensitive");
      expect(signedWith()).toBe(canonicalCommand("r3c", 'GIT_ASKPASS="$sd/x" refresh.sh', 5000, "deploy"));
    });

    it("a command that merely LOOKS sensitive is refused for an old agent too (a swarm join token, an S3 credential, a literal-path env payload), unless the caller says it is not", async () => {
      const { server } = harness2(["cmd_journal_v1"]);
      (server as any).servers.grantedCapabilities = jest.fn().mockResolvedValue([...ALL_CAPS, "swarm"]);
      for (const [cmd, cap] of [
        ["docker swarm join --token SWMTKN-1-x 10.0.0.1:2377", "swarm"],
        ["docker run -e MC_HOST_tdest='https://a:b@s3' mc ls", "backup"],
        ["printf %s 'QUJD' | base64 -d > /etc/tugra/app.env", "deploy"],
        ["docker run -e POSTGRES_PASSWORD=hunter2 postgres", "database"],
        ["cloudflared tunnel run --token abc", "deploy"],
        ["echo hello", "swarm"], // a swarm-capability script is sensitive by capability alone
      ] as const) {
        const err = await server.sendCommand("s1", cmd, cap, 5000).catch((e) => e);
        expect([cmd, err instanceof AgentUpdateRequiredException]).toEqual([cmd, true]);
      }
      // a cleanup is not, and runs on the old agent
      server.sendCommand("s1", "docker image prune -f", "cleanup", 5000, undefined, undefined, { reqId: "clean1" }).catch(() => undefined);
      await flush();
    });

    it("a request id that could carry the field separator is never signed or sent: a command, a cancel and a status query", async () => {
      const { server, sent } = harness2(["cmd_journal_v1", "cmd_sensitive_v1"]);
      await expect(server.sendCommand("s1", "x", "deploy", 5000, undefined, undefined, { reqId: "r1\necho evil" })).rejects.toThrow(/invalid request id/);
      await expect(server.sendCommand("s1", "x", "deploy", 5000, undefined, undefined, { reqId: "" })).rejects.toThrow(/invalid request id/);
      expect(() => server.cancelCommand("s1", "r1\nx")).toThrow(/invalid request id/);
      expect(() => server.queryCommand("s1", "r1\nx")).toThrow(/invalid request id/);
      expect(sent()).toEqual([]);
      // the ids the hub really uses are fine
      server.sendCommand("s1", "x", "deploy", 5000, undefined, undefined, { reqId: "dep-cmx0mjn8b0ekvq701vic02ysr" }).catch(() => undefined);
      await flush();
      expect(sent().length).toBe(1);
    });

    it("left unsaid, it is decided from the script: a git askpass is sensitive, a cleanup is not; an explicit false wins", async () => {
      const { server, lastSent } = harness2(["cmd_sensitive_v1"]);
      server.sendCommand("s1", 'GIT_ASKPASS="$sd/askpass" git ls-remote x', "deploy", 5000, undefined, undefined, { reqId: "r4" }).catch(() => undefined);
      await flush();
      expect(lastSent()).toMatchObject({ sensitive: true });
      server.sendCommand("s1", "rm -rf /etc/tugra/builds/x", "cleanup", 5000, undefined, undefined, { reqId: "r5" }).catch(() => undefined);
      await flush();
      expect(lastSent()).not.toHaveProperty("sensitive");
      server.sendCommand("s1", 'GIT_ASKPASS="$sd/askpass" git ls-remote x', "deploy", 5000, undefined, undefined, { reqId: "r6", sensitive: false }).catch(() => undefined);
      await flush();
      expect(lastSent()).not.toHaveProperty("sensitive");
    });
  });

  it("sendCommand opts: caller reqId + durable flag on the wire, beforeSend awaited BEFORE the frame, a throw there sends nothing", async () => {
    const { server, socket, lastSent } = harness2();
    const order: string[] = [];
    const p = server.sendCommand("s1", "deploy.sh", "deploy", 5000, undefined, (r) => order.push(`start:${r}`), {
      reqId: "dep-d1",
      durable: true,
      beforeSend: async (r) => {
        order.push(`before:${r}:sent=${socket.send.mock.calls.length}`);
      },
    });
    await flush();
    expect(order).toEqual(["before:dep-d1:sent=0", "start:dep-d1"]);
    const frame = lastSent();
    expect(frame).toMatchObject({ type: "command", reqId: "dep-d1", durable: true, timeoutMs: 5000, capability: "deploy", sig: "SIG" });
    // a legacy call has no durable key at all
    server.sendCommand("s1", "x", "deploy", 1000).catch(() => undefined);
    await flush();
    expect(lastSent()).not.toHaveProperty("durable");
    // abort path
    const before = socket.send.mock.calls.length;
    await expect(server.sendCommand("s1", "y", "deploy", 1000, undefined, undefined, { reqId: "dep-d2", beforeSend: async () => { throw new Error("lease lost"); } })).rejects.toThrow(/lease lost/);
    expect(socket.send.mock.calls.length).toBe(before);
    expect((server as any).pending.has("dep-d2")).toBe(false);
    // duplicate in-flight reqId is refused
    await expect(server.sendCommand("s1", "z", "deploy", 1000, undefined, undefined, { reqId: "dep-d1" })).rejects.toThrow(/already in flight/);
    (server as any).rejectPendingFor("s1");
    await expect(p).rejects.toThrow(/disconnected/);
  });

  it("command_result / command_state are bound to the authed socket's server: another server's agent cannot settle them", async () => {
    const { server, deliver } = harness2();
    const other = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (server as any).state.set(other, { nonce: "n", serverId: "s2", authed: true, features: new Set() });
    const p = server.sendCommand("s1", "x", "deploy", 5000, undefined, undefined, { reqId: "r1" });
    await flush();
    await (server as any).onMessage(other, JSON.stringify({ type: "command_result", reqId: "r1", exitCode: 0, output: "spoof" }));
    expect((server as any).pending.has("r1")).toBe(true); // still pending
    await deliver({ type: "command_result", reqId: "r1", exitCode: 0, output: "real" });
    await expect(p).resolves.toEqual({ exitCode: 0, output: "real" });
  });

  it("command_log is bound too: a pre-auth socket or another server's agent cannot inject lines into a deploy's live log (deploy reqIds are predictable now)", async () => {
    const { server, deliver } = harness2();
    const chunks: string[] = [];
    const p = server.sendCommand("s1", "x", "deploy", 5000, (c) => chunks.push(c), undefined, { reqId: "dep-d1" });
    await flush();
    const preAuth = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (server as any).state.set(preAuth, { nonce: "n", authed: false, isAlive: true, features: new Set() });
    await (server as any).onMessage(preAuth, JSON.stringify({ type: "command_log", reqId: "dep-d1", chunk: "TUGRA_COMMIT=deadbeef\n" }));
    const other = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (server as any).state.set(other, { nonce: "n", serverId: "s2", authed: true, features: new Set() });
    await (server as any).onMessage(other, JSON.stringify({ type: "command_log", reqId: "dep-d1", chunk: "forged\n" }));
    await deliver({ type: "command_log", reqId: "dep-d1", chunk: "real\n" });
    expect(chunks).toEqual(["real\n"]);
    await deliver({ type: "command_result", reqId: "dep-d1", exitCode: 0, output: "" });
    await p;
  });

  it("cancelCommand reports whether the kill was delivered (false when the agent is offline)", () => {
    const { server, lastSent } = harness2();
    expect(server.cancelCommand("s1", "r1")).toBe(true);
    expect(lastSent()).toMatchObject({ type: "command_cancel", reqId: "r1" });
    expect(server.cancelCommand("ghost", "r1")).toBe(false);
  });

  it("queryCommand sends a signed command_status and resolves the command_state; null when nobody answers (old agent)", async () => {
    const { server, lastSent, deliver } = harness2();
    const q = server.queryCommand("s1", "dep-d1");
    expect(lastSent()).toMatchObject({ type: "command_status", reqId: "dep-d1", sig: "SIG" });
    await deliver({ type: "command_state", reqId: "dep-d1", state: "done", exitCode: 0, output: "ok" });
    await expect(q).resolves.toMatchObject({ state: "done", exitCode: 0 });
    await expect(server.queryCommand("s1", "dep-d9", 30)).resolves.toBeNull();
    expect(() => server.queryCommand("ghost", "x")).toThrow(/offline/i);
  });

  it("adoptCommand: done → the journaled result (exit 0 stays 0; killed carried)", async () => {
    const { server, deliver } = harness2();
    const a = server.adoptCommand("s1", "dep-d1", () => undefined, 60_000);
    await flush();
    await deliver({ type: "command_state", reqId: "dep-d1", state: "done", exitCode: 0, output: "all good", killed: false });
    await expect(a).resolves.toEqual({ kind: "result", exitCode: 0, output: "all good", killed: false });
    expect((server as any).pending.size).toBe(0);
    expect((server as any).chunkListeners.size).toBe(0);
  });

  it("adoptCommand: running → seeds the live stream with the journaled tail, streams chunks, awaits command_result, then asks whether a non-zero exit was a kill", async () => {
    const { server, deliver, sent } = harness2();
    const chunks: string[] = [];
    const a = server.adoptCommand("s1", "dep-d1", (c) => chunks.push(c), 60_000);
    await flush();
    await deliver({ type: "command_state", reqId: "dep-d1", state: "running", output: "so far\n" });
    await flush(); // the seed is pushed by adoptCommand's continuation after the state resolves
    await deliver({ type: "command_log", reqId: "dep-d1", chunk: "more\n" });
    await deliver({ type: "command_result", reqId: "dep-d1", exitCode: 137, output: "so far\nmore\n" });
    await flush();
    // the follow-up status query asks the journal for the killed flag
    expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(2);
    await deliver({ type: "command_state", reqId: "dep-d1", state: "done", exitCode: 137, output: "so far\nmore\n", killed: true });
    await expect(a).resolves.toEqual({ kind: "result", exitCode: 137, output: "so far\nmore\n", killed: true });
    expect(chunks).toEqual(["so far\n", "more\n"]);
  });

  it("adoptCommand: a command_result that lands while the status query is in flight is not lost", async () => {
    const { server, deliver } = harness2();
    const a = server.adoptCommand("s1", "dep-d1", () => undefined, 60_000);
    await flush();
    await deliver({ type: "command_result", reqId: "dep-d1", exitCode: 0, output: "fast" }); // before any command_state
    await expect(a).resolves.toEqual({ kind: "result", exitCode: 0, output: "fast", killed: false });
  });

  it("adoptCommand: interrupted / unknown / no reply are reported, never a fabricated result; a drop while waiting rejects with AgentDisconnectedException", async () => {
    const h1 = harness2();
    const a = h1.server.adoptCommand("s1", "r", () => undefined, 60_000);
    await flush();
    await h1.deliver({ type: "command_state", reqId: "r", state: "interrupted", exitCode: 0, output: "partial" });
    await expect(a).resolves.toEqual({ kind: "interrupted", output: "partial" });
    const h2 = harness2();
    const b = h2.server.adoptCommand("s1", "r", () => undefined, 60_000);
    await flush();
    await h2.deliver({ type: "command_state", reqId: "r", state: "unknown", exitCode: 0 });
    await expect(b).resolves.toEqual({ kind: "unknown" });
    const h3 = harness2();
    await expect(h3.server.adoptCommand("s1", "r", () => undefined, 1_000)).resolves.toEqual({ kind: "no_reply" }); // queryCommand default 10s > but statePending... see below
    const h4 = harness2();
    const d = h4.server.adoptCommand("s1", "r", () => undefined, 60_000);
    await flush();
    await h4.deliver({ type: "command_state", reqId: "r", state: "running" });
    (h4.server as any).rejectPendingFor("s1");
    await expect(d).rejects.toBeInstanceOf(Disconnected);
    expect((h4.server as any).pending.size).toBe(0);
  }, 20_000);

  // The agent answers `busy` to a lookup when its reply queue is saturated. That says nothing about the command: it is a
  // retryable state, never an unknown outcome.
  it("adoptCommand: busy keeps the live result listener, retries the status query with backoff, and the real result completes the adoption", async () => {
    const { server, deliver, sent } = harness2();
    const a = server.adoptCommand("s1", "dep-d1", () => undefined, 60_000);
    await flush();
    await deliver({ type: "command_state", reqId: "dep-d1", state: COMMAND_STATE_BUSY });
    await flush();
    // still registered for the live command_result — NOT dropped as "unknown"
    expect((server as any).pending.has("dep-d1")).toBe(true);
    expect((server as any).chunkListeners.has("dep-d1")).toBe(true);
    // the status query is asked again after a backoff (never a tight loop)
    expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 400));
    expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(2);
    // the deployment's command finishes meanwhile: its live result settles the adoption as a real result
    await deliver({ type: "command_result", reqId: "dep-d1", exitCode: 0, output: "deployed" });
    await flush();
    await deliver({ type: "command_state", reqId: "dep-d1", state: "done", exitCode: 0, output: "deployed", killed: false });
    await expect(a).resolves.toEqual({ kind: "result", exitCode: 0, output: "deployed", killed: false });
  });

  it("adoptCommand: a retry after busy that finds the command done returns the journaled result", async () => {
    jest.useFakeTimers(); // the backoff is exact on a fake clock, however slow the machine
    try {
      const { server, deliver, sent } = harness2();
      const a = server.adoptCommand("s1", "dep-d1", () => undefined, 60_000);
      await jest.advanceTimersByTimeAsync(0);
      await deliver({ type: "command_state", reqId: "dep-d1", state: COMMAND_STATE_BUSY });
      await jest.advanceTimersByTimeAsync(249);
      expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(1); // still backing off
      await jest.advanceTimersByTimeAsync(1);
      expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(2); // asked again after the first 250 ms backoff
      await deliver({ type: "command_state", reqId: "dep-d1", state: "done", exitCode: 0, output: "ok", killed: false });
      await expect(a).resolves.toEqual({ kind: "result", exitCode: 0, output: "ok", killed: false });
      expect((server as any).pending.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("adoptCommand: busy until the deadline ends in the no-reply (unknown outcome) path, not as unknown/failed", async () => {
    // a fake clock: the backoff (250, then 500 ms) and the 1 s deadline are exact, however slow the machine
    jest.useFakeTimers();
    try {
      const { server, deliver, sent } = harness2();
      const a = server.adoptCommand("s1", "dep-d1", () => undefined, 1_000);
      let done = false;
      void a.then(
        () => (done = true),
        () => (done = true),
      );
      let answered = 0;
      for (let t = 0; t <= 1_100 && !done; t += 10) {
        await jest.advanceTimersByTimeAsync(0);
        const n = sent().filter((m: any) => m.type === "command_status").length;
        for (; answered < n; answered++) await deliver({ type: "command_state", reqId: "dep-d1", state: COMMAND_STATE_BUSY });
        await jest.advanceTimersByTimeAsync(10);
      }
      await expect(a).resolves.toEqual({ kind: "no_reply" });
      expect(answered).toBe(3); // asked at 0, 250 and 750 ms, each answered busy, until the deadline at 1 000 ms
      expect((server as any).pending.size).toBe(0);
      expect((server as any).chunkListeners.size).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("queryCommand keeps at most 32 lookups in flight per agent; the rest wait for a free slot and are sent as replies arrive", async () => {
    const { server, deliver, sent } = harness2();
    const qs = Array.from({ length: 40 }, (_, i) => server.queryCommand("s1", `dep-q${i}`));
    await flush();
    expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(32);
    await deliver({ type: "command_state", reqId: "dep-q0", state: "done", exitCode: 0 });
    await flush();
    expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(33);
    for (let i = 1; i < 40; i++) {
      await deliver({ type: "command_state", reqId: `dep-q${i}`, state: "done", exitCode: 0 });
      await flush();
    }
    const results = await Promise.all(qs);
    expect(results.every((r) => r?.state === "done")).toBe(true);
    expect(sent().filter((m: any) => m.type === "command_status")).toHaveLength(40);
  });
});

describe("AgentWsServer status lookups: abandoned and superseded", () => {
  function harness3() {
    const servers = { markOffline: jest.fn(), markOnline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(ALL_CAPS), touch: jest.fn() } as any;
    const server = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, hubSign, {} as any);
    const mk = () => ({ readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn(), terminate: jest.fn() }) as any;
    const socket = mk();
    (server as any).state.set(socket, { nonce: "n", serverId: "s1", authed: true, features: new Set(["cmd_journal_v1"]) });
    (server as any).sockets.set("s1", socket);
    const sentOn = (sock: any) => sock.send.mock.calls.map((c: any[]) => JSON.parse(c[0])).filter((m: any) => m.type === "command_status");
    const deliver = (msg: object) => (server as any).onMessage(socket, JSON.stringify(msg));
    return { server, socket, mk, sentOn, deliver };
  }

  it("a lookup still waiting for a window slot is removed when its caller settles: it is never sent afterwards and frees nothing it did not take", async () => {
    const { server, socket, sentOn, deliver } = harness3();
    const fillers = Array.from({ length: 32 }, (_, i) => server.queryCommand("s1", `dep-q${i}`));
    await flush();
    expect(sentOn(socket)).toHaveLength(32); // the window is full
    // an adoption whose first lookup has to wait for a slot, and whose deadline passes first
    const adopted = server.adoptCommand("s1", "dep-abandoned", () => undefined, 1_000);
    await expect(adopted).resolves.toEqual({ kind: "no_reply" });
    expect((server as any).stateQueue.get("s1") ?? []).toHaveLength(0); // nothing of it is left queued
    await deliver({ type: "command_state", reqId: "dep-q0", state: "done", exitCode: 0 }); // a slot frees up
    await flush();
    expect(sentOn(socket).map((m: any) => m.reqId)).not.toContain("dep-abandoned"); // the abandoned lookup was not dispatched
    for (let i = 1; i < 32; i++) await deliver({ type: "command_state", reqId: `dep-q${i}`, state: "done", exitCode: 0 });
    await Promise.all(fillers);
    expect((server as any).stateInflight.size).toBe(0); // every slot accounted for
  }, 10_000);

  it("when the agent's socket is superseded, queued lookups are NOT dispatched onto the outgoing socket: they fail as retryable and the window resets for the new one", async () => {
    const { server, socket, mk, sentOn } = harness3();
    const inflight = Array.from({ length: 32 }, (_, i) => server.queryCommand("s1", `dep-q${i}`));
    const queued = Array.from({ length: 3 }, (_, i) => server.queryCommand("s1", `dep-w${i}`));
    await flush();
    expect(sentOn(socket)).toHaveLength(32);
    const next = mk();
    (server as any).state.set(next, { nonce: "n2", serverId: "s1", authed: true, features: new Set(["cmd_journal_v1"]) });
    (server as any).adoptSocket("s1", next); // the agent reconnected on a fresh socket
    await expect(Promise.all(inflight)).resolves.toEqual(Array(32).fill(null));
    await expect(Promise.all(queued)).resolves.toEqual([null, null, null]);
    expect(sentOn(socket)).toHaveLength(32); // nothing more was put on the outgoing socket
    expect(sentOn(next)).toHaveLength(0);
    expect((server as any).stateInflight.size).toBe(0);
    expect((server as any).stateQueue.size).toBe(0);
    // the new socket gets a fresh window
    const fresh = server.queryCommand("s1", "dep-fresh");
    expect(sentOn(next).map((m: any) => m.reqId)).toEqual(["dep-fresh"]);
    void fresh;
  });
});

describe("AgentWsServer log drains (D7)", () => {
  it("signs log_drains_v2 with canonicalLogDrains (serverId bound into the signed bytes)", () => {
    const { server, lastSent } = harness();
    hubSign.sign.mockClear();
    expect(server.sendToAgent("s1", { type: "log_drains_v2", serverId: "s1", rev: 1731672000000, capability: "logs", drainsJson: '[{"id":"d1"}]' })).toBe(true);
    expect(hubSign.sign).toHaveBeenCalledWith('ldrn\ns1\n1731672000000\n[{"id":"d1"}]\nlogs');
    expect(hubSign.sign).toHaveBeenCalledWith(canonicalLogDrains("s1", 1731672000000, '[{"id":"d1"}]', "logs"));
    const sent = lastSent();
    expect(sent).toMatchObject({ type: "log_drains_v2", serverId: "s1", rev: 1731672000000, capability: "logs", drainsJson: '[{"id":"d1"}]', sig: "SIG" });
  });

  it("leaves the legacy log_drains frame unsigned (old agents only)", () => {
    const { server, lastSent } = harness();
    server.sendToAgent("s1", { type: "log_drains", drains: [] });
    expect(lastSent()).toEqual({ type: "log_drains", drains: [] });
  });

  it("routes drain_status to the sink with the AUTHENTICATED socket's serverId, never one from the body", async () => {
    const { server, deliver } = harness();
    const sink = jest.fn();
    server.setDrainStatusSink(sink);
    await deliver({ type: "drain_status", serverId: "attacker", drains: [{ id: "d1", state: "ok", sent: 1, dropped: 0 }] });
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith("s1", [{ id: "d1", state: "ok", sent: 1, dropped: 0 }]);
  });

  it("ignores drain_status from an unauthenticated socket", async () => {
    const { server, socket } = harness();
    const sink = jest.fn();
    server.setDrainStatusSink(sink);
    (server as any).state.set(socket, { nonce: "n", authed: false });
    await (server as any).onMessage(socket, JSON.stringify({ type: "drain_status", drains: [{ id: "d1", state: "ok", sent: 1, dropped: 0 }] }));
    expect(sink).not.toHaveBeenCalled();
  });

  it("re-invokes the log-drain provider after a capability change (revoke / re-grant re-drives drains)", () => {
    const setCapabilityPusher = jest.fn();
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), setCapabilityPusher, setTeamChangeListener: jest.fn() } as any;
    const fakeHttp = { on: jest.fn() };
    const httpAdapterHost = { httpAdapter: { getHttpServer: () => fakeHttp } } as any;
    const server = new AgentWsServer(httpAdapterHost, servers, {} as any, {} as any, hubSign, {} as any);
    const provider = jest.fn();
    server.setLogDrainProvider(provider);
    server.onApplicationBootstrap();
    const socket = { readyState: 1, send: jest.fn() } as any;
    (server as any).sockets.set("s1", socket);
    (setCapabilityPusher.mock.calls[0][0] as (id: string, caps: string[]) => void)("s1", ["deploy"]);
    expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toEqual({ type: "capabilities", capabilities: ["deploy"] });
    expect(provider).toHaveBeenCalledWith("s1");
    void server.onModuleDestroy();
  });
});

describe("AgentWsServer team change", () => {
  it("cuts terminals and log streams of a server that moved team, but keeps its agent socket", () => {
    const setTeamChangeListener = jest.fn();
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), setCapabilityPusher: jest.fn(), setTeamChangeListener } as any;
    const fakeHttp = { on: jest.fn() };
    const httpAdapterHost = { httpAdapter: { getHttpServer: () => fakeHttp } } as any;
    const server = new AgentWsServer(httpAdapterHost, servers, {} as any, {} as any, hubSign, {} as any);
    const endServerSessions = jest.fn();
    server.setTerminalDelegate({ handleAgentTerminal: jest.fn(), handleServerDisconnect: jest.fn(), endServerSessions });
    server.onApplicationBootstrap();
    expect(setTeamChangeListener).toHaveBeenCalledTimes(1);

    const socket = { readyState: 1, send: jest.fn(), terminate: jest.fn() } as any;
    (server as any).sockets.set("s1", socket);
    const onExit = jest.fn();
    (server as any).logListeners.set("L1", { onChunk: jest.fn(), onExit });
    (server as any).logStreamsByServer.set("s1", new Set(["L1"]));

    (setTeamChangeListener.mock.calls[0][0] as (id: string) => void)("s1");
    expect(endServerSessions).toHaveBeenCalledWith("s1");
    expect(onExit).toHaveBeenCalledWith(-1);
    expect(socket.terminate).not.toHaveBeenCalled(); // the agent stays connected
    expect((server as any).sockets.get("s1")).toBe(socket);
    void server.onModuleDestroy();
  });
});

describe("AgentWsServer fs2 (write-capable file ops)", () => {
  function fs2Harness(caps: string[], features: string[] = ["cmd_journal_v1", "fs2_v1"]) {
    const sign = jest.fn().mockReturnValue("SIG");
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(caps) } as any;
    const server = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, { sign, publicKeySpkiBase64: "K" } as any, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(socket, { nonce: "n", serverId: "s1", authed: true, features: new Set(features) });
    (server as any).sockets.set("s1", socket);
    const lastSent = () => JSON.parse(socket.send.mock.calls.at(-1)![0]);
    const deliver = (msg: object, s = socket) => (server as any).onMessage(s, JSON.stringify(msg));
    return { server, socket, servers, sign, lastSent, deliver };
  }

  const base = { op: "stat", scope: "volume", subject: "tugra_appv_a_data", path: "d/f", path2: "", mode: "", flags: "", size: 0, sha256: "", ifMatch: "", xfer: "" } as const;
  const writeReq = { ...base, op: "write", mode: "0644", flags: "o", size: 5, sha256: "a".repeat(64), xfer: "/api/v1/agent-fs/t/X?exp=1&sig=Y" } as const;

  it("signs a fs2_req over EVERY field (canonicalFs2), with exp and the last required capability", async () => {
    const { server, sign, lastSent, deliver } = fs2Harness(["files", "files_write"]);
    const before = Math.floor(Date.now() / 1000);
    const p = server.sendFs2("s1", writeReq as any, 40_000);
    await flush();
    const sent = lastSent();
    expect(sent.type).toBe("fs2_req");
    expect(sent.sig).toBe("SIG");
    expect(sent.capability).toBe("files_write");
    expect(sent.timeoutMs).toBe(40_000);
    expect(sent.exp).toBeGreaterThanOrEqual(before + 40 + 300);
    expect(sent.exp).toBeLessThanOrEqual(before + 40 + 300 + 5);
    const { type: _t, sig: _s, ...fields } = sent;
    expect(sign).toHaveBeenLastCalledWith(canonicalFs2(fields));
    // every signed field is carried on the wire exactly as signed
    for (const k of ["reqId", "op", "scope", "subject", "path", "path2", "mode", "flags", "size", "sha256", "ifMatch", "xfer", "timeoutMs", "exp", "capability"]) {
      expect(fields).toHaveProperty(k);
    }
    await deliver({ type: "fs2_result", reqId: sent.reqId, ok: true, created: true, bytes: 5 });
    await expect(p).resolves.toMatchObject({ ok: true, created: true, bytes: 5 });
  });

  it("signs composeProject for an agent that checks it, and never sends it to one that cannot", async () => {
    const req = { ...base, scope: "container", subject: "shop-web-1", composeProject: "shop" };
    const caps = ["files", "terminal"];
    const old = fs2Harness(caps);
    const e = await old.server.sendFs2("s1", req as any, 5000).catch((x: unknown) => x);
    expect((e as any).getResponse()).toMatchObject({ code: "agent_too_old" });
    expect(old.socket.send).not.toHaveBeenCalled();

    const h = fs2Harness(caps, ["fs2_v1", "ctr_compose_project_v1"]);
    const p = h.server.sendFs2("s1", req as any, 5000);
    await flush();
    const sent = h.lastSent();
    expect(sent.composeProject).toBe("shop");
    const { type: _t, sig: _s, ...fields } = sent;
    expect(h.sign).toHaveBeenLastCalledWith(canonicalFs2(fields));
    expect(canonicalFs2(fields).endsWith("\n4:shop")).toBe(true);
    await h.deliver({ type: "fs2_result", reqId: sent.reqId, ok: true });
    await p;
  });

  it("refuses in order: offline, then a too-old agent (409 agent_too_old), then every capability in the set", async () => {
    const off = fs2Harness(["files"]);
    await expect(off.server.sendFs2("ghost", base as any, 5000)).rejects.toBeInstanceOf(AgentOfflineException);

    const old = fs2Harness(["files", "files_write"], ["cmd_journal_v1"]);
    const e1 = await old.server.sendFs2("s1", writeReq as any, 5000).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(HttpException);
    expect((e1 as any).getStatus()).toBe(409);
    expect((e1 as any).getResponse()).toMatchObject({ code: "agent_too_old" });
    expect(old.socket.send).not.toHaveBeenCalled();

    // only `files` granted: a mutating op names the MISSING files_write, with serverId
    const ro = fs2Harness(["files"]);
    const e2 = await ro.server.sendFs2("s1", writeReq as any, 5000).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(ForbiddenException);
    expect((e2 as any).getResponse()).toMatchObject({ statusCode: 403, code: "capability_not_granted", capability: "files_write", serverId: "s1" });
    expect(ro.socket.send).not.toHaveBeenCalled();
  });

  it("enforces the whole (scope, op) capability matrix before anything is signed", async () => {
    const ops = ["stat", "read", "write", "mkdir", "rename", "chmod", "delete"] as const;
    for (const scope of ["volume", "container"] as const) {
      for (const op of [...ops, "list"] as const) {
        const need = fs2RequiredCapabilities(scope, op);
        if (need.length === 0) continue; // volume list is not an fs2 op
        for (const missing of need) {
          const h = fs2Harness(need.filter((c) => c !== missing));
          const err = await h.server.sendFs2("s1", { ...base, op, scope } as any, 5000).catch((e: unknown) => e);
          expect(err).toBeInstanceOf(ForbiddenException);
          expect((err as any).getResponse().capability).toBe(missing);
          expect(h.socket.send).not.toHaveBeenCalled();
          expect(h.sign).not.toHaveBeenCalled();
        }
        const ok = fs2Harness(need);
        const p = ok.server.sendFs2("s1", { ...base, op, scope } as any, 5000);
        await flush();
        expect(ok.lastSent().capability).toBe(need[need.length - 1]);
        await ok.deliver({ type: "fs2_result", reqId: ok.lastSent().reqId, ok: true });
        await p;
      }
    }
    // an unknown (scope, op) is a 400, not a signed request
    const h = fs2Harness(["files", "files_write", "terminal"]);
    await expect(h.server.sendFs2("s1", { ...base, op: "list", scope: "volume" } as any, 5000)).rejects.toMatchObject({ status: 400 });
  });

  it("caps in-flight fs2 operations per server at 4 (429 busy), freeing a slot on completion", async () => {
    const h = fs2Harness(["files"]);
    const pending = Array.from({ length: 4 }, () => h.server.sendFs2("s1", base as any, 5000));
    await flush();
    const err = await h.server.sendFs2("s1", base as any, 5000).catch((e: unknown) => e);
    expect((err as any).getStatus()).toBe(429);
    expect((err as any).getResponse()).toMatchObject({ code: "busy" });
    await h.deliver({ type: "fs2_result", reqId: JSON.parse(h.socket.send.mock.calls[0][0]).reqId, ok: true });
    await pending[0];
    const again = h.server.sendFs2("s1", base as any, 5000);
    await flush();
    expect(h.socket.send).toHaveBeenCalledTimes(5);
    for (const c of h.socket.send.mock.calls.slice(1)) await h.deliver({ type: "fs2_result", reqId: JSON.parse(c[0]).reqId, ok: true });
    await Promise.all([...pending.slice(1), again]);
  });

  it("reserveFs2 holds a slot ahead of the send: it counts toward the cap, is released idempotently, and sendFs2 converts it", async () => {
    const h = fs2Harness(["files", "files_write"]);
    const slots = Array.from({ length: 4 }, () => h.server.reserveFs2("s1"));
    expect(() => h.server.reserveFs2("s1")).toThrow(HttpException); // 4 reserved => the 5th is refused UP FRONT
    try {
      h.server.reserveFs2("s1");
    } catch (e) {
      expect((e as HttpException).getStatus()).toBe(429);
      expect((e as HttpException).getResponse()).toMatchObject({ code: "busy" });
    }
    // a plain sendFs2 sees the reserved slots too
    await expect(h.server.sendFs2("s1", base as any, 5000)).rejects.toMatchObject({ status: 429 });
    // a request that RESERVED its slot is admitted and the slot becomes its pending entry (occupancy unchanged)
    const p = h.server.sendFs2("s1", writeReq as any, 5000, { reservation: slots[0] });
    await flush();
    expect(h.server.fs2InFlight("s1")).toBe(1);
    expect(() => h.server.reserveFs2("s1")).toThrow(HttpException); // 1 pending + 3 reserved = 4 still full
    slots[0](); // double release is a no-op
    expect(() => h.server.reserveFs2("s1")).toThrow(HttpException);
    slots[1]();
    expect(() => h.server.reserveFs2("s1")()).not.toThrow(); // one slot freed
    await h.deliver({ type: "fs2_result", reqId: h.lastSent().reqId, ok: true });
    await p;
    // other servers are independent
    expect(() => h.server.reserveFs2("s2")()).not.toThrow();
    slots[2]();
    slots[3]();
  });

  it("rejects with the agent's typed code on ok:false (FsRemoteException)", async () => {
    const h = fs2Harness(["files", "files_write"]);
    const p = h.server.sendFs2("s1", { ...base, op: "mkdir" } as any, 5000);
    await flush();
    await h.deliver({ type: "fs2_result", reqId: h.lastSent().reqId, ok: false, code: "exists", error: "already exists" });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FsRemoteException);
    expect((err as any).getStatus()).toBe(409);
    expect((err as any).getResponse()).toEqual({ statusCode: 409, code: "exists", message: "already exists" });
  });

  it("accepts a result ONLY from the authed socket that owns the request", async () => {
    const h = fs2Harness(["files"]);
    const p = h.server.sendFs2("s1", base as any, 5000);
    await flush();
    const reqId = h.lastSent().reqId;
    const other = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (h.server as any).state.set(other, { nonce: "n", serverId: "s2", authed: true, features: new Set() });
    await h.deliver({ type: "fs2_result", reqId, ok: true }, other);
    expect((h.server as any).fs2Pending.has(reqId)).toBe(true); // a foreign reply is ignored
    const unauthed = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (h.server as any).state.set(unauthed, { nonce: "n", authed: false, features: new Set() });
    await h.deliver({ type: "fs2_result", reqId, ok: true }, unauthed);
    expect((h.server as any).fs2Pending.has(reqId)).toBe(true);
    await h.deliver({ type: "fs2_result", reqId, ok: true, stat: { name: "f" } });
    await expect(p).resolves.toMatchObject({ ok: true, stat: { name: "f" } });
    // fs_result (legacy) and fs2_result are separate maps: a legacy reply never resolves an fs2 request
    expect((h.server as any).fsPending.size).toBe(0);
  });

  it("rejects pending fs2 ops when the agent disconnects, and times out with a 504", async () => {
    const h = fs2Harness(["files"]);
    const p = h.server.sendFs2("s1", base as any, 5000);
    await flush();
    (h.server as any).rejectPendingFor("s1");
    await expect(p).rejects.toBeInstanceOf(AgentDisconnectedException);
    expect((h.server as any).fs2Pending.size).toBe(0);

    const t = h.server.sendFs2("s1", base as any, 15);
    const err = await t.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentCommandTimeoutException);
    expect((h.server as any).fs2Pending.size).toBe(0);
  });

  it("leaves the legacy fs_req path alone (still signs canonicalFs, still gated on files only)", async () => {
    const h = fs2Harness(["files"]);
    const p = h.server.sendFsReq("s1", "list", "tugra_appv_x_data", "sub");
    await flush();
    expect(h.lastSent().type).toBe("fs_req");
    expect(h.sign).toHaveBeenLastCalledWith("fs\n" + h.lastSent().reqId + "\nlist\ntugra_appv_x_data\nsub\nfiles");
    await h.deliver({ type: "fs_result", reqId: h.lastSent().reqId, ok: true, entries: [] });
    await p;
  });
});

describe("AgentWsServer coolify_secrets (sealed secret read)", () => {
  function h(caps: string[] = ["coolify_secrets"], features: string[] = ["cmd_journal_v1", "coolify_secrets_v1"]) {
    const sign = jest.fn().mockReturnValue("SIG");
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(caps) } as any;
    const server = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, { sign, publicKeySpkiBase64: "K" } as any, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    const other = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(socket, { nonce: "n", serverId: "s1", authed: true, features: new Set(features) });
    (server as any).state.set(other, { nonce: "n", serverId: "s2", authed: true, features: new Set(features) });
    (server as any).sockets.set("s1", socket);
    (server as any).sockets.set("s2", other);
    const lastSent = () => JSON.parse(socket.send.mock.calls.at(-1)![0]);
    const deliver = (msg: object, s = socket) => (server as any).onMessage(s, JSON.stringify(msg));
    return { server, socket, other, sign, lastSent, deliver };
  }
  const req = { runId: "run-1", classes: ["env"] as any, refs: ["env:abc"], recipientKey: "AAAA" };

  it("signs canonicalCoolifySecrets with the TARGET server id inside the signature, a short exp and the fixed capability", async () => {
    const { server, sign, lastSent, deliver } = h();
    const before = Math.floor(Date.now() / 1000);
    const p = server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    const sent = lastSent();
    expect(sent).toMatchObject({ type: "coolify_secrets_req", runId: "run-1", classes: ["env"], refs: ["env:abc"], recipientKey: "AAAA", capability: "coolify_secrets", sig: "SIG" });
    expect(sent.exp).toBeGreaterThanOrEqual(before + 60);
    expect(sent.exp).toBeLessThanOrEqual(before + 15 * 60);
    expect(sent).not.toHaveProperty("serverId"); // signed, not sent: the agent uses its own stored id
    expect(sign).toHaveBeenLastCalledWith(canonicalCoolifySecrets({ serverId: "s1", reqId: sent.reqId, runId: "run-1", classes: ["env"], refs: ["env:abc"], recipientKey: "AAAA", exp: sent.exp, capability: "coolify_secrets" }));
    await deliver({ type: "coolify_secrets_result", reqId: sent.reqId, ok: true, records: [], final: true });
    await expect(p).resolves.toEqual([]);
  });

  it("refuses before signing: offline, too-old agent, capability not granted, bad shape", async () => {
    const a = h();
    await expect(a.server.sendCoolifySecrets("ghost", req, 5000)).rejects.toBeInstanceOf(AgentOfflineException);
    const old = h(["coolify_secrets"], ["cmd_journal_v1"]);
    const e1 = await old.server.sendCoolifySecrets("s1", req, 5000).catch((e: unknown) => e);
    expect((e1 as any).getResponse()).toMatchObject({ code: "agent_too_old" });
    const nocap = h([]);
    const e2 = await nocap.server.sendCoolifySecrets("s1", req, 5000).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(ForbiddenException);
    expect((e2 as any).getResponse()).toMatchObject({ code: "capability_not_granted", capability: "coolify_secrets" });
    const bad = h();
    await expect(bad.server.sendCoolifySecrets("s1", { ...req, refs: [] }, 5000)).rejects.toBeInstanceOf(HttpException);
    await expect(bad.server.sendCoolifySecrets("s1", { ...req, refs: Array.from({ length: 201 }, (_, i) => `env:r${i}`) }, 5000)).rejects.toBeInstanceOf(HttpException);
    for (const x of [a, old, nocap, bad]) expect(x.socket.send).not.toHaveBeenCalled();
    expect(a.sign).not.toHaveBeenCalled();
    expect(nocap.sign).not.toHaveBeenCalled();
  });

  it("allows one request per server at a time (429 busy) and frees the slot on the final frame", async () => {
    const { server, socket, lastSent, deliver } = h();
    const p1 = server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    const e = await server.sendCoolifySecrets("s1", req, 60_000).catch((x: unknown) => x);
    expect((e as any).getStatus()).toBe(429);
    expect(socket.send).toHaveBeenCalledTimes(1);
    await deliver({ type: "coolify_secrets_result", reqId: lastSent().reqId, ok: true, final: true });
    await p1;
    const p2 = server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    await deliver({ type: "coolify_secrets_result", reqId: lastSent().reqId, ok: true, final: true });
    await expect(p2).resolves.toEqual([]);
  });

  it("collects records across frames and resolves on the final one", async () => {
    const { server, lastSent, deliver } = h();
    const p = server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    const reqId = lastSent().reqId;
    await deliver({ type: "coolify_secrets_result", reqId, ok: true, records: [{ ref: "env:a", field: "value", class: "env", env: "tse1.AAA" }] });
    await deliver({ type: "coolify_secrets_result", reqId, ok: true, records: [{ ref: "env:b", field: "value", code: "bad_mac" }], final: true });
    await expect(p).resolves.toEqual([
      { ref: "env:a", field: "value", class: "env", env: "tse1.AAA" },
      { ref: "env:b", field: "value", code: "bad_mac" },
    ]);
  });

  it("maps a refusal to a fixed code and never repeats agent-supplied text", async () => {
    const { server, lastSent, deliver } = h();
    const p = server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    await deliver({ type: "coolify_secrets_result", reqId: lastSent().reqId, ok: false, code: "revoked", final: true });
    await expect(p).rejects.toMatchObject({ code: "revoked" });
    const q = server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    await deliver({ type: "coolify_secrets_result", reqId: lastSent().reqId, ok: false, code: "the password is hunter2", final: true });
    const err = await q.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CoolifySecretsRemoteException);
    expect((err as CoolifySecretsRemoteException).code).toBe("failed");
    expect(String(err)).not.toContain("hunter2");
  });

  it("ignores a result from another server's socket or for an unknown request", async () => {
    const { server, other, lastSent, deliver } = h();
    const p = server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    const reqId = lastSent().reqId;
    await deliver({ type: "coolify_secrets_result", reqId, ok: true, records: [{ ref: "env:evil", field: "value", code: "bad_mac" }], final: true }, other);
    await deliver({ type: "coolify_secrets_result", reqId: "nope", ok: true, final: true });
    let settled = false;
    void p.then(() => (settled = true), () => (settled = true));
    await flush();
    expect(settled).toBe(false);
    await deliver({ type: "coolify_secrets_result", reqId, ok: true, final: true });
    await expect(p).resolves.toEqual([]);
  });

  it("rejects when the agent disconnects, and bounds what a hostile agent can make the hub hold", async () => {
    const a = h();
    const p = a.server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    (a.server as any).rejectPendingFor("s1");
    await expect(p).rejects.toBeInstanceOf(AgentDisconnectedException);

    const b = h();
    const q = b.server.sendCoolifySecrets("s1", req, 60_000);
    await flush();
    const reqId = b.lastSent().reqId;
    const rec = { ref: "env:a", field: "value", code: "bad_mac" };
    await b.deliver({ type: "coolify_secrets_result", reqId, ok: true, records: Array.from({ length: 5001 }, () => rec) });
    await expect(q).rejects.toMatchObject({ code: "failed" });
  });

  it("times out", async () => {
    jest.useFakeTimers();
    try {
      const { server } = h();
      const p = server.sendCoolifySecrets("s1", req, 1000);
      const assertion = expect(p).rejects.toBeInstanceOf(AgentCommandTimeoutException);
      await jest.advanceTimersByTimeAsync(1100);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("AgentWsServer coolify_ssh_req (install the agent over Coolify's SSH keys)", () => {
  function sshHarness(caps: string[], features: string[] = ["cmd_journal_v1", "coolify_ssh_v1"]) {
    const sign = jest.fn().mockReturnValue("SIG");
    const servers = { markOffline: jest.fn(), healOnline: jest.fn(), grantedCapabilities: jest.fn().mockResolvedValue(caps) } as any;
    const server = new AgentWsServer({} as any, servers, { ingest: jest.fn() } as any, { ingest: jest.fn() } as any, { sign, publicKeySpkiBase64: "K" } as any, {} as any);
    const socket = { readyState: 1, send: jest.fn(), on: jest.fn(), close: jest.fn() } as any;
    (server as any).state.set(socket, { nonce: "n", serverId: "s1", authed: true, features: new Set(features) });
    (server as any).sockets.set("s1", socket);
    const lastSent = () => JSON.parse(socket.send.mock.calls.at(-1)![0]);
    const deliver = (msg: object, s = socket) => (server as any).onMessage(s, JSON.stringify(msg));
    return { server, socket, sign, lastSent, deliver };
  }
  const req = { op: "probe", coolifyServerUuid: "abc123def456", scriptSha256: "a".repeat(64), payloadSha256: "b".repeat(64), useSudo: false, expectedHostKeyFp: "" } as const;

  it("signs the frame over the nine canonical fields, with exp and the coolify_ssh capability", async () => {
    const { server, sign, lastSent, deliver } = sshHarness(["coolify_ssh"]);
    const before = Math.floor(Date.now() / 1000);
    const p = server.sendCoolifySsh("s1", req, 60_000);
    await flush();
    const sent = lastSent();
    expect(sent.type).toBe("coolify_ssh_req");
    expect(sent.sig).toBe("SIG");
    expect(sent.capability).toBe("coolify_ssh");
    expect(sent.exp).toBeGreaterThanOrEqual(before + 60 + 120);
    expect(sign).toHaveBeenLastCalledWith(canonicalCoolifySsh(sent));
    await deliver({ type: "coolify_ssh_result", reqId: sent.reqId, ok: true, code: "ok_installed" });
    await expect(p).resolves.toMatchObject({ ok: true, code: "ok_installed" });
  });

  it("refuses, before signing anything, when the agent is offline, too old, or lacks the capability", async () => {
    const off = sshHarness(["coolify_ssh"]);
    await expect(off.server.sendCoolifySsh("ghost", req, 5000)).rejects.toBeInstanceOf(AgentOfflineException);
    const old = sshHarness(["coolify_ssh"], ["cmd_journal_v1"]);
    const e1 = await old.server.sendCoolifySsh("s1", req, 5000).catch((e: unknown) => e);
    expect((e1 as any).getResponse()).toMatchObject({ code: "agent_too_old" });
    const no = sshHarness(["deploy", "files"]);
    const e2 = await no.server.sendCoolifySsh("s1", req, 5000).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(ForbiddenException);
    expect((e2 as any).getResponse()).toMatchObject({ code: "capability_not_granted", capability: "coolify_ssh" });
    for (const h of [old, no]) expect(h.socket.send).not.toHaveBeenCalled();
    expect(old.sign).not.toHaveBeenCalled();
  });

  it("ignores a result from another socket or an unauthenticated one", async () => {
    const h = sshHarness(["coolify_ssh"]);
    const p = h.server.sendCoolifySsh("s1", req, 5000);
    p.catch(() => undefined);
    await flush();
    const reqId = h.lastSent().reqId;
    const other = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (h.server as any).state.set(other, { nonce: "n", serverId: "s2", authed: true });
    await h.deliver({ type: "coolify_ssh_result", reqId, ok: true, code: "ok_installed" }, other);
    const unauthed = { readyState: 1, send: jest.fn(), on: jest.fn() } as any;
    (h.server as any).state.set(unauthed, { nonce: "n", serverId: "s1", authed: false });
    await h.deliver({ type: "coolify_ssh_result", reqId, ok: true, code: "ok_installed" }, unauthed);
    expect((h.server as any).cooSshPending.has(reqId)).toBe(true);
  });

  it("rejects a pending request when the agent disconnects, and times out", async () => {
    const h = sshHarness(["coolify_ssh"]);
    const p = h.server.sendCoolifySsh("s1", req, 5000);
    await flush();
    (h.server as any).rejectPendingFor("s1");
    await expect(p).rejects.toBeInstanceOf(AgentDisconnectedException);
    jest.useFakeTimers();
    try {
      const h2 = sshHarness(["coolify_ssh"]);
      const p2 = h2.server.sendCoolifySsh("s1", req, 1000);
      p2.catch(() => undefined);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      await expect(p2).rejects.toBeInstanceOf(AgentCommandTimeoutException);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("AgentWsServer agent_update_result", () => {
  it("records a failed update so it stops counting as in flight; a success or a no-op records nothing", async () => {
    const { servers, deliver } = harness();
    servers.recordAgentUpdateFailure = jest.fn().mockResolvedValue(true);
    await deliver({ type: "agent_update_result", reqId: "r1", targetVersion: "0.2.0", ok: false, phase: "pull", error: "docker pull: failed to cleanup extract" });
    await flush();
    expect(servers.recordAgentUpdateFailure).toHaveBeenCalledWith("s1", { to: "0.2.0", phase: "pull", error: "docker pull: failed to cleanup extract" });
    await deliver({ type: "agent_update_result", reqId: "r2", targetVersion: "0.2.0", ok: true, phase: "applying" });
    await deliver({ type: "agent_update_result", reqId: "r3", targetVersion: "0.2.0", ok: false, phase: "noop", error: "target not newer than current" });
    await flush();
    expect(servers.recordAgentUpdateFailure).toHaveBeenCalledTimes(1);
  });

  it("a recording that fails does not break the socket", async () => {
    const { servers, deliver } = harness();
    servers.recordAgentUpdateFailure = jest.fn().mockRejectedValue(new Error("db down"));
    // onMessage returns Promise<void>: it must resolve (a rejected recording is swallowed and logged), not reject
    await expect(deliver({ type: "agent_update_result", reqId: "r1", targetVersion: "0.2.0", ok: false, phase: "pull", error: "x" })).resolves.toBeUndefined();
    await flush();
    expect(servers.recordAgentUpdateFailure).toHaveBeenCalled();
  });
});

describe("AgentWsServer protocol v3: catalog operations (op frames)", () => {
  const withOps = (h: ReturnType<typeof harness>, features: string[]) => {
    (h.server as any).state.get(h.socket).features = new Set(features);
  };

  it("signs canonicalOp over the canonical arguments and resolves on the command_result", async () => {
    const h = harness();
    withOps(h, ["op_catalog_v1", "op:cleanup.prune"]);
    const sign = jest.spyOn(hubSign, "sign");
    const p = h.server.sendOp("s1", "cleanup.prune", { volumes: "false", retentionHours: "168", cacheKeepGb: "10" }, "cleanup", 5000);
    await flush();
    const sent = h.lastSent();
    expect(sent).toMatchObject({ type: "op", op: "cleanup.prune", args: '{"cacheKeepGb":"10","retentionHours":"168","volumes":"false"}', capability: "cleanup", timeoutMs: 5000, sig: "SIG" });
    expect(sign).toHaveBeenLastCalledWith(canonicalOp(sent.reqId, "cleanup.prune", sent.args, 5000, "cleanup"));
    await h.deliver({ type: "command_result", reqId: sent.reqId, exitCode: 0, output: "Total reclaimed space: 1GB" });
    await expect(p).resolves.toEqual({ exitCode: 0, output: "Total reclaimed space: 1GB" });
  });

  it("an agent that does not advertise the operation gets none: the caller keeps the signed script", async () => {
    const h = harness();
    withOps(h, ["op_catalog_v1"]); // the catalog, but not this operation
    expect(h.server.supportsOp("s1", "cleanup.prune")).toBe(false);
    await expect(h.server.sendOp("s1", "cleanup.prune", {}, "cleanup")).rejects.toThrow();
    withOps(h, ["op:cleanup.prune"]); // the operation without the catalog feature is not enough either
    expect(h.server.supportsOp("s1", "cleanup.prune")).toBe(false);
    withOps(h, ["op_catalog_v1", "op:cleanup.prune"]);
    expect(h.server.supportsOp("s1", "cleanup.prune")).toBe(true);
    await expect(h.server.sendOp("s1", "Cleanup;prune", {}, "cleanup")).rejects.toThrow(/invalid operation name/);
  });

  it("never signs an op for a capability the server was not granted", async () => {
    const h = harness();
    withOps(h, ["op_catalog_v1", "op:cleanup.prune"]);
    h.servers.grantedCapabilities.mockResolvedValue(["deploy"]);
    await expect(h.server.sendOp("s1", "cleanup.prune", { volumes: "false" }, "cleanup")).rejects.toThrow(/not granted/);
    expect(h.socket.send).not.toHaveBeenCalled();
  });

  it("a server that takes catalog operations only under a capability is never sent a signed script there; its operations and other capabilities go on", async () => {
    const h = harness();
    withOps(h, ["op_catalog_v1", "op:cleanup.prune", "catalog_only:cleanup"]);
    h.servers.grantedCapabilities.mockResolvedValue(["cleanup", "deploy"]);
    const beforeSend = jest.fn();
    await expect(h.server.sendCommand("s1", "docker system df", "cleanup", 1000, undefined, undefined, { beforeSend })).rejects.toMatchObject({ status: 409, response: { code: "agent_catalog_only", capability: "cleanup" } });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(h.socket.send).not.toHaveBeenCalled();
    const op = h.server.sendOp("s1", "cleanup.prune", { volumes: "false", retentionHours: "168", cacheKeepGb: "10" }, "cleanup", 5000);
    await flush();
    expect(h.lastSent()).toMatchObject({ type: "op", op: "cleanup.prune" });
    await h.deliver({ type: "command_result", reqId: h.lastSent().reqId, exitCode: 0, output: "" });
    await op;
    const cmd = h.server.sendCommand("s1", "docker ps", "deploy", 5000);
    await flush();
    expect(h.lastSent()).toMatchObject({ type: "command", capability: "deploy" });
    await h.deliver({ type: "command_result", reqId: h.lastSent().reqId, exitCode: 0, output: "" });
    await cmd;
  });
});
