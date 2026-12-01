/**
 * Never two writers (Coolify hub takeover, lane F): what the in-place takeover reads of the WHOLE server before and around the switch, and
 * what it leaves on the box so Coolify can never start a second copy of a moved resource.
 *
 *  - the census: every container (any state) with its Coolify labels, mounts, published host ports and network addresses, and every volume
 *    with the directory it is an alias of. Read-only. The judgments below answer from it: who else holds the data Tugra is about to start on,
 *    which Coolify containers on the box the switch would leave without their address or their database, which container holds a host port;
 *  - the live clients of a Coolify database (peer addresses only, read inside its container with its own login, like the fingerprint);
 *  - the guard: one small container of the agent's own image (never pulled) that stops any Coolify container of a moved resource the moment
 *    it starts (a git push deploy, a Start or Redeploy in Coolify) and writes the NAME down for the hub to raise an alert. It only ever runs
 *    `docker update --restart=no` and `docker stop`; it is removed before the give-back starts Coolify's containers again;
 *  - the pins: a created, never started Tugra container that mounts a Coolify volume BY NAME, so Docker counts the volume as used for as long
 *    as Tugra's alias of it exists. Coolify's cleanup (`docker volume prune -af`) and its "Delete volumes" (`docker volume rm -f`) then
 *    refuse it instead of deleting the directory under a running Tugra database.
 *
 * Every value that reaches a shell is validated first and then single-quoted. Environment values are never read (`.Config.Env` is never
 * asked for); nothing here prints a secret. The only containers this file removes are its own (the guard, a pin), by name AND label.
 */
import { createHash, randomBytes } from "node:crypto";
import { shq } from "../deploy/deploy-script";
import { containerNameMatches } from "../migration-runs/steps/data/source-control/source-scripts";
import { LOCAL_EXACT_RE } from "../importer/exact-image";
import type { CoolifyResourceKind } from "../importer/sources/coolify-control";
import type { FingerprintEngine, InPlaceRestartPolicy, RecordedCtr } from "./inplace-scripts";

export const GUARD_MARK = {
  box: "TUGRA_IP_BOX",
  started: "TUGRA_IP_BOXT",
  mount: "TUGRA_IP_BOXM",
  port: "TUGRA_IP_BOXP",
  net: "TUGRA_IP_BOXN",
  vol: "TUGRA_IP_BOXV",
  end: "TUGRA_IP_BOX_END",
  fail: "TUGRA_IP_BOXF",
  size: "TUGRA_IP_BOXS",
  body: "TUGRA_IP_BOXB",
  bodyEnd: "TUGRA_IP_BOXB_END",
  page: "TUGRA_IP_BOXPG",
  pageEnd: "TUGRA_IP_BOXPG_END",
  guard: "TUGRA_IP_GUARD",
  hit: "TUGRA_IP_GHIT",
  pin: "TUGRA_IP_PIN",
  imagePin: "TUGRA_IP_IPIN",
  localTag: "TUGRA_IP_LTAG",
  client: "TUGRA_IP_DBCL",
  clientEnd: "TUGRA_IP_DBCL_END",
} as const;

/** The guard's container and its state volume (one per server: only one takeover holds a server at a time). */
export const GUARD_NAME = "tugra-coolify-guard";
export const GUARD_STATE_VOLUME = "tugra-coolify-guard-state";
const GUARD_ROLE = "coolify-guard";
const PIN_ROLE = "volume-pin";
const IMAGE_PIN_ROLE = "image-pin";

const HEX64 = /^[0-9a-f]{64}$/;
const IMAGE_ID_RE = /^sha256:[0-9a-f]{64}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const VOL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const PATH_RE = /^\/[\x21-\x7e]{0,500}$/;
const UUID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const IP_RE = /^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]{2,39}$/;
const POLICIES = ["no", "always", "unless-stopped", "on-failure"] as const;
const TAKEOVER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const cut = (out: string): boolean => out.includes("…(truncated)");

// ───────────────────────────── the census ─────────────────────────────

export interface BoxCtr {
  id: string;
  name: string;
  running: boolean;
  image: string;
  restart: InPlaceRestartPolicy;
  /** `coolify.managed=true`. */
  managed: boolean;
  /** `coolify.type` (application, database, service), empty when none. */
  ctype: string;
  /** A preview deployment (`coolify.pullRequestId` set and not 0). */
  preview: boolean;
  /** The container has proxy routing labels (Traefik or Caddy): Coolify's proxy serves a domain from it. */
  routed: boolean;
  /** `volume` mounts carry the volume name, `bind` mounts the host path. */
  mounts: Array<{ type: "volume" | "bind" | "other"; name: string; source: string; rw: boolean }>;
  ports: number[];
  nets: Array<{ net: string; ip: string; aliases: string[] }>;
  /** When the container last started (docker's RFC 3339 time), absent when the host did not say. */
  startedAt?: string;
}
export interface BoxVolume {
  name: string;
  mountpoint: string;
  /** The `device` option of a local bind volume (an alias: the directory it stands for); empty for a plain volume. */
  device: string;
}
export interface BoxCensus {
  ctrs: BoxCtr[];
  volumes: Map<string, BoxVolume>;
}

/** Bytes of the census read per command: 40 KiB -> about 54 KiB of base64, under the agent's 64 KiB output cap (agent/internal/exec). */
export const CENSUS_CHUNK_BYTES = 40 * 1024;
/** The largest census read (a few thousand containers): a box beyond it is not judged. */
export const CENSUS_MAX_BYTES = 4 * 1024 * 1024;
const TOKEN_RE = /^[0-9a-f]{16,32}$/;
/** The snapshot of one census, in the shell's own /tmp (the agent's container, or the host's when the caller sends it there). */
const censusFile = (token: string): string => {
  if (!TOKEN_RE.test(token)) throw new Error("inplace: invalid census token");
  return `/tmp/tugra-census-${token}`;
};

