import { AGENT_FEATURE_DRAIN_CLOUDWATCH, AGENT_FEATURE_DRAIN_HEADERS, AGENT_FEATURE_LOG_DRAINS_V2 } from "@tugra/shared";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { AuditService } from "../audit/audit.service";
import type { TeamAccessService } from "../common/team-access.service";
import type { CryptoService } from "../crypto/crypto.service";
import type { PrismaService } from "../prisma/prisma.service";
import { CreateLogDrainSchema, UpdateAppLogDrainSchema, UpdateLogDrainSchema } from "../server-ops/dto";
import { LogDrainService } from "../server-ops/log-drain.service";
import { AppLogDrainService } from "./app-log-drain.service";
import { headersWrite } from "./log-drain-headers";
import { LogDrainPushService } from "./log-drain-push.service";
import { validateDrainShape } from "./log-drain-shape";

const crypto = {
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => {
    if (s === "enc:BROKEN") throw new Error("bad ciphertext");
    return s.replace(/^enc:/, "");
  },
} as unknown as CryptoService;

const row = (over: Record<string, unknown> = {}) => ({
  id: "d1", serverId: "s1", appId: null, name: "n", type: "http", endpoint: "https://a.example", authTokenEnc: null, headersEnc: null,
  enabled: true, containers: [], options: null, allowPrivate: false, createdAt: new Date(), ...over,
});
const stored = `enc:${JSON.stringify({ "Api-Key": "hv-1", "X-Dataset": "hv-2" })}`;
const cwOptions = { region: "eu-west-1", logGroup: "/tugra/prod", accessKeyId: "AKIDEXAMPLE" };
const cwRow = (over: Record<string, unknown> = {}) =>
  row({ type: "cloudwatch", endpoint: "https://logs.eu-west-1.amazonaws.com", authTokenEnc: "enc:sk", options: cwOptions, ...over });

function push(rows: unknown[], features: string[]) {
  const prisma = {
    server: { findUnique: jest.fn().mockResolvedValue({ name: "web", clusterId: null }) },
    logDrain: { findMany: jest.fn().mockResolvedValue(rows) },
  } as unknown as PrismaService;
  const sendToAgent = jest.fn().mockReturnValue(true);
  const agentWs = {
    sendToAgent,
    agentSupports: (_id: string, f: string) => features.includes(f),
    isCapabilityGranted: jest.fn().mockResolvedValue(true),
    isOnline: () => true,
  } as unknown as AgentWsServer;
  const svc = new LogDrainPushService(prisma, crypto, agentWs);
  const sent = async () => {
    await svc.pushToAgent("s1");
    const msg = sendToAgent.mock.calls.at(-1)![1] as { type: string; drains?: unknown[]; drainsJson?: string };
    return msg.drainsJson !== undefined ? (JSON.parse(msg.drainsJson) as Record<string, unknown>[]) : (msg.drains as Record<string, unknown>[]);
  };
  return { svc, sent };
}

const ALL = [AGENT_FEATURE_LOG_DRAINS_V2, AGENT_FEATURE_DRAIN_CLOUDWATCH, AGENT_FEATURE_DRAIN_HEADERS];

describe("cloudwatch and custom headers: what an agent is sent", () => {
  it.each([
    ["an agent without log_drains_v2", [] as string[]],
    ["a v2 agent that predates both", [AGENT_FEATURE_LOG_DRAINS_V2]],
  ])("withholds them from %s and says the agent is outdated", async (_n, features) => {
    const rows = [cwRow({ id: "cw" }), row({ id: "h", headersEnc: stored }), row({ id: "plain" })];
    const { svc, sent } = push(rows, features);
    expect((await sent()).map((d) => d.id)).toEqual(["plain"]);
    expect(svc.deliveryFor({ id: "cw", enabled: true }, ["s1"]).delivery).toBe("agent_outdated");
    expect(svc.deliveryFor({ id: "h", enabled: true }, ["s1"]).delivery).toBe("agent_outdated");
  });

  it("sends both to an agent that announces them, and keeps a plain drain's bytes", async () => {
    const [cw, h, plain] = await push([cwRow({ id: "cw" }), row({ id: "h", headersEnc: stored }), row({ id: "plain" })], ALL).sent();
    expect(cw).toMatchObject({ type: "cloudwatch", token: "sk", options: cwOptions, egress: "any", host: "web" });
    expect(h.headers).toEqual({ "Api-Key": "hv-1", "X-Dataset": "hv-2" });
    expect(JSON.stringify(plain)).toBe('{"id":"plain","type":"http","endpoint":"https://a.example","token":"","host":"web"}');
  });

  it("never sends a drain whose headers cannot be read", async () => {
    const { svc, sent } = push([row({ id: "h", headersEnc: "enc:BROKEN" })], ALL);
    expect(await sent()).toEqual([]);
    expect(svc.deliveryFor({ id: "h", enabled: true }, ["s1"]).delivery).toBe("invalid");
  });
});

