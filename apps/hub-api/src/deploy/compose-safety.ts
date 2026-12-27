import { isForeignPrivate } from "./private-images";
import { logDriverProblem, logOptionProblem } from "./log-driver-safety";
import { posix } from "node:path";
import { BadRequestException } from "@nestjs/common";
import { parseComposeYaml } from "./compose-yaml";
import { reservedLabelNamespace } from "./label-namespaces";
import { violationOf, type RuleId, type Violation } from "./compose-policy-rules";
import { appIdOfProject, foreignOwnedImage } from "./owned-image";
import { isPlainName, isReservedName, linkNames, PLAIN_NAME_WHY, RESERVED_NAME_WHY, showName, tenantNameProblem } from "./reserved-names";
import { networkSubnets, subnetProblem } from "./compose-subnets";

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
  // Docker default set (adding these via cap_add is a no-op). NET_RAW is NOT here: Tugra drops it from every tenant container (raw sockets
  // forge source addresses and ARP replies on networks shared with other tenants), so adding it is no longer a no-op: only the instance
  // owner's opt-in or a hub-verified template's reviewed exception brings it back (see net-raw.ts).
  "CHOWN", "DAC_OVERRIDE", "FSETID", "FOWNER", "MKNOD", "SETGID", "SETUID", "SETFCAP",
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
const REJECTED_SERVICE_KEYS: Record<string, [RuleId, string]> = {
  build: ["stored-build", "build"],
  extends: ["unvalidated-file", "extends"],
  volumes_from: ["cross-container-ref", "volumes_from"],
  external_links: ["cross-container-ref", "external_links"],
  secrets: ["unvalidated-file", "secrets"],
  configs: ["unvalidated-file", "configs"],
  use_api_socket: ["host-plugin", "use_api_socket (mounts the Docker API socket into the container)"],
  provider: ["host-plugin", "provider (runs an external plugin on the host)"],
  models: ["host-plugin", "models (drives the host's model runner; not reviewed)"],
  credential_spec: ["host-plugin", "credential_spec (Windows host credential file)"],
};
// Top-level keys: `version` (obsolete, ignored), `name`, the three maps Tugra understands, and `x-*` extension
// fields (ignored by Compose). Everything else is rejected: `include` (pulls in other compose files that never
// pass this gate, exactly like `extends`), `models` (see above), `secrets` / `configs` (rejected below, `file:` is a
// host bind) and any key Compose adds in the future.
const ALLOWED_TOP_LEVEL_KEYS = new Set(["version", "name", "services", "networks", "volumes"]);
const REJECTED_TOP_LEVEL_KEYS: Record<string, [RuleId, string]> = {
  include: ["unvalidated-file", "include (pulls in compose files that are never validated)"],
  models: ["host-plugin", "models (drives the host's model runner; not reviewed)"],
  secrets: ["unvalidated-file", "top-level secrets (host file bind)"],
  configs: ["unvalidated-file", "top-level configs (host file bind)"],
};
const isExtensionKey = (k: string): boolean => k.startsWith("x-");
const showKey = (k: string): string => (k.length > 64 ? `${k.slice(0, 64)}...` : k);
// Tugra's own containers are named `tugra-<infra>` (tugra-proxy/agent/patch/cfd) and `tugra_<id>`
// (managed apps/DBs). A tenant compose that sets `container_name` to one of these could collide with — or
// impersonate — a Tugra-managed container (e.g. DoS the one-shot `tugra-patch` host-patch helper, or get a
// name-based lookup to resolve to the tenant's container). The prefix is reserved.
const RESERVED_CONTAINER_NAME = { test: (v: string): boolean => isReservedName(v) };

// Host path prefixes whose bind-mount exposes the host filesystem / runtime to the container.
export const SENSITIVE_PREFIXES: readonly string[] = [
  "/etc", "/root", "/home", "/var/lib/docker", "/var/run", "/run", "/proc", "/sys", "/dev", "/boot",
  "/usr", "/bin", "/sbin", "/lib", "/lib64", "/opt", "/srv", "/var",
];
// Ubiquitous, harmless single-file host mounts (timezone) — allowed despite sitting under /etc.
export const SAFE_HOST_FILES: ReadonlySet<string> = new Set(["/etc/localtime", "/etc/timezone"]);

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
    return p === "." || first === ".env" || first === ".profiles" || first === ".profiled" || first === "mounts" || /^docker-compose.*\.ya?ml$/.test(first);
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
function checkEnvFile(v: unknown, dataRoot?: string | null): void {
  for (const e of toArray(v)) {
    const path = typeof e === "string" ? e : e && typeof e === "object" ? (e as { path?: unknown }).path : null;
    if (typeof path !== "string") continue;
    if (hasInterpolation(path)) violate("host-file-read", "env_file path uses variable interpolation");
    const p = posix.normalize(path.trim().replace(/\/{2,}/g, "/"));
    if (p.startsWith("..") || p.includes("/../")) violate("host-file-read", `env_file outside the compose directory (${path})`);
    // Deploy time: an env file is read by Compose on the agent, so it follows the bind rule: inside the app's own folder only
    // (that folder lives under /etc/tugra, which the sensitive-path rule below would otherwise refuse).
    if (dataRoot && posix.isAbsolute(p)) {
      if (!isUnderRoot(p, dataRoot)) violate("host-file-read", `env_file outside the app's data folder (${path})`);
      continue;
    }
    if (posix.isAbsolute(p) && isSensitivePath(p)) violate("host-bind", `env_file from sensitive host path ${path}`);
  }
}