/** A first line of docker's or the shell's own error text, made safe to carry: printable ASCII, no `|`, long token-like runs and the user part of a URL masked, at most 160 characters. */
export function cleanDetail(text: string, max = 160): string {
  const first = text.split(/\r?\n/).find((l) => /\S/.test(l)) ?? "";
  return first
    .replace(/[^ -{}~]/g, " ")
    .replace(/:\/\/[^/ @]*@/g, "://...@")
    .replace(/[A-Za-z0-9+=_-]{24,}/g, "...")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** The parts of the census read that can fail, as the script and the hub name them. */
export const CENSUS_PARTS = ["ps", "inspect", "volume-ls", "volume-inspect", "write", "size", "checksum", "page"] as const;

/**
 * Shell helpers both census scripts use (bash). `errline FILE` prints the first non-empty line of an error file, sanitized like {@link cleanDetail}
 * (only sed/tr/head, which the agent image has); `b64` base64-encodes stdin on one line with `base64`, else `openssl`; `sum256` prints the sha256
 * of stdin with `sha256sum`, else `shasum`, else `openssl`. Each returns 127 when no tool is there, so the caller can name the part.
 */
function shellHelpers(): string[] {
  return [
    "errline() {",
    `  sed -n '/[^[:space:]]/{p;q;}' "$1" 2>/dev/null | LC_ALL=C tr -c ' -{}~' ' ' | sed -e 's,://[^/ @]*@,://...@,g' -e 's/[A-Za-z0-9+=_-]\\{24,\\}/.../g' | head -c 160`,
    "}",
    "b64() {",
    "  if command -v base64 >/dev/null 2>&1; then base64 | tr -d '\\n'; elif command -v openssl >/dev/null 2>&1; then openssl base64 -A; else return 127; fi",
    "}",
    "sum256() {",
    "  if command -v sha256sum >/dev/null 2>&1; then sha256sum | { read -r h _; printf '%s' \"$h\"; }",
    "  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 | { read -r h _; printf '%s' \"$h\"; }",
    "  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r | { read -r h _; printf '%s' \"$h\"; }",
    "  else return 127; fi",
    "}",
  ];
}

/**
 * Read-only: every container of the server (any state) and every volume. Names, ids, labels the takeover needs (never all of them), mounts,
 * published host ports, network addresses and aliases. No environment, no command line.
 *
 * A box with many containers prints more than one command may return (each container is about a kilobyte), so the census is written once to a
 * snapshot file (plain ASCII) and the script prints its size and sha256. A small one rides along as base64; a larger one is read page by page
 * ({@link buildBoxCensusPageScript}) and checked against the size and the checksum, so a cut read is never taken for the box.
 *
 * It tolerates a box that moves while it is read: a container or volume that is listed and gone a moment later (a `--rm` helper, a deploy) is
 * skipped; one that is still there and cannot be inspected is a failure. A failed snapshot is tried again, up to three times. When it still
 * fails the script prints `TUGRA_IP_BOXF|<part>|<first line of the error>` (part: ps, inspect, volume-ls, volume-inspect, write, size,
 * checksum, page), so the page can say why. Templates never use `join` (it rejects a null or untyped list): aliases are ranged over.
 */
export function buildBoxCensusScript(token: string): string {
  const M = GUARD_MARK;
  const F = shq(censusFile(token));
  const label = (k: string) => `{{index .Config.Labels "${k}"}}`;
  const ctrFmt = [
    `${M.box}|{{.Id}}|{{.Name}}|{{.State.Running}}|{{.Config.Image}}|{{.HostConfig.RestartPolicy.Name}}|${label("coolify.managed")}|${label("coolify.type")}|${label("coolify.pullRequestId")}|${label("traefik.enable")}|{{if index .Config.Labels "caddy_0"}}caddy{{end}}{{"\\n"}}`,
    `${M.started}|{{.Id}}|{{.State.StartedAt}}{{"\\n"}}`,
    `{{range .Mounts}}${M.mount}|{{$.Id}}|{{index . "Type"}}|{{index . "Name"}}|{{index . "Source"}}|{{index . "RW"}}{{"\\n"}}{{end}}`,
    `{{range $p, $b := .HostConfig.PortBindings}}{{range $b}}${M.port}|{{$.Id}}|{{.HostPort}}{{"\\n"}}{{end}}{{end}}`,
    `{{range $n, $s := .NetworkSettings.Networks}}${M.net}|{{$.Id}}|{{$n}}|{{index $s "IPAddress"}}|{{range $i, $a := $s.Aliases}}{{if $i}},{{end}}{{$a}}{{end}}{{"\\n"}}{{end}}`,
  ].join("");
  const volFmt = `${M.vol}|{{.Name}}|{{.Mountpoint}}|{{index .Options "device"}}`;
  return [
    "set -u",
    "set -f",
    "umask 077",
    // a snapshot an earlier read left behind (the hub stopped half way) is not kept for long
    "find /tmp -maxdepth 1 -name 'tugra-census-*' -mmin +30 -exec rm -f {} + 2>/dev/null",
    `F=${F}`,
    'R="$F.raw"; E="$F.err"; P="$F.part"',
    `CF='${ctrFmt}'`,
    `VF='${volFmt}'`,
    'FP=""; FD=""',
    ...shellHelpers(),
    // the part that failed and the first line of why (an own text when the failure has no docker error)
    'fail() { FP="$1"; if [ -n "${2:-}" ]; then FD="$2"; else FD=$(errline "$E"); fi; [ -n "$FD" ] || FD="no error text"; }',
    // `inspect_all KIND FORMAT LIST-PART INSPECT-PART IDS...`: one inspect of all of them; when that fails, each alone, so one that vanished is skipped
    "listing() { case \"$1\" in ctr) docker ps -aq --no-trunc 2>\"$E\" ;; vol) docker volume ls -q 2>\"$E\" ;; esac; }",
    "inspect_one() { case \"$1\" in ctr) docker inspect -f \"$CF\" \"$2\" ;; vol) docker volume inspect -f \"$VF\" \"$2\" ;; esac; }",
    "inspect_all() {",
    '  kind="$1"; lpart="$2"; ipart="$3"; shift 3',
    "  [ $# -gt 0 ] || return 0",
    '  if [ "$kind" = ctr ]; then docker inspect -f "$CF" "$@" >"$P" 2>"$E"; else docker volume inspect -f "$VF" "$@" >"$P" 2>"$E"; fi && { cat "$P" >> "$R"; return 0; }',
    "  for id in \"$@\"; do",
    '    if inspect_one "$kind" "$id" >"$P" 2>"$E"; then cat "$P" >> "$R"; continue; fi',
    '    msg=$(errline "$E")',
    '    now=$(listing "$kind") || { fail "$lpart"; return 1; }',
    "    case \"",
    '$now',
    '" in *"',
    '$id',
    '"*) fail "$ipart" "$msg"; return 1 ;; esac',
    "  done",
    "  return 0",
    "}",
    "attempt() {",
    '  FP=""; FD=""',
    '  : > "$R" 2>"$E" || { fail write; return 1; }',
    '  ids=$(listing ctr) || { fail ps; return 1; }',
    '  inspect_all ctr ps inspect $ids || return 1',
    '  vols=$(listing vol) || { fail volume-ls; return 1; }',
    '  inspect_all vol volume-ls volume-inspect $vols || return 1',
    `  echo ${M.end} >> "$R" 2>"$E" || { fail write; return 1; }`,
    `  LC_ALL=C tr -c '\\n -~' '?' < "$R" > "$F" 2>"$E" || { fail write; return 1; }`,
    "  return 0",
    "}",
    "n=0; ok=0",
    "while [ $n -lt 3 ]; do",
    "  n=$((n+1))",
    "  if attempt; then ok=1; break; fi",
    "  [ $n -lt 3 ] && sleep 1",
    "done",
    'if [ "$ok" -ne 1 ]; then rm -f "$F" "$R" "$P"; echo "' + M.fail + '|$FP|$FD"; rm -f "$E"; exit 0; fi',
    'rm -f "$R" "$P"',
    `SZ=$(wc -c < "$F" 2>"$E" | tr -d ' ')`,
    'case "$SZ" in ""|*[!0-9]*) fail size "wc did not give a size"; rm -f "$F" "$E"; echo "' + M.fail + '|$FP|$FD"; exit 0 ;; esac',
    "SUM=$(sum256 < \"$F\" 2>\"$E\")",
    'case "$SUM" in ""|*[!0-9a-f]*) fail checksum "no sha256 tool worked (sha256sum, shasum, openssl)"; rm -f "$F" "$E"; echo "' + M.fail + '|$FP|$FD"; exit 0 ;; esac',
    'if [ "${#SUM}" -ne 64 ]; then fail checksum "the sha256 was not 64 characters"; rm -f "$F" "$E"; echo "' + M.fail + '|$FP|$FD"; exit 0; fi',
    `echo "${M.size}|$SZ|$SUM"`,
    `if [ "$SZ" -le ${CENSUS_CHUNK_BYTES} ]; then`,
    '  B=$(b64 < "$F" 2>"$E") || B=""',
    `  if [ -z "$B" ]; then fail page "base64 failed on the snapshot"; rm -f "$F" "$E"; echo "${M.fail}|$FP|$FD"; exit 0; fi`,
    `  echo ${M.body}; printf '%s\\n' "$B"; echo ${M.bodyEnd}; rm -f "$F"`,
    "fi",
    'rm -f "$E"',
    "exit 0",
    "",
  ].join("\n");
}

/** One page of a census snapshot (base64), from byte `offset`; the last page removes the snapshot. Prints `TUGRA_IP_BOXPG|gone` when it is not there, `TUGRA_IP_BOXF|page|<why>` when it cannot be read. */
export function buildBoxCensusPageScript(token: string, offset: number, last: boolean): string {
  if (!Number.isInteger(offset) || offset < 0 || offset > CENSUS_MAX_BYTES) throw new Error("inplace: invalid census offset");
  const M = GUARD_MARK;
  return [
    "set -u",
    `F=${shq(censusFile(token))}`,
    ...shellHelpers(),
    `[ -f "$F" ] || { echo "${M.page}|gone"; exit 0; }`,
    `B=$(tail -c +${offset + 1} "$F" 2>/dev/null | head -c ${CENSUS_CHUNK_BYTES} | b64)`,
    `if [ -z "$B" ]; then echo "${M.fail}|page|the snapshot could not be read at byte ${offset} (tail, head and base64 or openssl must work)"; exit 0; fi`,
    `echo "${M.page}|${offset}"`,
    `printf '%s\\n' "$B"`,
    `echo ${M.pageEnd}`,
    ...(last ? ['rm -f "$F"'] : []),
    "exit 0",
    "",
  ].join("\n");
}

/** Remove a census snapshot (a read given up half way). */
export function buildBoxCensusDropScript(token: string): string {
  const f = censusFile(token);
  return ["set -u", `rm -f ${shq(f)} ${shq(`${f}.raw`)} ${shq(`${f}.err`)} ${shq(`${f}.part`)}`, "exit 0", ""].join("\n");
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** The failure a census script named (`part: first line of the error`), or `null` when the output has none. */
export function parseCensusFail(out: string): string | null {
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] === GUARD_MARK.fail && f.length >= 3 && (CENSUS_PARTS as readonly string[]).includes(f[1])) return `${f[1]}: ${cleanDetail(f.slice(2).join("/"))}`;
  }
  return null;
}

