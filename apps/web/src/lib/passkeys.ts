import { api } from "./api";
import type { Passkey } from "./types";
import { urlBase64ToUint8Array } from "./pwa";

/** What the hub needs of a passkey's answer at sign-in, binary fields as base64url. */
export interface PasskeyAssertion {
  id: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle: string;
}

export function base64Url(b: ArrayBuffer): string {
  let s = "";
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type PasskeySupport = "ok" | "needs-domain" | "unsupported";

/** Browsers offer passkeys only at a domain name over https (and on localhost). */
export function passkeySupport(): PasskeySupport {
  if (typeof window === "undefined") return "unsupported";
  const host = window.location.hostname;
  if (!window.isSecureContext || host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) return "needs-domain";
  return typeof window.PublicKeyCredential === "undefined" ? "unsupported" : "ok";
}

const named = (e: unknown, ...names: string[]): boolean => !!e && typeof e === "object" && names.includes((e as { name?: string }).name ?? "");

/** The person closed the browser's prompt, or let it run out. */
export const passkeyCancelled = (e: unknown): boolean => named(e, "NotAllowedError", "AbortError");
/** This authenticator already holds a passkey of the account. */
export const passkeyExists = (e: unknown): boolean => named(e, "InvalidStateError");

export async function signInWithPasskey(): Promise<void> {
  const o = await api.passkeyLoginOptions();
  const c = (await navigator.credentials.get({ publicKey: { ...o, challenge: urlBase64ToUint8Array(o.challenge) } })) as PublicKeyCredential | null;
  if (!c) throw new DOMException("no passkey", "NotAllowedError");
  const r = c.response as AuthenticatorAssertionResponse;
  await api.passkeyLogin({
    id: base64Url(c.rawId),
    clientDataJSON: base64Url(r.clientDataJSON),
    authenticatorData: base64Url(r.authenticatorData),
    signature: base64Url(r.signature),
    userHandle: r.userHandle ? base64Url(r.userHandle) : "",
  });
}

/** Prove who is asking, let the browser make the passkey, and keep it on the hub. */
export async function addPasskey(name: string, password: string, code?: string): Promise<Passkey> {
  const o = await api.passkeyAddOptions(password, code);
  const c = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: urlBase64ToUint8Array(o.challenge),
      user: { ...o.user, id: urlBase64ToUint8Array(o.user.id) },
      excludeCredentials: o.excludeCredentials.map((x) => ({ ...x, id: urlBase64ToUint8Array(x.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!c) throw new DOMException("no passkey", "NotAllowedError");
  const r = c.response as AuthenticatorAttestationResponse;
  return api.addPasskey({ name, clientDataJSON: base64Url(r.clientDataJSON), attestationObject: base64Url(r.attestationObject) });
}
