import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { Application } from "@prisma/client";
import { AppSecretRefsService } from "./app-secret-refs.service";
import { PrismaService } from "../prisma/prisma.service";
import { TeamAccessService } from "../common/team-access.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { VaultApiClient, parseVaultLocator } from "../secret-providers/vault-api.client";
import { InfisicalApiClient } from "../secret-providers/infisical-api.client";
import { SecretStoresService } from "../secret-providers/secret-stores.service";
import { CreateSecretRefSchema } from "../secret-providers/dto";
import { maskLogText, maskableValues } from "./log-mask";

// The real Vault client over a stand-in fetch: path -> the fields of that KV-v2 secret.
const savedFetch = global.fetch;
afterEach(() => {
  global.fetch = savedFetch;
});
function store(secrets: Record<string, unknown>): jest.Mock {
  const fn = jest.fn().mockImplementation(async (url: string) => {
    const key = url.replace("https://10.1.2.3/v1/", "").replace("/data/", "/");
    return key in secrets
      ? { status: 200, json: async () => ({ data: { data: secrets[key], metadata: {} } }) }
      : { status: 404, json: async () => ({ errors: [] }) };
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

const provider = { id: "sp1", teamId: "t1", name: "prod-vault", kind: "vault", address: "https://10.1.2.3", tokenEnc: "enc" };
const app = { id: "a1", teamId: "t1", isPreview: false, environmentId: "e1", envEnc: null } as unknown as Application;

type Row = { id: string; envVar: string; remoteKey: string; pathPrefix: string | null; provider: typeof provider | null; providerId: string; appId: string; createdAt: Date };
const single = (envVar: string, remoteKey: string): Row => ({ id: `s-${envVar}`, envVar, remoteKey, pathPrefix: null, provider, providerId: "sp1", appId: "a1", createdAt: new Date(1) });
const whole = (remoteKey: string, prefix = ""): Row => ({ id: `p-${remoteKey}`, envVar: `${prefix}* ${remoteKey}`, remoteKey, pathPrefix: prefix, provider, providerId: "sp1", appId: "a1", createdAt: new Date(0) });

function make(rows: Row[] = [], links: string[] = []) {
  const audit = { log: jest.fn() } as unknown as AuditService;
  const crypto = { decrypt: jest.fn(() => "VTOK") } as unknown as CryptoService;
  const access = {
    requirePermission: jest.fn().mockResolvedValue(undefined),
    requireResourceAccess: jest.fn().mockResolvedValue(undefined),
  } as unknown as TeamAccessService;
  const created: Array<Record<string, unknown>> = [];
  const prisma = {
    application: { findUnique: jest.fn().mockResolvedValue(app) },
    secretProvider: { findFirst: jest.fn().mockResolvedValue(provider) },
    secretRef: {
      findMany: jest.fn().mockResolvedValue(rows),
      findUnique: jest.fn(async ({ where }: { where: { appId_envVar: { envVar: string } } }) =>
        created.find((c) => c.envVar === where.appId_envVar.envVar) ?? null),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: "new", createdAt: new Date(), provider, ...data };
      }),
    },
    appDatabaseLink: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue(links.map((envVar) => ({ envVar }))),
    },
  } as unknown as PrismaService;
  const vault = new VaultApiClient();
  return { svc: new AppSecretRefsService(prisma, access, audit, crypto, new SecretStoresService(vault, new InfisicalApiClient())), prisma, access, audit, created, vault };
}

const failure = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(BadRequestException);
  return (e as Error).message;
};