describe("cloudwatch shape", () => {
  const base = { type: "cloudwatch", endpoint: "", scope: "server" as const, allowPrivate: false, hasToken: true, options: cwOptions };
  it("fills the region's own endpoint and keeps a compatible service's", () => {
    expect(validateDrainShape(base).endpoint).toBe("https://logs.eu-west-1.amazonaws.com");
    expect(validateDrainShape({ ...base, options: { ...cwOptions, region: "cn-north-1" } }).endpoint).toBe("https://logs.cn-north-1.amazonaws.com.cn");
    expect(validateDrainShape({ ...base, endpoint: "https://cw.example.com" }).endpoint).toBe("https://cw.example.com");
  });
  it.each([
    { hasToken: false },
    { options: { ...cwOptions, region: "eu.west/1" } },
    { options: { ...cwOptions, logGroup: "a b" } },
    { options: { ...cwOptions, accessKeyId: "a/b" } },
    { options: { ...cwOptions, secretAccessKey: "x" } },
    { endpoint: "http://169.254.169.254" },
    { endpoint: "https://u:p@cw.example.com" },
    { endpoint: "http://10.0.0.5:4566", scope: "app" as const },
  ])("refuses %j", (over) => {
    expect(() => validateDrainShape({ ...base, ...over })).toThrow();
  });
  it("is accepted by the request schema without an endpoint, which other types still refuse", () => {
    expect(CreateLogDrainSchema.parse({ name: "c", type: "cloudwatch" }).endpoint).toBe("");
    expect(() => validateDrainShape({ type: "http", endpoint: "", scope: "server", allowPrivate: false })).toThrow(/http/);
  });
});

describe("custom header rules", () => {
  const write = (input: Record<string, string>, over: { type?: string; hasToken?: boolean } = {}) =>
    headersWrite(crypto, { input, type: over.type ?? "otlp", endpoint: "https://a.example", hasToken: over.hasToken ?? false });

  it.each(["Host", "Content-Length", "content-type", "Content-Encoding", "Transfer-Encoding", "Connection", "TE", "Trailer", "Upgrade", "Proxy-Authorization", "bad name", "a:b", "x\r\ny"])(
    "refuses the name %j",
    (name) => expect(() => write({ [name]: "v" })).toThrow(),
  );

  it("refuses control characters without repeating the value", () => {
    expect(() => write({ "Api-Key": "s3cr3t\r\nX-Evil: 1" })).toThrow(/Api-Key/);
    try {
      write({ "Api-Key": "s3cr3t\u0000" });
    } catch (e) {
      expect((e as Error).message).not.toContain("s3cr3t");
    }
  });

  it("bounds the count and sizes", () => {
    expect(() => write(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`h${i}`, "v"])))).toThrow(/at most/);
    expect(() => write({ a: "v".repeat(4097) })).toThrow();
    expect(() => write({ a: "v".repeat(4096), b: "v".repeat(4096) })).toThrow(/together/);
  });

  it("refuses a clash with the token's header and a type without headers", () => {
    expect(() => write({ Authorization: "x" }, { hasToken: true })).toThrow(/authorization/);
    expect(() => write({ "DD-API-KEY": "x" }, { type: "datadog", hasToken: true })).toThrow(/dd-api-key/);
    expect(write({ Authorization: "x" })).toBe('enc:{"Authorization":"x"}');
    expect(() => write({ a: "v" }, { type: "syslog" })).toThrow(/only/);
  });
});