/** The census head: its size and checksum, and the whole snapshot when it rode along. `null` for a failed, cut or malformed read. */
export function parseCensusHead(out: string): { size: number; sha256: string; body: Buffer | null } | null {
  if (cut(out)) return null;
  const lines = out.split(/\r?\n/).map((l) => l.replace(/\r$/, ""));
  const head = lines.map((l) => new RegExp(`^${GUARD_MARK.size}\\|(\\d{1,9})\\|([0-9a-f]{64})$`).exec(l)).find((m) => m !== null);
  if (!head) return null;
  const size = Number(head[1]);
  const b = lines.indexOf(GUARD_MARK.body);
  if (b < 0) return size > CENSUS_CHUNK_BYTES ? { size, sha256: head[2], body: null } : null;
  const e = lines.indexOf(GUARD_MARK.bodyEnd, b + 1);
  if (e < 0) return null;
  const b64 = lines.slice(b + 1, e).join("");
  if (!B64_RE.test(b64)) return null;
  return { size, sha256: head[2], body: Buffer.from(b64, "base64") };
}

/** One census page, or `null` when it is gone, cut or not the page asked for. */
export function parseCensusPage(out: string, offset: number): Buffer | null {
  if (cut(out)) return null;
  const lines = out.split(/\r?\n/).map((l) => l.replace(/\r$/, ""));
  const b = lines.indexOf(`${GUARD_MARK.page}|${offset}`);
  if (b < 0) return null;
  const e = lines.indexOf(GUARD_MARK.pageEnd, b + 1);
  if (e < 0) return null;
  const b64 = lines.slice(b + 1, e).join("");
  if (!B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, "base64");
  return buf.length > 0 && buf.length <= CENSUS_CHUNK_BYTES ? buf : null;
}

/** Why an output that is not a census head could not be used, in one short English phrase (never more than the first line, sanitized). */
function headWhy(out: string): string {
  if (cut(out)) return "head: the output was cut at the agent's 64 KiB limit";
  const named = parseCensusFail(out);
  if (named) return named;
  const first = cleanDetail(out, 100);
  return first ? `head: unexpected output (${first})` : "head: the command returned nothing";
}

/**
 * Read the census of the box through `exec` (one command at a time; `null` for a command that could not run, with `why` saying so): the snapshot,
 * then its pages when it is larger than one command may return. The bytes are checked against the size and the sha256 the snapshot printed.
 * `census: null` when anything of it could not be read (never a partial box), and `why` then names the part and the first line of the error.
 */
export async function readBoxCensusReport(
  exec: (script: string) => Promise<string | null>,
  token: string = randomBytes(8).toString("hex"),
  execWhy: () => string = () => "the agent could not run the command",
): Promise<{ census: BoxCensus | null; why: string }> {
  const bad = (why: string) => ({ census: null, why });
  const first = await exec(buildBoxCensusScript(token));
  if (first === null) return bad(`head: ${execWhy()}`);
  const head = parseCensusHead(first);
  if (!head) return bad(headWhy(first));
  let body = head.body;
  if (body === null) {
    const drop = async (why: string) => {
      await exec(buildBoxCensusDropScript(token));
      return bad(why);
    };
    if (head.size > CENSUS_MAX_BYTES) return drop(`size: the snapshot is ${head.size} bytes, more than the ${CENSUS_MAX_BYTES} bytes that are read`);
    const parts: Buffer[] = [];
    for (let off = 0; off < head.size; off += CENSUS_CHUNK_BYTES) {
      const last = off + CENSUS_CHUNK_BYTES >= head.size;
      const out = await exec(buildBoxCensusPageScript(token, off, last));
      if (out === null) return drop(`page: ${execWhy()} (byte ${off})`);
      const page = parseCensusPage(out, off);
      if (!page) return drop(parseCensusFail(out) ?? (out.includes(`${GUARD_MARK.page}|gone`) ? `page: the snapshot was gone at byte ${off}` : cut(out) ? `page: the output was cut at byte ${off}` : `page: byte ${off} came back unreadable`));
      parts.push(page);
    }
    body = Buffer.concat(parts);
  }
  if (body.length !== head.size) return bad(`checksum: read ${body.length} bytes, the snapshot has ${head.size}`);
  if (createHash("sha256").update(body).digest("hex") !== head.sha256) return bad("checksum: the bytes read differ from the snapshot's sha256");
  const parsed = parseBoxCensusWhy(body.toString("latin1"));
  return parsed.census ? { census: parsed.census, why: "" } : bad(`parse: ${parsed.why}`);
}

/** As {@link readBoxCensusReport}, the census alone: `null` when anything of it could not be read. */
export async function readBoxCensus(exec: (script: string) => Promise<string | null>, token: string = randomBytes(8).toString("hex")): Promise<BoxCensus | null> {
  return (await readBoxCensusReport(exec, token)).census;
}

/** Parse the census. `null` for a cut or failed read: nothing is then judged safe. A line that fails a check is dropped. */
export function parseBoxCensus(out: string): BoxCensus | null {
  return parseBoxCensusWhy(out).census;
}

