import { posix } from "node:path";
import { BadRequestException } from "@nestjs/common";
import { parse } from "yaml";
import { reservedLabelNamespace } from "./label-namespaces";

// A fork-free compose OVERRIDE is user-authored, written verbatim to the host, and run by the agent
// (`docker compose up`) with the host docker socket — so `privileged`, a docker.sock bind, host
// namespaces, dangerous capabilities, device passthrough, or a sensitive host-path bind would let a
// team member escape the container and take over the shared host (and other tenants' data). We PARSE
// the YAML and inspect the structure: a line-based regex cannot be trusted (flow style `{privileged:
// true}`, flow sequences `["/:/host"]`, anchors/aliases, and `key=value` separators all defeat it).
// Curated templates and a user's own generic app are trusted; only a user composeOverride comes here.

// cap_add is an ALLOWLIST, not a blocklist: capability escapes are a moving target (CAP_BPF /
// CAP_PERFMON were split out of CAP_SYS_ADMIN in Linux 5.8, and more will follow), so we permit only
// a small set that is either already in Docker's default grant (adding it is a no-op) or is a common,
// harmless addition. Anything else — including any future dangerous cap — is rejected.
export const SAFE_CAPS = new Set([
  // Docker default set (adding these via cap_add is a no-op):
  "CHOWN", "DAC_OVERRIDE", "FSETID", "FOWNER", "MKNOD", "NET_RAW", "SETGID", "SETUID", "SETFCAP",
  "SETPCAP", "NET_BIND_SERVICE", "SYS_CHROOT", "KILL", "AUDIT_WRITE",
  // Common, non-escaping extras:
  "SYS_NICE", "IPC_LOCK",
]);

