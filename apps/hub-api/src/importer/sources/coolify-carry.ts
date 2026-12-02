import type { ForeignApp, ForeignLimits } from "../foreign-fleet";

/**
 * Pure readers of the Coolify settings a move must keep as they are: resource limits, published ports, the health check and the
 * HTTP basic-auth gate. Config only, never a secret. Each reader returns what Tugra can carry and the NAMES of what it cannot, so the
 * plan says so in plain words instead of dropping it.
 */

const UNIT_BYTES: Record<string, number> = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 };

/**
 * Docker memory text (`512m`, `1g`, `1.5GB`, `1048576`) to whole MB, rounded up. `0`, empty and a value that is no memory size give
 * undefined (no limit); `-1` is not a memory size (use {@link coolifySwapMb}). A size below 16 MB is below what Tugra stores.
 */
export function coolifyMemoryMb(v: unknown): number | undefined {
  const raw = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim().toLowerCase() : "";
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/.exec(raw);
  if (!m) return undefined;
  const bytes = parseFloat(m[1]) * UNIT_BYTES[m[2]];
  if (!(bytes > 0)) return undefined;
  const mb = Math.ceil(bytes / 1024 ** 2);
  return mb >= 16 && mb <= 1024 * 1024 ? mb : undefined;
}

/** docker `--memory-swap` text: `-1` is unlimited swap, `0`/empty none, otherwise memory + swap like {@link coolifyMemoryMb}. */
export function coolifySwapMb(v: unknown): number | undefined {
  if (v === -1 || (typeof v === "string" && v.trim() === "-1")) return -1;
  return coolifyMemoryMb(v);
}

/** docker `--cpus` (`1`, `0.5`); `0`/empty none. Tugra stores 0.1 to 64. */
export function coolifyCpus(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim()) ? parseFloat(v.trim()) : NaN;
  return Number.isFinite(n) && n >= 0.1 && n <= 64 ? Math.round(n * 100) / 100 : undefined;
}

const hasValue = (v: unknown): boolean => (typeof v === "number" ? v !== 0 : typeof v === "string" && v.trim() !== "" && v.trim() !== "0");
const CPUSET_RE = /^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/;

export interface CarriedLimits {
  limits?: ForeignLimits;
  /** Field names that are set on the source but have no Tugra target (or an invalid value). Names only. */
  leftover: string[];
}

/** The limits of a Coolify app: memory, CPUs, swap, CPU weight and CPU pinning carry; the soft reservation and swappiness do not. */
export function coolifyAppLimits(app: {
  limits_memory?: unknown;
  limits_cpus?: unknown;
  limits_memory_swap?: unknown;
  limits_memory_reservation?: unknown;
  limits_memory_swappiness?: unknown;
  limits_cpuset?: unknown;
  limits_cpu_shares?: unknown;
  /** Coolify's deploy timeout of the app's server (seconds; set by the agent read from `server_settings.dynamic_timeout`). */
  deploy_timeout?: unknown;
}): CarriedLimits {
  const limits: ForeignLimits = {};
  const leftover: string[] = [];
  const memoryMb = coolifyMemoryMb(app.limits_memory);
  if (memoryMb !== undefined) limits.memoryMb = memoryMb;
  else if (hasValue(app.limits_memory)) leftover.push("memory");
  const cpus = coolifyCpus(app.limits_cpus);
  if (cpus !== undefined) limits.cpus = cpus;
  else if (hasValue(app.limits_cpus)) leftover.push("cpus");
  const swap = coolifySwapMb(app.limits_memory_swap);
  // Docker refuses a swap without a memory limit, and Tugra checks the same: carry the pair or neither.
  if (swap !== undefined && memoryMb !== undefined && (swap === -1 || swap >= memoryMb)) limits.memorySwapMb = swap;
  else if (hasValue(app.limits_memory_swap)) leftover.push("memory swap");
  const set = typeof app.limits_cpuset === "string" ? app.limits_cpuset.trim() : "";
  if (set && CPUSET_RE.test(set)) limits.cpusetCpus = set;
  else if (set) leftover.push("cpu set");
  const shares = typeof app.limits_cpu_shares === "number" ? app.limits_cpu_shares : typeof app.limits_cpu_shares === "string" && /^\d+$/.test(app.limits_cpu_shares.trim()) ? parseInt(app.limits_cpu_shares.trim(), 10) : 0;
  // 1024 is docker's own default: nothing to carry.
  if (shares && shares !== 1024) {
    if (shares >= 2 && shares <= 262144) limits.cpuShares = shares;
    else leftover.push("cpu shares");
  }
  // Coolify gives every build and deploy on a server the same window (3600 s by default); Tugra's own default is shorter, so the app keeps
  // Coolify's (within Tugra's 30..3600 s range) and a build that took 10 minutes there does not time out here.
  const timeout = typeof app.deploy_timeout === "number" ? Math.trunc(app.deploy_timeout) : 0;
  if (timeout > 0) limits.deployTimeoutSec = Math.min(3600, Math.max(30, timeout));
  if (hasValue(app.limits_memory_reservation)) leftover.push("memory reservation");
  // Coolify's own default swappiness is 60.
  if (hasValue(app.limits_memory_swappiness) && String(app.limits_memory_swappiness).trim() !== "60") leftover.push("memory swappiness");
  return { ...(Object.keys(limits).length ? { limits } : {}), leftover };
}