describe("LogDrainService: headers and cloudwatch on create and edit", () => {
  function make(existing: Record<string, unknown>) {
    const update = jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...existing, ...JSON.parse(JSON.stringify(data)) }));
    const create = jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...row(), ...data }));
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1", clusterId: null }) },
      logDrain: { findUnique: jest.fn().mockResolvedValue(existing), update, create },
    } as unknown as PrismaService;
    const pushStub = { pushToAgent: jest.fn(), deliveryFor: jest.fn().mockReturnValue({ delivery: "pending", status: null }) };
    const svc = new LogDrainService(
      prisma,
      { requirePermission: jest.fn() } as unknown as TeamAccessService,
      crypto,
      {} as AgentWsServer,
      { log: jest.fn() } as unknown as AuditService,
      pushStub as unknown as LogDrainPushService,
    );
    const data = () => update.mock.calls.at(-1)![0].data as Record<string, unknown>;
    return { svc, create, data };
  }

  it("stores headers encrypted and returns their names only", async () => {
    const { svc, create } = make(row());
    const view = await svc.create("u1", "s1", { name: "n", type: "http", endpoint: "https://a.example", headers: { "Api-Key": "hv-1" } });
    expect(create.mock.calls[0][0].data.headersEnc).toBe('enc:{"Api-Key":"hv-1"}');
    expect(create.mock.calls[0][0].data.options).toBeUndefined();
    expect(view.headerNames).toEqual(["Api-Key"]);
    expect(JSON.stringify(view)).not.toContain("hv-1");
  });

  it("keeps the stored values on an edit that does not re-enter them", async () => {
    const { svc, data } = make(row({ headersEnc: stored }));
    await svc.update("u1", "d1", { name: "renamed", endpoint: "https://a.example/other" });
    expect(data().headersEnc).toBeUndefined();
    await svc.update("u1", "d1", { headers: { "api-key": "", "X-New": "hv-3" } });
    expect(data().headersEnc).toBe('enc:{"api-key":"hv-1","X-New":"hv-3"}');
    await svc.update("u1", "d1", { headers: null });
    expect(data().headersEnc).toBeNull();
  });

  it("does not carry stored values to another host", async () => {
    const { svc, data } = make(row({ headersEnc: stored }));
    await expect(svc.update("u1", "d1", { endpoint: "https://evil.example" })).rejects.toThrow(/again/);
    await expect(svc.update("u1", "d1", { endpoint: "https://evil.example", headers: { "Api-Key": "" } })).rejects.toThrow(/again/);
    await svc.update("u1", "d1", { endpoint: "https://b.example", headers: { "Api-Key": "new" } });
    expect(data().headersEnc).toBe('enc:{"Api-Key":"new"}');
  });

  it("a token added later may not clash with a stored header", async () => {
    const { svc } = make(row({ headersEnc: 'enc:{"Authorization":"x"}' }));
    await expect(svc.update("u1", "d1", { token: "t" })).rejects.toThrow(/authorization/);
  });

  it("never turns another type's token into a cloudwatch key, or the key into a token", async () => {
    const into = make(row({ authTokenEnc: "enc:bearer", headersEnc: stored }));
    await expect(into.svc.update("u1", "d1", { type: "cloudwatch", options: cwOptions })).rejects.toThrow(/secret access key/);
    await into.svc.update("u1", "d1", { type: "cloudwatch", options: cwOptions, token: "sk" });
    expect(into.data()).toMatchObject({ authTokenEnc: "enc:sk", endpoint: "https://logs.eu-west-1.amazonaws.com", headersEnc: null });
    const out = make(cwRow());
    await out.svc.update("u1", "d1", { type: "http", endpoint: "https://a.example" });
    expect(out.data().authTokenEnc).toBeNull();
    await expect(make(cwRow()).svc.update("u1", "d1", { token: null })).rejects.toThrow(/secret access key/);
  });

  it("moves the region's own endpoint with the region, and keeps a custom one", async () => {
    const own = make(cwRow());
    await own.svc.update("u1", "d1", { options: { ...cwOptions, region: "us-east-1" } });
    expect(own.data().endpoint).toBe("https://logs.us-east-1.amazonaws.com");
    const custom = make(cwRow({ endpoint: "https://cw.example.com" }));
    await custom.svc.update("u1", "d1", { options: { ...cwOptions, region: "us-east-1" } });
    expect(custom.data().endpoint).toBe("https://cw.example.com");
  });
});