// SERVICE KEYS ARE AN ALLOWLIST, NOT A BLOCKLIST. The compose-spec keeps growing and a new key can be a host escape
// the day Compose ships it (`use_api_socket` mounts the Docker API socket, `provider` runs a host plugin,
// `include` pulls in files nobody validated, lifecycle hooks `exec` into the container). A blocklist is always one
// release behind, so only the keys below (reviewed against the compose-spec / compose-go service model) are
// accepted; ANY other key is rejected by name, and a new spec key stays rejected until someone reviews it and adds
// it here. Keys that are on the list can still carry a dangerous VALUE — checkService() validates those.
const ALLOWED_SERVICE_KEYS = new Set([
  // identity / process
  "image", "command", "entrypoint", "environment", "env_file", "working_dir", "user", "group_add", "hostname",
  "domainname", "container_name", "platform", "init", "tty", "stdin_open", "read_only", "stop_signal",
  "stop_grace_period", "restart", "pull_policy", "pull_refresh_after", "scale", "profiles", "annotations",
  "labels", "label_file", "attach", "post_start", "pre_stop", "develop",
  // `exclude_from_hc` is a Coolify-only marker some bundled templates still carry (see catalog.generated.json). Compose
  // either ignores it or refuses the file; it has no runtime effect, so accepting it is safe.
  "exclude_from_hc",
  // networking
  "ports", "expose", "networks", "network_mode", "links", "dns", "dns_opt", "dns_search", "extra_hosts", "mac_address",
  // storage
  "volumes", "tmpfs", "shm_size", "storage_opt",
  // limits / scheduling / logging / health
  "deploy", "healthcheck", "logging", "depends_on", "ulimits", "sysctls", "blkio_config", "cpu_count", "cpu_percent",
  "cpu_shares", "cpu_quota", "cpu_period", "cpu_rt_runtime", "cpu_rt_period", "cpus", "cpuset", "mem_limit",
  "mem_reservation", "mem_swappiness", "memswap_limit", "oom_kill_disable", "oom_score_adj", "pids_limit",
  // `runtime` can only name a runtime the host admin configured; `gpus` is the device-reservation request
  // (the NVIDIA toolkit injects driver libraries, it does not bind host paths); `isolation` is the Windows/hyperv
  // switch and inert on Linux.
  "runtime", "gpus", "isolation",
  // isolation-relevant keys: allowed, but their VALUES are policed in checkService()
  "privileged", "cap_add", "cap_drop", "security_opt", "devices", "device_cgroup_rules", "cgroup", "cgroup_parent",
  "pid", "ipc", "uts", "userns_mode",
]);
// Service keys rejected on purpose, each with the reason (the allowlist alone would already reject them; naming
// the reason makes the 400 actionable):
//   build (arbitrary build steps; git mode lifts it into checkBuild), extends (pulls in an unvalidated file),
//   volumes_from / external_links (borrow another container's mounts / network), secrets / configs (`file:` binds a
//   host file), use_api_socket (Compose >= 2.35 mounts the Docker API socket into the container = full host
//   escape), provider (runs an external provider plugin on the HOST), models (top-level `models` + service
//   `models` drive the host's Docker Model Runner plugin and inject its endpoint; not reviewed),
//   credential_spec (Windows host credential-spec file / registry read, no use on a Linux deploy host).
const REJECTED_SERVICE_KEYS: Record<string, string> = {
  build: "build",
  extends: "extends",
  volumes_from: "volumes_from",
  external_links: "external_links",
  secrets: "secrets",
  configs: "configs",
  use_api_socket: "use_api_socket (mounts the Docker API socket into the container)",
  provider: "provider (runs an external plugin on the host)",
  models: "models (drives the host's model runner; not reviewed)",
  credential_spec: "credential_spec (Windows host credential file)",
};
// Top-level keys: `version` (obsolete, ignored), `name`, the three maps Tugra understands, and `x-*` extension
// fields (ignored by Compose). Everything else is rejected: `include` (pulls in other compose files that never
// pass this gate, exactly like `extends`), `models` (see above), `secrets` / `configs` (rejected below, `file:` is a
// host bind) and any key Compose adds in the future.
const ALLOWED_TOP_LEVEL_KEYS = new Set(["version", "name", "services", "networks", "volumes"]);
const REJECTED_TOP_LEVEL_KEYS: Record<string, string> = {
  include: "include (pulls in compose files that are never validated)",
  models: "models (drives the host's model runner; not reviewed)",
  secrets: "top-level secrets (host file bind)",
  configs: "top-level configs (host file bind)",
};
const isExtensionKey = (k: string): boolean => k.startsWith("x-");
const showKey = (k: string): string => (k.length > 64 ? `${k.slice(0, 64)}...` : k);
// Tugra's own containers are named `tugra-<infra>` (tugra-proxy/agent/patch/cfd) and `tugra_<id>`
// (managed apps/DBs). A tenant compose that sets `container_name` to one of these could collide with — or
// impersonate — a Tugra-managed container (e.g. DoS the one-shot `tugra-patch` host-patch helper, or get a
// name-based lookup to resolve to the tenant's container). The prefix is reserved.
const RESERVED_CONTAINER_NAME = /^tugra[-_]/i;

// Host path prefixes whose bind-mount exposes the host filesystem / runtime to the container.
const SENSITIVE_PREFIXES = [
  "/etc", "/root", "/home", "/var/lib/docker", "/var/run", "/run", "/proc", "/sys", "/dev", "/boot",
  "/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt", "/srv", "/var",
];
// Ubiquitous, harmless single-file host mounts (timezone) — allowed despite sitting under /etc.
const SAFE_HOST_FILES = new Set(["/etc/localtime", "/etc/timezone"]);

/** A namespace directive that shares the host's OR another container's namespace — either escapes the
 *  container's isolation (`host`, `container:<id>`, `service:<name>`). */
function isDangerousNamespace(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const s = v.trim().toLowerCase();
  return s === "host" || s.startsWith("container:") || s.startsWith("service:");
}
// `privileged` is the one boolean-typed escape, and the YAML lib (1.2 core schema) parses `yes/on/y`
// as STRINGS while docker-compose (compose-go) casts them to boolean true. So we reject the key unless
// it is UNAMBIGUOUSLY false — matching compose-go's toBoolean falsy grammar — rather than trusting a
// single "true" spelling.
function isNotFalse(v: unknown): boolean {
  if (v == null) return false; // absent → defaults to false
  // Coerce boolean / number / string uniformly, then treat only compose-go's falsy words as false.
  return !["false", "no", "off", "n", "0", "f"].includes(String(v).trim().toLowerCase());
}
function isTrue(v: unknown): boolean {
  return isNotFalse(v);
}
function toArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v == null ? [] : [v];
}

