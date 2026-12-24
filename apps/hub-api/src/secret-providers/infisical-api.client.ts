import { Injectable } from "@nestjs/common";
import { SecretStoreError, storeRequest } from "./store-request";

/** Where a secret lives in Infisical: "<project id>/<environment>[/<folder>…][#<secret name>]". */
export interface InfisicalLocator {
  projectId: string;
  environment: string;
  /** Always starts with "/"; "/" is the environment's root. */
  secretPath: string;
}

const SHAPE = "<project id>/<environment>/<folder>";

/** Parse "<project id>/<environment>[/<folder>…]#<secret name>": one secret. The folder is optional. */
export function parseInfisicalLocator(remoteKey: string): InfisicalLocator & { name: string } {
  const hash = remoteKey.lastIndexOf("#");
  if (hash < 0) throw new SecretStoreError(`invalid Infisical key "${remoteKey}": expected "${SHAPE}#<secret name>"`, 0);
  const name = remoteKey.slice(hash + 1).trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || name === "." || name === "..") throw new SecretStoreError(`invalid Infisical key "${remoteKey}": the secret name after "#" is missing or has an illegal character`, 0);
  return { ...splitPath(remoteKey, remoteKey.slice(0, hash), `${SHAPE}#<secret name>`), name };
}

/** Parse "<project id>/<environment>[/<folder>…]": every secret of that folder. */
export function parseInfisicalPath(remoteKey: string): InfisicalLocator {
  return splitPath(remoteKey, remoteKey, SHAPE);
}

function splitPath(remoteKey: string, raw: string, shape: string): InfisicalLocator {
  const parts = raw.trim().replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 2 || parts.some((p) => !/^[A-Za-z0-9_.-]+$/.test(p) || p === "." || p === "..")) {
    throw new SecretStoreError(`invalid Infisical key "${remoteKey}": expected "${shape}"`, 0);
  }
  const [projectId, environment, ...folders] = parts;
  return { projectId, environment, secretPath: `/${folders.join("/")}` };
}

/** The canonical text of a folder locator (no surrounding slashes). */
export const infisicalPathKey = (l: InfisicalLocator): string => [l.projectId, l.environment, ...l.secretPath.split("/").filter(Boolean)].join("/");

const describe = (l: InfisicalLocator): string => `${l.environment}${l.secretPath}`;

interface RawSecret {
  secretKey?: unknown;
  secretValue?: unknown;
  secretValueHidden?: unknown;
  type?: unknown;
}

/**
 * Thin, injectable Infisical client (cloud or self-hosted). It signs in as a machine identity (universal auth), so the credential is a
 * client ID and secret; neither is kept on the instance or written into a message. Reads use API v4 and, where the server
 * has no such route yet, v3 with the same options (imports and references resolved).
 */
@Injectable()
export class InfisicalApiClient {
  /** True when the identity can sign in. Refused credentials resolve to false; an unreachable or failing store throws. */
  async verify(address: string, clientId: string, clientSecret: string): Promise<{ valid: boolean }> {
    const r = await this.login(address, clientId, clientSecret);
    if (r.token) return { valid: true };
    if ([400, 401, 403, 422].includes(r.status)) return { valid: false };
    throw this.loginFailure(r.status);
  }

  /** Sign in for one deploy: a short-lived access token, used for its reads and then dropped. */
  async signIn(address: string, clientId: string, clientSecret: string): Promise<string> {
    const r = await this.login(address, clientId, clientSecret);
    if (!r.token) throw this.loginFailure(r.status);
    return r.token;
  }

  async fetchSecret(address: string, token: string, remoteKey: string): Promise<string> {
    const loc = parseInfisicalLocator(remoteKey);
    const at = `Infisical secret "${loc.name}" in "${describe(loc)}"`;
    const r = await this.read(address, token, loc, `/${encodeURIComponent(loc.name)}`);
    if (r.status !== 200) throw this.readFailure(at, r.status);
    const value = this.value((r.body as { secret?: RawSecret } | undefined)?.secret, at);
    if (value === undefined) throw new SecretStoreError(`${at} has no value`, 200);
    return value;
  }

