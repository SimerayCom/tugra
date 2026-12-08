/**
 * Pure fit checks of the app-move preflight: given what the two hosts' fit probes read (move-preflight-probe.ts), decide what the move
 * would trip over LATER, before anything stops. No I/O, no DI. The rule is the preflight's own: a probe that failed or could not be read is
 * a blocker, never "assume OK"; every finding has a stable code and structured details the web turns into text.
 *
 * What it decides: agent version and Docker engine version (80, 85), the tools the move scripts use (86), whether the target can reach the
 * hub and the registries (32, a stateless firewall shows up as a timeout), whether a registry still serves an image or the host can run it
 * (MinIO, 44), whether the image the app RUNS can travel (43) and, if not, whether the app can be built again (38, 47, 48), and whether the
 * target can issue a DNS-01 certificate (69).
 */
import { compareVersions, parseVersion } from "@tugra/shared";
import type { FitProbe, GitCheck } from "./move-preflight-probe";

/** The oldest agent that runs a move's scripts from a private file (the probe and the part scripts outgrow a command line). */
export const MOVE_MIN_AGENT_VERSION = "0.1.0-beta.78";
/** `docker run --mount`, `--pull=never` and `docker manifest inspect` (all used by the move scripts) need this engine. */
export const MOVE_MIN_DOCKER_VERSION = "20.10.0";
/** Tools beyond the app move probe's own list that its scripts run (in the agent's context). */
export const MOVE_EXTRA_TOOLS = ["gunzip", "awk", "base64", "mktemp"] as const;

export type Side = "source" | "target";