/** {@link parseBoxCensus} with the reason it is unreadable (a container line that cannot be read makes the whole census unreadable). */
export function parseBoxCensusWhy(out: string): { census: BoxCensus; why?: undefined } | { census: null; why: string } {
  const no = (why: string) => ({ census: null, why });
  if (cut(out)) return no("the census was cut");
  const lines = out.split(/\r?\n/).map((l) => l.replace(/\r$/, ""));
  if (lines.includes(`${GUARD_MARK.box}|FAIL`)) return no("the census says it failed");
  if (!lines.includes(GUARD_MARK.end)) return no("the census has no end marker");
  const byId = new Map<string, BoxCtr>();
  const volumes = new Map<string, BoxVolume>();
  for (const l of lines) {
    const f = l.split("|");
    if (f[0] !== GUARD_MARK.box) continue;
    // a container line that cannot be read makes the whole census unreadable: a container nobody could see is never judged harmless
    if (f.length !== 11) return no(`a container line has ${f.length} fields instead of 11 (${cleanDetail(f[2] ?? "", 40)})`);
    if (!HEX64.test(f[1])) return no(`a container id is not a full id (${cleanDetail(f[2] ?? "", 40)})`);
    {
      const [, id, rawName, running, image, restart, managed, ctype, pr, traefik, caddy] = f;
      const name = rawName.replace(/^\//, "");
      if (!NAME_RE.test(name)) return no(`a container name is not valid (${cleanDetail(name, 40)})`);
      byId.set(id, {
        id,
        name,
        running: running === "true",
        image: IMAGE_RE.test(image) ? image : "",
        restart: ((POLICIES as readonly string[]).includes(restart) ? restart : "no") as InPlaceRestartPolicy,
        managed: managed === "true",
        ctype: /^[a-z]{1,20}$/.test(ctype) ? ctype : "",
        preview: /^[1-9][0-9]{0,8}$/.test(pr),
        routed: traefik === "true" || caddy === "caddy",
        mounts: [],
        ports: [],
        nets: [],
      });
    }
  }
  for (const l of lines) {
    const f = l.split("|");
    const c = byId.get(f[1] ?? "");
    if (f[0] === GUARD_MARK.mount && f.length === 6 && c) {
      const t = f[2] === "volume" || f[2] === "bind" ? f[2] : "other";
      if (t === "volume" && !VOL_RE.test(f[3])) continue;
      if (f[4] && !PATH_RE.test(f[4])) continue;
      // a mount whose access cannot be read counts as writable
      c.mounts.push({ type: t, name: t === "volume" ? f[3] : "", source: f[4], rw: f[5] !== "false" });
    } else if (f[0] === GUARD_MARK.started && f.length === 3 && c && /^\d{4}-\d{2}-\d{2}T[0-9:.]+(Z|[+-]\d{2}:\d{2})$/.test(f[2])) {
      c.startedAt = f[2];
    } else if (f[0] === GUARD_MARK.port && f.length === 3 && c && /^\d{1,5}$/.test(f[2])) {
      const p = Number(f[2]);
      if (p > 0 && p < 65536 && !c.ports.includes(p)) c.ports.push(p);
    } else if (f[0] === GUARD_MARK.net && f.length === 5 && c && NAME_RE.test(f[2])) {
      c.nets.push({ net: f[2], ip: IP_RE.test(f[3]) ? f[3] : "", aliases: f[4].split(",").filter((a) => NAME_RE.test(a)) });
    } else if (f[0] === GUARD_MARK.vol && f.length === 4 && VOL_RE.test(f[1])) {
      volumes.set(f[1], { name: f[1], mountpoint: PATH_RE.test(f[2]) ? f[2] : "", device: PATH_RE.test(f[3]) ? f[3] : "" });
    }
  }
  return { census: { ctrs: [...byId.values()], volumes } };
}

/**
 * The running containers (other than the `expected` ones) that WRITE to the data of these Coolify volumes or host folders: a container that mounts the volume
 * by name, one that mounts any alias of it (a local bind volume whose device is the volume's directory, Tugra's or anyone's), and one that
 * bind-mounts the directory itself or the host folder. Names, sorted.
 */
export function holdersOf(census: BoxCensus, data: { volumes: readonly string[]; binds: readonly string[] }, expected: (c: BoxCtr) => boolean = () => false): string[] {
  const dirs = new Set<string>();
  for (const v of data.volumes) {
    const mp = census.volumes.get(v)?.mountpoint;
    if (mp) dirs.add(mp);
  }
  const names = new Set(data.volumes);
  for (const vol of census.volumes.values()) if (vol.device && dirs.has(vol.device)) names.add(vol.name);
  const paths = new Set([...data.binds, ...dirs]);
  const out = new Set<string>();
  for (const c of census.ctrs) {
    if (!c.running || expected(c)) continue;
    // a writer: a read-only mount never makes a second writer
    if (c.mounts.some((m) => m.rw && ((m.type === "volume" && names.has(m.name)) || (m.type === "bind" && (paths.has(m.source) || [...paths].some((p) => m.source.startsWith(`${p}/`))))))) out.add(c.name);
  }
  return [...out].sort();
}

/** Who publishes this host port, other than `except` (names). */
export function portHolders(census: BoxCensus, port: number, except: ReadonlySet<string> = new Set()): string[] {
  return census.ctrs.filter((c) => c.running && !except.has(c.id) && !except.has(c.name) && c.ports.includes(port)).map((c) => c.name);
}

/** Coolify's own containers (its proxy, its control plane, its agents): never a resource of the owner's. */
const COOLIFY_INFRA = new Set(["coolify-proxy", "coolify", "coolify-db", "coolify-redis", "coolify-realtime", "coolify-sentinel", "coolify-log-drain", "coolify-testing-host"]);
const isHelper = (c: BoxCtr): boolean => /(^|\/)coollabsio\/coolify-helper(:|@|$)/.test(c.image);
const isInfra = (c: BoxCtr): boolean => COOLIFY_INFRA.has(c.name) || /(^|\/)coollabsio\/(sentinel|coolify)(:|@|$)/.test(c.image);

/** How long a Coolify deploy can run at most (its build timeout is an hour by default; owners raise it): a helper older than this builds nothing. */
export const HELPER_STALE_MS = 6 * 3_600_000;
const helperIsStale = (c: BoxCtr, now: number): boolean => {
  const t = c.startedAt ? Date.parse(c.startedAt) : Number.NaN;
  return Number.isFinite(t) && now - t > HELPER_STALE_MS;
};

/** One Coolify resource of the takeover, as the census matches containers to it. */
export interface CensusItem {
  itemRef: string;
  name: string;
  uuid: string;
  kind: CoolifyResourceKind;
  containerPrefix?: string;
  /** Part of the switch (not left out). */
  active: boolean;
}

/** Which item a Coolify container belongs to (by name, the way the freeze matches them; a database's public proxy `<uuid>-proxy` too). */
export function itemOfCtr(name: string, items: readonly CensusItem[]): CensusItem | null {
  for (const i of items) {
    if (!i.uuid) continue;
    if (containerNameMatches(name, i.uuid, i.kind, i.containerPrefix ? [i.containerPrefix] : [])) return i;
    if (i.kind === "database" && name === `${i.uuid}-proxy`) return i;
  }
  return null;
}

/**
 * The Coolify containers on the box the switch would leave behind with no address: a running container Coolify serves a domain from (it has
 * routing labels) that belongs to no item of this takeover, a preview deployment (of any app: Coolify's proxy stops for all of them), and a
 * deploy that runs right now (its helper). Left-out items are not here: the review already names each and asks for the owner's word.
 */
export function strandedCoolify(census: BoxCensus, items: readonly CensusItem[], now: number = Date.now()): Array<{ name: string; reason: "not_moved" | "preview" | "deploying" }> {
  const out: Array<{ name: string; reason: "not_moved" | "preview" | "deploying" }> = [];
  for (const c of census.ctrs) {
    if (!c.running || !c.managed || c.name.startsWith("tugra")) continue;
    if (isHelper(c)) {
      // Coolify removes a deploy's helper when the deploy ends: one that has run for hours is left over from a deploy that never finished
      // (an older Coolify, a crash) and builds nothing. Only a helper started within the longest a deploy can run is a deploy in progress;
      // one whose start time the host did not report is taken as one, never guessed away.
      if (!helperIsStale(c, now)) out.push({ name: c.name, reason: "deploying" });
      continue;
    }
    if (isInfra(c)) continue;
    if (c.preview || /-pr-[0-9]+$/.test(c.name)) {
      if (c.routed) out.push({ name: c.name, reason: "preview" });
      continue;
    }
    if (!itemOfCtr(c.name, items) && c.routed) out.push({ name: c.name, reason: "not_moved" });
  }
  return out;
}

/** The container behind a network address on this box (any network), or null (a client from the host or from outside). */
export function ctrOfIp(census: BoxCensus, ip: string): BoxCtr | null {
  return census.ctrs.find((c) => c.nets.some((n) => n.ip === ip)) ?? null;
}

/** The network aliases a container answers to (besides its name), deduplicated. */
export const aliasesOf = (c: BoxCtr): string[] => [...new Set(c.nets.flatMap((n) => n.aliases))].filter((a) => a !== c.name && !/^[0-9a-f]{12}$/.test(a));

/**
 * The public port proxy Coolify runs for a database (`<uuid>-proxy`), when there is one. Coolify starts it from a compose file with NO labels
 * (StartDatabaseProxy: no `coolify.managed`), so it is matched by its exact name alone; a name `tugra*` can never be one.
 */
export function dbProxyOf(census: BoxCensus, uuid: string): (RecordedCtr & { restart: InPlaceRestartPolicy; running: boolean; ports: number[] }) | null {
  if (!UUID_RE.test(uuid)) return null;
  const c = census.ctrs.find((x) => x.name === `${uuid}-proxy`);
  return c && c.image ? { id: c.id, name: c.name, image: c.image, restart: c.restart, running: c.running, ports: c.ports } : null;
}

// ───────────────────────────── live clients of a database ─────────────────────────────

/**
 * The peer addresses of every live client session of each database, read INSIDE Coolify's container with the login the container itself was
 * started with (never a value the hub knows): Postgres `pg_stat_activity`, MySQL / MariaDB the process list, the redis family `CLIENT LIST`,
 * mongo `currentOp`. Addresses only (never a user, a query or a value); the probe's own session and the container's own address are left out.
 * Prints `TUGRA_IP_DBCL|<id>|<ip>` per client and `TUGRA_IP_DBCL_END|<id>|ok|failed` per database.
 */
export function buildDbClientsScript(targets: ReadonlyArray<{ ctr: RecordedCtr; engine: FingerprintEngine }>): string {
  for (const t of targets) if (!HEX64.test(t.ctr.id) || !NAME_RE.test(t.ctr.name) || !IMAGE_RE.test(t.ctr.image)) throw new Error("inplace: invalid recorded container");
  const M = GUARD_MARK;
  const pg = `set -- $(hostname -i 2>/dev/null); H="\${1:-$(hostname)}"; PGPASSWORD="\${POSTGRES_PASSWORD:-}"; if [ -z "$PGPASSWORD" ] && [ -n "\${POSTGRES_PASSWORD_FILE:-}" ]; then PGPASSWORD=$(cat "$POSTGRES_PASSWORD_FILE" 2>/dev/null); fi; export PGPASSWORD; U="\${POSTGRES_USER:-postgres}"; psql -X -q -At -h "$H" -U "$U" -d "\${POSTGRES_DB:-$U}" -c "select host(client_addr) from pg_stat_activity where client_addr is not null and pid <> pg_backend_pid()"`;
  const my = `C=$(command -v mariadb || command -v mysql) || exit 127; MP="\${MARIADB_ROOT_PASSWORD:-\${MYSQL_ROOT_PASSWORD:-}}"; if [ -z "$MP" ]; then F="\${MARIADB_ROOT_PASSWORD_FILE:-\${MYSQL_ROOT_PASSWORD_FILE:-}}"; [ -n "$F" ] && MP=$(cat "$F" 2>/dev/null); fi; echo "select substring_index(host, char(58), 1) from information_schema.processlist where id <> connection_id()" | "$C" -uroot -p"$MP" -N -B`;
  const redis = `p="\${REDIS_PASSWORD:-\${KEYDB_PASSWORD:-\${DRAGONFLY_PASSWORD:-}}}"; export REDISCLI_AUTH="$p"; C=$(command -v redis-cli || command -v keydb-cli) || exit 127; "$C" client list | tr " " "\\n" | sed -n "s/^addr=\\(.*\\):[0-9]*$/\\1/p"`;
  const mongo = `set --; if [ -n "\${MONGO_INITDB_ROOT_PASSWORD:-}" ]; then set -- -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin; fi; S=$(command -v mongosh || command -v mongo) || exit 127; "$S" --quiet "$@" --eval "db.currentOp(true).inprog.forEach(function(o){ if (o.client) print(o.client.split(String.fromCharCode(58))[0]) })"`;
  return [
    "set -u",
    'ident() { cur="$(docker inspect -f \'{{.Name}}|{{.Config.Image}}\' "$1" 2>/dev/null)" || return 2; [ "$cur" = "/$2|$3" ] || return 1; return 0; }',
    "clients() {",
    `  ident "$1" "$2" "$3" || { printf '${M.clientEnd}|%s|failed\\n' "$1"; return; }`,
    `  self=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$1" 2>/dev/null)`,
    '  case "$4" in',
    `    POSTGRES) o=$(docker exec "$1" sh -c '${pg}' 2>/dev/null) ;;`,
    `    MYSQL|MARIADB) o=$(docker exec -i "$1" sh -c '${my}' 2>/dev/null) ;;`,
    `    REDIS|KEYDB|DRAGONFLY) o=$(docker exec "$1" sh -c '${redis}' 2>/dev/null) ;;`,
    `    MONGO) o=$(docker exec "$1" sh -c '${mongo}' 2>/dev/null) ;;`,
    "    *) false ;;",
    "  esac",
    `  [ $? -eq 0 ] || { printf '${M.clientEnd}|%s|failed\\n' "$1"; return; }`,
    '  printf "%s\\n" "$o" | sort -u | while IFS= read -r ip; do',
    '    case "$ip" in ""|127.0.0.1|::1|localhost) continue ;; esac',
    '    case " $self " in *" $ip "*) continue ;; esac',
    `    printf '${M.client}|%s|%s\\n' "$1" "$ip"`,
    "  done",
    `  printf '${M.clientEnd}|%s|ok\\n' "$1"`,
    "}",
    ...targets.map((t) => `clients ${shq(t.ctr.id)} ${shq(t.ctr.name)} ${shq(t.ctr.image)} ${shq(t.engine)}`),
    "",
  ].join("\n");
}

/** Per database id: the client addresses, or `null` when they could not be read (never "no clients"). */
export function parseDbClients(out: string, ids: readonly string[]): Map<string, string[] | null> {
  const res = new Map<string, string[] | null>();
  if (cut(out)) {
    for (const id of ids) res.set(id, null);
    return res;
  }
  const want = new Set(ids);
  const ips = new Map<string, string[]>();
  const done = new Map<string, boolean>();
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] === GUARD_MARK.client && f.length === 3 && want.has(f[1]) && IP_RE.test(f[2])) ips.set(f[1], [...new Set([...(ips.get(f[1]) ?? []), f[2]])]);
    else if (f[0] === GUARD_MARK.clientEnd && f.length === 3 && want.has(f[1])) done.set(f[1], f[2] === "ok");
  }
  for (const id of ids) res.set(id, done.get(id) === true ? (ips.get(id) ?? []).slice(0, 200) : null);
  return res;
}