describe("whole-path secret bindings: deploy", () => {
  it("injects every field, with the prefix, numbers and booleans as text", async () => {
    store({ "secret/app": { DB_PASSWORD: "pw-123456789", WORKERS: 4, DEBUG: false, EMPTY: "" } });
    const env = await make([whole("secret/app", "APP_")]).svc.resolveSecretEnv(app);
    expect(env).toEqual({ APP_DB_PASSWORD: "pw-123456789", APP_WORKERS: "4", APP_DEBUG: "false", APP_EMPTY: "" });
    // the deploy and the log masking take the same values
    expect(maskLogText("x pw-123456789 y", maskableValues(Object.values(env)))).not.toContain("pw-123456789");
  });

  it("reads the store again on every resolve", async () => {
    const f = store({ "secret/app": { A: "1" } });
    const { svc } = make([whole("secret/app")]);
    await svc.resolveSecretEnv(app);
    await svc.resolveSecretEnv(app);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("gives a preview nothing", async () => {
    const f = store({ "secret/app": { A: "1" } });
    expect(await make([whole("secret/app")]).svc.resolveSecretEnv({ ...app, isPreview: true })).toEqual({});
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ["an object value", { OK: "fine", BAD: { nested: "HIDDEN-value" } }, /"BAD".*not a scalar/],
    ["an array value", { BAD: ["HIDDEN-value"] }, /"BAD".*not a scalar/],
    ["a null value", { BAD: null }, /"BAD".*no value/],
    ["a line break", { BAD: "HIDDEN-value\nPATH=/evil" }, /"BAD".*newline/],
    ["an invalid name", { "db-password": "HIDDEN-value" }, /"db-password".*not an allowed/],
    ["a reserved name", { LD_PRELOAD: "HIDDEN-value" }, /"LD_PRELOAD".*not an allowed/],
    ["a prototype name", JSON.parse('{"__proto__":"HIDDEN-value"}') as Record<string, unknown>, /"__proto__".*not an allowed/],
  ])("fails the deploy on %s, naming the field and the binding but no value", async (_n, fields, pattern) => {
    store({ "secret/app": fields });
    const msg = await failure(make([whole("secret/app")]).svc.resolveSecretEnv(app));
    expect(msg).toMatch(pattern);
    expect(msg).toContain('"secret/app"');
    expect(msg).toContain("prod-vault");
    expect(msg).not.toContain("HIDDEN");
    expect(msg).not.toContain("/evil");
  });

  it("bounds the number of fields and the total size", async () => {
    store({ "secret/many": Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`K${i}`, "v"])), "secret/big": { A: "x".repeat(40_000), B: "y".repeat(40_000) } });
    expect(await failure(make([whole("secret/many")]).svc.resolveSecretEnv(app))).toMatch(/101 fields.*100/);
    const msg = await failure(make([whole("secret/big")]).svc.resolveSecretEnv(app));
    expect(msg).toMatch(/64 KiB/);
    expect(msg).not.toContain("xxxx");
  });

  it("fails on a missing or empty secret", async () => {
    store({ "secret/empty": {} });
    expect(await failure(make([whole("secret/gone")]).svc.resolveSecretEnv(app))).toMatch(/not found/);
    expect(await failure(make([whole("secret/empty")]).svc.resolveSecretEnv(app))).toMatch(/no fields/);
  });

  it("lets a single binding win over a path field of the same name, whatever that field holds", async () => {
    store({ "secret/app": { TOKEN: { not: "scalar" }, OTHER: "o" }, "secret/one": { T: "from-single" } });
    const env = await make([whole("secret/app"), single("TOKEN", "secret/one#T")]).svc.resolveSecretEnv(app);
    expect(env).toEqual({ TOKEN: "from-single", OTHER: "o" });
  });

  it("fails when two paths give the same name", async () => {
    store({ "secret/a": { KEY: "HIDDEN-a" }, "secret/b": { KEY: "HIDDEN-b" } });
    const msg = await failure(make([whole("secret/a"), whole("secret/b")]).svc.resolveSecretEnv(app));
    expect(msg).toContain("KEY");
    expect(msg).toContain("secret/a");
    expect(msg).toContain("secret/b");
    expect(msg).not.toContain("HIDDEN");
  });

  it("fails instead of overriding a linked database's variable", async () => {
    store({ "secret/app": { DATABASE_URL: "HIDDEN-value" } });
    const msg = await failure(make([whole("secret/app")], ["DATABASE_URL"]).svc.resolveSecretEnv(app));
    expect(msg).toMatch(/DATABASE_URL.*database link/);
    expect(msg).not.toContain("HIDDEN");
  });

  it("keeps the team check", async () => {
    const f = store({ "secret/app": { A: "1" } });
    const foreign = { ...whole("secret/app"), provider: { ...provider, teamId: "t2" } };
    expect(await failure(make([foreign]).svc.resolveSecretEnv(app))).toMatch(/not in this app's team/);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("whole-path secret bindings: create, list, field names", () => {
  const input = { providerId: "sp1", remoteKey: "/secret/app/", wholePath: true, prefix: "APP_" };

  it("stores a row an older hub cannot deploy without failing, and reads nothing from the store", async () => {
    const f = store({});
    const { svc, created, vault, audit } = make();
    const view = await svc.create("u1", "a1", input);
    expect(view).toMatchObject({ envVar: "APP_*", remoteKey: "secret/app", wholePath: true, prefix: "APP_", overridesAppEnv: false });
    expect(created[0]).toMatchObject({ pathPrefix: "APP_", remoteKey: "secret/app" });
    // a space: no environment variable can have this name
    expect(created[0].envVar).toMatch(/^APP_\* [0-9a-f]+$/);
    expect(f).not.toHaveBeenCalled();
    // what a hub from before this column does with the row: a single read of remoteKey, which refuses it
    expect(() => parseVaultLocator(created[0].remoteKey as string)).toThrow(/#<field>/);
    await expect(vault.fetchSecret(provider.address, "VTOK", created[0].remoteKey as string)).rejects.toThrow(/#<field>/);
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toContain("secret/app");
    await expect(svc.create("u1", "a1", input)).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.create("u1", "a1", { ...input, prefix: "OTHER_" })).resolves.toMatchObject({ envVar: "OTHER_*" });
  });

  it.each([
    ["a field in the path", { remoteKey: "secret/app#X", wholePath: true }],
    ["a traversal", { remoteKey: "secret/../sys", wholePath: true }],
    ["a reserved prefix", { remoteKey: "secret/app", wholePath: true, prefix: "LD_" }],
    ["a bad prefix", { remoteKey: "secret/app", wholePath: true, prefix: "a-b" }],
    ["a variable name with a path", { remoteKey: "secret/app", wholePath: true, envVar: "X" }],
    ["a prefix on one variable", { remoteKey: "secret/app#X", envVar: "X", prefix: "A_" }],
    ["no variable name", { remoteKey: "secret/app#X" }],
  ])("refuses %s", async (_n, body) => {
    const { svc, created } = make();
    await expect(svc.create("u1", "a1", { providerId: "sp1", ...body })).rejects.toBeInstanceOf(BadRequestException);
    expect(created).toHaveLength(0);
  });

  it("keeps the request schema backward compatible", () => {
    expect(CreateSecretRefSchema.parse({ providerId: "p", envVar: "A", remoteKey: "s/a#A" })).toEqual({ providerId: "p", envVar: "A", remoteKey: "s/a#A" });
    expect(CreateSecretRefSchema.parse(input)).toEqual(input);
  });

  it("lists a path row under its prefix", async () => {
    const [v] = await make([whole("secret/app", "APP_")]).svc.list("u1", "a1");
    expect(v).toMatchObject({ envVar: "APP_*", wholePath: true, prefix: "APP_", remoteKey: "secret/app" });
  });

  it("shows field names, never values, with what a deploy would refuse", async () => {
    store({ "secret/app": { GOOD: "HIDDEN-1", "bad-name": "HIDDEN-2", ONE: "HIDDEN-3", DATABASE_URL: "HIDDEN-4" } });
    const { svc, access, audit } = make([single("ONE", "secret/x#ONE")], ["DATABASE_URL"]);
    const res = await svc.fields("u1", "a1", { providerId: "sp1", remoteKey: "secret/app" });
    expect(res.fields).toEqual([
      { field: "DATABASE_URL", envVar: "DATABASE_URL", status: "database" },
      { field: "GOOD", envVar: "GOOD", status: "ok" },
      { field: "ONE", envVar: "ONE", status: "single" },
      { field: "bad-name", envVar: "bad-name", status: "invalid" },
    ]);
    expect(JSON.stringify(res)).not.toContain("HIDDEN");
    expect(JSON.stringify((audit.log as jest.Mock).mock.calls)).not.toContain("secret/app");
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config");
    expect(access.requirePermission).toHaveBeenCalledWith("u1", "t1", "integrations");
    expect(access.requireResourceAccess).toHaveBeenCalled();
  });

  it("checks permission and the provider's team before reading field names", async () => {
    const f = store({ "secret/app": { A: "1" } });
    const { svc, prisma } = make();
    (prisma.secretProvider.findFirst as jest.Mock).mockResolvedValueOnce(null);
    await expect(svc.fields("u1", "a1", { providerId: "other", remoteKey: "secret/app" })).rejects.toBeInstanceOf(NotFoundException);
    expect(f).not.toHaveBeenCalled();
  });

  it("looks the provider up in the app's own team, for a binding and for the field names", async () => {
    store({ "secret/app": { A: "1" } });
    const { svc, prisma } = make();
    await svc.create("u1", "a1", { providerId: "sp1", remoteKey: "secret/app", wholePath: true });
    await svc.fields("u1", "a1", { providerId: "sp1", remoteKey: "secret/app" });
    const calls = (prisma.secretProvider.findFirst as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);
    for (const [arg] of calls) expect(arg.where).toEqual({ id: "sp1", teamId: "t1" });
  });

  it("refuses a preview app, for a binding and for the field names", async () => {
    const f = store({ "secret/app": { A: "1" } });
    const { svc, prisma, created } = make();
    (prisma.application.findUnique as jest.Mock).mockResolvedValue({ ...app, isPreview: true });
    expect(await failure(svc.create("u1", "a1", { providerId: "sp1", remoteKey: "secret/app", wholePath: true }))).toMatch(/preview/);
    expect(await failure(svc.fields("u1", "a1", { providerId: "sp1", remoteKey: "secret/app" }))).toMatch(/preview/);
    expect(created).toHaveLength(0);
    expect(f).not.toHaveBeenCalled();
  });

  it("records a field-name read that finds nothing too", async () => {
    store({});
    const { svc, audit } = make();
    await failure(svc.fields("u1", "a1", { providerId: "sp1", remoteKey: "secret/none" }));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.secret_ref.fields", target: "a1" }));
  });
});

describe("AppSecretRefsService: Infisical", () => {
  const infisical = { ...provider, id: "sp2", name: "prod-infisical", kind: "infisical" };
  const credential = JSON.stringify({ clientId: "cid", clientSecret: "SEC" });
  const answers = (folder: Record<string, string>) => {
    const list = Object.entries(folder).map(([secretKey, secretValue]) => ({ secretKey, secretValue, type: "shared" }));
    const fn = jest.fn().mockImplementation(async (raw: string) => {
      const { pathname } = new URL(raw);
      const name = pathname.replace("/api/v4/secrets/", "");
      const body = pathname.endsWith("/login") ? { accessToken: "ACCESS" } : pathname === "/api/v4/secrets" ? { secrets: list } : name in folder ? { secret: list.find((x) => x.secretKey === name) } : undefined;
      return { status: body ? 200 : 404, json: async () => body };
    });
    global.fetch = fn as unknown as typeof fetch;
    return fn;
  };
  const setup = (rows: Row[] = []) => {
    const m = make(rows.map((r) => ({ ...r, provider: infisical, providerId: "sp2" })));
    (m.prisma.secretProvider.findFirst as jest.Mock).mockResolvedValue(infisical);
    const service = m.svc as unknown as { crypto: { decrypt: jest.Mock } };
    service.crypto.decrypt.mockReturnValue(credential);
    return m;
  };

  it("a deploy with one secret and a whole folder signs in once and injects both", async () => {
    const f = answers({ DB_PASSWORD: "pw", API_KEY: "key" });
    const { svc } = setup([single("MAIN_DB", "p1/prod#DB_PASSWORD"), whole("p1/prod/web", "APP_")]);
    expect({ ...(await svc.resolveSecretEnv(app)) }).toEqual({ MAIN_DB: "pw", APP_DB_PASSWORD: "pw", APP_API_KEY: "key" });
    expect(f.mock.calls.filter(([u]) => String(u).endsWith("/login"))).toHaveLength(1);
  });

  it("a secret that is gone fails the deploy and names the binding, never the credential", async () => {
    answers({});
    const { svc } = setup([single("MAIN_DB", "p1/prod#DB_PASSWORD")]);
    const msg = await failure(svc.resolveSecretEnv(app));
    expect(msg).toMatch(/could not resolve MAIN_DB from secret provider "prod-infisical": .*was not found/);
    expect(msg).not.toMatch(/SEC|ACCESS|cid/);
  });

  it("binds in one spelling, shows the names and refuses a Vault-style location", async () => {
    answers({ API_KEY: "key" });
    const { svc, created } = setup();
    await svc.create("u1", "a1", { providerId: "sp2", remoteKey: "/p1/prod/web/", wholePath: true });
    await svc.create("u1", "a1", { providerId: "sp2", remoteKey: "p1/prod/#API_KEY", envVar: "API_KEY" });
    expect(created.map((c) => c.remoteKey)).toEqual(["p1/prod/web", "p1/prod#API_KEY"]);
    await expect(svc.fields("u1", "a1", { providerId: "sp2", remoteKey: "p1/prod/web" })).resolves.toEqual({ fields: [{ field: "API_KEY", envVar: "API_KEY", status: "ok" }] });
    expect(await failure(svc.create("u1", "a1", { providerId: "sp2", remoteKey: "p1#API_KEY", envVar: "OTHER" }))).toMatch(/invalid Infisical key/);
  });
});