/** Reject a sensitive / traversing / interpolated service `env_file` in a stored (pasted) compose. Used by the
 *  preview, which renders the file on the host: a compose stored before the gate existed must not read host files
 *  through it. A YAML that does not parse is left to the renderer. */
export function assertSafeEnvFiles(compose: string): void {
  let doc: unknown;
  try {
    doc = parseComposeYaml(compose);
  } catch {
    return;
  }
  const services = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as { services?: unknown }).services : null;
  if (!services || typeof services !== "object" || Array.isArray(services)) return;
  for (const svc of Object.values(services)) {
    if (svc && typeof svc === "object" && !Array.isArray(svc)) checkEnvFile((svc as Record<string, unknown>).env_file);
  }
}

/** Reserved names inside the app's own data folder (the Tugra-managed compose dir): a bind must never reach them. */
const DATA_ROOT_RESERVED = (first: string): boolean => first === ".env" || first === ".profiles" || first === ".profiled" || first === "mounts" || /^docker-compose.*\.ya?ml$/.test(first);

/** Short-syntax bind options (`src:dst[:opts]`) or the long-syntax flag: is the bind read-only? */
function bindIsReadOnly(v: unknown): boolean {
  if (typeof v === "string") {
    const parts = v.split(":");
    return parts.length >= 3 && parts[2].split(",").includes("ro");
  }
  return !!v && typeof v === "object" && isTrue((v as { read_only?: unknown }).read_only);
}

/** Is the (service, directive) violation excused by a template exception? In collect mode it is recorded and excused. */
type Allow = (tag: string) => boolean;
function allowFor(service: string, opts: SafeComposeOpts): Allow {
  return (tag) => {
    const key = `${service}|${tag}`;
    if (opts.collect) {
      opts.collect.push(key);
      return true;
    }
    return opts.exceptions?.has(key) ?? false;
  };
}

/** The long-syntax volume types that name no host path. Anything else is judged as a bind, also a type that is still a `${VAR}`. */
const NOT_A_BIND: ReadonlySet<unknown> = new Set(["volume", "tmpfs", "image", "npipe", "cluster"]);

function checkVolume(v: unknown, gitCloneRoot: string | null, opts: SafeComposeOpts = {}, allow: Allow = () => false): void {
  let source: unknown;
  if (typeof v === "string") {
    // Short syntax with NO colon is an ANONYMOUS volume (the string is the CONTAINER path, e.g.
    // `- /var/lib/mysql`) — Docker manages it, there is no host source, so it is never a host bind.
    if (!v.includes(":")) return;
    source = v.split(":")[0];
  } else if (v && typeof v === "object") {
    // Long syntax: only a bind exposes a host path; a named volume / tmpfs / npipe does not.
    const type = (v as { type?: unknown }).type;
    source = (v as { source?: unknown }).source;
    // The files of an image: another app's own image holds its code, like `image:` (see foreignOwnedImage).
    if (type === "image" && typeof source === "string" && foreignOwnedImage(source, appIdOfProject(opts.project))) {
      violate("owned-image", `volume of the image "${showKey(source)}", a Tugra-owned image namespace (the private local image of the hub or of another app)`);
    }
    if (type === "image" && typeof source === "string" && isForeignPrivate(source, opts.foreignImageRepos)) {
      violate("owned-image", `volume of the image "${showKey(source)}", which another project uses a registry login for`);
    }
    if (NOT_A_BIND.has(type)) return;
  }
  if (typeof source !== "string" || source === "") return; // a named volume (no leading `/`) is fine
  // compose expands a leading `~` to the agent user's home: never a bind a tenant may name.
  if (source.startsWith("~")) violate("host-bind", `bind of a home-relative path (${source})`);
  if (source === "/var/run/docker.sock" || source === "/run/docker.sock" || /(^|\/)docker\.sock$/.test(source)) {
    if (allow(`bind:${source}`)) return;
    violate("docker-socket", "docker socket bind");
    return; // report mode: the socket is ONE finding (the rule an exception names); do not also report it as an outside-the-data-folder host bind
  }
  if (gitCloneRoot) {
    // Rendered git-compose: a bind may only reach the stack's OWN checked-out files, i.e. a path inside the
    // clone. A bare name (no leading `/` or `.`) is a docker-managed named volume → fine. Anything else — an
    // absolute path outside the clone, or an unresolved relative/`${VAR}` source — is a host reach → reject.
    if (!source.startsWith("/") && !source.startsWith(".")) return;
    if (isUnderRoot(source, gitCloneRoot)) {
      // The checkout is what gets built and what the validated render points at: a workload must not be able to rewrite it.
      if (!bindIsReadOnly(v)) violate("host-bind", `writable bind of the checkout (${source}); mount it read-only (:ro) or copy the files into the image`);
      return;
    }
    violate("host-bind", `bind of a path outside the build directory (${source})`);
  }
  // Remember every bind that lands inside the app's data folder: no bind may sit INSIDE another one (see assertNoNestedBinds).
  if (opts.dataRoot && BINDS && !gitCloneRoot) {
    const abs = posix.isAbsolute(source) ? posix.normalize(source.replace(/\/{2,}/g, "/")) : posix.join(opts.dataRoot, source);
    if (isUnderRoot(abs, opts.dataRoot)) BINDS.push(abs);
  }
  // Deploy time (the app's data folder is known). The data folder itself lives under /etc/tugra, which the sensitive-path
  // rule below would refuse, so a bind INSIDE it is decided here first: allowed, except the files the hub manages there.
  if (opts.dataRoot && posix.isAbsolute(source) && isUnderRoot(source, opts.dataRoot)) {
    const rel = posix.relative(opts.dataRoot, posix.normalize(source.replace(/\/{2,}/g, "/")));
    if (rel === "" || DATA_ROOT_RESERVED(rel.split("/")[0])) violate("host-bind", `bind of the app's managed files (${source})`);
    return;
  }
  if (isSensitivePath(source) && !allow(`bind:${source}`)) violate("host-bind", `bind of sensitive host path ${source}`);
  // Anywhere else on the host is reached only with the instance owner's per-app override.
  if (opts.dataRoot && !opts.allowHostBinds && posix.isAbsolute(source) && !allow(`bind:${source}`)) {
    violate("host-bind", `host bind ${source} (outside the app's data folder ${opts.dataRoot}; the instance owner can allow host binds for this app)`);
  }
}