// ───────────────────────────── the guard ─────────────────────────────

/** What the guard keeps stopped: the uuids of the moved resources and the custom container prefixes of moved apps. */
export interface GuardSpec {
  uuids: readonly string[];
  prefixes?: readonly string[];
}

function assertGuard(spec: GuardSpec): void {
  if (spec.uuids.length === 0 || spec.uuids.length > 500) throw new Error("inplace: guard needs between 1 and 500 resources");
  for (const u of spec.uuids) if (!UUID_RE.test(u)) throw new Error("inplace: invalid uuid");
  for (const p of spec.prefixes ?? []) if (!UUID_RE.test(p)) throw new Error("inplace: invalid prefix");
}

/**
 * The loop the guard runs (bash, inside its container, with the docker socket). A container counts as Coolify's copy of a moved resource when
 * it carries `coolify.managed=true` and its name is the resource's (`<uuid>`, `<uuid>-<anything>`: a deploy, a preview; `<x>-<uuid>`: a
 * service's part; `<prefix>-<digits>`: an app with a custom name prefix), or, with no label at all (Coolify gives it none), when it is a
 * database's public port proxy `<uuid>-proxy`. Anything named `tugra*` is never touched. Such a
 * container is given restart policy `no` and stopped, and its NAME is written down once per start. A full look runs every 20 s besides each
 * start event, so an event missed while the daemon restarted is still caught.
 */
