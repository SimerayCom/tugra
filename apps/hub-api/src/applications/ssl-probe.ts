import { isIP } from "node:net";
import { connect, createSecureContext, type ConnectionOptions } from "node:tls";
import { customerTarget, isHostedHub, isPublicIp } from "../common/public-ip";

/** "none" = the domain is not meant to serve TLS (http-only), so there is no certificate to judge. */
export type SslState = "ok" | "expiring" | "error" | "none";

export interface SslStatus {
  state: SslState;
  daysRemaining: number | null;
  validTo: string | null;
  issuer: string | null;
}

/** Classify a certificate by days remaining (≤14 → expiring soon). */
export function sslState(daysRemaining: number): "ok" | "expiring" {
  return daysRemaining > 14 ? "ok" : "expiring";
}

/**
 * Probe a public domain's TLS certificate from the hub (outbound, best-effort).
 * Returns expiry/issuer info, or {state:"error"} on any failure/timeout.
 */
export function probeSsl(host: string, timeoutMs = 4000): Promise<SslStatus> {
  return new Promise<SslStatus>((resolve) => {
    const fail = (): void => resolve({ state: "error", daysRemaining: null, validTo: null, issuer: null });
    let guard: ReturnType<typeof customerTarget>;
    try {
      guard = customerTarget(host);
    } catch {
      return fail();
    }
    let settled = false;
    const done = (s: SslStatus): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(s);
    };
    const socket = connect({ host, port: 443, servername: host, timeout: timeoutMs, ...guard }, () => {
      const cert = socket.getPeerCertificate();
      if (!cert || !cert.valid_to) return done({ state: "error", daysRemaining: null, validTo: null, issuer: null });
      const validTo = new Date(cert.valid_to);
      const days = Math.floor((validTo.getTime() - Date.now()) / 86_400_000);
      const one = (v: string | string[] | undefined): string | null =>
        Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
      done({
        state: sslState(days),
        daysRemaining: days,
        validTo: validTo.toISOString(),
        issuer: cert.issuer ? one(cert.issuer.O) ?? one(cert.issuer.CN) : null,
      });
    });
    socket.once("timeout", () => done({ state: "error", daysRemaining: null, validTo: null, issuer: null }));
    socket.once("error", () => {
      if (!settled) {
        settled = true;
        fail();
      }
    });
  });
}

/**
 * The SSL status a dashboard should show for an app domain. A domain that is deliberately served over plain
 * http (https=false: sslip magic domain without HTTPS, TLS off) has no certificate by design, so it is "none"
 * (never probed, never an error); a domain that is meant to be https is probed and a missing cert is "error".
 */
export function domainSsl(host: string, https: boolean, probe: (h: string) => Promise<SslStatus> = probeSsl): Promise<SslStatus> {
  if (!https) return Promise.resolve({ state: "none", daysRemaining: null, validTo: null, issuer: null });
  return probe(host);
}

/** The hybrid group current browsers offer: ML-KEM-768 together with X25519. */
export const PQ_GROUP = "X25519MLKEM768";
/** `unknown`: it could not be asked, which is never the same as "no". */
export type PqAnswer = "yes" | "no" | "unknown";

/** Whether the hub's own TLS library can offer the group at all (OpenSSL 3.5 or newer). */
export function hubKnowsPqGroup(): boolean {
  try {
    createSecureContext({ ecdhCurve: PQ_GROUP });
    return true;
  } catch {
    return false;
  }
}

/** `refused`: the other end read the hello and answered with a TLS alert about what was offered. `failed`: anything else. */
type Handshake = "ok" | "refused" | "failed";

const REFUSAL = /alert (handshake failure|protocol version|insufficient security|illegal parameter)|unsupported protocol/;

function handshake(options: ConnectionOptions, timeoutMs: number): Promise<Handshake> {
  return new Promise<Handshake>((resolve) => {
    let settled = false;
    let socket: ReturnType<typeof connect> | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const done = (h: Handshake): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket?.destroy();
      resolve(h);
    };
    try {
      // nothing is sent over the connection, so the certificate is not judged here
      socket = connect({ ...options, rejectUnauthorized: false }, () => done("ok"));
    } catch {
      return done("failed");
    }
    deadline = setTimeout(() => done("failed"), timeoutMs);
    socket.on("error", (e: NodeJS.ErrnoException) => done(REFUSAL.test(`${e.code ?? ""} ${e.message}`.toLowerCase().replace(/_/g, " ")) ? "refused" : "failed"));
    socket.once("close", () => done("failed"));
  });
}

/**
 * Does the TLS endpoint that answers for `host` take a post-quantum key exchange? One handshake that offers only {@link PQ_GROUP}; when
 * that is refused, an ordinary one tells "no" apart from an endpoint that refuses everybody (a name it has no certificate for). `ip` pins the
 * address: the caller has checked it is one a probe may connect to.
 */
export async function probePqKex(host: string, o: { ip?: string; port?: number; timeoutMs?: number } = {}): Promise<PqAnswer> {
  if (!hubKnowsPqGroup()) return "unknown";
  let guard: ReturnType<typeof customerTarget> = {};
  if (o.ip) {
    if (isHostedHub() && !isPublicIp(o.ip)) return "unknown";
  } else {
    try {
      guard = customerTarget(host);
    } catch {
      return "unknown";
    }
  }
  const timeoutMs = o.timeoutMs ?? 4000;
  const target: ConnectionOptions = { host: o.ip ?? host, port: o.port ?? 443, ...(isIP(host) === 0 ? { servername: host } : {}), ...guard };
  // TLS 1.2 can agree on a cipher without any group, so only 1.3 answers the question
  const offered = await handshake({ ...target, ecdhCurve: PQ_GROUP, minVersion: "TLSv1.3" }, timeoutMs);
  if (offered === "ok") return "yes";
  if (offered === "failed") return "unknown";
  return (await handshake(target, timeoutMs)) === "ok" ? "no" : "unknown";
}