const SAFE_SECURITY_OPT: RegExp[] = [
  /^no-new-privileges(?:\s*[:=]\s*(?:true|false))?$/i,
  /^label\s*[:=]\s*(?:user|role|type|level):[A-Za-z0-9_.:-]+$/i,
  /^apparmor\s*[:=]\s*docker-default$/i,
];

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
    if (!isUnderRoot(build, gitCloneRoot)) violate("host-bind", `build context outside the build directory (${build})`);
    return;
  }
  if (typeof build !== "object" || Array.isArray(build)) {
    violate("unknown-key", "build (unexpected shape)");
    return;
  }
  const b = build as Record<string, unknown>;
  const ctx = b.context;
  if (typeof ctx === "string" && ctx !== "" && !isUnderRoot(ctx, gitCloneRoot)) {
    violate("host-bind", `build context outside the build directory (${ctx})`);
  }
  // The Dockerfile is opened by compose on the agent: absolute, or relative to the context, it must stay in the checkout.
  if (typeof b.dockerfile === "string" && b.dockerfile !== "") {
    const df = b.dockerfile;
    if (hasInterpolation(df)) violate("build-escape", `build.dockerfile uses variable interpolation (${df})`);
    const resolved = posix.isAbsolute(df) ? df : posix.join(typeof ctx === "string" && ctx !== "" ? ctx : gitCloneRoot, df);
    if (!isUnderRoot(resolved, gitCloneRoot)) violate("host-bind", `build.dockerfile outside the build directory (${df})`);
  }
  // The build keys are an allowlist too (compose-spec `build`): `privileged` / `entitlements` grant the builder
  // `security.insecure` / `network.host` (a RUN step that escapes to the host), and a `type=local` cache import or
  // export reads / writes a host directory. Anything unreviewed is rejected.
  for (const k of Object.keys(b)) {
    if (!ALLOWED_BUILD_KEYS.has(k) && !isExtensionKey(k) && !["secrets", "ssh", "additional_contexts"].includes(k)) {
      violate("unknown-key", `unknown build key "${showKey(k)}" (only reviewed compose-spec build keys are accepted)`);
    }
  }
  // Build OUTPUT names belong to the hub: compose names an untagged build `<project>-<service>` (project = tugra_<appId>), which
  // is app-scoped. A tenant `tags` entry (or an `image:` on the service, checked in checkService) could instead overwrite the
  // local tag another app or the platform runs.
  if (toArray(b.tags).length > 0) violate("image-tag", "build.tags (a build tag chosen by a tenant can overwrite another app's image tag)");
  if (isTrue(b.privileged)) violate("privileged", "build.privileged (insecure build entitlement)");
  if (toArray(b.entitlements).length > 0) violate("build-escape", "build.entitlements (insecure build entitlement)");
  for (const k of ["cache_from", "cache_to"] as const) {
    for (const e of toArray(b[k])) {
      if (/type\s*=\s*local/i.test(typeof e === "string" ? e : JSON.stringify(e))) violate("build-escape", `build.${k} of type local (host directory)`);
    }
  }
  if (b.secrets != null) violate("build-escape", "build.secrets (host build-secret mount)");
  if (b.ssh != null) violate("build-escape", "build.ssh (host ssh-agent forwarding)");
  if (b.additional_contexts != null) violate("build-escape", "build.additional_contexts (host/arbitrary context)");
  if (isDangerousNamespace(b.network)) violate("build-escape", "build.network host");
}

/** A label key: printable ASCII (and the space, which both languages trim alike). */
const PRINTABLE_LABEL_KEY = /^[\x20-\x7e]*$/;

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
function checkServiceLabels(svc: Record<string, unknown>, gitCloneRoot: string | null, allowProxyLabels = false): void {
  const deploy = svc.deploy && typeof svc.deploy === "object" && !Array.isArray(svc.deploy) ? (svc.deploy as Record<string, unknown>) : {};
  for (const key of [...composeLabelKeys(svc.labels), ...composeLabelKeys(deploy.labels)]) {
    // A pasted/stored compose is checked BEFORE compose interpolates it, so `"${P:-traefik.}x=1"` would build a
    // reserved key the check below never sees. The KEY must be literal (values stay free: `${VAR}` is legitimate).
    // A rendered git stack has no interpolation left, so it is not subject to this.
    if (!gitCloneRoot && hasInterpolation(key)) violate("reserved-label", `label key "${key.trim()}" uses variable interpolation (a label key must be literal)`);
    // Docker and Traefik read the key in Go: only printable ASCII, where Go's case rules and JavaScript's agree (reserved-names.ts)
    if (!PRINTABLE_LABEL_KEY.test(key)) violate("name-grammar", "name not accepted: a service label key is not plain ASCII (printable ASCII only)");
    const ns = reservedLabelNamespace(key);
    // traefik.* only, and only with the instance owner's opt-in for this app: tugra.* and com.docker.* stay reserved
    if (ns && !(ns === "traefik." && allowProxyLabels)) violate("reserved-label", `service label "${key.trim()}" is in the reserved ${ns}* namespace`);
  }
}

