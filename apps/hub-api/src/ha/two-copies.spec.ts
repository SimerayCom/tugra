import type { HubCopy as HubCopyClass } from "./run-hub";
import { leaseTiming } from "./hub-lease";
import { LeaseLine, MemoryLeaseStore } from "./testing/memory-lease-store";

/**
 * Two hub copies on one database. Each copy gets its own instance of the modules (as two processes have), a REAL agent gateway and a small
 * hub that behaves like the real one: at start it cleans up what a dead hub left, and then it dispatches a backup, a deploy and a delete
 * every ten seconds without asking whether anybody else does the same. The lease has to make that safe.
 */
const T = leaseTiming(30_000);
const WORK = ["backup", "deploy", "delete"] as const;
const CAPABILITY = { backup: "backup", deploy: "deploy", delete: "database" } as const;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

interface Sent {
  copy: string;
  at: number;
  command: string;
}

function world() {
  const shared = new MemoryLeaseStore();
  const sent: Sent[] = [];
  const events: string[] = [];

  function copy(name: string) {
    let HubCopy!: typeof HubCopyClass;
    let AgentWsServer!: typeof import("../agent-gateway/agent-ws.server").AgentWsServer;
    jest.isolateModules(() => {
      /* eslint-disable @typescript-eslint/no-require-imports */
      HubCopy = (require("./run-hub") as typeof import("./run-hub")).HubCopy;
      AgentWsServer = (require("../agent-gateway/agent-ws.server") as typeof import("../agent-gateway/agent-ws.server")).AgentWsServer;
      /* eslint-enable @typescript-eslint/no-require-imports */
    });
    const line = new LeaseLine(shared);
    let timer: NodeJS.Timeout | undefined;
    const leaders: (string | null)[] = [];
    const servers = { grantedCapabilities: jest.fn().mockResolvedValue(["backup", "deploy", "database"]) };
    const gateway = new AgentWsServer({} as never, servers as never, {} as never, {} as never, { sign: () => "SIG" } as never, {} as never);
    (gateway as unknown as { sockets: Map<string, unknown> }).sockets.set("s1", {
      readyState: 1,
      send: (frame: string) => sent.push({ copy: name, at: Date.now(), command: (JSON.parse(frame) as { command: string }).command }),
    });
    const dispatch = async () => {
      for (const w of WORK) {
        void gateway.sendCommand("s1", w, CAPABILITY[w], 5_000).catch(() => undefined); // the agent never answers here
      }
      await flush();
    };
    const exit = jest.fn((code: number) => {
      events.push(`${name}:exit:${code}`);
      if (timer) clearInterval(timer);
    });
    const start = jest.fn(async () => {
      events.push(`${name}:start`);
      await dispatch();
      timer = setInterval(() => void dispatch(), 10_000);
      return {
        listen: async () => void events.push(`${name}:listen`),
        take: () => undefined,
        close: async () => {
          clearInterval(timer);
          events.push(`${name}:close`);
        },
      };
    });
    const hub = new HubCopy({
      ha: { timing: T, port: 3009, address: `${name}:3009`, key: Buffer.alloc(32) },
      hubPort: 3000,
      store: line,
      start,
      exit,
      door: { listen: async () => 3000, close: async () => undefined, setLeader: (l) => void leaders.push(l && `${l.host}:${l.port}#${l.epoch}`) },
      copies: () => ({ listen: async () => 3009, refuseNew: () => undefined, close: () => undefined }),
    });
    return { name, hub, line, start, exit, dispatch, leaders };
  }
  return { shared, sent, events, copy };
}

/** Advance in steps, so the real setImmediate turns between them can run. */
async function pass(ms: number) {
  for (let done = 0; done < ms; done += 1_000) {
    await jest.advanceTimersByTimeAsync(Math.min(1_000, ms - done));
    await flush();
  }
}

/** No moment at which both copies sent work, and never the same work twice in one round. */
function expectOneAtATime(sent: Sent[]) {
  const seen = new Set<string>();
  let last = "";
  const order: string[] = [];
  for (const s of sent) {
    expect(seen.has(`${s.at}:${s.command}`)).toBe(false);
    seen.add(`${s.at}:${s.command}`);
    if (s.copy !== last) order.push(s.copy);
    last = s.copy;
  }
  expect(new Set(order).size).toBe(order.length); // a copy that was replaced never sends again
}

beforeEach(() => jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "queueMicrotask"], now: 1_000_000 }));
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
});

jest.setTimeout(60_000); // every copy loads its own modules inside the test, and the clock of the hub is a fake one: only that loading takes real time

