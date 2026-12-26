import { ImportSourceFactory } from "./import-source.factory";
import { CoolifySource } from "./coolify.source";
import { DokploySource } from "./dokploy.source";
import { CaproverSource } from "./caprover.source";
import { AgentCoolifySource } from "./agent-coolify.source";
import { PortainerSource } from "./portainer.source";

describe("ImportSourceFactory", () => {
  const makeFactory = () => {
    const coolifyCreate = jest.fn(() => ({ get: jest.fn() }));
    const dokployCreate = jest.fn(() => ({ get: jest.fn() }));
    return { factory: new ImportSourceFactory({ create: coolifyCreate } as never, { create: dokployCreate } as never), coolifyCreate, dokployCreate };
  };

  it("builds a CoolifySource for the coolify kind, wiring the client with the baseUrl + token", () => {
    const { factory, coolifyCreate } = makeFactory();
    const src = factory.create("coolify", "https://c.example.com", "TOK");
    expect(src).toBeInstanceOf(CoolifySource);
    expect(src.kind).toBe("coolify");
    expect(coolifyCreate).toHaveBeenCalledWith("https://c.example.com", "TOK");
  });

  it("builds a DokploySource for the dokploy kind, wiring the client with the baseUrl + api key", () => {
    const { factory, dokployCreate } = makeFactory();
    const src = factory.create("dokploy", "https://d.example.com:3000", "KEY");
    expect(src).toBeInstanceOf(DokploySource);
    expect(src.kind).toBe("dokploy");
    expect(dokployCreate).toHaveBeenCalledWith("https://d.example.com:3000", "KEY");
  });

  describe("caprover", () => {
    const build = () => {
      const create = jest.fn(() => ({ get: jest.fn() }));
      const login = jest.fn(async () => "LOGIN_TOKEN");
      const factory = new ImportSourceFactory({ create: jest.fn() } as never, { create: jest.fn() } as never, undefined, undefined, { create, login } as never);
      return { factory, create, login };
    };

    it("builds a CaproverSource over a client wired with the baseUrl + login token", () => {
      const { factory, create } = build();
      const src = factory.create("caprover", "https://captain.example.com", "LOGIN_TOKEN");
      expect(src).toBeInstanceOf(CaproverSource);
      expect(src.kind).toBe("caprover");
      expect(create).toHaveBeenCalledWith("https://captain.example.com", "LOGIN_TOKEN");
    });

    it("exchanges the typed password for a login token; the other kinds keep what was typed", async () => {
      const { factory, login } = build();
      await expect(factory.credential("caprover", "https://captain.example.com", "dash-pw")).resolves.toBe("LOGIN_TOKEN");
      expect(login).toHaveBeenCalledWith("https://captain.example.com", "dash-pw");
      await expect(factory.credential("coolify", "https://c.example.com", "TOK")).resolves.toBe("TOK");
      await expect(factory.credential("dokploy", "https://d.example.com", "KEY")).resolves.toBe("KEY");
      expect(login).toHaveBeenCalledTimes(1);
    });

    it("labels the kind", () => {
      expect(build().factory.label("caprover")).toBe("CapRover");
    });
  });

  it("builds a PortainerSource over a client wired with the baseUrl + access token, and keeps the token as typed", async () => {
    const create = jest.fn(() => ({ get: jest.fn(), getBytes: jest.fn() }));
    const factory = new ImportSourceFactory({ create: jest.fn() } as never, { create: jest.fn() } as never, undefined, undefined, undefined, { create } as never);
    const src = factory.create("portainer", "https://portainer.example.com:9443", "ptr_x");
    expect(src).toBeInstanceOf(PortainerSource);
    expect(src.kind).toBe("portainer");
    expect(create).toHaveBeenCalledWith("https://portainer.example.com:9443", "ptr_x");
    expect(factory.label("portainer")).toBe("Portainer");
    await expect(factory.credential("portainer", "https://portainer.example.com", "ptr_x")).resolves.toBe("ptr_x");
  });

  it("builds the agent source for an agent session: a CoolifySource over the agent read, no HTTP client, no token", () => {
    const coolifyCreate = jest.fn();
    const reader = { read: jest.fn() };
    const factory = new ImportSourceFactory({ create: coolifyCreate } as never, { create: jest.fn() } as never, reader as never);
    const src = factory.createAgent("srv-agent");
    expect(src).toBeInstanceOf(AgentCoolifySource);
    expect(src).toBeInstanceOf(CoolifySource);
    expect(src.kind).toBe("coolify"); // sourceKind stays coolify: the transport is the session's business
    expect(coolifyCreate).not.toHaveBeenCalled();
    expect(reader.read).not.toHaveBeenCalled(); // nothing is read until the source is used
  });

  describe("the sealed secrets of an agent session", () => {
    const adapter = () => {
      const forRun = jest.fn().mockImplementation((serverId: string, runId: string, userId: string) => ({ forRun: [serverId, runId, userId], onlyFields: () => ({ get: () => undefined }), unreadable: () => [] }));
      const finish = jest.fn().mockResolvedValue(undefined);
      return { agentSecrets: { stores: { forRun, finish } }, forRun, finish };
    };
    const build = (a: ReturnType<typeof adapter> | undefined) => new ImportSourceFactory({ create: jest.fn() } as never, { create: jest.fn() } as never, { read: jest.fn() } as never, a?.agentSecrets as never);

    it("gives the source the secret store of THIS session (the session is the run) and the chosen team", () => {
      const a = adapter();
      const src = build(a).createAgent("srv-agent", { run: { sessionId: "sess-1", userId: "u1" }, teamRef: "7" });
      expect(src).toBeInstanceOf(AgentCoolifySource);
      expect(a.forRun).toHaveBeenCalledWith("srv-agent", "sess-1", "u1");
    });

    it("builds no store without a run (connect and the host-link read carry no secret) and none without the pipeline", () => {
      const a = adapter();
      build(a).createAgent("srv-agent");
      expect(a.forRun).not.toHaveBeenCalled();
      expect(() => build(undefined).createAgent("srv-agent", { run: { sessionId: "sess-1", userId: "u1" } })).not.toThrow();
    });

    it("ending a session ends its run's consent (and is a no-op without the pipeline)", async () => {
      const a = adapter();
      await build(a).finishAgentRun("srv-agent", "sess-1");
      expect(a.finish).toHaveBeenCalledWith("srv-agent", "sess-1");
      await expect(build(undefined).finishAgentRun("srv-agent", "sess-1")).resolves.toBeUndefined();
    });
  });

  it("refuses to build an agent source when no agent reader is wired", () => {
    expect(() => makeFactory().factory.createAgent("srv-agent")).toThrow(/not available/);
  });

  it("labels each kind for messages", () => {
    const { factory } = makeFactory();
    expect(factory.label("coolify")).toBe("Coolify");
    expect(factory.label("dokploy")).toBe("Dokploy");
  });

  it("throws on an unsupported source kind (so a new kind cannot be silently misrouted)", () => {
    const { factory } = makeFactory();
    expect(() => factory.create("bogus" as never, "https://x.example.com", "t")).toThrow(/unsupported import source/);
  });
});