/** Lifecycle hooks (`post_start` / `pre_stop`) run a command INSIDE the service container (`docker exec`), so by default
 *  they confer nothing the service itself does not have. Two per-hook knobs break that: `privileged: true` (an exec
 *  with every capability: an escape on a non-privileged service) and an explicit root `user` (a root exec the service
 *  was configured NOT to run as). Decided conservatively: both are rejected, as is any key we have not reviewed. A hook
 *  that sets neither runs as the service's own user, unprivileged, and is allowed. */
function checkHooks(key: "post_start" | "pre_stop", v: unknown, gitCloneRoot: string | null): void {
  if (v == null) return;
  if (!Array.isArray(v)) {
    violate("unknown-key", `${key} (expected a list of hooks)`);
    return;
  }
  for (const hook of v) {
    if (!hook || typeof hook !== "object" || Array.isArray(hook)) {
      violate("unknown-key", `${key} (unexpected hook shape)`);
      continue;
    }
    const h = hook as Record<string, unknown>;
    for (const k of Object.keys(h)) {
      if (!["command", "user", "privileged", "working_dir", "environment"].includes(k) && !isExtensionKey(k)) {
        violate("unknown-key", `${key} hook key "${showKey(k)}" (not reviewed)`);
      }
    }
    if (isTrue(h.privileged)) violate("privileged", `${key} hook with privileged: true`);
    if (h.user != null) {
      const u = String(h.user).trim();
      // A pasted compose is checked before interpolation: `user: ${U}` could render to root.
      if (!gitCloneRoot && hasInterpolation(u)) violate("unknown-key", `${key} hook user uses variable interpolation (it must be literal)`);
      if (/^(root|0+)(:|$)/i.test(u)) violate("unknown-key", `${key} hook running as root`);
    }
  }
}

/** `develop` only matters to `docker compose watch`, which Tugra never runs, so it is inert for `up`. It is still
 *  policed so it cannot become a host read/exec primitive the day that changes: `sync+exec` / `exec` run commands, and a
 *  watched `path` is a host directory copied into the container (same sensitive-path rule as a bind source). */
function checkDevelop(dev: unknown, gitCloneRoot: string | null): void {
  if (dev == null) return;
  if (typeof dev !== "object" || Array.isArray(dev)) violate("unknown-key", "develop (unexpected shape)");
  const watch = (dev as { watch?: unknown }).watch;
  for (const w of toArray(watch)) {
    if (!w || typeof w !== "object" || Array.isArray(w)) continue;
    const e = w as Record<string, unknown>;
    if (e.exec != null || String(e.action ?? "").toLowerCase() === "sync+exec") violate("other", "develop.watch exec (runs a command)");
    if (typeof e.path === "string") {
      if (gitCloneRoot ? !isUnderRoot(e.path, gitCloneRoot) : isSensitivePath(e.path)) {
        violate("host-bind", `develop.watch path ${e.path}`);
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
      if (isTrue(svc.use_api_socket)) violate(...REJECTED_SERVICE_KEYS.use_api_socket);
      continue;
    }
    if (key === "build" && gitCloneRoot) continue; // validated by checkBuild
    const reason = Object.prototype.hasOwnProperty.call(REJECTED_SERVICE_KEYS, key) ? REJECTED_SERVICE_KEYS[key] : null;
    if (reason) {
      if (svc[key] == null) continue; // an explicit null/empty key is inert (keeps the previous `!= null` semantics)
      violate(...reason);
      continue;
    }
    if (!ALLOWED_SERVICE_KEYS.has(key)) violate("unknown-key", `unknown service key "${showKey(key)}" (only reviewed compose-spec keys are accepted)`);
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
      violate(...REJECTED_TOP_LEVEL_KEYS[key]);
      continue;
    }
    violate("unknown-key", `unknown top-level key "${showKey(key)}" (only version, name, services, networks, volumes and x-* are accepted)`);
  }
}

/**
 * Every name a service hands Docker, judged on ONE grammar (reserved-names.ts): the SERVICE NAME (an alias on every network it joins),
 * `hostname`, `container_name`, the aliases it asks for on a network and both halves of its `links` are names other containers resolve,
 * so each must be a plain name AND not a reserved one; `domainname`, `dns_search`, the hosts of `extra_hosts`, the networks it joins
 * and `network_mode` only shape the service itself, but must still be plain names, so that nothing outside the grammar (where Go's
 * Unicode rules and JavaScript's part ways) reaches Compose at all.
 * A reserved name starts the message with "reserved name:", a name outside the grammar with "name not accepted:" (both policy rules are
 * never excusable). Neither message repeats the value: on the resolved model it can come from a variable (see compose-effective scrubbing). On the raw text of a stored compose a `${VAR}` value is left to the resolved model the hub builds and judges at every
 * deploy (`final` is false); on that model, and on a rendered git stack, every value is final.
 */
