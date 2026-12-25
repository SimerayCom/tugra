/**
 * Read-only "fit" probes for the move preflight: what the app move's own probe (app-move-scripts.ts) does not read. Plain functions of
 * their inputs (golden-string tested, no I/O, no DI). Everything a user typed (an image ref, a branch, a container name) is validated
 * BEFORE it is interpolated and shell-quoted on top, so nothing hostile reaches a shell unquoted. Only the markers documented per builder
 * are parsed; a missing, duplicated or malformed marker makes the parse fail (the caller fails closed: a probe that could not be read is a
 * blocker, never "assume OK").
 *
 * Two scripts, both read-only (no mkdir outside a throwaway temp dir, no pull, nothing started):
 *   - {@link buildFitProbeScript}: one per host. The Docker engine version and architecture, the tools the move scripts use, the image the app
 *     RUNS (id, size, architecture), named images, whether a registry still serves an image, and whether the host can reach the hub and a
 *     registry (a stateless firewall that drops the return traffic of an outbound connection shows up as curl's "timed out", exit 28).
 *   - {@link buildGitCheckScript}: on the host that would BUILD the app: is the branch still on the remote, does the stored access still work
 *     and does the commit the app runs still exist.
 */
import { SSH_DIR, gitSshCommand, isSshGitUrl } from "../deploy/deploy-script";
import { gitAskpass, gitAuthUrl, parseHttpsGitUrl } from "../deploy/git-url";
import { BACKUP_HELPER_IMAGE } from "../volume-backups/volume-backup-script";
import { shq } from "./app-move-scripts";

const TOOL_RE = /^[a-z][a-z0-9._-]{0,31}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** A docker image reference we are willing to hand to a shell: no spaces, quotes, `$` or backticks. */
export const FIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}(:[0-9]{1,5})?$/;
const SHA_RE = /^[0-9a-fA-F]{7,64}$/;

export interface FitProbeInput {
  /** Tools to look for with `command -v` (read from the agent's own PATH, where the move scripts run). */
  tools: string[];
  /** Name of the app's container: asked which image it RUNS. Omit for a host check only. */
  runningContainer?: string;
  /** Local images to describe (`docker image inspect`): id, size, architecture, or ABSENT. */
  imageRefs?: string[];
  /** Registry images to test with `docker manifest inspect` (target side). A ref the host already holds is reported LOCAL. */
  registryRefs?: string[];
  /** Fetch `<hub origin>/health` with the agent's own origin (target side): proves the hub is reachable AND answers come back. */
  hub?: boolean;
  /** Hosts whose registry endpoint (`https://<host>/v2/`) must answer (target side). */
  netHosts?: string[];
}

/**
 * Is this a name git accepts for a branch (`git check-ref-format refs/heads/<name>`)? Its rules, not a character list: `_release`, `release/2.x`
 * and `feature/#12` are valid; a leading `-`, `..`, `@{`, a trailing `.lock` or `/`, control characters and the characters git reserves are not.
 * (Shell quoting and `--` stay in the script either way.)
 */