/** True when `child` (an absolute path) resolves inside `root` (absolute). Canonicalizes both the way the
 *  kernel does (collapse `//`, resolve `.`/`..`) before the prefix test, so neither trailing slashes nor a
 *  `..` escape fools it. Non-absolute inputs (a named volume, a `${VAR}` that never rendered) are never
 *  "under" a root → the caller rejects them. */
export function isUnderRoot(child: string, root: string): boolean {
  const norm = (s: string) => posix.normalize(s.trim().replace(/\/{2,}/g, "/")).replace(/\/+$/, "") || "/";
  const c = norm(child);
  const r = norm(root);
  if (!posix.isAbsolute(c) || !posix.isAbsolute(r)) return false;
  return c === r || c.startsWith(`${r}/`);
}

export function isSensitivePath(raw: string): boolean {
  const src = raw.trim();
  // An env-interpolated source (`${VAR}` / `$VAR`) could smuggle a sensitive path via envOverride at
  // deploy time — a bind source must be a literal path, so reject any interpolation outright.
  if (/\$\{?\w/.test(src)) return true;
  // Canonicalize the way the kernel / compose-go do: collapse duplicate slashes and resolve `.`/`..`
  // so `//etc`, `/./etc`, `/a/../etc` all reduce to the real target before prefix-matching.
  const p = posix.normalize(src.replace(/\/{2,}/g, "/")).replace(/\/+$/, "") || "/";
  if (!posix.isAbsolute(p)) {
    // Not a host bind: a bare name is a named volume (safe). A RELATIVE path binds INSIDE the
    // Tugra-managed compose dir, which holds `.env` (ALL resolved secrets), the materialized config
    // mounts and the compose files. Reject a `..` traversal, the dir itself, and those sensitive
    // siblings; a bare named volume and a fresh relative subdir (e.g. `./data`) are still fine.
    if (p.startsWith("..")) return true;
    const first = p.split("/")[0];
    return p === "." || first === ".env" || first === "mounts" || /^docker-compose.*\.ya?ml$/.test(first);
  }
  if (SAFE_HOST_FILES.has(p)) return false;
  if (p === "/") return true;
  return SENSITIVE_PREFIXES.some((pre) => p === pre || p.startsWith(`${pre}/`));
}

/** True when the string carries a compose `${VAR}` / `$VAR` interpolation (the grammar isSensitivePath refuses;
 *  it also matches `$${...}`, whose second `$` starts a reference-shaped token). */
function hasInterpolation(s: string): boolean {
  return /\$\{?\w/.test(s);
}

/** Service `env_file` of a PASTED compose: string, list of strings or `{path}` entries. A relative path stays in
 *  the Tugra compose dir (it holds this app's own `.env`); an absolute host path must not be a sensitive one, a
 *  `..` traversal or an interpolation (which could point anywhere at deploy time). */
function checkEnvFile(v: unknown): void {
  for (const e of toArray(v)) {
    const path = typeof e === "string" ? e : e && typeof e === "object" ? (e as { path?: unknown }).path : null;
    if (typeof path !== "string") continue;
    if (hasInterpolation(path)) throw disallowed("env_file path uses variable interpolation");
    const p = posix.normalize(path.trim().replace(/\/{2,}/g, "/"));
    if (p.startsWith("..") || p.includes("/../")) throw disallowed(`env_file outside the compose directory (${path})`);
    if (posix.isAbsolute(p) && isSensitivePath(p)) throw disallowed(`env_file from sensitive host path ${path}`);
  }
}

/** Reject a sensitive / traversing / interpolated service `env_file` in a stored (pasted) compose. Used by the
 *  preview, which renders the file on the host: a compose stored before the gate existed must not read host files
 *  through it. A YAML that does not parse is left to the renderer. */
export function assertSafeEnvFiles(compose: string): void {
  let doc: unknown;
  try {
    doc = parse(compose, { merge: true });
  } catch {
    return;
  }
  const services = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as { services?: unknown }).services : null;
  if (!services || typeof services !== "object" || Array.isArray(services)) return;
  for (const svc of Object.values(services)) {
    if (svc && typeof svc === "object" && !Array.isArray(svc)) checkEnvFile((svc as Record<string, unknown>).env_file);
  }
}

function checkVolume(v: unknown, gitCloneRoot: string | null): void {
  let source: unknown;
  if (typeof v === "string") {
    // Short syntax with NO colon is an ANONYMOUS volume (the string is the CONTAINER path, e.g.
    // `- /var/lib/mysql`) — Docker manages it, there is no host source, so it is never a host bind.
    if (!v.includes(":")) return;
    source = v.split(":")[0];
  } else if (v && typeof v === "object") {
    // Long syntax: only a bind exposes a host path; a named volume / tmpfs / npipe does not.
    const type = (v as { type?: unknown }).type;
    if (type != null && type !== "bind") return;
    source = (v as { source?: unknown }).source;
  }
  if (typeof source !== "string" || source === "") return; // a named volume (no leading `/`) is fine
  if (source === "/var/run/docker.sock" || source === "/run/docker.sock" || /(^|\/)docker\.sock$/.test(source)) {
    throw disallowed("docker socket bind");
  }
  if (gitCloneRoot) {
    // Rendered git-compose: a bind may only reach the stack's OWN checked-out files, i.e. a path inside the
    // clone. A bare name (no leading `/` or `.`) is a docker-managed named volume → fine. Anything else — an
    // absolute path outside the clone, or an unresolved relative/`${VAR}` source — is a host reach → reject.
    if (!source.startsWith("/") && !source.startsWith(".")) return;
    if (isUnderRoot(source, gitCloneRoot)) return;
    throw disallowed(`bind of a path outside the build directory (${source})`);
  }
  if (isSensitivePath(source)) throw disallowed(`bind of sensitive host path ${source}`);
}

const ALLOWED_BUILD_KEYS = new Set([
  "context", "dockerfile", "dockerfile_inline", "args", "labels", "target", "platforms", "tags", "no_cache", "pull",
  "shm_size", "ulimits", "extra_hosts", "isolation", "network", "provenance", "sbom", "cache_from", "cache_to",
  "privileged", "entitlements",
]);

/** COMPOSE-from-git only: validate a service `build:` (rendered config normalizes it to an object with an
 *  absolute `context`). The context must stay inside the clone, and the build features that reach the host
 *  or its credentials (build secrets, ssh-agent forwarding, extra named contexts, the host build network)
 *  are refused — an untrusted stack builds only its own source, nothing more. */
function checkBuild(build: unknown, gitCloneRoot: string): void {
  if (build == null) return;
  if (typeof build === "string") {
    if (!isUnderRoot(build, gitCloneRoot)) throw disallowed(`build context outside the build directory (${build})`);
    return;
  }
  if (typeof build !== "object" || Array.isArray(build)) throw disallowed("build (unexpected shape)");
  const b = build as Record<string, unknown>;
  const ctx = b.context;
  if (typeof ctx === "string" && ctx !== "" && !isUnderRoot(ctx, gitCloneRoot)) {
    throw disallowed(`build context outside the build directory (${ctx})`);
  }
  // The build keys are an allowlist too (compose-spec `build`): `privileged` / `entitlements` grant the builder
  // `security.insecure` / `network.host` (a RUN step that escapes to the host), and a `type=local` cache import or
  // export reads / writes a host directory. Anything unreviewed is rejected.
  for (const k of Object.keys(b)) {
    if (!ALLOWED_BUILD_KEYS.has(k) && !isExtensionKey(k) && !["secrets", "ssh", "additional_contexts"].includes(k)) {
      throw disallowed(`unknown build key "${showKey(k)}" (only reviewed compose-spec build keys are accepted)`);
    }
  }
  if (isTrue(b.privileged)) throw disallowed("build.privileged (insecure build entitlement)");
  if (toArray(b.entitlements).length > 0) throw disallowed("build.entitlements (insecure build entitlement)");
  for (const k of ["cache_from", "cache_to"] as const) {
    for (const e of toArray(b[k])) {
      if (/type\s*=\s*local/i.test(typeof e === "string" ? e : JSON.stringify(e))) throw disallowed(`build.${k} of type local (host directory)`);
    }
  }
  if (b.secrets != null) throw disallowed("build.secrets (host build-secret mount)");
  if (b.ssh != null) throw disallowed("build.ssh (host ssh-agent forwarding)");
  if (b.additional_contexts != null) throw disallowed("build.additional_contexts (host/arbitrary context)");
  if (isDangerousNamespace(b.network)) throw disallowed("build.network host");
}

/** The label KEYS a compose `labels:` value declares. A map gives its keys; a list gives the part of each
 *  `"k=v"` entry before the first `=` (an entry without `=` is itself a key). */
function composeLabelKeys(labels: unknown): string[] {
  if (Array.isArray(labels)) return labels.map((e) => String(e).split("=")[0]);
  if (labels && typeof labels === "object") return Object.keys(labels as Record<string, unknown>);
  return [];
}

/** Compose files may not set labels in a reserved namespace (traefik.* / tugra.* / com.docker.compose|swarm|stack.*):
 *  a `traefik.*` label declares a router on the shared proxy that can hijack another team's hostname, and a
 *  `tugra.*` / `com.docker.compose.*` label spoofs Tugra's own lookups. Checked on service labels and on
 *  `deploy.labels` (swarm-style service labels), over the YAML-merged structure. */
function checkServiceLabels(svc: Record<string, unknown>, gitCloneRoot: string | null): void {
  const deploy = svc.deploy && typeof svc.deploy === "object" && !Array.isArray(svc.deploy) ? (svc.deploy as Record<string, unknown>) : {};
  for (const key of [...composeLabelKeys(svc.labels), ...composeLabelKeys(deploy.labels)]) {
    // A pasted/stored compose is checked BEFORE compose interpolates it, so `"${P:-traefik.}x=1"` would build a
    // reserved key the check below never sees. The KEY must be literal (values stay free: `${VAR}` is legitimate).
    // A rendered git stack has no interpolation left, so it is not subject to this.
    if (!gitCloneRoot && hasInterpolation(key)) throw disallowed(`label key "${key.trim()}" uses variable interpolation (a label key must be literal)`);
    const ns = reservedLabelNamespace(key);
    if (ns) throw disallowed(`service label "${key.trim()}" is in the reserved ${ns}* namespace`);
  }
}

/** Lifecycle hooks (`post_start` / `pre_stop`) run a command INSIDE the service container (`docker exec`), so by default
 *  they confer nothing the service itself does not have. Two per-hook knobs break that: `privileged: true` (an exec
 *  with every capability: an escape on a non-privileged service) and an explicit root `user` (a root exec the service
 *  was configured NOT to run as). Decided conservatively: both are rejected, as is any key we have not reviewed. A hook
 *  that sets neither runs as the service's own user, unprivileged, and is allowed. */
function checkHooks(key: "post_start" | "pre_stop", v: unknown, gitCloneRoot: string | null): void {
  if (v == null) return;
  if (!Array.isArray(v)) throw disallowed(`${key} (expected a list of hooks)`);
  for (const hook of v) {
    if (!hook || typeof hook !== "object" || Array.isArray(hook)) throw disallowed(`${key} (unexpected hook shape)`);
    const h = hook as Record<string, unknown>;
    for (const k of Object.keys(h)) {
      if (!["command", "user", "privileged", "working_dir", "environment"].includes(k) && !isExtensionKey(k)) {
        throw disallowed(`${key} hook key "${showKey(k)}" (not reviewed)`);
      }
    }
    if (isTrue(h.privileged)) throw disallowed(`${key} hook with privileged: true`);
    if (h.user != null) {
      const u = String(h.user).trim();
      // A pasted compose is checked before interpolation: `user: ${U}` could render to root.
      if (!gitCloneRoot && hasInterpolation(u)) throw disallowed(`${key} hook user uses variable interpolation (it must be literal)`);
      if (/^(root|0+)(:|$)/i.test(u)) throw disallowed(`${key} hook running as root`);
    }
  }
}

/** `develop` only matters to `docker compose watch`, which Tugra never runs, so it is inert for `up`. It is still
 *  policed so it cannot become a host read/exec primitive the day that changes: `sync+exec` / `exec` run commands, and a
 *  watched `path` is a host directory copied into the container (same sensitive-path rule as a bind source). */
function checkDevelop(dev: unknown, gitCloneRoot: string | null): void {
  if (dev == null) return;
  if (typeof dev !== "object" || Array.isArray(dev)) throw disallowed("develop (unexpected shape)");
  const watch = (dev as { watch?: unknown }).watch;
  for (const w of toArray(watch)) {
    if (!w || typeof w !== "object" || Array.isArray(w)) continue;
    const e = w as Record<string, unknown>;
    if (e.exec != null || String(e.action ?? "").toLowerCase() === "sync+exec") throw disallowed("develop.watch exec (runs a command)");
    if (typeof e.path === "string") {
      if (gitCloneRoot ? !isUnderRoot(e.path, gitCloneRoot) : isSensitivePath(e.path)) {
        throw disallowed(`develop.watch path ${e.path}`);
      }
    }
  }
}

/** The service-level KEY gate: allowlist (see ALLOWED_SERVICE_KEYS) plus the keys whose mere truthiness is an escape.
 *  Exported-through assertAllowedComposeKeys() so the deploy path can apply exactly this gate to a stored compose. */
function checkServiceKeys(svc: Record<string, unknown>, gitCloneRoot: string | null): void {
  for (const key of Object.keys(svc)) {
    if (isExtensionKey(key)) continue;
    if (key === "use_api_socket") {
      // Only an unambiguous false passes (compose-go's boolean grammar; `${X}` interpolation fails closed).
      if (isTrue(svc.use_api_socket)) throw disallowed(REJECTED_SERVICE_KEYS.use_api_socket);
      continue;
    }
    if (key === "build" && gitCloneRoot) continue; // validated by checkBuild
    const reason = Object.prototype.hasOwnProperty.call(REJECTED_SERVICE_KEYS, key) ? REJECTED_SERVICE_KEYS[key] : null;
    if (reason) {
      if (svc[key] == null) continue; // an explicit null/empty key is inert (keeps the previous `!= null` semantics)
      throw disallowed(reason);
    }
    if (!ALLOWED_SERVICE_KEYS.has(key)) throw disallowed(`unknown service key "${showKey(key)}" (only reviewed compose-spec keys are accepted)`);
  }
  checkHooks("post_start", svc.post_start, gitCloneRoot);
  checkHooks("pre_stop", svc.pre_stop, gitCloneRoot);
  checkDevelop(svc.develop, gitCloneRoot);
}

/** The top-level KEY gate: only version / name / services / networks / volumes / x-* (see ALLOWED_TOP_LEVEL_KEYS). */
function checkTopLevelKeys(doc: Record<string, unknown>): void {
  for (const key of Object.keys(doc)) {
    if (isExtensionKey(key) || ALLOWED_TOP_LEVEL_KEYS.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(REJECTED_TOP_LEVEL_KEYS, key)) {
      if (doc[key] == null) continue;
      throw disallowed(REJECTED_TOP_LEVEL_KEYS[key]);
    }
    throw disallowed(`unknown top-level key "${showKey(key)}" (only version, name, services, networks, volumes and x-* are accepted)`);
  }
}

function checkService(svc: Record<string, unknown>, gitCloneRoot: string | null): void {
  if (isTrue(svc.privileged)) throw disallowed("privileged: true");
  checkServiceLabels(svc, gitCloneRoot);
  if (!gitCloneRoot) {
    // Same bypass for the reserved container-name prefix: `container_name: "${N:-tugra-hub}"`.
    if (typeof svc.container_name === "string" && hasInterpolation(svc.container_name)) {
      throw disallowed(`container_name "${svc.container_name}" uses variable interpolation (it must be literal)`);
    }
    // `label_file` / `env_file` read a host file the label/volume gates never see (a rendered git stack inlines both).
    if (svc.label_file != null) throw disallowed("label_file (labels read from a host file)");
    checkEnvFile(svc.env_file);
  }
  if (typeof svc.container_name === "string" && RESERVED_CONTAINER_NAME.test(svc.container_name)) {
    throw disallowed(`container_name "${svc.container_name}" (the tugra-/tugra_ prefix is reserved for Tugra-managed containers)`);
  }
  if (isDangerousNamespace(svc.network_mode)) throw disallowed("network_mode host/container");
  if (isDangerousNamespace(svc.pid)) throw disallowed("pid host/container");
  if (isDangerousNamespace(svc.ipc)) throw disallowed("ipc host/container");
  if (isDangerousNamespace(svc.userns_mode)) throw disallowed("userns_mode host");
  if (isDangerousNamespace(svc.uts)) throw disallowed("uts host");
  // `cgroup: host` (--cgroupns=host) is the sixth namespace join — exposes the host cgroup hierarchy
  // and is the precondition for the cgroup-v1 release_agent escape. Distinct from `cgroup_parent`.
  if (isDangerousNamespace(svc.cgroup)) throw disallowed("cgroup host");
  if (svc.cgroup_parent != null) throw disallowed("cgroup_parent");
  if (toArray(svc.devices).length > 0) throw disallowed("devices (host device passthrough)");
  // device_cgroup_rules rewrites the container's device-cgroup allowlist; with Docker's default
  // CAP_MKNOD a rule like "a *:* rwm" / "b 8:0 rwm" lets the container mknod + read the host's raw disk.
  if (toArray(svc.device_cgroup_rules).length > 0) throw disallowed("device_cgroup_rules (host device access)");
  checkServiceKeys(svc, gitCloneRoot);
  if (gitCloneRoot) checkBuild(svc.build, gitCloneRoot);
  for (const c of toArray(svc.cap_add)) {
    if (!SAFE_CAPS.has(String(c).toUpperCase().replace(/^CAP_/, ""))) {
      throw disallowed(`cap_add of a non-allowlisted capability ${String(c)}`);
    }
  }
  for (const o of toArray(svc.security_opt)) {
    // seccomp/apparmor/systempaths unconfined or SELinux label:disable → unmask host/kernel surfaces
    // (`:` or `=` separator).
    if (/(seccomp|apparmor|systempaths)\s*[:=]\s*unconfined|label\s*[:=]\s*disable/i.test(String(o))) {
      throw disallowed("security_opt disabling confinement");
    }
  }
  for (const v of toArray(svc.volumes)) checkVolume(v, gitCloneRoot);
}

/** The KEY-LEVEL gate on its own (top-level allowlist + service-key allowlist + hook / develop checks), WITHOUT the
 *  value checks of assertSafeCompose (privileged, docker.sock binds, devices...). Applied at deploy time to every
 *  stored compose, including a curated template's: a template legitimately ships a docker.sock bind or `privileged`,
 *  but no stored compose may use a key outside the reviewed list. A YAML this parser cannot read is rejected too (fail
 *  closed: compose-go must never get to read something the gate could not). Throws BadRequestException. */
export function assertAllowedComposeKeys(compose: string, opts: SafeComposeOpts = {}): void {
  const gitCloneRoot = opts.gitCloneRoot ?? null;
  let doc: unknown;
  try {
    doc = parse(compose, { merge: true });
  } catch {
    throw new BadRequestException("compose override is not valid YAML");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new BadRequestException("compose override must be a compose mapping");
  }
  checkTopLevelKeys(doc as Record<string, unknown>);
  const services = (doc as { services?: unknown }).services;
  if (services && typeof services === "object" && !Array.isArray(services)) {
    for (const svc of Object.values(services)) {
      if (svc && typeof svc === "object" && !Array.isArray(svc)) checkServiceKeys(svc as Record<string, unknown>, gitCloneRoot);
    }
  }
}

/** Options for assertSafeCompose. */
export interface SafeComposeOpts {
  /** COMPOSE-from-git: the absolute clone directory the rendered config was produced in. When set, the
   *  input is treated as a rendered git stack — `build:` is allowed (its context must stay inside the clone)
   *  and bind SOURCES are confined to the clone instead of the host sensitive-path rules; when unset (a
   *  pasted/stored override) `build` is forbidden and binds are checked against the host rules. */
  gitCloneRoot?: string | null;
}

/** Throw BadRequestException if a user-supplied compose (override, or a rendered git stack) contains a
 *  host-escaping directive. */
export function assertSafeCompose(compose: string, opts: SafeComposeOpts = {}): void {
  const gitCloneRoot = opts.gitCloneRoot ?? null;
  let doc: unknown;
  try {
    // `merge: true` resolves YAML merge keys (`<<: *anchor`) the way docker-compose does, so a merged-in
    // `privileged`/etc. is visible to the structural check instead of hiding under a literal `<<` key.
    // maxAliasCount (yaml default 100) caps alias expansion → no billion-laughs DoS on hostile input.
    doc = parse(compose, { merge: true });
  } catch {
    throw new BadRequestException("compose override is not valid YAML");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new BadRequestException("compose override must be a compose mapping");
  }
  // Top-level key gate FIRST: a compose that carries `include` / `models` / an unknown key is not validated further.
  checkTopLevelKeys(doc as Record<string, unknown>);
  const services = (doc as { services?: unknown }).services;
  if (services && typeof services === "object" && !Array.isArray(services)) {
    for (const svc of Object.values(services)) {
      if (svc && typeof svc === "object" && !Array.isArray(svc)) checkService(svc as Record<string, unknown>, gitCloneRoot);
    }
  }
  // Top-level networks: attaching to a Tugra-managed network (`tugra-proxy`, `tugra-net`, `tugra-apps`, the
  // panel network…) completes the router-hijack the label rule closes (a service on the shared proxy network
  // is reachable by, and can answer for, every tenant's routes). The effective name is `name ?? key`. External
  // networks are always checked; a non-external one only when it pins an explicit `name` (a rendered git stack
  // gives every network its own project-prefixed `name`, which is never a reach into a Tugra network).
  const topNetworks = (doc as { networks?: unknown }).networks;
  if (topNetworks && typeof topNetworks === "object" && !Array.isArray(topNetworks)) {
    for (const [key, raw] of Object.entries(topNetworks as Record<string, unknown>)) {
      const entry = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const ext = entry.external;
      const extObj = ext && typeof ext === "object" && !Array.isArray(ext) ? (ext as Record<string, unknown>) : null;
      const external = extObj !== null || (ext != null && isTrue(ext));
      const explicitName = typeof entry.name === "string" ? entry.name : typeof extObj?.name === "string" ? (extObj.name as string) : null;
      if (explicitName !== null && explicitName.trim().toLowerCase() === "host") throw disallowed("attaching to the host network");
      if (!external && (explicitName === null || gitCloneRoot)) continue;
      const effective = (explicitName ?? key).trim();
      // `name: "${N:-tugra-proxy}"` renders to the reserved name only at `up` time (pasted compose only).
      if (!gitCloneRoot && hasInterpolation(effective)) throw disallowed(`network name "${effective}" uses variable interpolation (it must be literal)`);
      // `external: true, name: host` makes Docker treat the service's NetworkMode as `host` (= `network_mode: host`).
      if (effective.toLowerCase() === "host") throw disallowed("attaching to the host network");
      if (RESERVED_CONTAINER_NAME.test(effective)) throw disallowed(`attaching to a Tugra-managed network (${effective})`);
    }
  }
  // Top-level secrets/configs with `file:` bind a host file into the container (compose-go implements
  // file-based secrets as a read-only host bind). Overrides never legitimately need them → rejected by
  // checkTopLevelKeys() above.
  // A top-level named volume can bind a host path via driver_opts (type: none, o: bind, device: /etc).
  // Git mode: the clone root itself lives under /etc/tugra, so the host sensitive-path rules can't apply —
  // the device must simply resolve inside the clone (anything else is a host reach).
  const volumes = (doc as { volumes?: unknown }).volumes;
  if (volumes && typeof volumes === "object" && !Array.isArray(volumes)) {
    for (const vol of Object.values(volumes)) {
      const device = (vol as { driver_opts?: { device?: unknown } } | null)?.driver_opts?.device;
      if (typeof device !== "string") continue;
      if (gitCloneRoot) {
        if (!isUnderRoot(device, gitCloneRoot)) throw disallowed(`bind of a path outside the build directory (${device})`);
      } else if (isSensitivePath(device)) {
        throw disallowed(`bind of sensitive host path ${device}`);
      }
    }
  }
}

function disallowed(what: string): BadRequestException {
  return new BadRequestException(`compose override contains a disallowed directive: ${what}`);
}
