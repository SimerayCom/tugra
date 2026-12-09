import { isIP } from "node:net";
import { shq } from "../deploy/deploy-script";

/**
 * The temporary-address check of an app move: once the app runs on the target and before any DNS step, the new server is asked ONCE for the
 * app's own name, with that name resolved to the server's address (`curl --resolve`), so what answers is exactly what a visitor will reach when
 * DNS points there. Read-only, run by the target's agent. Output: one line, `TUGRA_TEMP_PROBE <http status|000> <curl exit>`.
 *
 * `-k`: no certificate exists for a name that has not been repointed yet (the proxy serves its default one), and the question is "does the
 * app answer", not "is the certificate valid" (certificates have their own check). Redirects are not followed: the first answer is the answer.
 */

const HOST_RE = /^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*$/;

export interface TempProbeInput {
  /** The name the app serves (its generated host, or its first custom name). */
  host: string;
  /** The target server's public address (IPv4 or IPv6). */
  address: string;
  /** The app is served over https (443) rather than plain http (80). */
  https: boolean;
  /** Override of the port (tests probe a local listener). */
  port?: number;
  /** Seconds before the request is given up. */
  maxTimeSec?: number;
}

export function buildTempProbeScript(i: TempProbeInput): string {
  const host = typeof i.host === "string" ? i.host.toLowerCase() : "";
  if (host.length > 253 || !HOST_RE.test(host)) throw new Error(`invalid host: ${JSON.stringify(i.host)}`);
  const v = typeof i.address === "string" ? isIP(i.address) : 0;
  if (v === 0) throw new Error(`invalid address: ${JSON.stringify(i.address)}`);
  const port = i.port ?? (i.https ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`invalid port: ${String(i.port)}`);
  const maxTime = Math.min(60, Math.max(1, Math.floor(i.maxTimeSec ?? 15)));
  const scheme = i.https ? "https" : "http";
  const url = `${scheme}://${host}${port === (i.https ? 443 : 80) ? "" : `:${port}`}/`;
  const resolved = `${host}:${port}:${v === 6 ? `[${i.address}]` : i.address}`;
  return [
    "set +e",
    `c=$(curl -sS -o /dev/null -w '%{http_code}' --max-time ${maxTime} ${i.https ? "-k " : ""}--resolve ${shq(resolved)} ${shq(url)} 2>/dev/null); rc=$?`,
    'echo "TUGRA_TEMP_PROBE ${c:-000} $rc"',
    // The proxy answers "404 page not found" for a name it has no router for: that is not the app. On a 404 the body is read (a second request,
    // 64 bytes) and the proxy's own words are flagged; an app's own 404 (an API without a root page) is not.
    `if [ "$c" = 404 ]; then b=$(curl -sS --max-time ${maxTime} ${i.https ? "-k " : ""}--resolve ${shq(resolved)} ${shq(url)} 2>/dev/null | head -c 64); [ "$b" = "404 page not found" ] && echo TUGRA_TEMP_PROXY_404; fi`,
  ].join("\n");
}

export interface TempProbeAnswer {
  status: number | null;
  curlExit: number;
  /** The answer was the proxy's own 404 for a name with no app behind it. */
  proxyNotFound?: true;
}

/** Exactly one marker line, else null (a probe that cannot be read is a failed probe). */
export function parseTempProbe(output: string): TempProbeAnswer | null {
  const lines = (output ?? "").split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith("TUGRA_TEMP_PROBE "));
  if (lines.length !== 1) return null;
  const m = /^TUGRA_TEMP_PROBE (\d{3}) (\d{1,3})$/.exec(lines[0]);
  if (!m) return null;
  const proxy = (output ?? "").split("\n").filter((l) => l.replace(/\r$/, "") === "TUGRA_TEMP_PROXY_404").length;
  if (proxy > 1) return null;
  return { status: m[1] === "000" ? null : Number(m[1]), curlExit: Number(m[2]), ...(proxy === 1 ? { proxyNotFound: true as const } : {}) };
}

/** The app answered through the address: any HTTP answer below 500 that is not the proxy's own "404 page not found" (an app that serves a 404 of its own or asks for a login is up; a server error, silence, or the proxy answering for a name with no app behind it is not). */
export const tempProbeOk = (a: TempProbeAnswer | null): boolean => !!a && a.curlExit === 0 && a.status !== null && a.status < 500 && a.proxyNotFound !== true;