export function guardLoop(spec: GuardSpec, takeoverId: string): string {
  assertGuard(spec);
  if (!TAKEOVER_ID_RE.test(takeoverId)) throw new Error("inplace: invalid takeover id");
  const hits = `/state/hits-${takeoverId}`;
  // the names are validated (letters, digits, `_`, `-`) and quoted; the glob parts stay outside the quotes so they still match
  const pats = [...spec.uuids.flatMap((u) => [shq(u), `${shq(u)}-*`, `*-${shq(u)}`]), ...(spec.prefixes ?? []).map((p) => `${shq(p)}-[0-9]*`)];
  const proxies = spec.uuids.map((u) => `${shq(u)}-proxy`);
  return [
    "set -u",
    "mkdir -p /state",
    "moved() {",
    '  case "$1" in tugra*) return 1 ;; esac',
    '  case "$1" in',
    `    ${pats.join("|")}) return 0 ;;`,
    "  esac",
    "  return 1",
    "}",
    // a database's public port proxy carries no Coolify label at all: it is known by its exact name
    "proxy() {",
    '  case "$1" in',
    `    ${proxies.join("|")}) return 0 ;;`,
    "  esac",
    "  return 1",
    "}",
    "block() {",
    '  docker update --restart=no "$1" >/dev/null 2>&1',
    `  if docker stop -t 30 "$1" >/dev/null 2>&1; then printf "%s|%s\\n" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$2" >> ${hits}; fi`,
    "}",
    "sweep() {",
    `  docker ps --no-trunc --format '{{.ID}}|{{.Names}}|{{.Label "coolify.managed"}}' 2>/dev/null | while IFS='|' read -r id name managed; do`,
    '    if [ "$managed" = true ]; then moved "$name" && block "$id" "$name"; else proxy "$name" && block "$id" "$name"; fi',
    "  done",
    "}",
    "( while :; do sweep; sleep 20; done ) &",
    "while :; do",
    // every start (not only labelled ones): the database proxy Coolify starts again has no label to filter on
    "  docker events --filter type=container --filter event=start --format '{{.ID}}' 2>/dev/null | while read -r _; do sweep; done",
    "  sleep 2",
    "done",
    "",
  ].join("\n");
}

/**
 * Put the guard on the box (replacing an older one): the agent's OWN image, never pulled, no network, the docker socket and a small state
 * volume. Restarts with the box. Prints `TUGRA_IP_GUARD|on` once it runs, else `failed` (or `noimage`).
 */
export function buildGuardInstallScript(spec: GuardSpec, takeoverId: string): string {
  const loop = Buffer.from(guardLoop(spec, takeoverId), "utf8").toString("base64");
  const M = GUARD_MARK.guard;
  return [
    "set -u",
    'IMG="${TUGRA_AGENT_IMAGE:-}"',
    `[ -n "$IMG" ] || { echo "${M}|noimage"; exit 0; }`,
    `old=$(docker inspect -f '{{index .Config.Labels "tugra.role"}}' ${GUARD_NAME} 2>/dev/null) && [ "$old" = ${shq(GUARD_ROLE)} ] && docker rm -f ${GUARD_NAME} >/dev/null 2>&1`,
    `docker run -d --name ${GUARD_NAME} --pull never --restart unless-stopped --network none --label tugra.role=${GUARD_ROLE} --label tugra.takeover=${shq(takeoverId)} \\`,
    `  -v /var/run/docker.sock:/var/run/docker.sock -v ${GUARD_STATE_VOLUME}:/state -e TUGRA_GUARD_B64='${loop}' --entrypoint bash "$IMG" \\`,
    `  -c 'printf %s "$TUGRA_GUARD_B64" | base64 -d > /tmp/guard.sh; exec bash /tmp/guard.sh' >/dev/null 2>&1 || { echo "${M}|failed"; exit 0; }`,
    "sleep 1",
    `if [ "$(docker inspect -f '{{.State.Running}}' ${GUARD_NAME} 2>/dev/null)" = true ]; then echo "${M}|on"; else echo "${M}|failed"; fi`,
    "",
  ].join("\n");
}

/** Take the guard away (before Coolify's containers are started again on a give-back). Only a container with the guard's label is removed. Prints `TUGRA_IP_GUARD|off`. */
export function buildGuardRemoveScript(): string {
  const M = GUARD_MARK.guard;
  return [
    "set -u",
    `role=$(docker inspect -f '{{index .Config.Labels "tugra.role"}}' ${GUARD_NAME} 2>/dev/null) || { echo "${M}|off"; exit 0; }`,
    `[ "$role" = ${shq(GUARD_ROLE)} ] || { echo "${M}|foreign"; exit 0; }`,
    `if docker rm -f ${GUARD_NAME} >/dev/null 2>&1; then echo "${M}|off"; else echo "${M}|failed"; fi`,
    "",
  ].join("\n");
}

/** Read-only: does the guard run, and which containers it stopped for this takeover (`TUGRA_IP_GHIT|<when>|<name>`, newest 50). */
export function buildGuardReadScript(takeoverId: string): string {
  if (!TAKEOVER_ID_RE.test(takeoverId)) throw new Error("inplace: invalid takeover id");
  const M = GUARD_MARK;
  return [
    "set -u",
    `st=$(docker inspect -f '{{.State.Running}}' ${GUARD_NAME} 2>/dev/null) || st=absent`,
    `echo "${M.guard}|$st"`,
    `[ "$st" = true ] && docker exec ${GUARD_NAME} sh -c 'tail -n 50 /state/hits-${takeoverId} 2>/dev/null' | while IFS='|' read -r at name; do printf '${M.hit}|%s|%s\\n' "$at" "$name"; done`,
    "exit 0",
    "",
  ].join("\n");
}

export type GuardInstall = "on" | "failed" | "noimage";
export function parseGuardInstall(out: string): GuardInstall | null {
  const v = out.split(/\r?\n/).find((l) => l.startsWith(`${GUARD_MARK.guard}|`))?.split("|")[1];
  return v === "on" || v === "failed" || v === "noimage" ? v : null;
}
export function parseGuardRemove(out: string): "off" | "failed" | "foreign" | null {
  const v = out.split(/\r?\n/).find((l) => l.startsWith(`${GUARD_MARK.guard}|`))?.split("|")[1];
  return v === "off" || v === "failed" || v === "foreign" ? v : null;
}
export function parseGuardRead(out: string): { running: boolean | null; hits: Array<{ at: string; name: string }> } | null {
  if (cut(out)) return null;
  const lines = out.split(/\r?\n/);
  const st = lines.find((l) => l.startsWith(`${GUARD_MARK.guard}|`))?.split("|")[1];
  if (st === undefined) return null;
  const hits: Array<{ at: string; name: string }> = [];
  for (const l of lines) {
    const f = l.split("|");
    if (f[0] === GUARD_MARK.hit && f.length === 3 && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(f[1]) && NAME_RE.test(f[2])) hits.push({ at: f[1], name: f[2] });
  }
  return { running: st === "true" ? true : st === "false" || st === "absent" ? false : null, hits };
}

// ───────────────────────────── the pins ─────────────────────────────

/** The pin container of one Coolify volume (a hash keeps it a valid, short name for any volume name). */
export const pinName = (volume: string): string => `tugra-pin-${createHash("sha256").update(volume).digest("hex").slice(0, 20)}`;