function checkServiceNames(service: string, svc: Record<string, unknown>, final: boolean): void {
  const deferred = (v: unknown): boolean => !final && typeof v === "string" && hasInterpolation(v);
  const answer = (field: string, v: unknown): void => {
    if (v == null || deferred(v)) return;
    const problem = tenantNameProblem(v);
    if (problem === "reserved") violate("reserved-name", `reserved name: ${field} (${RESERVED_NAME_WHY})`);
    else if (problem) violate("name-grammar", `name not accepted: ${field} (${PLAIN_NAME_WHY})`);
  };
  const plain = (field: string, v: unknown): void => {
    if (v == null || deferred(v)) return;
    if (!isPlainName(v)) violate("name-grammar", `name not accepted: ${field} (${PLAIN_NAME_WHY})`);
  };
  const where = `service "${showKey(showName(service))}"`;
  answer("service name", service);
  answer(`${where} hostname`, svc.hostname);
  answer(`${where} container_name`, svc.container_name);
  const nets = svc.networks;
  if (nets && typeof nets === "object" && !Array.isArray(nets)) {
    for (const [net, conf] of Object.entries(nets as Record<string, unknown>)) {
      plain(`${where} network`, net);
      // The proxy network (attached by the hub's override) has a fixed address for the proxy (proxy-network.ts): a service may join it
      // through the override, never pick its own address there (it could sit on the proxy's while the proxy restarts).
      if (conf && typeof conf === "object" && !Array.isArray(conf) && RESERVED_CONTAINER_NAME.test(net.trim())) {
        for (const k of ["ipv4_address", "ipv6_address", "link_local_ips"]) {
          if ((conf as Record<string, unknown>)[k] != null) violate("foreign-network", `${where} sets ${k} on the Tugra-managed network "${showKey(showName(net))}" (addresses there are Tugra's to give)`);
        }
      }
      const aliases = conf && typeof conf === "object" && !Array.isArray(conf) ? (conf as { aliases?: unknown }).aliases : undefined;
      for (const a of toArray(aliases)) answer(`${where} network alias on "${showKey(showName(net))}"`, a);
    }
  } else for (const net of toArray(nets)) plain(`${where} network`, net);
  for (const l of toArray(svc.links)) {
    if (deferred(l)) continue;
    const halves = linkNames(l);
    if (halves.length === 0 || halves.length > 2) violate("name-grammar", `name not accepted: ${where} link (a link is service or service:alias)`);
    for (const h of halves) answer(`${where} link`, h);
  }
  plain(`${where} domainname`, svc.domainname);
  for (const d of toArray(svc.dns_search)) if (d !== ".") plain(`${where} dns_search`, d);
  const hosts = svc.extra_hosts;
  const hostNames =
    hosts && typeof hosts === "object" && !Array.isArray(hosts)
      ? Object.keys(hosts as Record<string, unknown>)
      : toArray(hosts).map((e) => {
          const t = String(e);
          const cut = t.includes("=") ? t.indexOf("=") : t.indexOf(":");
          return cut === -1 ? t : t.slice(0, cut);
        });
  for (const h of hostNames) plain(`${where} extra_hosts host`, h);
  // `network_mode` is a mode (`none`, `host`, `bridge`), `service:<name>` or `container:<name>`: the name part must be plain too
  if (typeof svc.network_mode === "string" && !deferred(svc.network_mode)) {
    const m = /^(service|container):(.*)$/.exec(svc.network_mode);
    plain(`${where} network_mode`, m ? m[2] : svc.network_mode);
  }
}

