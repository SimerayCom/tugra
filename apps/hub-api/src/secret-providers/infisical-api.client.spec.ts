import { InfisicalApiClient, infisicalPathKey, parseInfisicalLocator, parseInfisicalPath } from "./infisical-api.client";
import { SecretStoresService } from "./secret-stores.service";
import { VaultApiClient } from "./vault-api.client";

const savedFetch = global.fetch;
afterEach(() => {
  global.fetch = savedFetch;
});

const BASE = "https://10.1.2.3";
const PID = "3c90c3cc-0d44-4b50-8888-8dd25736052a";

type Answer = { status: number; body?: unknown };
/** A stand-in Infisical: answers by path (without the query); an unknown path is 404. */
function server(answers: Record<string, Answer | (() => Answer)>) {
  const calls: { url: URL; init: RequestInit }[] = [];
  global.fetch = jest.fn(async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    calls.push({ url, init });
    const a = answers[url.pathname];
    const r = typeof a === "function" ? a() : (a ?? { status: 404, body: { message: "not found" } });
    return { status: r.status, json: async () => r.body };
  }) as unknown as typeof fetch;
  return calls;
}
const LOGIN = "/api/v1/auth/universal-auth/login";
const login: Answer = { status: 200, body: { accessToken: "ACCESS", expiresIn: 7200, tokenType: "Bearer" } };
const s = (secretKey: string, secretValue: string, over: object = {}) => ({ secretKey, secretValue, secretValueHidden: false, type: "shared", ...over });
const client = new InfisicalApiClient();

describe("Infisical locators", () => {
  it("reads project, environment, folder and name; the folder is optional", () => {
    expect(parseInfisicalLocator(`${PID}/prod/backend/api#DB_PASSWORD`)).toEqual({ projectId: PID, environment: "prod", secretPath: "/backend/api", name: "DB_PASSWORD" });
    expect(parseInfisicalLocator(`/${PID}/prod/#KEY`)).toEqual({ projectId: PID, environment: "prod", secretPath: "/", name: "KEY" });
    expect(infisicalPathKey(parseInfisicalPath(`/${PID}/prod/backend/`))).toBe(`${PID}/prod/backend`);
    expect(infisicalPathKey(parseInfisicalPath(`${PID}/prod`))).toBe(`${PID}/prod`);
  });
  it.each([`${PID}#KEY`, `${PID}/prod`, `${PID}/prod#`, `${PID}/prod/../x#KEY`, `${PID}/prod//x#KEY`, `${PID}/prod?x=1#KEY`, `${PID}/prod#A/B`, `${PID}/prod#.`, `${PID}/prod#..`])("refuses %s as one secret", (k) => {
    expect(() => parseInfisicalLocator(k)).toThrow(/invalid Infisical key/);
  });
  it.each([PID, `${PID}/prod#KEY`, `${PID}/./x`])("refuses %s as a folder", (k) => {
    expect(() => parseInfisicalPath(k)).toThrow(/invalid Infisical key/);
  });
});