/**
 * Keep each Coolify volume in use for as long as Tugra runs on an alias of it: a created, never started container of the agent's own image
 * (never pulled, no network) that mounts the volume BY NAME, read-only. Idempotent: a pin that is there is left as it is. Prints
 * `TUGRA_IP_PIN|<volume>|ok|absent|failed` (`absent`: the volume is not there, so there is nothing to keep).
 */
export function buildPinScript(volumes: readonly string[]): string {
  for (const v of volumes) if (!VOL_RE.test(v)) throw new Error("inplace: invalid volume name");
  const M = GUARD_MARK.pin;
  return [
    "set -u",
    'IMG="${TUGRA_AGENT_IMAGE:-}"',
    "pin() {",
    `  docker volume inspect "$1" >/dev/null 2>&1 || { printf '${M}|%s|absent\\n' "$1"; return; }`,
    `  have=$(docker inspect -f '{{index .Config.Labels "tugra.pin.volume"}}' "$2" 2>/dev/null) && [ "$have" = "$1" ] && { printf '${M}|%s|ok\\n' "$1"; return; }`,
    `  [ -n "$IMG" ] || { printf '${M}|%s|failed\\n' "$1"; return; }`,
    `  if docker create --name "$2" --pull never --network none --restart no --label tugra.role=${PIN_ROLE} --label "tugra.pin.volume=$1" -v "$1:/pinned:ro" --entrypoint true "$IMG" >/dev/null 2>&1; then printf '${M}|%s|ok\\n' "$1"; else printf '${M}|%s|failed\\n' "$1"; fi`,
    "}",
    ...volumes.map((v) => `pin ${shq(v)} ${shq(pinName(v))}`),
    "",
  ].join("\n");
}

/** Read-only: is each volume pinned? Prints `TUGRA_IP_PIN|<volume>|ok|missing|absent`. */
export function buildPinCheckScript(volumes: readonly string[]): string {
  for (const v of volumes) if (!VOL_RE.test(v)) throw new Error("inplace: invalid volume name");
  const M = GUARD_MARK.pin;
  return [
    "set -u",
    "check() {",
    `  docker volume inspect "$1" >/dev/null 2>&1 || { printf '${M}|%s|absent\\n' "$1"; return; }`,
    `  have=$(docker inspect -f '{{index .Config.Labels "tugra.pin.volume"}}|{{range .Mounts}}{{with index . "Name"}}{{.}}{{end}},{{end}}' "$2" 2>/dev/null) || { printf '${M}|%s|missing\\n' "$1"; return; }`,
    `  case "$have" in "$1|"*"$1,"*) printf '${M}|%s|ok\\n' "$1" ;; *) printf '${M}|%s|missing\\n' "$1" ;; esac`,
    "}",
    ...volumes.map((v) => `check ${shq(v)} ${shq(pinName(v))}`),
    "",
  ].join("\n");
}

/** Take the pins away (the give-back: Coolify's own containers use the volumes again). Only a container with the pin label for that volume is removed. */
export function buildUnpinScript(volumes: readonly string[]): string {
  for (const v of volumes) if (!VOL_RE.test(v)) throw new Error("inplace: invalid volume name");
  const M = GUARD_MARK.pin;
  return [
    "set -u",
    "unpin() {",
    `  have=$(docker inspect -f '{{index .Config.Labels "tugra.role"}}|{{index .Config.Labels "tugra.pin.volume"}}' "$2" 2>/dev/null) || { printf '${M}|%s|ok\\n' "$1"; return; }`,
    `  [ "$have" = "${PIN_ROLE}|$1" ] || { printf '${M}|%s|failed\\n' "$1"; return; }`,
    `  if docker rm "$2" >/dev/null 2>&1; then printf '${M}|%s|ok\\n' "$1"; else printf '${M}|%s|failed\\n' "$1"; fi`,
    "}",
    ...volumes.map((v) => `unpin ${shq(v)} ${shq(pinName(v))}`),
    "",
  ].join("\n");
}

export type PinOutcome = "ok" | "absent" | "failed" | "missing";
export function parsePins(out: string, volumes: readonly string[]): Map<string, PinOutcome> | null {
  if (cut(out)) return null;
  const want = new Set(volumes);
  const res = new Map<string, PinOutcome>();
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] === GUARD_MARK.pin && f.length === 3 && want.has(f[1]) && ["ok", "absent", "failed", "missing"].includes(f[2])) res.set(f[1], f[2] as PinOutcome);
  }
  return res.size === want.size ? res : null;
}

// ───────────────────────────── the image pins ─────────────────────────────

/** The pin container of one local image, by its id (several items that run the same image share it). */
export const imagePinName = (imageId: string): string => `tugra-pin-img-${createHash("sha256").update(imageId).digest("hex").slice(0, 20)}`;

function imageIds(ids: readonly string[]): void {
  for (const i of ids) if (!IMAGE_ID_RE.test(i)) throw new Error("inplace: invalid image id");
}

/**
 * Keep the exact image an item runs on the box (a registry may no longer serve it, and Coolify's Docker cleanup or `docker image prune -a`
 * removes every image no container uses): a created, never started container OF THAT IMAGE (by id, never pulled, no network). Idempotent: a pin
 * that is there is left as it is. Prints `TUGRA_IP_IPIN|<image id>|ok|absent|failed` (`absent`: the image is not on the box, nothing to keep).
 */
export function buildImagePinScript(ids: readonly string[]): string {
  imageIds(ids);
  const M = GUARD_MARK.imagePin;
  return [
    "set -u",
    "pin() {",
    `  docker image inspect "$1" >/dev/null 2>&1 || { printf '${M}|%s|absent\\n' "$1"; return; }`,
    `  have=$(docker inspect -f '{{index .Config.Labels "tugra.pin.image"}}' "$2" 2>/dev/null) && [ "$have" = "$1" ] && { printf '${M}|%s|ok\\n' "$1"; return; }`,
    `  if docker create --name "$2" --pull never --network none --restart no --label tugra.role=${IMAGE_PIN_ROLE} --label "tugra.pin.image=$1" --entrypoint true "$1" >/dev/null 2>&1; then printf '${M}|%s|ok\\n' "$1"; else printf '${M}|%s|failed\\n' "$1"; fi`,
    "}",
    ...ids.map((i) => `pin ${shq(i)} ${shq(imagePinName(i))}`),
    "",
  ].join("\n");
}

/** Read-only: is each image pinned (the pin container exists, carries the label and runs that image)? Prints `TUGRA_IP_IPIN|<image id>|ok|missing|absent`. */
export function buildImagePinCheckScript(ids: readonly string[]): string {
  imageIds(ids);
  const M = GUARD_MARK.imagePin;
  return [
    "set -u",
    "check() {",
    `  docker image inspect "$1" >/dev/null 2>&1 || { printf '${M}|%s|absent\\n' "$1"; return; }`,
    `  have=$(docker inspect -f '{{index .Config.Labels "tugra.pin.image"}}|{{.Image}}' "$2" 2>/dev/null) || { printf '${M}|%s|missing\\n' "$1"; return; }`,
    `  if [ "$have" = "$1|$1" ]; then printf '${M}|%s|ok\\n' "$1"; else printf '${M}|%s|missing\\n' "$1"; fi`,
    "}",
    ...ids.map((i) => `check ${shq(i)} ${shq(imagePinName(i))}`),
    "",
  ].join("\n");
}

/** Take the image pins away (the give-back). Only a container with the image-pin role and label for that image is removed. */
export function buildImageUnpinScript(ids: readonly string[]): string {
  imageIds(ids);
  const M = GUARD_MARK.imagePin;
  return [
    "set -u",
    "unpin() {",
    `  have=$(docker inspect -f '{{index .Config.Labels "tugra.role"}}|{{index .Config.Labels "tugra.pin.image"}}' "$2" 2>/dev/null) || { printf '${M}|%s|ok\\n' "$1"; return; }`,
    `  [ "$have" = "${IMAGE_PIN_ROLE}|$1" ] || { printf '${M}|%s|failed\\n' "$1"; return; }`,
    `  if docker rm "$2" >/dev/null 2>&1; then printf '${M}|%s|ok\\n' "$1"; else printf '${M}|%s|failed\\n' "$1"; fi`,
    "}",
    ...ids.map((i) => `unpin ${shq(i)} ${shq(imagePinName(i))}`),
    "",
  ].join("\n");
}