  /** Every secret of one folder by name, with what the folder imports: its own secrets win, then the last import. */
  async fetchSecretFields(address: string, token: string, remotePath: string): Promise<Record<string, unknown>> {
    const loc = parseInfisicalPath(remotePath);
    const at = `Infisical folder "${describe(loc)}"`;
    const r = await this.read(address, token, loc, "");
    if (r.status !== 200) throw this.readFailure(at, r.status);
    const body = r.body as { secrets?: unknown; imports?: unknown } | undefined;
    // e.g. a page of a proxy in front of the store, or an answer that was cut: never "no secrets"
    if (!Array.isArray(body?.secrets)) throw new SecretStoreError(`${at} could not be read (unexpected answer)`, 200);
    const list = (v: unknown): RawSecret[] => (Array.isArray(v) ? (v as RawSecret[]) : []);
    const imports = Array.isArray(body?.imports) ? (body.imports as { secrets?: unknown }[]) : [];
    const won = new Map<string, RawSecret>();
    for (const secrets of [...imports.map((i) => list(i?.secrets)), list(body?.secrets)]) {
      for (const s of secrets) {
        // a personal override belongs to one person, never to an app
        if (typeof s?.secretKey !== "string" || s.type === "personal") continue;
        won.set(s.secretKey, s);
      }
    }
    if (won.size === 0) throw new SecretStoreError(`${at} has no secrets`, 200);
    return Object.fromEntries([...won].map(([name, s]) => [name, this.value(s, `Infisical secret "${name}" in "${describe(loc)}"`) ?? null]));
  }

  private value(s: RawSecret | undefined, at: string): string | undefined {
    // The store answers with a stand-in text when the identity may see the name but not the value: never inject that.
    if (s?.secretValueHidden === true) throw new SecretStoreError(`${at}: the machine identity is not allowed to read the value`, 200);
    return typeof s?.secretValue === "string" ? s.secretValue : undefined;
  }

  private readFailure(at: string, status: number): SecretStoreError {
    if (status === 404) return new SecretStoreError(`${at} was not found, or the machine identity has no access to the project`, 404);
    if (status === 401 || status === 403) return new SecretStoreError(`${at}: the machine identity is not allowed to read it (status ${status})`, status);
    if (status === 429) return new SecretStoreError(`${at}: Infisical is limiting requests, try again in a minute`, 429);
    return new SecretStoreError(`${at} could not be read (status ${status})`, status);
  }

  private loginFailure(status: number): SecretStoreError {
    if ([400, 401, 403, 422].includes(status)) return new SecretStoreError(`Infisical refused the client ID or secret (status ${status})`, status);
    if (status === 404) return new SecretStoreError("Infisical did not find this machine identity: check the store address and the client ID", 404);
    if (status === 429) return new SecretStoreError("Infisical is limiting requests, try again in a minute", 429);
    return new SecretStoreError(`Infisical sign-in failed (status ${status})`, status);
  }

  private async login(address: string, clientId: string, clientSecret: string): Promise<{ status: number; token?: string }> {
    const base = apiBase(address);
    const r = await storeRequest("Infisical", base, `${base}/api/v1/auth/universal-auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, clientSecret }),
    });
    const token = (r.body as { accessToken?: unknown } | undefined)?.accessToken;
    return { status: r.status, ...(r.status === 200 && typeof token === "string" && token ? { token } : {}) };
  }

  private async read(address: string, token: string, loc: InfisicalLocator, name: string): Promise<{ status: number; body: unknown }> {
    const base = apiBase(address);
    const get = (path: string, query: Record<string, string>) =>
      storeRequest("Infisical", base, `${base}${path}${name}?${new URLSearchParams({ ...query, environment: loc.environment, secretPath: loc.secretPath, expandSecretReferences: "true" })}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
    const v4 = await get("/api/v4/secrets", { projectId: loc.projectId, includeImports: "true", viewSecretValue: "true" });
    if (v4.status !== 404) return v4;
    // 404 is "no such secret" or, on an older self-hosted server, "no such route": the older API tells them apart.
    const v3 = await get("/api/v3/secrets/raw", { workspaceId: loc.projectId, include_imports: "true" });
    return v3.status === 404 ? v4 : v3;
  }
}

/** People copy the address with or without "/api". */
const apiBase = (address: string): string => address.replace(/\/+$/, "").replace(/\/api$/i, "");
