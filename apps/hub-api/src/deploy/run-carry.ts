/**
 * What an in-place takeover recorded from the container the source ran an app in, beyond what Tugra's app record can say: how it runs
 * (`HostConfig`: capabilities, security options, sysctls, devices, ulimits, init, DNS, extra hosts, CPU and memory settings Coolify gives every
 * container, the log driver, tmpfs), the read-only mounts Tugra's record has no counterpart for, and the variables the source's runtime added
 * itself (`COOLIFY_CONTAINER_NAME`, `SOURCE_COMMIT`, `COOLIFY_URL`, ...). Every `docker run` of the app adds these flags, so the move changes nothing the app runs
 * with. The app's own settings always win: a field the record sets (memory, CPUs, shm size, a raw option, a variable) is never overridden.
 *
 * Leaf module. No value here is a secret (no environment value of the app's own is ever recorded), and every value was checked to be a plain
 * word when it was read and is checked again on the way out ({@link validRunCarry}), then single-quoted.
 */
import { validRunSpec, type DbRunHost, type DbRunMount } from "../databases/db-run-spec";

export interface AppRunCarry {
  v: 1;
  /** How the source's container ran beyond its command (never `unsupported`: an app with such a setting is not taken over). */
  host?: Omit<DbRunHost, "unsupported">;
  /** Read-only mounts of the source's container that Tugra's record does not declare (a config file, a CA bundle, another volume read-only). */
  mounts?: Array<DbRunMount & { rw?: never }>;
  /** `KEY=value` the source's runtime added (only {@link CARRY_ENV_NAMES}), applied where the app's own env has no such name. */
  env?: string[];
}

/**
 * The variables the source's runtime sets on its own whose value is not a secret (a container name, a commit, the app's address, branch and
 * uuid). Coolify writes each of them into every container it builds, empty when it has no value (a worker with no domain, an image app with
 * no branch), so an empty value is carried too.
 */
export const CARRY_ENV_NAMES: readonly string[] = ["COOLIFY_CONTAINER_NAME", "SOURCE_COMMIT", "COOLIFY_URL", "COOLIFY_FQDN", "COOLIFY_BRANCH", "COOLIFY_RESOURCE_UUID"];
const ENV_VAL_RE = /^[\x21-\x7e]{0,255}$/;

/** Is this stored value a carry the deploy script can apply (a hand-edited or older row reads as none)? */
export function validRunCarry(v: unknown): v is AppRunCarry {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const c = v as AppRunCarry;
  if (c.v !== 1) return false;
  if (c.env !== undefined && (!Array.isArray(c.env) || c.env.length > CARRY_ENV_NAMES.length || !c.env.every((e) => typeof e === "string" && CARRY_ENV_NAMES.includes(e.slice(0, e.indexOf("="))) && ENV_VAL_RE.test(e.slice(e.indexOf("=") + 1))))) return false;
  if (c.mounts !== undefined && (!Array.isArray(c.mounts) || c.mounts.some((m) => m?.rw !== undefined))) return false;
  if (c.host !== undefined && (typeof c.host !== "object" || "unsupported" in (c.host as object))) return false;
  return validRunSpec({ v: 1, image: "carry", env: [], ...(c.mounts ? { mounts: c.mounts } : {}), ...(c.host ? { host: c.host } : {}) });
}

const shq = (v: string): string => `'${v.replaceAll("'", "'\\''")}'`;

/** What the app's record already sets, so the carry never overrides it. */
export interface CarryTarget {
  env?: Record<string, string> | null;
  dockerOptions?: string | null;
  /** The raw options tokenized (the deploy script's own tokenizer), so `--cap-add NET_ADMIN` set there is not added twice. */
  optionTokens: readonly string[];
  memoryMb?: number | null;
  memorySwapMb?: number | null;
  cpus?: number | string | null;
  cpuShares?: number | null;
  cpusetCpus?: string | null;
  pidsLimit?: number | null;
  shmSizeMb?: number | null;
  allowPrivilegedDockerOptions?: boolean | null;
  volumePaths: readonly string[];
  hostMountPaths: readonly string[];
  /** Tugra adds `SOURCE_COMMIT` itself for this app (its source-commit setting is on). */
  sourceCommitSet: boolean;
}

/** Does the raw option string set this option (any value)? */
const optSet = (tokens: readonly string[], flag: string): boolean => tokens.some((t) => t === flag || t.startsWith(`${flag}=`));
/** Does it set this option to this value (`--cap-add NET_ADMIN` or `--cap-add=NET_ADMIN`)? */
const pairSet = (tokens: readonly string[], flag: string, value: string): boolean => tokens.some((t, i) => (t === flag && tokens[i + 1] === value) || t === `${flag}=${value}`);

/**
 * The `docker run` flags of a recorded carry for this app, each value quoted, and whether the carry brings its own log driver (Tugra's json-file
 * rotation is then left out: its options would be refused by another driver). Empty for no carry.
 */
