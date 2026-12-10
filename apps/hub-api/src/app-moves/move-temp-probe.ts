import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { shq } from "../deploy/deploy-script";

/**
 * The temporary-address check of an app move: once the app runs on the target and before any DNS step, the new server is asked ONCE for the
 * app's own name, with that name resolved to the server's address (`curl --resolve`), so what answers is exactly what a visitor will reach when
 * DNS points there. Read-only, run by the target's agent.
 *
 * A proxy answers for a name it has no router for (Traefik: 404 "404 page not found"), and it does so too for an app whose router it dropped
 * (an unhealthy container). So the status alone does not prove the APP answered: the same request is also made for a name nobody serves (the
 * control, `tugra-nx-<random>.invalid`), and an answer identical to the control's (status, body, redirect target without its host) is the
 * proxy's, not the app's. An app whose own answer is byte for byte the proxy's no-router answer is held too: the safe side (DNS and the old
 * container stay; the owner decides).
 *
 * Output: `TUGRA_TEMP_PROBE <http status|000> <curl exit>` and `TUGRA_TEMP_PROBE_CONTROL same|differs`.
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
  /** The control name nobody serves (tests pin it; by default a fresh random one under .invalid). */
  controlHost?: string;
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
  const control = (i.controlHost ?? `tugra-nx-${randomBytes(8).toString("hex")}.invalid`).toLowerCase();
  if (control.length > 253 || !HOST_RE.test(control) || control === host) throw new Error(`invalid control host: ${JSON.stringify(i.controlHost)}`);
  const at = v === 6 ? `[${i.address}]` : i.address;
  const portPart = port === (i.https ? 443 : 80) ? "" : `:${port}`;
  const ask = (name: string, out: string) =>
    `curl -sS -o "$T/${out}" -w '%{http_code} %{redirect_url}' --max-time ${maxTime} ${i.https ? "-k " : ""}--resolve ${shq(`${name}:${port}:${at}`)} ${shq(`${scheme}://${name}${portPart}/`)} 2>/dev/null`;
  return [
    "set +e",
    'T=$(mktemp -d) || exit 1',
    // the redirect target without scheme and host: the no-router answer of a name differs from the app's name only there
    'path() { case "$1" in *://*) x=${1#*://}; case "$x" in */*) echo "/${x#*/}";; *) echo /;; esac;; *) echo "$1";; esac; }',
    `a=$(${ask(host, "a")}); rc=$?`,
    `b=$(${ask(control, "b")}); brc=$?`,
    'c=${a%% *}; [ -n "$c" ] || c=000',
    'echo "TUGRA_TEMP_PROBE $c $rc"',
    'if [ "$rc" = 0 ] && [ "$brc" = 0 ] && [ "$c" = "${b%% *}" ] && cmp -s "$T/a" "$T/b" && [ "$(path "${a#* }")" = "$(path "${b#* }")" ]; then echo "TUGRA_TEMP_PROBE_CONTROL same"; else echo "TUGRA_TEMP_PROBE_CONTROL differs"; fi',
    'rm -rf "$T"',
  ].join("\n");
}

export interface TempProbeAnswer {
  status: number | null;
  curlExit: number;
  /** The answer was identical to the proxy's answer for a name nobody serves: the proxy answered, not the app. */
  sameAsUnknownName: boolean;
}

/** Exactly one marker line of each kind, else null (a probe that cannot be read is a failed probe). */
export function parseTempProbe(output: string): TempProbeAnswer | null {
  const lines = (output ?? "").split("\n").map((l) => l.replace(/\r$/, ""));
  const main = lines.filter((l) => l.startsWith("TUGRA_TEMP_PROBE "));
  const ctl = lines.filter((l) => l.startsWith("TUGRA_TEMP_PROBE_CONTROL "));
  if (main.length !== 1 || ctl.length !== 1) return null;
  const m = /^TUGRA_TEMP_PROBE (\d{3}) (\d{1,3})$/.exec(main[0]);
  const k = /^TUGRA_TEMP_PROBE_CONTROL (same|differs)$/.exec(ctl[0]);
  if (!m || !k) return null;
  return { status: m[1] === "000" ? null : Number(m[1]), curlExit: Number(m[2]), sameAsUnknownName: k[1] === "same" };
}

/**
 * The APP answered through the address: an HTTP answer below 500 that is not the proxy's own answer for a name it has no router for (an app
 * that serves a 404 of its own or asks for a login is up; a server error, silence, or the proxy answering in the app's place is not).
 */
export const tempProbeOk = (a: TempProbeAnswer | null): boolean => !!a && a.curlExit === 0 && a.status !== null && a.status < 500 && !a.sameAsUnknownName;