describe("InfisicalApiClient", () => {
  it("signs in with the client ID and secret in the body, on an address with or without /api, and follows no redirect", async () => {
    const calls = server({ [LOGIN]: login });
    await expect(client.verify(`${BASE}/api/`, "cid", "SEC")).resolves.toEqual({ valid: true });
    expect(calls[0].url.href).toBe(`${BASE}${LOGIN}`);
    expect(calls[0].init).toMatchObject({ method: "POST", redirect: "manual", body: JSON.stringify({ clientId: "cid", clientSecret: "SEC" }) });
  });

  it("refused credentials are not valid; other failures throw, and no message carries the secret", async () => {
    for (const status of [400, 401, 403, 422]) {
      server({ [LOGIN]: { status, body: { message: "SEC" } } });
      await expect(client.verify(BASE, "cid", "SEC")).resolves.toEqual({ valid: false });
      await expect(client.signIn(BASE, "cid", "SEC")).rejects.toThrow(`refused the client ID or secret (status ${status})`);
    }
    server({ [LOGIN]: { status: 429 } });
    await expect(client.verify(BASE, "cid", "SEC")).rejects.toThrow(/limiting requests/);
    server({ [LOGIN]: { status: 200, body: { hello: "SEC" } } }); // some other service answers
    const e = await client.verify(BASE, "cid", "SEC").catch((x: Error) => x);
    expect((e as Error).message).toBe("Infisical sign-in failed (status 200)");
  });

  it("never dials loopback or the metadata address", async () => {
    const calls = server({ [LOGIN]: login });
    for (const a of ["http://127.0.0.1:8080", "http://169.254.169.254"]) await expect(client.verify(a, "cid", "SEC")).rejects.toThrow(/not allowed/);
    expect(calls).toHaveLength(0);
  });

  it("reads one secret with imports and references resolved", async () => {
    const calls = server({ "/api/v4/secrets/DB_PASSWORD": { status: 200, body: { secret: s("DB_PASSWORD", "pw") } } });
    await expect(client.fetchSecret(BASE, "ACCESS", `${PID}/prod/backend#DB_PASSWORD`)).resolves.toBe("pw");
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ projectId: PID, environment: "prod", secretPath: "/backend", expandSecretReferences: "true", includeImports: "true", viewSecretValue: "true" });
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer ACCESS" });
  });

  it("an older self-hosted server without API v4 is read through v3 with the same options", async () => {
    const calls = server({ "/api/v3/secrets/raw/KEY": { status: 200, body: { secret: s("KEY", "old") } } });
    await expect(client.fetchSecret(BASE, "ACCESS", `${PID}/prod#KEY`)).resolves.toBe("old");
    expect(Object.fromEntries(calls[1].url.searchParams)).toEqual({ workspaceId: PID, environment: "prod", secretPath: "/", expandSecretReferences: "true", include_imports: "true" });
  });

  it("says what is wrong: missing, not allowed, hidden", async () => {
    server({});
    await expect(client.fetchSecret(BASE, "ACCESS", `${PID}/prod#KEY`)).rejects.toThrow('Infisical secret "KEY" in "prod/" was not found, or the machine identity has no access');
    const calls = server({ "/api/v4/secrets": { status: 403 } });
    await expect(client.fetchSecretFields(BASE, "ACCESS", `${PID}/prod`)).rejects.toThrow(/not allowed to read it \(status 403\)/);
    expect(calls).toHaveLength(1); // only a 404 asks the older API
    server({ "/api/v3/secrets/raw/KEY": { status: 403 } }); // an older server that refuses is not one that has no such secret
    await expect(client.fetchSecret(BASE, "ACCESS", `${PID}/prod#KEY`)).rejects.toThrow(/not allowed to read it \(status 403\)/);
    server({ "/api/v4/secrets/KEY": { status: 200, body: { secret: s("KEY", "<hidden-by-infisical>", { secretValueHidden: true }) } } });
    await expect(client.fetchSecret(BASE, "ACCESS", `${PID}/prod#KEY`)).rejects.toThrow(/not allowed to read the value/);
  });

  it("a folder gives its own secrets, then the last import; personal overrides are left out", async () => {
    const body = {
      secrets: [s("OWN", "own"), s("BOTH", "own"), s("MINE", "x", { type: "personal" })],
      imports: [
        { secretPath: "/a", secrets: [s("BOTH", "<hidden-by-infisical>", { secretValueHidden: true }), s("SHARED", "first")] },
        { secretPath: "/b", secrets: [s("SHARED", "last")] },
      ],
    };
    server({ "/api/v4/secrets": { status: 200, body } });
    await expect(client.fetchSecretFields(BASE, "ACCESS", `${PID}/prod`)).resolves.toEqual({ OWN: "own", BOTH: "own", SHARED: "last" });
    server({ "/api/v4/secrets": { status: 200, body: { secrets: [s("OWN", "<hidden-by-infisical>", { secretValueHidden: true })], imports: [] } } });
    await expect(client.fetchSecretFields(BASE, "ACCESS", `${PID}/prod`)).rejects.toThrow(/"OWN" in "prod\/": the machine identity is not allowed to read the value/);
    server({ "/api/v4/secrets": { status: 200, body: { secrets: [], imports: [] } } });
    await expect(client.fetchSecretFields(BASE, "ACCESS", `${PID}/prod`)).rejects.toThrow(/has no secrets/);
    server({ "/api/v4/secrets": { status: 200 } });
    await expect(client.fetchSecretFields(BASE, "ACCESS", `${PID}/prod`)).rejects.toThrow(/could not be read \(unexpected answer\)/);
  });
});

describe("SecretStoresService", () => {
  const stores = new SecretStoresService(new VaultApiClient(), client);
  const credential = JSON.stringify({ clientId: "cid", clientSecret: "SEC" });

  it("a reader signs in once for all its reads", async () => {
    const calls = server({ [LOGIN]: login, "/api/v4/secrets/A": { status: 200, body: { secret: s("A", "1") } }, "/api/v4/secrets": { status: 200, body: { secrets: [s("B", "2")] } } });
    const r = stores.reader("infisical", BASE, credential);
    expect(calls).toHaveLength(0);
    expect([await r.one(`${PID}/prod#A`), await r.fields(`${PID}/prod`)]).toEqual(["1", { B: "2" }]);
    expect(calls.filter((c) => c.url.pathname === LOGIN)).toHaveLength(1);
  });

  it("a stored credential that cannot be read is reported without its text", () => {
    expect(() => stores.credential("infisical", { token: "NEW" }, "hvs.OTHER")).toThrow(/enter the client ID and secret again/);
  });

  it("stores a locator in one spelling per kind", () => {
    expect(stores.locator("infisical", `/${PID}/prod/x/`, true)).toBe(`${PID}/prod/x`);
    expect(stores.locator("infisical", `${PID}/prod/#KEY`, false)).toBe(`${PID}/prod#KEY`);
    expect(stores.locator("vault", "/secret/app/", true)).toBe("secret/app");
    expect(() => stores.locator("vault", "secret", true)).toThrow(/invalid Vault key/);
  });
});