describe("two hub copies on one database", () => {
  it("only one starts its schedulers and boot cleanup; every backup, deploy and delete is sent once", async () => {
    const w = world();
    const a = w.copy("a");
    const b = w.copy("b");
    void a.hub.run();
    void b.hub.run();
    await pass(3 * 60_000);
    expect(a.start.mock.calls.length + b.start.mock.calls.length).toBe(1);
    expect(w.sent.length).toBeGreaterThan(3 * 15);
    expect(new Set(w.sent.map((s) => s.copy)).size).toBe(1);
    expectOneAtATime(w.sent);
  });

  it("a clean stop hands over within one round, after the first copy has closed", async () => {
    const w = world();
    const a = w.copy("a");
    const b = w.copy("b");
    void a.hub.run();
    await pass(1_000);
    void b.hub.run();
    await pass(30_000);
    await a.hub.stop();
    expect(a.exit).toHaveBeenCalledWith(0);
    expect(a.line.closed).toBe(true);
    await pass(T.renewMs + 1_000);
    expect(b.start).toHaveBeenCalledTimes(1);
    await a.dispatch(); // whatever the old copy still tries
    await pass(60_000);
    expect(w.events).toEqual(["a:start", "a:listen", "a:close", "a:exit:0", "b:start", "b:listen"]);
    expect(b.leaders[0]).toBe("a:3009#1"); // it passed connections on to a, and to nobody once it took over
    expect(b.leaders.at(-1)).toBeNull();
    expectOneAtATime(w.sent);
  });

  it("a copy that lost the database ends before the other one starts", async () => {
    const w = world();
    const a = w.copy("a");
    const b = w.copy("b");
    void a.hub.run();
    await pass(1_000);
    void b.hub.run();
    await pass(30_000);
    a.line.cut = true;
    await pass(60_000);
    expect(w.events).toEqual(["a:start", "a:listen", "a:exit:1", "b:start", "b:listen"]);
    expectOneAtATime(w.sent);
  });

  it("a copy that was paused sends nothing when it wakes up, although none of its timers ran yet", async () => {
    const w = world();
    const a = w.copy("a");
    void a.hub.run();
    await pass(12_000);
    jest.setSystemTime(Date.now() + 5 * 60_000); // a is frozen: time goes on, its timers do not
    const b = w.copy("b");
    void b.hub.run();
    await flush();
    expect(b.start).toHaveBeenCalledTimes(1);
    const before = w.sent.filter((s) => s.copy === "a").length;

    await a.dispatch(); // the first thing it does after the pause
    expect(w.sent.filter((s) => s.copy === "a")).toHaveLength(before);
    expect(a.exit).toHaveBeenCalledTimes(1);
    expect(a.exit).toHaveBeenCalledWith(1);
    await pass(60_000);
    expectOneAtATime(w.sent);
  });

  it("a copy whose app does not start gives the lease back at once", async () => {
    const w = world();
    const a = w.copy("a");
    a.start.mockRejectedValueOnce(new Error("no Redis"));
    void a.hub.run();
    await flush();
    expect(a.exit).toHaveBeenCalledWith(1);
    const b = w.copy("b");
    void b.hub.run();
    await flush();
    expect(b.start).toHaveBeenCalledTimes(1);
  });

  it("a stop during the start lets the app come up and closes it before another copy may start", async () => {
    const w = world();
    const a = w.copy("a");
    let up!: () => void;
    const started = new Promise<void>((r) => (up = r));
    const real = a.start.getMockImplementation()!;
    a.start.mockImplementationOnce(async () => {
      const hub = await real();
      await started;
      return hub;
    });
    void a.hub.run();
    await flush();
    const stopped = a.hub.stop();
    const b = w.copy("b");
    void b.hub.run();
    await pass(12_000);
    expect(b.start).not.toHaveBeenCalled(); // a still writes
    up();
    await flush();
    await stopped;
    await pass(T.renewMs + 1_000);
    expect(w.events).toEqual(["a:start", "a:close", "a:exit:0", "b:start", "b:listen"]);
    expectOneAtATime(w.sent);
  });

  it("a waiting copy stops without starting anything", async () => {
    const w = world();
    const a = w.copy("a");
    const b = w.copy("b");
    void a.hub.run();
    await pass(1_000);
    void b.hub.run();
    await pass(10_000);
    await b.hub.stop();
    expect(b.start).not.toHaveBeenCalled();
    expect(b.exit).toHaveBeenCalledWith(0);
    expect(w.shared.row?.epoch).toBe(1); // it did not touch the lease of the copy that runs
  });
});