function checkService(name: string, svc: Record<string, unknown>, gitCloneRoot: string | null, opts: SafeComposeOpts = {}): void {
  const allow = allowFor(name, opts);
  if (isTrue(svc.privileged) && !allow("privileged")) violate("privileged", "privileged: true");
  checkServiceLabels(svc, gitCloneRoot, opts.allowProxyLabels === true);
  if (!gitCloneRoot) {
    // Same bypass for the reserved container-name prefix: `container_name: "${N:-tugra-hub}"`.
    if (typeof svc.container_name === "string" && hasInterpolation(svc.container_name)) {
      violate("interpolation", `container_name "${svc.container_name}" uses variable interpolation (it must be literal)`);
    }
    // `label_file` / `env_file` read a host file the label/volume gates never see (a rendered git stack inlines both).
    if (svc.label_file != null) violate("host-file-read", "label_file (labels read from a host file)");
    checkEnvFile(svc.env_file, opts.dataRoot);
  }
  // container_name with the reserved prefix is judged with the other names (never excusable: the container NAME is what Docker's DNS answers)
  checkServiceNames(name, svc, gitCloneRoot !== null || !!opts.dataRoot);
  if (isDangerousNamespace(svc.network_mode) && !allow(`network_mode:${String(svc.network_mode).trim().toLowerCase()}`)) violate("host-namespace", "network_mode host/container");
  // `network_mode: <name>` joins ANY existing docker network by name (tugra-proxy, another tenant's, the panel's).
  if (svc.network_mode != null && !isDangerousNamespace(svc.network_mode) && String(svc.network_mode).trim().toLowerCase() !== "none" && !allow(`network_mode:${String(svc.network_mode).trim().toLowerCase()}`)) {
    // `bridge` / `default` are the daemon-wide default bridge, shared by every container on the host (and by every team):
    // ordinary services live on the app's own project network instead.
    violate("foreign-network", "network_mode joins a shared or named network (only none is accepted; ordinary services use the app's own project network, other apps are reached through a network grant)");
  }
  if (isDangerousNamespace(svc.pid) && !allow(`pid:${String(svc.pid).trim().toLowerCase()}`)) violate("host-namespace", "pid host/container");
  if (isDangerousNamespace(svc.ipc) && !allow(`ipc:${String(svc.ipc).trim().toLowerCase()}`)) violate("host-namespace", "ipc host/container");
  if (isDangerousNamespace(svc.userns_mode) && !allow(`userns_mode:${String(svc.userns_mode).trim().toLowerCase()}`)) violate("host-namespace", "userns_mode host");
  if (isDangerousNamespace(svc.uts) && !allow(`uts:${String(svc.uts).trim().toLowerCase()}`)) violate("host-namespace", "uts host");
  // `cgroup: host` (--cgroupns=host) is the sixth namespace join — exposes the host cgroup hierarchy
  // and is the precondition for the cgroup-v1 release_agent escape. Distinct from `cgroup_parent`.
  if (isDangerousNamespace(svc.cgroup) && !allow(`cgroup:${String(svc.cgroup).trim().toLowerCase()}`)) violate("host-namespace", "cgroup host");
  if (svc.cgroup_parent != null && !allow(`cgroup_parent:${String(svc.cgroup_parent)}`)) violate("host-namespace", "cgroup_parent");
  for (const d of toArray(svc.devices)) if (!allow(`device:${typeof d === "string" ? d : JSON.stringify(d)}`)) violate("host-device", "devices (host device passthrough)");
  // device_cgroup_rules rewrites the container's device-cgroup allowlist; with Docker's default
  // CAP_MKNOD a rule like "a *:* rwm" / "b 8:0 rwm" lets the container mknod + read the host's raw disk.
  for (const r of toArray(svc.device_cgroup_rules)) if (!allow(`device_cgroup_rule:${String(r)}`)) violate("host-device", "device_cgroup_rules (host device access)");
  checkServiceKeys(svc, gitCloneRoot);
  if (typeof svc.image === "string" && foreignOwnedImage(svc.image, appIdOfProject(opts.project))) {
    violate("owned-image", `image "${showKey(svc.image)}" is a Tugra-owned image namespace (the private local image of the hub or of another app)`);
  }
  if (gitCloneRoot) checkBuild(svc.build, gitCloneRoot);
  // A service that BUILDS must not name its image: `up --build` tags the result with that name in the daemon-wide image store.
  if (gitCloneRoot && svc.build != null && typeof svc.image === "string" && svc.image !== "" && !allow(`image_tag:${svc.image}`)) {
    violate("image-tag", "image name on a service that builds (an image tag chosen by a tenant can overwrite another app's image); remove image: and let the hub name the build");
  }
  for (const c of toArray(svc.cap_add)) {
    const cap = String(c).toUpperCase().replace(/^CAP_/, "");
    // raw sockets come back only with the instance owner's opt-in for the app (`allowHostBinds` carries it), see net-raw.ts
    if (cap === "NET_RAW" && opts.allowHostBinds) continue;
    if (!SAFE_CAPS.has(cap) && !allow(`cap_add:${cap}`)) {
      violate("dangerous-cap", cap === "NET_RAW" ? "cap_add of NET_RAW (raw sockets are dropped from every container; only the instance owner can allow them for an app)" : "cap_add of a non-allowlisted capability");
    }
  }
  for (const o of toArray(svc.security_opt)) {
    // An ALLOWLIST: seccomp / apparmor profiles are read from a file on the agent (seccomp=<path>) or select an arbitrary
    // host profile, `unconfined` / `label:disable` unmask the kernel. Only these are accepted.
    const v = String(o).trim();
    if (!SAFE_SECURITY_OPT.some((re) => re.test(v)) && !allow(`security_opt:${v}`)) violate("security-opt", "security_opt (only no-new-privileges, SELinux label user/role/type/level and the default AppArmor profile are accepted)");
  }
  for (const v of toArray(svc.volumes)) checkVolume(v, gitCloneRoot, opts, allow);
  if (!opts.allowHostBinds) checkLogging(svc.logging);
}