/** The hard limits of a Coolify database (Tugra stores memory and CPUs for a database). */
export function coolifyDbLimits(db: { limits_memory?: unknown; limits_cpus?: unknown }): { limits?: { memoryMb?: number; cpus?: number }; leftover: string[] } {
  const limits: { memoryMb?: number; cpus?: number } = {};
  const leftover: string[] = [];
  const memoryMb = coolifyMemoryMb(db.limits_memory);
  if (memoryMb !== undefined) limits.memoryMb = memoryMb;
  else if (hasValue(db.limits_memory)) leftover.push("memory");
  const cpus = coolifyCpus(db.limits_cpus);
  if (cpus !== undefined) limits.cpus = cpus;
  else if (hasValue(db.limits_cpus)) leftover.push("cpus");
  return { ...(Object.keys(limits).length ? { limits } : {}), leftover };
}

/**
 * Coolify `ports_mappings` (`8080:80,9000:9000/udp`) to host-published ports. A part that is no valid `host:container[/proto]` pair (an
 * address in front, a range, a port out of 1..65535) is returned in `leftover` as its text (a port mapping is config, not a secret).
 */
export function coolifyPublishedPorts(raw: unknown): { ports: NonNullable<ForeignApp["publishedPorts"]>; leftover: string[] } {
  const ports: NonNullable<ForeignApp["publishedPorts"]> = [];
  const leftover: string[] = [];
  if (typeof raw !== "string") return { ports, leftover };
  const seen = new Set<string>();
  for (const part of raw.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d{1,5}):(\d{1,5})(?:\/(tcp|udp))?$/i.exec(part);
    const hostPort = m ? parseInt(m[1], 10) : 0;
    const containerPort = m ? parseInt(m[2], 10) : 0;
    if (!m || hostPort < 1 || hostPort > 65535 || containerPort < 1 || containerPort > 65535) {
      leftover.push(part.slice(0, 40));
      continue;
    }
    const protocol = (m[3]?.toLowerCase() ?? "tcp") as "tcp" | "udp";
    const key = `${hostPort}/${protocol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({ hostPort, containerPort, protocol });
  }
  return { ports, leftover };
}

const asInt = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? parseInt(v.trim(), 10) : NaN;
  return Number.isInteger(n) ? n : undefined;
};

/**
 * The health check Coolify RUNS: only when its switch is on. A disabled check is no check to carry (Tugra's own readiness gate stays
 * automatic: it never changes what the container does, only whether a deploy waits for it).
 */
export function coolifyHealthcheck(app: {
  health_check_enabled?: unknown;
  health_check_path?: unknown;
  health_check_port?: unknown;
  health_check_method?: unknown;
  health_check_scheme?: unknown;
  health_check_return_code?: unknown;
  health_check_response_text?: unknown;
  health_check_interval?: unknown;
  health_check_timeout?: unknown;
  health_check_retries?: unknown;
  health_check_start_period?: unknown;
  health_check_command?: unknown;
}): ForeignApp["healthcheck"] | undefined {
  if (app.health_check_enabled !== true) return undefined;
  const out: NonNullable<ForeignApp["healthcheck"]> = {};
  const command = typeof app.health_check_command === "string" ? app.health_check_command.trim() : "";
  if (command) {
    out.type = "cmd";
    out.command = command;
  } else {
    out.type = "http";
    const path = typeof app.health_check_path === "string" ? app.health_check_path.trim() : "";
    if (path) out.path = path.startsWith("/") ? path : `/${path}`;
    const port = asInt(app.health_check_port);
    if (port && port >= 1 && port <= 65535) out.port = port;
    const method = typeof app.health_check_method === "string" ? app.health_check_method.trim().toUpperCase() : "";
    if (method) out.method = method;
    const scheme = typeof app.health_check_scheme === "string" ? app.health_check_scheme.trim().toLowerCase() : "";
    if (scheme === "http" || scheme === "https") out.scheme = scheme;
    const code = asInt(app.health_check_return_code);
    if (code && code >= 100 && code <= 599) out.expectedStatus = code;
    const text = typeof app.health_check_response_text === "string" ? app.health_check_response_text.trim() : "";
    if (text) out.responseText = text;
  }
  const interval = asInt(app.health_check_interval);
  if (interval !== undefined) out.interval = interval;
  const timeout = asInt(app.health_check_timeout);
  if (timeout !== undefined) out.timeout = timeout;
  const retries = asInt(app.health_check_retries);
  if (retries !== undefined) out.retries = retries;
  const startPeriod = asInt(app.health_check_start_period);
  if (startPeriod !== undefined) out.startPeriod = startPeriod;
  return out;
}

/** The user name of the HTTP basic-auth gate of a Coolify app (password: sealed step only), or undefined when the gate is off. */
export function coolifyBasicAuthUsers(app: { is_http_basic_auth_enabled?: unknown; http_basic_auth_username?: unknown }): string[] | undefined {
  if (app.is_http_basic_auth_enabled !== true) return undefined;
  const user = typeof app.http_basic_auth_username === "string" ? app.http_basic_auth_username.trim() : "";
  return user ? [user] : undefined;
}
