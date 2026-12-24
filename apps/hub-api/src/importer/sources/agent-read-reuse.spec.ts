import { ImportSourceFactory } from "./import-source.factory";
import { AgentSecretStores } from "./agent-secrets";
import { AGENT_READ_MAX_AGE_MS, AGENT_READ_REUSE_MS, AgentReadCache } from "./agent-read-reuse";
import { ImporterService } from "../importer.service";
import { OPENED, secretsRead } from "../__fixtures__/agent-secrets.fixture";
import { fakePort } from "../__fixtures__/agent-secrets-port";
import type { AgentRead } from "../../coolify-takeover/coolify-agent-read";

const EXTRA = 250;

/** The fixture read with many more service stacks. */
function bigRead(): AgentRead {
  const read = secretsRead();
  const services = read.sections.get("services")!;
  const one = services.find((s) => s.uuid === "svc-analytics")!;
  read.sections.set("services", [...services, ...Array.from({ length: EXTRA }, (_, i) => ({ ...one, id: 1000 + i, uuid: `svc-extra-${i}`, name: `extra-${String(i).padStart(3, "0")}` }))]);
  return read;
}

function make() {
  const reader = { read: jest.fn(async (_serverId: string) => bigRead()), supportsEnvRowRefs: () => false };
  const port = fakePort({ opened: OPENED });
  const stores = new AgentSecretStores(port);
  const factory = new ImportSourceFactory({ create: jest.fn() } as never, { create: jest.fn() } as never, reader as never, { stores } as never);
  const session = { id: "sess-1", teamId: "t1", actorId: "u1", sourceKind: "coolify", baseUrl: "agent://srv-agent", tokenEnc: "", transport: "agent", agentServerId: "srv-agent", scopeKey: "", status: "active", expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(), hostLinks: null, sourceTeamRef: "1", teamMap: null };
  const prisma = {
    importSession: { findUnique: jest.fn().mockResolvedValue(session), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    coolifyInventory: { findFirst: jest.fn().mockResolvedValue({ id: "i" }) },
    application: { findMany: jest.fn().mockResolvedValue([]) },
    server: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const access = { requirePermission: jest.fn(), requireRole: jest.fn(), teamIds: jest.fn(async () => ["t1"]), permissionsByTeam: jest.fn(async () => new Map()) };
  const svc = new ImporterService({} as never, prisma as never, { encrypt: (s: string) => s, decrypt: (s: string) => s } as never, access as never, { log: jest.fn() } as never, factory);
  const preview = () => svc.previewServices("u1", { sessionId: "sess-1", sourceKind: "coolify" } as never);
  const plan = () => svc.plan("u1", { sourceKind: "coolify", sessionId: "sess-1" });
  return { reader, port, factory, svc, preview, plan };
}

describe("the service preview of an agent session does not read the Coolify host again", () => {
  it("after the plan, previews of hundreds of services cost no agent command at all", async () => {
    const m = make();
    await m.plan();
    expect(m.reader.read).toHaveBeenCalledTimes(1);
    const sealed = m.port.calls.length;
    const res = await m.preview();
    await m.preview();
    await m.preview();
    expect(res.services.length).toBeGreaterThan(EXTRA);
    expect(m.reader.read).toHaveBeenCalledTimes(1);
    expect(m.port.calls.length).toBe(sealed);
  });

  it("without a plan first, any number of previews (also two at once) read the host once", async () => {
    const m = make();
    await Promise.all([m.preview(), m.preview()]);
    await m.preview();
    expect(m.reader.read).toHaveBeenCalledTimes(1);
    expect(m.port.calls).toHaveLength(1); // one sealed read for the compose text of every stack
  });

  it("answers the same from the kept read as from a fresh one", async () => {
    const fresh = await make().preview();
    const m = make();
    await m.plan();
    expect(await m.preview()).toEqual(fresh);
  });

  it("the plan always reads fresh", async () => {
    const m = make();
    await m.plan();
    await m.plan();
    expect(m.reader.read).toHaveBeenCalledTimes(2);
  });

  it("a failed read is not kept, and a session that ended loses its read", async () => {
    const m = make();
    m.reader.read.mockRejectedValueOnce(new Error("agent gone"));
    await expect(m.preview()).rejects.toThrow();
    await m.preview();
    expect(m.reader.read).toHaveBeenCalledTimes(2);
    await m.factory.finishAgentRun("srv-agent", "sess-1");
    await m.preview();
    expect(m.reader.read).toHaveBeenCalledTimes(3);
  });
});

describe("AgentReadCache", () => {
  afterEach(() => jest.useRealTimers());

  it("forgets a read after its time, and keeps only the newest sessions", async () => {
    jest.useFakeTimers();
    const read = jest.fn(async () => secretsRead());
    const cache = new AgentReadCache();
    const ask = (session: string) => cache.portFor({ read }, session, "reuse").read("srv");
    await ask("a");
    await ask("a");
    expect(read).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(AGENT_READ_REUSE_MS + 1);
    await ask("a");
    expect(read).toHaveBeenCalledTimes(2);
    await ask("b");
    await ask("c");
    await ask("a");
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("each use starts the time again, up to a limit; an apply reads fresh and lets the kept read go", async () => {
    jest.useFakeTimers();
    const read = jest.fn(async () => secretsRead());
    const cache = new AgentReadCache();
    const ask = (mode: "reuse" | "keep" | "fresh") => cache.portFor({ read }, "a", mode).read("srv");
    await ask("keep");
    for (let t = 0; t + AGENT_READ_REUSE_MS - 1000 < AGENT_READ_MAX_AGE_MS; t += AGENT_READ_REUSE_MS - 1000) {
      jest.advanceTimersByTime(AGENT_READ_REUSE_MS - 1000);
      await ask("reuse");
    }
    expect(read).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(AGENT_READ_REUSE_MS - 1000);
    await ask("reuse");
    expect(read).toHaveBeenCalledTimes(2);
    await ask("fresh");
    await ask("reuse");
    expect(read).toHaveBeenCalledTimes(4);
  });
});