/** `logging:` see log-driver-safety.ts. */
function checkLogging(logging: unknown): void {
  if (logging == null) return;
  if (typeof logging !== "object" || Array.isArray(logging)) return violate("unknown-key", "logging (unexpected shape)");
  const { driver, options } = logging as { driver?: unknown; options?: unknown };
  const names = options && typeof options === "object" ? (Array.isArray(options) ? options.map((o) => String(o).split("=")[0]) : Object.keys(options)) : [];
  const problem = (driver == null || driver === "" ? null : logDriverProblem(String(driver))) ?? names.map(logOptionProblem).find(Boolean);
  if (problem) violate("log-driver", problem);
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
    doc = parseComposeYaml(compose);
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

/**
 * The EXCEPTIONS a catalog template legitimately needs, derived from the catalog's own compose (never from anything a client
 * sent): the policy is run over it in collect mode and every excusable violation (docker.sock bind, `privileged`, a NET_ADMIN
 * cap, a host namespace, a host bind outside the app's data folder, a device, a security_opt) is recorded as
 * `<service>|<directive>:<value>`. A hub-verified template app is excused exactly these and nothing else; a violation that is
 * not excusable (a reserved label, an unknown key, an external network...) is not collected and still fails the template.
 */
export function collectTemplateExceptions(catalogCompose: string): string[] {
  const collect: string[] = [];
  try {
    assertSafeCompose(catalogCompose, { collect, dataRoot: "/etc/tugra/compose/template", allowHostBinds: false });
  } catch {
    /* a non-excusable violation in the template itself: whatever was collected before it is all that can be excused */
  }
  return [...new Set(collect)].sort();
}

/** Does this exception hand over the server (a container engine's socket, `privileged`, a host namespace, a strong capability)? A plain host file
 *  or folder a template names (`/etc/localtime`) and NET_ADMIN, which stays inside the container's own network, do not. */
export const exceptionGivesHost = (exception: string): boolean => !/^[^|]*\|(?:bind:(?!.*\.sock$)|cap_add:NET_ADMIN$)/.test(exception);

/** Does a catalog template hand over the server? What installs, copies or runs commands in such an app takes the `terminal` permission. */
export const templateGivesHost = (catalogCompose: string | undefined): boolean => !!catalogCompose && collectTemplateExceptions(catalogCompose).some(exceptionGivesHost);

/** Options for assertSafeCompose. */
export interface SafeComposeOpts {
  /** TEMPLATE EXCEPTIONS (see collectTemplateExceptions): `<service>|<directive>:<value>` entries a hub-verified catalog
   *  template legitimately carries (its docker.sock bind, its `privileged`, a NET_ADMIN cap...). A violation is excused only
   *  when its exact service + directive + value is listed; everything else is refused as for any tenant compose. */
  exceptions?: ReadonlySet<string>;
  /** COLLECT mode (used on a catalog template to derive its exceptions): excusable violations are recorded here instead of thrown. */
  collect?: string[];
  /** Compose project name (`tugra_<appId>`). In git mode the rendered config names every network and volume
   *  `<project>_<key>`; any other name is a reach into somebody else's resource. */
  project?: string | null;
  /** The app's own data folder (the Tugra-managed compose dir). When set (deploy time), a host bind outside it is refused
   *  unless `allowHostBinds` (the instance owner's per-app override) is set. */
  dataRoot?: string | null;
  /** Instance-owner override (`allowPrivilegedDockerOptions`): host binds outside the data folder are accepted. */
  allowHostBinds?: boolean;
  /** Instance-owner override (`allowProxyLabels`): the service's own `traefik.*` labels are accepted (its routing is the owner's call). */
  allowProxyLabels?: boolean;
  /** Hub-managed networks this app was granted (its `networks` setting): the only external networks a compose may name. */
  hubNetworks?: readonly string[];
  /** Repositories other projects have a registry login for (private-images.ts, deploy time): no volume from an image of theirs. */
  foreignImageRepos?: readonly string[];
  /** Volume names this app keeps from before Tugra held its compose (a stack converted from one adopted in place: its data stays in the
   *  volumes it always had). Recorded by the hub, never sent by a client; empty for every other app. Only exactly these names, only on a
   *  local volume (not external, no driver or driver options), and never a reserved Tugra name. */
  keptVolumeNames?: readonly string[];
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
    doc = parseComposeYaml(compose);
  } catch {
    throw new BadRequestException("compose override is not valid YAML");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new BadRequestException("compose override must be a compose mapping");
  }
  // Top-level key gate FIRST: a compose that carries `include` / `models` / an unknown key is not validated further.
  checkTopLevelKeys(doc as Record<string, unknown>);
  const services = (doc as { services?: unknown }).services;
  BINDS = opts.dataRoot && !gitCloneRoot ? [] : null;
  if (services && typeof services === "object" && !Array.isArray(services)) {
    for (const [svcName, svc] of Object.entries(services)) {
      if (svc && typeof svc === "object" && !Array.isArray(svc)) checkService(svcName, svc as Record<string, unknown>, gitCloneRoot, opts);
    }
  }
  if (BINDS) assertNoNestedBinds();
  BINDS = null;
  checkTopLevelResources(doc as Record<string, unknown>, gitCloneRoot, opts);
}

/**
 * Top-level `networks` and `volumes` are OWNED BY THE APP. Compose names them `<project>_<key>`, which keeps them inside
 * the app's own namespace; a tenant file that says `external: true`, pins an explicit `name:`, or picks a `driver` /
 * `driver_opts` steps out of it - onto the agent's own state volume, another app's data, a Tugra network, a host bind
 * disguised as a volume. So none of those are accepted. The one exception is a network the hub itself granted the app
 * (`hubNetworks`: the `svc-*` link networks of its `networks` setting) referenced as `external: true` under its own name;
 * the proxy network is attached by the hub's override, never by the tenant file. In git mode the RENDERED config carries
 * an explicit `name: <project>_<key>` on everything: exactly that name is the expected value.
 */
