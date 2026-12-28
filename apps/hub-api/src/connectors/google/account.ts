import { createPrivateKey, createSign } from "node:crypto";
import { ConnectorError } from "../../errors/connector";
import { ask } from "./http";

/** The parts of a service account key that are used. Its `token_uri` is not: where the key is sent to is not for a pasted file to say. */
export interface ServiceAccount {
  email: string;
  keyId: string;
  privateKey: string;
}

const config = (message: string): ConnectorError => new ConnectorError("config", message);

/** Reads the JSON file that Google gives for a service account. Never says what was in it. */
export function readServiceAccount(text: string): ServiceAccount {
  let v: Record<string, unknown> | null;
  try {
    v = JSON.parse(text) as Record<string, unknown> | null;
  } catch {
    throw config("this is not the JSON key file of a service account");
  }
  const s = (k: string): string => (typeof v?.[k] === "string" ? (v[k] as string).trim() : "");
  if (s("type") !== "service_account") throw config("this is not the JSON key file of a service account");
  const account = { email: s("client_email"), keyId: s("private_key_id"), privateKey: s("private_key") };
  if (!/^[^\s@]{1,100}@[^\s@]{1,200}$/.test(account.email) || !/^[\w-]{0,100}$/.test(account.keyId)) throw config("the key file is not complete");
  try {
    if (createPrivateKey(account.privateKey).asymmetricKeyType !== "rsa") throw new Error();
  } catch {
    throw config("the private key in the file cannot be read");
  }
  return account;
}
/** What is kept of the file. */
export const writeServiceAccount = (a: ServiceAccount): string => JSON.stringify({ type: "service_account", client_email: a.email, private_key_id: a.keyId, private_key: a.privateKey });

const part = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");

/** The signed request for a token. It starts a minute early, for a clock that is ahead. */
export function assertion(a: ServiceAccount, scope: string, audience: string, now: number): string {
  const at = Math.floor(now / 1_000) - 60;
  const data = `${part({ alg: "RS256", typ: "JWT", ...(a.keyId ? { kid: a.keyId } : {}) })}.${part({ iss: a.email, scope, aud: audience, iat: at, exp: at + 3_600 })}`;
  return `${data}.${createSign("RSA-SHA256").update(data).sign(a.privateKey).toString("base64url")}`;
}

/** `audience` is what Google expects to read in the request; `url` is where it is sent, which only differs in a test. */
export async function accessToken(a: ServiceAccount, scope: string, audience: string, url: URL): Promise<string> {
  const form = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(a, scope, audience, Date.now()) });
  const { status, body, waitMs } = await ask(url, "POST", {}, form.toString());
  if (status === 429 || (status >= 500 && waitMs !== null)) throw new ConnectorError("quota", "the service asked to wait before the next sign-in", waitMs);
  if (status >= 500) throw new ConnectorError("network", "the sign-in of the service does not work right now");
  if (status !== 200) throw new ConnectorError("auth", "the service refused the key; it may have been deleted, or the clock of this server is wrong");
  const token = (body as { access_token?: unknown } | null)?.access_token;
  if (typeof token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(token)) throw new ConnectorError("format", "the service answered the sign-in in a form that is not known");
  return token;
}