describe("the panel's edit body, parsed by the request schema", () => {
  // what drain-model.test.ts pins for a saved drain on the region's own endpoint
  const body = { name: "cw", type: "cloudwatch", endpoint: "", containers: [], options: cwOptions };

  function services(existing: Record<string, unknown>) {
    const update = jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...existing, ...JSON.parse(JSON.stringify(data)) }));
    const prisma = {
      server: { findUnique: jest.fn().mockResolvedValue({ id: "s1", teamId: "t1", clusterId: null }) },
      application: { findUnique: jest.fn().mockResolvedValue({ id: "a1", teamId: "t1", serverId: "s1", clusterId: null, source: "IMAGE" }) },
      logDrain: { findUnique: jest.fn().mockResolvedValue(existing), findFirst: jest.fn().mockResolvedValue(existing), update },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn() } as unknown as TeamAccessService;
    const audit = { log: jest.fn() } as unknown as AuditService;
    const pushStub = {
      pushToAgent: jest.fn(),
      pushForApp: jest.fn().mockResolvedValue(undefined),
      targetServerIds: jest.fn().mockResolvedValue(["s1"]),
      deliveryFor: jest.fn().mockReturnValue({ delivery: "pending", status: null }),
    } as unknown as LogDrainPushService;
    const server = new LogDrainService(prisma, access, crypto, {} as AgentWsServer, audit, pushStub);
    const app = new AppLogDrainService(prisma, access, crypto, audit, pushStub);
    const data = () => update.mock.calls.at(-1)![0].data as Record<string, unknown>;
    return {
      data,
      update,
      app,
      access,
      edit: {
        server: (b: unknown) => server.update("u1", "d1", UpdateLogDrainSchema.parse(b)),
        app: (b: unknown) => app.update("u1", "a1", "d1", UpdateAppLogDrainSchema.parse({ ...(b as object), allowPrivate: false })),
      },
    };
  }

  describe.each(["server", "app"] as const)("%s drain", (scope) => {
    const own = "https://logs.eu-west-1.amazonaws.com";

    it("saves a rotated key on the region's own endpoint", async () => {
      const s = services(cwRow());
      await s.edit[scope]({ ...body, token: "sk2" });
      expect(s.data()).toMatchObject({ endpoint: own, authTokenEnc: "enc:sk2" });
    });

    it("keeps stored headers on the same host, and never carries them to another", async () => {
      const s = services(row({ headersEnc: stored }));
      await expect(s.edit[scope]({ endpoint: "https://evil.example" })).rejects.toThrow(/again/);
      await expect(s.edit[scope]({ endpoint: "https://evil.example", headers: { "Api-Key": "" } })).rejects.toThrow(/again/);
      expect(s.update).not.toHaveBeenCalled();
      await s.edit[scope]({ headers: { "Api-Key": "", "X-New": "hv-3" } });
      expect(s.data().headersEnc).toBe('enc:{"Api-Key":"hv-1","X-New":"hv-3"}');
    });

    it("clears a custom endpoint", async () => {
      const s = services(cwRow({ endpoint: "https://cw.example.com" }));
      await s.edit[scope](body);
      expect(s.data().endpoint).toBe(own);
    });

    it("switches another type to cloudwatch", async () => {
      const s = services(row({ authTokenEnc: "enc:bearer" }));
      await s.edit[scope]({ ...body, token: "sk" });
      expect(s.data()).toMatchObject({ type: "cloudwatch", endpoint: own, authTokenEnc: "enc:sk" });
    });

    it.each(["http", "syslog"])("still refuses an empty endpoint for a %s drain", async (type) => {
      const s = services(row(type === "syslog" ? { type, endpoint: "h:514", options: { proto: "udp" } } : {}));
      await expect(s.edit[scope]({ endpoint: "" })).rejects.toThrow(/endpoint/);
      expect(s.update).not.toHaveBeenCalled();
    });
  });

  it("app drain: a headers-only edit of a private destination needs servers:ops", async () => {
    const s = services(row({ appId: "a1", allowPrivate: true, headersEnc: stored }));
    (s.access.requirePermission as jest.Mock).mockImplementation((_u: string, _t: string, perm: string) =>
      perm === "servers:ops" ? Promise.reject(new Error("no servers:ops")) : Promise.resolve());
    await expect(s.app.update("u1", "a1", "d1", { headers: { "Api-Key": "x" } })).rejects.toThrow(/servers:ops/);
    expect(s.update).not.toHaveBeenCalled();
  });
});