export function runCarryArgs(carry: unknown, app: CarryTarget): { flags: string; ownLog: boolean } {
  if (!validRunCarry(carry)) return { flags: "", ownLog: false };
  const t = app.optionTokens;
  const f: string[] = [];
  const env = app.env ?? {};
  for (const e of carry.env ?? []) {
    const k = e.slice(0, e.indexOf("="));
    if (Object.prototype.hasOwnProperty.call(env, k)) continue;
    if (k === "SOURCE_COMMIT" && app.sourceCommitSet) continue;
    f.push(`-e ${shq(e)}`);
  }
  for (const m of carry.mounts ?? []) {
    if (app.volumePaths.includes(m.destination) || app.hostMountPaths.includes(m.destination)) continue;
    f.push(`-v ${shq(`${m.source}:${m.destination}:ro`)}`);
  }
  const h = carry.host ?? {};
  const list = (flag: string, values: readonly string[] | undefined): void => {
    for (const v of values ?? []) if (!pairSet(t, flag, v)) f.push(`${flag} ${shq(v)}`);
  };
  // what widens the container's reach into the host (the same gate as the app's raw options): carried only where the owner allows privileged
  // options on the app; otherwise Tugra's container runs without it and the takeover names the difference instead of starting it
  const escalate = app.allowPrivilegedDockerOptions === true;
  if (escalate) list("--cap-add", h.capAdd);
  list("--cap-drop", h.capDrop);
  if (escalate) list("--security-opt", h.securityOpt);
  list("--sysctl", Object.entries(h.sysctls ?? {}).map(([k, v]) => `${k}=${v}`));
  if (escalate) list("--device", h.devices);
  // one value per ulimit name: a raw option that sets the name wins
  for (const u of h.ulimits ?? []) if (!t.some((x, i) => (x === "--ulimit" && (t[i + 1] ?? "").startsWith(`${u.name}=`)) || x.startsWith(`--ulimit=${u.name}=`))) f.push(`--ulimit ${shq(`${u.name}=${u.soft}:${u.hard}`)}`);
  list("--dns", h.dns);
  list("--dns-search", h.dnsSearch);
  list("--dns-option", h.dnsOptions);
  list("--add-host", h.extraHosts);
  for (const [p, opt] of Object.entries(h.tmpfs ?? {})) if (!t.some((x, i) => (x === "--tmpfs" && (t[i + 1] ?? "").split(":")[0] === p) || x.split(":")[0] === `--tmpfs=${p}`)) f.push(`--tmpfs ${shq(opt ? `${p}:${opt}` : p)}`);
  if (h.init && !optSet(t, "--init")) f.push("--init");
  if (h.privileged && escalate && !optSet(t, "--privileged")) f.push("--privileged");
  if (h.readOnly && !optSet(t, "--read-only")) f.push("--read-only");
  if (h.oomKillDisable && !optSet(t, "--oom-kill-disable")) f.push("--oom-kill-disable");
  if (h.hostname && !optSet(t, "--hostname") && !optSet(t, "-h")) f.push(`--hostname ${shq(h.hostname)}`);
  if (h.cpusetMems && !optSet(t, "--cpuset-mems")) f.push(`--cpuset-mems ${shq(h.cpusetMems)}`);
  if (h.cpuQuota && !optSet(t, "--cpu-quota")) f.push(`--cpu-quota ${h.cpuQuota}`);
  if (h.cpuPeriod && !optSet(t, "--cpu-period")) f.push(`--cpu-period ${h.cpuPeriod}`);
  if (h.memoryReservation && !optSet(t, "--memory-reservation")) f.push(`--memory-reservation ${h.memoryReservation}b`);
  if (h.memorySwappiness !== undefined && !optSet(t, "--memory-swappiness")) f.push(`--memory-swappiness ${h.memorySwappiness}`);
  // what the record can say itself: only where it says nothing
  const memoryFromCarry = !!h.memory && app.memoryMb == null && !optSet(t, "--memory") && !optSet(t, "-m");
  if (memoryFromCarry) f.push(`--memory ${h.memory}b`);
  if (h.memorySwap && app.memorySwapMb == null && !optSet(t, "--memory-swap") && (memoryFromCarry || app.memoryMb)) f.push(`--memory-swap ${h.memorySwap === -1 ? "-1" : `${h.memorySwap}b`}`);
  if (h.nanoCpus && (app.cpus == null || app.cpus === "") && !optSet(t, "--cpus")) f.push(`--cpus ${(h.nanoCpus / 1e9).toString()}`);
  if (h.cpuShares && app.cpuShares == null && !optSet(t, "--cpu-shares") && !optSet(t, "-c")) f.push(`--cpu-shares ${h.cpuShares}`);
  if (h.cpusetCpus && !app.cpusetCpus && !optSet(t, "--cpuset-cpus")) f.push(`--cpuset-cpus ${shq(h.cpusetCpus)}`);
  if (h.pidsLimit && app.pidsLimit == null && !optSet(t, "--pids-limit")) f.push(`--pids-limit ${h.pidsLimit}`);
  if (h.shmSize && app.shmSizeMb == null && !optSet(t, "--shm-size")) f.push(`--shm-size ${h.shmSize}b`);
  const rawLog = optSet(t, "--log-driver") || optSet(t, "--log-opt");
  const ownLog = !!h.log && !rawLog;
  if (ownLog && h.log) {
    f.push(`--log-driver ${shq(h.log.type)}`);
    for (const [k, v] of Object.entries(h.log.opts)) f.push(`--log-opt ${shq(`${k}=${v}`)}`);
  }
  return { flags: f.join(" "), ownLog };
}