export function isValidGitBranch(name: unknown): name is string {
  if (typeof name !== "string" || name.length < 1 || name.length > 255) return false;
  if (name.startsWith("-") || name === "@" || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(name) || name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  return name.split("/").every((c) => !c.startsWith(".") && !c.endsWith(".lock"));
}

/** A repository address the build clones: https, ssh:// or a `user@host:path` / `git@[v6]:path` form, never an option or another transport. */
export function isCloneableGitUrl(url: unknown): url is string {
  if (typeof url !== "string" || url.length < 1 || url.length > 2048 || /[\u0000-\u0020\u007f'"`\\]/.test(url)) return false;
  return /^(https:\/\/|ssh:\/\/|git@)/i.test(url) || isSshGitUrl(url);
}

function assertAll<T>(list: readonly T[] | undefined, re: RegExp, what: string, max: number): string[] {
  const out = [...new Set((list ?? []) as readonly string[])];
  if (out.length > max) throw new Error(`too many ${what}`);
  for (const v of out) if (typeof v !== "string" || !re.test(v)) throw new Error(`invalid ${what}: ${JSON.stringify(v)}`);
  return out;
}

/**
 * Markers (one per line, `TUGRA_FIT_END` always last):
 *   TUGRA_FIT_DOCKER <engine version|->
 *   TUGRA_FIT_ARCH <amd64|arm64|raw|->           the Docker daemon's architecture
 *   TUGRA_FIT_TOOL <name> <0|1>
 *   TUGRA_FIT_RUNNING NONE | - | <sha256:id> <size bytes|-> <arch|->     (only when `runningContainer` was given)
 *   TUGRA_FIT_IMG <ref> ABSENT | <sha256:id> <size bytes|-> <arch|->
 *   TUGRA_FIT_REG <ref> LOCAL|OK|PLATFORM_UNKNOWN|AUTH|GONE|NOARCH|UNKNOWN
 *   TUGRA_FIT_NET <hub|host> <http code> <curl exit>
 */
export function buildFitProbeScript(input: FitProbeInput): string {
  const tools = assertAll(input.tools, TOOL_RE, "tool name", 40);
  if (input.runningContainer !== undefined && !NAME_RE.test(input.runningContainer)) throw new Error("invalid container name");
  const running = input.runningContainer ?? null;
  const images = assertAll(input.imageRefs, FIT_REF_RE, "image ref", 24);
  const regs = assertAll(input.registryRefs, FIT_REF_RE, "image ref", 24);
  const hosts = assertAll(input.netHosts, HOST_RE, "host", 12);
  const L: string[] = [
    "set +e",
    "export LC_ALL=C",
    `DV=$(docker version --format '{{.Server.Version}}' 2>/dev/null | head -n 1); [ -n "$DV" ] || DV=$(docker info --format '{{.ServerVersion}}' 2>/dev/null | head -n 1)`,
    'echo "TUGRA_FIT_DOCKER ${DV:--}"',
    `AR=$(docker info --format '{{.Architecture}}' 2>/dev/null | head -n 1); [ -n "$AR" ] || AR=$(uname -m 2>/dev/null)`,
    'case "$AR" in x86_64|amd64) AR=amd64;; aarch64|arm64) AR=arm64;; esac',
    'echo "TUGRA_FIT_ARCH ${AR:--}"',
    "T=; command -v timeout >/dev/null 2>&1 && T=timeout",
  ];
  for (const t of tools) L.push(`if command -v ${shq(t)} >/dev/null 2>&1; then echo "TUGRA_FIT_TOOL ${t} 1"; else echo "TUGRA_FIT_TOOL ${t} 0"; fi`);
  const describe = "docker image inspect -f '{{.Id}} {{.Size}} {{.Architecture}}'";
  if (running) {
    L.push(
      `c=$(docker ps --filter ${shq(`name=^/${running}$`)} -q 2>/dev/null | head -n 1)`,
      'if [ -z "$c" ]; then docker info >/dev/null 2>&1 && echo "TUGRA_FIT_RUNNING NONE" || echo "TUGRA_FIT_RUNNING -"',
      `else id=$(docker inspect -f '{{.Image}}' "$c" 2>/dev/null); o=$(${describe} "$id" 2>/dev/null) && echo "TUGRA_FIT_RUNNING $o" || echo "TUGRA_FIT_RUNNING -"; fi`,
    );
  }
  for (const ref of images) L.push(`o=$(${describe} ${shq(ref)} 2>/dev/null) && echo "TUGRA_FIT_IMG ${ref} $o" || echo "TUGRA_FIT_IMG ${ref} ABSENT"`);
  if (regs.length) {
    // `docker manifest inspect` only talks to the registry (nothing is downloaded). A manifest LIST names its platforms: one that does not
    // include this host's architecture can never run here (NOARCH); a single manifest says nothing about its platform (PLATFORM_UNKNOWN, reported apart from a confirmed OK).
    L.push(
      "reg_check() {",
      '  if docker image inspect "$1" >/dev/null 2>&1; then echo LOCAL; return; fi',
      '  o=$($T ${T:+25} docker manifest inspect "$1" 2>&1); rc=$?',
      '  if [ $rc -eq 0 ]; then',
      '    if printf %s "$o" | grep -q \'"architecture"\'; then',
      '      if printf %s "$o" | grep -Eq "\\"architecture\\": *\\"$AR\\""; then echo OK; else echo NOARCH; fi',
      "    else echo PLATFORM_UNKNOWN; fi",
      "  elif printf %s \"$o\" | grep -Eqi 'unauthorized|denied|authentication required|requires authentication|status: 40[13]'; then echo AUTH",
      "  elif printf %s \"$o\" | grep -Eqi 'no such manifest|manifest unknown|not found|status: 404'; then echo GONE",
      "  else echo UNKNOWN; fi",
      "}",
    );
    for (const ref of regs) L.push(`echo "TUGRA_FIT_REG ${ref} $(reg_check ${shq(ref)})"`);
  }
  if (input.hub || hosts.length) {
    L.push(
      "net_check() {",
      '  c=$(curl -sS -o /dev/null --max-time 10 -w \'%{http_code}\' $3 "$2" 2>/dev/null); rc=$?',
      '  echo "TUGRA_FIT_NET $1 ${c:-000} $rc"',
      "}",
    );
    if (input.hub) {
      L.push(
        'if [ -n "$TUGRA_HUB_ORIGIN" ]; then',
        '  CA=; [ -z "${TUGRA_HUB_CACERT:-}" ] || CA="--cacert $TUGRA_HUB_CACERT"',
        '  net_check hub "$TUGRA_HUB_ORIGIN/health" "$CA"',
        'else echo "TUGRA_FIT_NET hub 000 64"; fi',
      );
    }
    for (const h of hosts) L.push(`net_check ${h} ${shq(`https://${h}/v2/`)} ""`);
  }
  L.push("echo TUGRA_FIT_END");
  return L.join("\n");
}

export interface FitImage {
  id: string;
  sizeBytes: number | null;
  arch: string | null;
}
/** `ok`: a manifest list that names the host's platform; `platform_unknown`: a single manifest, which says nothing about its platform. */
export type FitRegistryState = "local" | "ok" | "platform_unknown" | "auth" | "gone" | "noarch" | "unknown";

export interface FitProbe {
  /** The Docker engine's version string, or null when it could not be read. */
  docker: string | null;
  /** The daemon's architecture: `amd64`, `arm64` or the raw name; null when it could not be read. */
  arch: string | null;
  tools: Record<string, boolean>;
  /** Only when `runningContainer` was asked: `none` = no running container, `unknown` = docker did not answer. */
  running: { state: "none" } | { state: "unknown" } | ({ state: "present" } & FitImage) | null;
  images: Record<string, FitImage | null>;
  registry: Record<string, FitRegistryState>;
  net: Record<string, { http: number; curlExit: number }>;
}

const VERSION_RE = /^[0-9A-Za-z.+~_-]{1,40}$/;
const ARCH_RE = /^[A-Za-z0-9_-]{1,24}$/;
const IMG_FIELDS = "(sha256:[0-9a-f]{64}) (\\d{1,15}|-) ([A-Za-z0-9_-]{1,24}|-)";
const DOCKER_RE = /^TUGRA_FIT_DOCKER (\S+)$/;
const ARCH_LINE_RE = /^TUGRA_FIT_ARCH (\S+)$/;
const TOOL_LINE_RE = /^TUGRA_FIT_TOOL (\S+) ([01])$/;
const RUNNING_RE = new RegExp(`^TUGRA_FIT_RUNNING (NONE|-|${IMG_FIELDS})$`);
const IMG_RE = new RegExp(`^TUGRA_FIT_IMG (\\S+) (ABSENT|${IMG_FIELDS})$`);
const REG_RE = /^TUGRA_FIT_REG (\S+) (LOCAL|OK|PLATFORM_UNKNOWN|AUTH|GONE|NOARCH|UNKNOWN)$/;
const NET_RE = /^TUGRA_FIT_NET (\S+) (\d{3}) (\d{1,3})$/;

function img(id: string, size: string, arch: string): FitImage {
  return { id, sizeBytes: size === "-" ? null : Number(size), arch: arch === "-" ? null : arch };
}

/** Strictly parse a fit probe's output; null (the caller reports the probe as failed) on anything missing, duplicated or malformed. */
export function parseFitProbe(output: string, expected: FitProbeInput): FitProbe | null {
  const out: FitProbe = { docker: null, arch: null, tools: {}, running: null, images: {}, registry: {}, net: {} };
  const wantTools = new Set(expected.tools);
  const wantImgs = new Set(expected.imageRefs ?? []);
  const wantRegs = new Set(expected.registryRefs ?? []);
  const wantNet = new Set([...(expected.hub ? ["hub"] : []), ...(expected.netHosts ?? [])]);
  let ended = false;
  let sawDocker = false;
  let sawArch = false;
  for (const raw of (output ?? "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("TUGRA_FIT_")) continue;
    if (ended) return null;
    if (line === "TUGRA_FIT_END") {
      ended = true;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = DOCKER_RE.exec(line))) {
      if (sawDocker) return null;
      sawDocker = true;
      if (m[1] !== "-" && !VERSION_RE.test(m[1])) return null;
      out.docker = m[1] === "-" ? null : m[1];
    } else if ((m = ARCH_LINE_RE.exec(line))) {
      if (sawArch) return null;
      sawArch = true;
      if (m[1] !== "-" && !ARCH_RE.test(m[1])) return null;
      out.arch = m[1] === "-" ? null : m[1];
    } else if ((m = TOOL_LINE_RE.exec(line))) {
      if (!wantTools.has(m[1]) || m[1] in out.tools) return null;
      out.tools[m[1]] = m[2] === "1";
    } else if ((m = RUNNING_RE.exec(line))) {
      if (out.running || expected.runningContainer === undefined) return null;
      out.running = m[1] === "NONE" ? { state: "none" } : m[1] === "-" ? { state: "unknown" } : { state: "present", ...img(m[2], m[3], m[4]) };
    } else if ((m = IMG_RE.exec(line))) {
      if (!wantImgs.has(m[1]) || m[1] in out.images) return null;
      out.images[m[1]] = m[2] === "ABSENT" ? null : img(m[3], m[4], m[5]);
    } else if ((m = REG_RE.exec(line))) {
      if (!wantRegs.has(m[1]) || m[1] in out.registry) return null;
      out.registry[m[1]] = m[2].toLowerCase() as FitRegistryState;
    } else if ((m = NET_RE.exec(line))) {
      if (!wantNet.has(m[1]) || m[1] in out.net) return null;
      out.net[m[1]] = { http: Number(m[2]), curlExit: Number(m[3]) };
    } else {
      return null;
    }
  }
  if (!ended || !sawDocker || !sawArch) return null;
  for (const t of wantTools) if (!(t in out.tools)) return null;
  if (expected.runningContainer !== undefined && !out.running) return null;
  for (const r of wantImgs) if (!(r in out.images)) return null;
  for (const r of wantRegs) if (!(r in out.registry)) return null;
  for (const n of wantNet) if (!(n in out.net)) return null;
  return out;
}

// ───────────────────────────── git source check ─────────────────────────────

export interface GitCheckInput {
  url: string;
  branch: string;
  /** The commit the app runs now (hex), or null when none is pinned: then only the branch is checked. */
  sha: string | null;
  /** The https token the build would use (a git source's, or the app's own), or null for a public repo. */
  token: string | null;
  /** The SSH deploy key (private key text) the build would use, or null. */
  sshKey: string | null;
}

export type GitBranchState = "ok" | "gone" | "auth" | "norepo" | "unknown";
export type GitCommitState = "ok" | "gone" | "unknown" | "na";
export interface GitCheck {
  branch: GitBranchState;
  commit: GitCommitState;
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

/**
 * (build host, read-only) The build's own view of the repository, without building: `git ls-remote` for the branch (the stored access is
 * exercised by it), and, when a commit is pinned, a blobless clone (history only, no file contents) to see whether that commit is still in
 * it. The token / key goes through a 0700 temp dir (askpass / identity file), never argv or the URL; the dir is removed on exit.
 *   TUGRA_GIT_BRANCH OK|GONE|AUTH|NOREPO|UNKNOWN     TUGRA_GIT_COMMIT OK|GONE|UNKNOWN|NA     TUGRA_GIT_END
 */
export function buildGitCheckScript(i: GitCheckInput): string {
  if (!isValidGitBranch(i.branch)) throw new Error("invalid branch name");
  if (i.sha !== null && !SHA_RE.test(i.sha)) throw new Error("invalid commit");
  // the build's own rule (applications/dto.ts): https://, ssh:// or git@host:path; never a leading '-', a local path or another transport
  if (!isCloneableGitUrl(i.url)) throw new Error("invalid repository address");
  const ssh = isSshGitUrl(i.url);
  const useSsh = ssh && !!i.sshKey;
  const useToken = !ssh && !!i.token && /^https:/i.test(i.url);
  const repo = useToken ? parseHttpsGitUrl(i.url) : null;
  if (useToken && !repo) throw new Error("invalid repository address");
  const url = repo ? gitAuthUrl(repo.url) : i.url;
  const L: string[] = [
    "set +e",
    "export LC_ALL=C GIT_TERMINAL_PROMPT=0",
    "mkdir -p /etc/tugra/builds 2>/dev/null",
    // `.sec.*` in /etc/tugra/builds: the very directories the deploy scripts sweep when they are older than any live run, so a probe that was killed
    // (its trap cannot run on SIGKILL) does not leave a token or key behind for long
    "D=$(mktemp -d /etc/tugra/builds/.sec.XXXXXX 2>/dev/null)",
    'if [ -z "$D" ]; then echo "TUGRA_GIT_BRANCH UNKNOWN"; echo "TUGRA_GIT_COMMIT NA"; echo TUGRA_GIT_END; exit 0; fi',
    "trap 'rm -rf \"$D\"' EXIT INT TERM HUP",
    'chmod 700 "$D"',
    "T=; command -v timeout >/dev/null 2>&1 && T=timeout",
  ];
  if (repo) {
    L.push(`printf %s ${shq(b64(i.token!))} | base64 -d > "$D/token"`, 'chmod 600 "$D/token"', `printf %s ${shq(b64(gitAskpass(repo.origin)))} | base64 -d > "$D/askpass"`, 'chmod 700 "$D/askpass"', 'export GIT_ASKPASS="$D/askpass"');
  } else if (useSsh) {
    L.push(
      `printf %s ${shq(b64(i.sshKey!))} | base64 -d > "$D/id"`,
      'chmod 600 "$D/id"',
      `mkdir -p ${SSH_DIR}`,
      `export GIT_SSH_COMMAND="${gitSshCommand("$D/id")}"`,
    );
  } else if (ssh) {
    // An SSH repository with no deploy key cannot be cloned at all: nothing to ask the remote.
    return ["echo TUGRA_GIT_BRANCH AUTH", "echo TUGRA_GIT_COMMIT NA", "echo TUGRA_GIT_END"].join("\n");
  }
  L.push(
    "cls() {",
    "  if grep -Eqi 'authentication failed|could not read (username|password)|invalid username|permission denied|publickey|access denied|error: 40[13]|bad credentials' \"$1\"; then echo AUTH",
    "  elif grep -Eqi 'not found|does not exist|error: 404|no such repository' \"$1\"; then echo NOREPO",
    "  else echo UNKNOWN; fi",
    "}",
    `$T \${T:+60} git ls-remote --exit-code --heads -- ${shq(url)} ${shq(`refs/heads/${i.branch}`)} >"$D/o" 2>"$D/e"; rc=$?`,
    'if [ $rc -eq 0 ]; then B=OK; elif [ $rc -eq 2 ]; then B=GONE; else B=$(cls "$D/e"); fi',
    'echo "TUGRA_GIT_BRANCH $B"',
  );
  if (i.sha) {
    L.push(
      'if [ "$B" != OK ]; then echo "TUGRA_GIT_COMMIT NA"; else',
      `  $T \${T:+180} git clone --bare --filter=blob:none -- ${shq(url)} "$D/r" >"$D/o" 2>"$D/e"; rc=$?`,
      '  if [ $rc -ne 0 ]; then echo "TUGRA_GIT_COMMIT UNKNOWN"',
      `  elif git -C "$D/r" cat-file -e ${shq(`${i.sha}^{commit}`)} 2>/dev/null; then echo "TUGRA_GIT_COMMIT OK"`,
      '  else echo "TUGRA_GIT_COMMIT GONE"; fi',
      "fi",
    );
  } else {
    L.push('echo "TUGRA_GIT_COMMIT NA"');
  }
  L.push("echo TUGRA_GIT_END");
  return L.join("\n");
}

const GIT_BRANCH_RE = /^TUGRA_GIT_BRANCH (OK|GONE|AUTH|NOREPO|UNKNOWN)$/;
const GIT_COMMIT_RE = /^TUGRA_GIT_COMMIT (OK|GONE|UNKNOWN|NA)$/;

/** Exactly one branch line, one commit line and the end marker; anything else is null (fail closed). */
export function parseGitCheck(output: string): GitCheck | null {
  let branch: GitBranchState | null = null;
  let commit: GitCommitState | null = null;
  let ended = false;
  for (const raw of (output ?? "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("TUGRA_GIT_")) continue;
    if (ended) return null;
    let m: RegExpExecArray | null;
    if (line === "TUGRA_GIT_END") ended = true;
    else if ((m = GIT_BRANCH_RE.exec(line))) {
      if (branch) return null;
      branch = m[1].toLowerCase() as GitBranchState;
    } else if ((m = GIT_COMMIT_RE.exec(line))) {
      if (commit) return null;
      commit = m[1].toLowerCase() as GitCommitState;
    } else return null;
  }
  return ended && branch && commit ? { branch, commit } : null;
}

// ───────────────────────────── disk probe (a project's totals) ─────────────────────────────

export interface DiskProbeInput {
  /** Docker volumes to size (validated). */
  dockerVolumes: string[];
}

export interface DiskProbe {
  /** Free KB and the device id behind Docker's root and the move staging area; null = could not be read. */
  df: Record<string, { availKb: number | null; dev: string | null }>;
  /** Per volume: absent (no data), or its size in KB (null = could not be measured). */
  vols: Record<string, { exists: boolean; kb: number | null }>;
}

const DISK_INNER_SH = `a=$(df -Pk /x 2>/dev/null | awk 'NR==2{print $4}'); d=$(stat -c %d /x 2>/dev/null); echo "\${a:--} \${d:--}"`;

/**
 * (either host, read-only) ONLY the disk facts a project's totals need: free space and device behind Docker's root and the staging area,
 * and the size of the named volumes. Its own script, so an unrelated reading (the listening ports the app move's probe also needs) can
 * never invalidate a disk measurement that was readable. Markers: `TUGRA_DISK_DF <key> <availKB|-> <dev|->` (keys `/var/lib/docker` and
 * `/etc/tugra/app-moves`), `TUGRA_DISK_VOL <name> ABSENT | EXISTS <kb|->`, then `TUGRA_DISK_END`.
 */
export function buildDiskProbeScript(input: DiskProbeInput): string {
  const vols = assertAll(input.dockerVolumes, NAME_RE, "volume name", 200);
  const L = [
    "set +e",
    "export LC_ALL=C",
    // the image the host-view containers run: the pinned helper when the host has it, else the agent's own; never pulled
    `HI=; if docker image inspect ${BACKUP_HELPER_IMAGE} >/dev/null 2>&1; then HI=${BACKUP_HELPER_IMAGE}; elif [ -n "$TUGRA_AGENT_IMAGE" ] && docker image inspect "$TUGRA_AGENT_IMAGE" >/dev/null 2>&1; then HI="$TUGRA_AGENT_IMAGE"; fi`,
    "host_df() {",
    "  o=",
    `  [ -n "$HI" ] && o=$(docker run --rm --pull=never --mount "type=bind,src=$2,dst=/x,readonly" --entrypoint sh "$HI" -c ${shq(DISK_INNER_SH)} 2>/dev/null)`,
    '  if printf \'%s\\n\' "$o" | grep -Eq \'^[0-9]+ [0-9]+$\'; then echo "TUGRA_DISK_DF $1 $o"; else',
    '    p="$2"; while [ ! -e "$p" ] && [ "$p" != "/" ]; do p=$(dirname "$p"); done',
    `    a=$(df -Pk "$p" 2>/dev/null | awk 'NR==2{print $4}'); echo "TUGRA_DISK_DF $1 \${a:--} -"`,
    "  fi",
    "}",
    `DR=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null); [ -n "$DR" ] || DR=/var/lib/docker`,
    'host_df /var/lib/docker "$DR"',
    "host_df /etc/tugra/app-moves /etc/tugra",
  ];
  for (const v of vols) {
    const q = shq(v);
    L.push(
      `if docker volume inspect ${q} >/dev/null 2>&1; then`,
      `  kb=; [ -n "$HI" ] && kb=$(docker run --rm --pull=never -v ${q}:/d:ro --entrypoint du "$HI" -sk /d 2>/dev/null | awk '{print $1}')`,
      `  [ -n "$kb" ] || kb=$(du -sk "$(docker volume inspect -f '{{.Mountpoint}}' ${q} 2>/dev/null)" 2>/dev/null | awk '{print $1}')`,
      `  echo "TUGRA_DISK_VOL ${v} EXISTS \${kb:--}"`,
      "else",
      `  echo "TUGRA_DISK_VOL ${v} ABSENT"`,
      "fi",
    );
  }
  L.push("echo TUGRA_DISK_END");
  return L.join("\n");
}

const DISK_DF_RE = /^TUGRA_DISK_DF (\/\S+) (\d+|-) (\d+|-)$/;
const DISK_VOL_RE = /^TUGRA_DISK_VOL (\S+) (ABSENT|EXISTS (\d+|-))$/;

/** Strictly parse the disk probe; null (fail closed) on anything missing, duplicated or malformed. */
export function parseDiskProbe(output: string, expected: DiskProbeInput): DiskProbe | null {
  const out: DiskProbe = { df: {}, vols: {} };
  const want = new Set(expected.dockerVolumes);
  let ended = false;
  for (const raw of (output ?? "").split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith("TUGRA_DISK_")) continue;
    if (ended) return null;
    if (line === "TUGRA_DISK_END") {
      ended = true;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = DISK_DF_RE.exec(line))) {
      if (m[1] in out.df) return null;
      out.df[m[1]] = { availKb: m[2] === "-" ? null : Number(m[2]), dev: m[3] === "-" ? null : m[3] };
    } else if ((m = DISK_VOL_RE.exec(line))) {
      if (!want.has(m[1]) || m[1] in out.vols) return null;
      out.vols[m[1]] = m[2] === "ABSENT" ? { exists: false, kb: null } : { exists: true, kb: m[3] === "-" ? null : Number(m[3]) };
    } else return null;
  }
  if (!ended || !("/var/lib/docker" in out.df) || !("/etc/tugra/app-moves" in out.df)) return null;
  for (const v of want) if (!(v in out.vols)) return null;
  return out;
}