export function parseImagePins(out: string, ids: readonly string[]): Map<string, PinOutcome> | null {
  if (cut(out)) return null;
  const want = new Set(ids);
  const res = new Map<string, PinOutcome>();
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] === GUARD_MARK.imagePin && f.length === 3 && want.has(f[1]) && ["ok", "absent", "failed", "missing"].includes(f[2])) res.set(f[1], f[2] as PinOutcome);
  }
  return res.size === want.size ? res : null;
}

// ───────────────────────────── the local tags ─────────────────────────────

export interface LocalTag {
  /** The image id (`sha256:<64 hex>`) the tag names. */
  id: string;
  /** The Tugra-owned tag (`localhost/tugra-exact/<kind>-<record id>:<12 hex>`). */
  tag: string;
}
export type LocalTagOutcome = "ok" | "absent" | "failed" | "foreign";

function localTags(tags: readonly LocalTag[]): void {
  for (const t of tags) if (!IMAGE_ID_RE.test(t.id) || !LOCAL_EXACT_RE.test(t.tag) || !t.id.startsWith(`sha256:${t.tag.slice(-12)}`)) throw new Error("inplace: invalid local tag");
}

/**
 * Give an image that exists only on this box a Tugra-owned name: `docker tag <id> <tag>`, never a pull. The exact image Coolify's container runs may
 * have no registry ref that still names it (its tag moved on, it has no digest), so the Tugra record is written with this tag. Idempotent: a tag
 * that already names that image is left as it is; one that names ANOTHER image is never moved (`foreign`). Prints
 * `TUGRA_IP_LTAG|<tag>|ok|absent|failed|foreign` (`absent`: the image is not on the box).
 */
export function buildLocalTagScript(tags: readonly LocalTag[]): string {
  localTags(tags);
  const M = GUARD_MARK.localTag;
  return [
    "set -u",
    "mk() {",
    `  docker image inspect "$1" >/dev/null 2>&1 || { printf '${M}|%s|absent\\n' "$2"; return; }`,
    '  cur=$(docker image inspect -f \'{{.Id}}\' "$2" 2>/dev/null) || cur=""',
    `  if [ -n "$cur" ]; then if [ "$cur" = "$1" ]; then printf '${M}|%s|ok\\n' "$2"; else printf '${M}|%s|foreign\\n' "$2"; fi; return; fi`,
    `  if docker tag "$1" "$2" >/dev/null 2>&1 && [ "$(docker image inspect -f '{{.Id}}' "$2" 2>/dev/null)" = "$1" ]; then printf '${M}|%s|ok\\n' "$2"; else printf '${M}|%s|failed\\n' "$2"; fi`,
    "}",
    ...tags.map((t) => `mk ${shq(t.id)} ${shq(t.tag)}`),
    "",
  ].join("\n");
}

/** Read-only: does each tag name its image? Prints `TUGRA_IP_LTAG|<tag>|ok|absent|failed` (`failed` = the tag is gone or names another image). */
export function buildLocalTagCheckScript(tags: readonly LocalTag[]): string {
  localTags(tags);
  const M = GUARD_MARK.localTag;
  return [
    "set -u",
    "chk() {",
    `  docker image inspect "$1" >/dev/null 2>&1 || { printf '${M}|%s|absent\\n' "$2"; return; }`,
    `  if [ "$(docker image inspect -f '{{.Id}}' "$2" 2>/dev/null)" = "$1" ]; then printf '${M}|%s|ok\\n' "$2"; else printf '${M}|%s|failed\\n' "$2"; fi`,
    "}",
    ...tags.map((t) => `chk ${shq(t.id)} ${shq(t.tag)}`),
    "",
  ].join("\n");
}

/**
 * Take the local tags away (the give-back). Only the NAME goes, never an image another container runs, and never forced: a tag that names ANOTHER
 * image is not ours and is left (reported `ok`: nothing of ours remains). `docker rmi <name>` only drops a name when the image keeps another name or
 * no container uses it; when Coolify's own container runs the image under no other name docker refuses (`failed`): the name then stays, recorded,
 * harmless (the image keeps running and keeps its pin), and a later give-back or cleanup takes it when docker allows.
 */
export function buildLocalUntagScript(tags: readonly LocalTag[]): string {
  localTags(tags);
  const M = GUARD_MARK.localTag;
  return [
    "set -u",
    "rm1() {",
    '  cur=$(docker image inspect -f \'{{.Id}}\' "$2" 2>/dev/null) || { printf \'' + M + '|%s|ok\\n\' "$2"; return; }',
    `  [ "$cur" = "$1" ] || { printf '${M}|%s|ok\\n' "$2"; return; }`,
    '  docker rmi "$2" >/dev/null 2>&1 || true',
    `  if docker image inspect "$2" >/dev/null 2>&1; then printf '${M}|%s|failed\\n' "$2"; else printf '${M}|%s|ok\\n' "$2"; fi`,
    "}",
    ...tags.map((t) => `rm1 ${shq(t.id)} ${shq(t.tag)}`),
    "",
  ].join("\n");
}

export function parseLocalTags(out: string, tags: readonly LocalTag[]): Map<string, LocalTagOutcome> | null {
  if (cut(out)) return null;
  const want = new Set(tags.map((t) => t.tag));
  const res = new Map<string, LocalTagOutcome>();
  for (const l of out.split(/\r?\n/)) {
    const f = l.split("|");
    if (f[0] === GUARD_MARK.localTag && f.length === 3 && want.has(f[1]) && ["ok", "absent", "failed", "foreign"].includes(f[2])) res.set(f[1], f[2] as LocalTagOutcome);
  }
  return res.size === want.size ? res : null;
}

/**
 * Every Coolify volume some local bind volume on the box is an alias of (its device is the volume's directory): what must stay pinned for as
 * long as the alias exists. Used by the cleanup, which removes Coolify's containers: a pin is what then keeps the volume counted as used.
 */
export function aliasedVolumes(census: BoxCensus): string[] {
  const byDir = new Map<string, string>();
  for (const v of census.volumes.values()) if (v.mountpoint) byDir.set(v.mountpoint, v.name);
  const out = new Set<string>();
  for (const v of census.volumes.values()) {
    if (!v.device) continue;
    const src = byDir.get(v.device);
    if (src && src !== v.name && !src.startsWith("tugra")) out.add(src);
  }
  return [...out].sort();
}

// ───────────────────────────── background work (names only) ─────────────────────────────

/**
 * Environment key NAMES that say an app does work on its own besides answering requests (a queue consumer, a scheduler, a mailer, a message
 * bus): such an app is never started next to Coolify's copy, it would do that work twice. Judged on names only; a value is never looked at.
 */
const BACKGROUND_KEY_RE = /(^|_)(QUEUE|QUEUES|WORKER|WORKERS|CRON|CRONJOB|SCHEDULE|SCHEDULER|HORIZON|SIDEKIQ|CELERY|BULL|BULLMQ|BEE|AGENDA|JOBS?|RABBITMQ|AMQP|KAFKA|NATS|SQS|MAIL|MAILER|SMTP|SENDGRID|MAILGUN|POSTMARK|RESEND|SES|TWILIO|SMS|PUSH|FCM|APNS|WEBHOOKS?|TELEGRAM|DISCORD|SLACK)(_|$)/;
export const hasBackgroundSignal = (keys: readonly string[]): boolean => keys.some((k) => BACKGROUND_KEY_RE.test(k.toUpperCase()));