export interface FitFinding {
  kind: "blocker" | "warning";
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface FitServer {
  id: string;
  name: string;
  online: boolean;
  /** undefined = not supplied (the check is skipped); null = the server never reported one (a blocker). */
  agentVersion?: string | null;
  /** The architecture the hub recorded for the host (a fallback when the probe could not tell). */
  arch: string | null;
  /** The server holds DNS-01 credentials (a DNS provider + its token). */
  dns01: boolean;
}

export interface FitApp {
  name: string;
  source: "IMAGE" | "GIT" | "COMPOSE";
  /** A plain GIT app built on its deploy server: the move carries the image it runs, else builds the commit it runs. */
  prebuildEligible: boolean;
  /** The commit the app runs now, or null. */
  pinSha: string | null;
  gitBranch: string | null;
  /** The app has credentials stored for its repository (a token, a git source or an SSH key). */
  hasGitCredentials: boolean;
  /** Registry images the target has to pull (tugra-owned local images and private-registry images excluded). */
  registryRefs: string[];
  /** Tugra-owned local images (`localhost/tugra-exact/...`) the app runs. */
  localRefs: string[];
  /** The app needs a DNS-01 certificate (wildcard or per-host DNS-01). */
  needsDns01: boolean;
}

/** What the service read about the build source. `skipped` = nothing to ask (the running image travels); `failed` = the check could not run. */
export type GitFit = { state: "skipped" } | { state: "failed" } | { state: "read"; check: GitCheck };

export interface FitFacts {
  server: Record<Side, FitServer>;
  probe: Record<Side, FitProbe | null>;
  /** A fit probe was attempted on that side and gave nothing usable. */
  failed: Record<Side, boolean>;
  git: GitFit;
  /** Extra tools each side must have (MOVE_EXTRA_TOOLS plus `git` for a Git app on the target, `gpg` for a project's databases). */
  needTools: Record<Side, readonly string[]>;
  maxImageBytes: number;
  /** The move runner carries a registry image the registry no longer serves (false until it does). */
  carryRegistryImages: boolean;
  /** Inside a live move (the runner's PRECHECK re-run): only the host checks run; image, registry and git were decided at the start. */
  live: boolean;
}

export interface FitResult {
  findings: FitFinding[];
  /** Tools missing per side (merged by the caller into its own `no_tool` blocker). */
  missingTools: Record<Side, string[]>;
  /** What happens to the app's image: `carry` = the running image travels, `build` = built again, `pull` = the target pulls it, `none` = nothing known. */
  image: { mode: "carry" | "build" | "pull" | "none"; sizeBytes: number | null };
}

const MESSAGES: Record<string, string> = {
  agent_version_too_old: "The agent on this server is older than a move needs.",
  docker_too_old: "The Docker engine on this server is older than a move needs, or its version could not be read.",
  target_unreachable: "The target server cannot reach a service the move needs.",
  image_not_pullable: "A registry no longer serves an image the app needs.",
  arch_mismatch: "An image cannot run on the target server's CPU architecture.",
  registry_unverified: "Could not check whether a registry still serves an image.",
  image_too_large: "The image the app runs is larger than a move carries, and the app cannot be built again.",
  git_branch_missing: "The app's branch no longer exists in its repository.",
  git_auth_failed: "The stored access to the app's repository was rejected.",
  git_repo_missing: "The app's repository was not found.",
  git_commit_missing: "The commit the app runs is no longer in its repository.",
  git_unverified: "Could not check the app's repository.",
  dns01_unavailable: "The app needs a DNS-01 certificate and the target server has no DNS provider credentials.",
  image_will_be_built: "The image the app runs cannot travel; the new server builds it again.",
  image_carried: "A registry no longer serves this image; the copy on the old server travels with the move.",
  running_image_carried: "The image the app runs travels as it is; nothing is built again.",
  docker_version_skew: "The two servers run different Docker major versions; the carried image is loaded by the newer or older engine.",
  fit_probe_failed: "A server's fit check failed or gave unusable output.",
};

const msg = (code: string): string => MESSAGES[code] ?? code;

/** Docker prints `27.3.1`, `20.10.24`, `29.0.0-rc.1` or just `20.10`: pad it so it parses as a version. */
export function parseEngineVersion(v: string | null | undefined): ReturnType<typeof parseVersion> {
  if (!v) return null;
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?(-[0-9A-Za-z.-]+)?/.exec(v.trim());
  return m ? parseVersion(`${m[1]}.${m[2]}.${m[3] ?? "0"}${m[4] ?? ""}`) : null;
}

const olderThan = (v: ReturnType<typeof parseVersion>, min: string): boolean => {
  const m = parseVersion(min);
  return !!v && !!m && compareVersions(v, m) === -1;
};

export function curlReason(exit: number): "no_origin" | "timeout" | "dns" | "refused" | "tls" | "other" {
  if (exit === 64) return "no_origin";
  if (exit === 28) return "timeout";
  if (exit === 6) return "dns";
  if (exit === 7) return "refused";
  if ([35, 51, 58, 60].includes(exit)) return "tls";
  return "other";
}

const normArch = (a: string | null | undefined): string | null => {
  if (!a) return null;
  const x = a.toLowerCase();
  return x === "x86_64" ? "amd64" : x === "aarch64" ? "arm64" : x;
};

/** The architecture of a host: what its Docker daemon says, else what the hub recorded for it. */
export function hostArch(probe: FitProbe | null, server: FitServer): string | null {
  return normArch(probe?.arch) ?? normArch(server.arch);
}

/** Why the image the app runs cannot travel, or null when it can. Exported so the service knows whether the build source needs asking. */
export function carryBlock(running: FitProbe["running"] | undefined, targetArch: string | null, maxImageBytes: number): "not_running" | "unreadable" | "too_large" | "arch" | null {
  if (!running || running.state === "none") return "not_running";
  if (running.state === "unknown") return "unreadable";
  if (running.sizeBytes != null && running.sizeBytes > maxImageBytes) return "too_large";
  const a = normArch(running.arch);
  if (a && targetArch && a !== targetArch) return "arch";
  return null;
}

/** The one check that needs no agent (database facts only), so a never-deployed app is judged too. */
export function dns01Finding(app: Pick<FitApp, "needsDns01">, target: Pick<FitServer, "name" | "dns01">): { code: "dns01_unavailable"; details: Record<string, unknown> } | null {
  return app.needsDns01 && !target.dns01 ? { code: "dns01_unavailable", details: { server: target.name } } : null;
}

export function evaluateFit(app: FitApp, f: FitFacts): FitResult {
  const findings: FitFinding[] = [];
  const blocker = (code: string, details?: Record<string, unknown>): void => void findings.push({ kind: "blocker", code, message: msg(code), ...(details ? { details } : {}) });
  const warning = (code: string, details?: Record<string, unknown>): void => void findings.push({ kind: "warning", code, message: msg(code), ...(details ? { details } : {}) });
  const missingTools: Record<Side, string[]> = { source: [], target: [] };
  const image: FitResult["image"] = { mode: "none", sizeBytes: null };
  const sides: Side[] = ["source", "target"];

  // ── DB-fact checks (no agent needed) ──
  const dns = dns01Finding(app, f.server.target);
  if (dns) blocker(dns.code, dns.details);

  for (const side of sides) {
    const srv = f.server[side];
    if (!srv.online) continue; // reported as agent_offline_*
    if (srv.agentVersion !== undefined) {
      const v = parseVersion(srv.agentVersion ?? "");
      if (!v || olderThan(v, MOVE_MIN_AGENT_VERSION)) blocker("agent_version_too_old", { side, server: srv.name, serverId: srv.id, version: srv.agentVersion ?? "unknown", minVersion: MOVE_MIN_AGENT_VERSION });
    }
  }

  // ── host checks from the fit probes ──
  for (const side of sides) {
    const srv = f.server[side];
    if (!srv.online) continue;
    const p = f.probe[side];
    if (!p) {
      if (f.failed[side]) blocker("fit_probe_failed", { side, server: srv.name, serverId: srv.id });
      continue;
    }
    const ev = parseEngineVersion(p.docker);
    if (!ev || olderThan(ev, MOVE_MIN_DOCKER_VERSION)) blocker("docker_too_old", { side, server: srv.name, serverId: srv.id, version: p.docker ?? "unknown", minVersion: MOVE_MIN_DOCKER_VERSION });
    missingTools[side] = f.needTools[side].filter((t) => p.tools[t] === false);
  }

  const src = f.probe.source;
  const dst = f.probe.target;
  const targetArch = hostArch(dst, f.server.target);

  // ── the target reaches the hub and the registries (a stateless firewall drops the replies of outbound connections) ──
  if (dst && f.server.target.online) {
    for (const [name, r] of Object.entries(dst.net)) {
      if (r.curlExit !== 0) blocker("target_unreachable", { side: "target", server: f.server.target.name, serverId: f.server.target.id, target: name, curlExit: r.curlExit, reason: curlReason(r.curlExit) });
    }
  }

  if (f.live) return { findings, missingTools, image };

  // ── images the target pulls, and local images it cannot run ──
  if (dst && app.registryRefs.length) {
    image.mode = "pull";
    for (const ref of app.registryRefs) {
      const st = dst.registry[ref];
      if (!st || st === "ok" || st === "local") continue;
      const sourceHasCopy = !!src?.images[ref];
      if (st === "auth" || st === "gone") {
        if (f.carryRegistryImages && sourceHasCopy) warning("image_carried", { image: ref, reason: st });
        else blocker("image_not_pullable", { image: ref, reason: st, sourceHasCopy });
      } else if (st === "noarch") blocker("arch_mismatch", { image: ref, targetArch: targetArch ?? "unknown", reason: "registry" });
      else warning("registry_unverified", { image: ref });
    }
  }
  if (src && targetArch) {
    for (const ref of app.localRefs) {
      const a = normArch(src.images[ref]?.arch);
      if (a && a !== targetArch) blocker("arch_mismatch", { image: ref, imageArch: a, targetArch, reason: "local" });
    }
  }

  // ── the image of a Git app: carried as it runs, or built again ──
  if (app.source === "GIT" && app.prebuildEligible && src) {
    const why = carryBlock(src.running, targetArch, f.maxImageBytes);
    const run = src.running && src.running.state === "present" ? src.running : null;
    if (why === null && run) {
      image.mode = "carry";
      image.sizeBytes = run.sizeBytes;
      warning("running_image_carried", { sizeBytes: run.sizeBytes ?? 0 });
      const sv = parseEngineVersion(src.docker);
      const tv = parseEngineVersion(dst?.docker);
      if (sv && tv && sv.core[0] !== tv.core[0]) warning("docker_version_skew", { source: src.docker ?? "", target: dst?.docker ?? "" });
    } else {
      const buildable = checkBuildSource(app, f, blocker);
      if (buildable) {
        image.mode = "build";
        warning("image_will_be_built", { reason: why ?? "unreadable", ...(app.pinSha ? { commit: app.pinSha.slice(0, 12) } : {}) });
      } else {
        if (why === "too_large" && run) blocker("image_too_large", { sizeBytes: run.sizeBytes ?? 0, maxBytes: f.maxImageBytes });
        if (why === "arch" && run) blocker("arch_mismatch", { image: "running", imageArch: normArch(run.arch) ?? "unknown", targetArch: targetArch ?? "unknown", reason: "running" });
      }
    }
  }
  return { findings, missingTools, image };
}

/** Can the app be built again from its repository? Adds the blocker that says why not. */
function checkBuildSource(app: FitApp, f: FitFacts, blocker: (code: string, d?: Record<string, unknown>) => void): boolean {
  const branch = app.gitBranch ?? "main";
  const g = f.git;
  if (g.state !== "read") {
    blocker("git_unverified", { branch });
    return false;
  }
  const c = g.check;
  if (c.branch === "gone") blocker("git_branch_missing", { branch });
  else if (c.branch === "auth") blocker("git_auth_failed", { branch, repoMayBeMissing: false });
  else if (c.branch === "norepo") {
    if (app.hasGitCredentials) blocker("git_auth_failed", { branch, repoMayBeMissing: true });
    else blocker("git_repo_missing", { branch });
  } else if (c.branch === "unknown") blocker("git_unverified", { branch });
  else if (c.commit === "gone") blocker("git_commit_missing", { branch, commit: (app.pinSha ?? "").slice(0, 12) });
  else if (c.commit === "unknown") blocker("git_unverified", { branch });
  else return true;
  return false;
}