function checkTopLevelResources(doc: Record<string, unknown>, gitCloneRoot: string | null, opts: SafeComposeOpts): void {
  const grants = new Set(opts.hubNetworks ?? []);
  const kept = new Set(opts.keptVolumeNames ?? []);
  const expected = (key: string): string | null => (gitCloneRoot && opts.project ? `${opts.project}_${key}` : null);
  const nameOk = (name: string, key: string): boolean => {
    const exp = expected(key);
    // A rendered git stack's own `<project>_<key>`; without a project to compare against (a bare unit call) any name that
    // is not a reserved / host one is the renderer's.
    return exp !== null ? name === exp : false;
  };
  const resources = (kind: "networks" | "volumes"): [string, Record<string, unknown>][] => {
    const top = doc[kind];
    if (!top || typeof top !== "object" || Array.isArray(top)) return [];
    return Object.entries(top as Record<string, unknown>).map(([k, raw]) => [k, raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}]);
  };
  const allowedKeys = {
    networks: new Set(["name", "external", "driver", "driver_opts", "ipam", "internal", "enable_ipv6", "attachable", "labels"]),
    volumes: new Set(["name", "external", "driver", "driver_opts", "labels"]),
  };
  for (const kind of ["networks", "volumes"] as const) {
    for (const [key, entry] of resources(kind)) {
      for (const k of Object.keys(entry)) {
        if (!allowedKeys[kind].has(k) && !isExtensionKey(k)) violate("other", `${kind}.${showKey(key)}: unknown key "${showKey(k)}"`);
      }
      for (const lk of composeLabelKeys(entry.labels)) {
        if (!PRINTABLE_LABEL_KEY.test(lk)) violate("name-grammar", `name not accepted: a ${kind === "networks" ? "network" : "volume"} label key is not plain ASCII (printable ASCII only)`);
        const ns = reservedLabelNamespace(lk);
        if (ns) violate("reserved-label", `${kind === "networks" ? "network" : "volume"} label "${lk.trim()}" is in the reserved ${ns}* namespace`);
      }
      const ext = entry.external;
      const extObj = ext && typeof ext === "object" && !Array.isArray(ext) ? (ext as Record<string, unknown>) : null;
      const external = extObj !== null || (ext != null && isTrue(ext));
      const explicitName = typeof entry.name === "string" ? entry.name.trim() : typeof extObj?.name === "string" ? String(extObj.name).trim() : null;
      const driver = entry.driver;
      const opts2 = entry.driver_opts;
      const what = `${kind === "networks" ? "network" : "volume"} "${showKey(key)}"`;
      const foreign = kind === "networks" ? "foreign-network" : "foreign-volume";
      if (explicitName !== null && explicitName.toLowerCase() === "host") violate("host-namespace", "attaching to the host network");
      if (kind === "networks" && external) {
        // Only a hub grant, under its own name, is a legitimate external network.
        const effective = explicitName ?? key;
        if (hasInterpolation(effective)) violate("foreign-network", `network name "${effective}" uses variable interpolation (it must be literal)`);
        if (effective.toLowerCase() === "host") violate("host-namespace", "attaching to the host network");
        if (RESERVED_CONTAINER_NAME.test(effective)) violate("foreign-network", `attaching to a Tugra-managed network (${effective})`);
        if (!grants.has(effective) || (explicitName !== null && explicitName !== key && !grants.has(explicitName))) {
          violate("foreign-network", `external ${what} (${effective}): only networks granted to this app in its networks setting can be joined`);
        }
        if (driver != null || (opts2 != null && Object.keys(opts2 as object).length > 0)) violate("foreign-network", `driver settings on the granted ${what}`);
        continue;
      }
      if (kind === "networks") {
        for (const range of networkSubnets(entry)) {
          if (!gitCloneRoot && !opts.dataRoot && typeof range === "string" && hasInterpolation(range)) continue; // judged on the resolved text
          const problem = subnetProblem(range);
          if (problem) violate("network-address", `address range on ${what}: ${problem}`);
        }
      }
      if (external) violate(foreign, `external ${what} (a volume must belong to this app; named volumes get the app's own project prefix)`);
      if (explicitName !== null && !gitCloneRoot && hasInterpolation(explicitName)) {
        violate(kind === "networks" ? "foreign-network" : "interpolation", `${kind === "networks" ? "network" : "volume"} name "${explicitName}" uses variable interpolation (it must be literal)`);
      }
      if (explicitName !== null && RESERVED_CONTAINER_NAME.test(explicitName) && !nameOk(explicitName, key)) {
        violate(foreign, `attaching to a Tugra-managed ${kind === "networks" ? "network" : "volume"} (${explicitName})`);
      }
      // a name the hub recorded as kept by this app (its own data from before Tugra held its compose) on a plain local volume
      const keptName = kind === "volumes" && explicitName !== null && kept.has(explicitName) && driver == null && (opts2 == null || Object.keys(opts2 as object).length === 0);
      if (explicitName !== null && !nameOk(explicitName, key) && !keptName) {
        violate(foreign, `explicit name "${showKey(explicitName)}" on ${what} (resource names are allocated per app; remove name:)`);
      }
      if (typeof driver === "string" && driver !== (kind === "volumes" ? "local" : "bridge")) violate(foreign, `driver "${showKey(driver)}" on ${what}`);
      if (driver != null && typeof driver !== "string") violate(kind === "networks" ? "foreign-network" : "other", `driver on ${what}`);
      if (opts2 != null && (typeof opts2 !== "object" || Object.keys(opts2 as object).length > 0)) {
        violate(foreign, `driver_opts on ${what} (a volume driver option can bind any host path)`);
      }
    }
  }
}

/** Binds of ONE compose that are the same path, or sit inside each other. A container that can write its bind can replace a
 *  directory below it with a symlink, and a sibling bind whose source was that directory would then be resolved by the
 *  daemon to wherever the symlink points - on its next start, long after the deploy-time check. */
let BINDS: string[] | null = null;
function assertNoNestedBinds(): void {
  const all = [...new Set(BINDS ?? [])].sort();
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (all[j].startsWith(`${all[i]}/`)) violate("host-bind", "nested bind: one host bind sits inside another (a container could swap the inner directory for a symlink); bind the outer folder once");
    }
  }
}

function disallowed(what: string): BadRequestException {
  return new BadRequestException(`compose override contains a disallowed directive: ${what}`);
}

// REPORT MODE. A deploy refuses at the first violation (the historical behaviour, and what every caller of
// assertSafeCompose gets). The impact analysis and the per-app enforcement decision need ALL of them, classified: they run
// the very same checks with a collector set, so there is one engine and one set of rules, not a second copy that can drift.
let COLLECTOR: Violation[] | null = null;
function violate(rule: RuleId, what: string): void {
  if (COLLECTOR) {
    COLLECTOR.push(violationOf(rule, what));
    return;
  }
  throw disallowed(what);
}

/** Every violation of the compose policy, classified (never throws on a violation; a YAML that cannot be read is one). */
export function evaluateComposePolicy(compose: string, opts: SafeComposeOpts = {}): Violation[] {
  const out: Violation[] = [];
  const prev = COLLECTOR;
  COLLECTOR = out;
  try {
    assertSafeCompose(compose, { ...opts, collect: undefined });
  } catch (e) {
    if (e instanceof BadRequestException) out.push({ rule: "invalid-yaml", severity: "warning", field: "compose", message: e.message, fix: "Fix the YAML so it parses as a compose mapping." });
    else throw e;
  } finally {
    COLLECTOR = prev;
  }
  return out;
}
