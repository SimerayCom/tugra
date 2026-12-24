import { NOBODY } from "../common/nobody";
import { isReservedName } from "../deploy/reserved-names";
import type { CreateDatabaseInput } from "../databases/dto";
import type { CreateAppInput, SetBuildInput, SetContainerCommandInput, SetCustomLabelsInput, SetHealthCheckInput, SetLimitsInput, SetRestartPolicyInput } from "../applications/dto";
import { DOMAIN_RE, INLINE_DOCKERFILE_MAX, SetBuildSchema, SetContainerCommandSchema, SetCustomLabelsSchema, SetDomainOptionsSchema, SetExtraDomainsSchema, SetHealthCheckSchema, SetLimitsSchema, SetRedirectsSchema, SetRestartPolicySchema, SetVolumesSchema, SetWatchPathsSchema, inlineDockerfileProblem } from "../applications/dto";
import type { AppVolume } from "../deploy/deploy-script";
import { labelGate } from "./label-gate";
import { CUSTOM_LABEL_KEY_RE, CUSTOM_LABEL_LIMITS, reservedLabelNamespace } from "../deploy/label-namespaces";
import type { ImportReasonCode } from "@tugra/shared";
import type { ForeignApp, ForeignDb, ForeignDomain } from "./foreign-fleet";
import type { SourceAppExtras } from "./import-source";
import { REASON_EN, why, type Reasoned, type Unmapped } from "./reason";
import { mapBuildPack } from "./buildpack-map";
import { withoutGpusFlag } from "./sources/coolify-run-options";
import { mapSourceEnvFlags, type SourceEnvFlags } from "./env-auto-flags";
import { CUTOVER_HOSTNAME_RE, isGeneratedHost } from "../cutover/cutover.logic";

/** Options for turning a discovered foreign app into a Tugra app to create. */
export interface AppCreateOptions {
  /** The Dockerfile text of an app with no repository (see isRepolessDockerfile). */
  inlineDockerfile?: string;
  serverId: string; // the target Tugra server/cluster the app is created on
  environmentId?: string;
  sourceTag?: string; // e.g. "coolify" — added alongside "imported" for traceability
  gitSourceId?: string; // a connected GitHub App (GitSource) to link a private-repo import to; create() re-checks the team
  /** A Coolify SERVICE imported as a stopped compose app: no primary domain at create (its domains are per-service rows
   *  applied afterwards) and never a magic domain: `domain` stays unset and `exposeMode` is "none". */
  serviceImport?: boolean;
  /** Link the created app to an app-store template (logo + search only); set by the service importer when safe. */
  templateSlug?: string;
  name?: string; // an editable-mapping display name; unset => the source app's name (byte-identical)
}

/**
 * Pure: map a resolved {@link ForeignApp} (+ its already-fetched env values) to the exact
 * {@link CreateAppInput} the ApplicationsService expects. Source-agnostic — every source adapter's apps go
 * through this, so the executor stays one path. `deploy:false`: an import creates the record, then deploys as
 * a separate, observable step. A real domain maps to exposeMode "custom"; no domain → "none" (never mint a
 * magic domain on import — the operator cuts over DNS explicitly later).
 */
/** Coolify (and others) can store empty strings for optional fields, but CreateAppSchema requires min(1) —
 *  coerce "" to undefined so an otherwise-valid app isn't rejected. */
const opt = (v: string | undefined): string | undefined => (v ? v : undefined);

/** Coolify stores in-repo paths absolute (`/apps/api`, `/Dockerfile`, `/` for the repo root), but Tugra's
 *  REPO_PATH/BASE_DIR are repo-RELATIVE (no leading `/`). The importer calls service.create() directly, so it
 *  skips the DTO that would otherwise reject these — normalize here: strip leading slashes, collapse the
 *  root (`/`, "", `.`) to undefined, and drop a trailing slash. Returns undefined for a value that isn't a
 *  usable relative path. */
const relPath = (v: string | undefined): string | undefined => {
  if (!v) return undefined;
  // `./app`, `app//api` and `app/.` are the same folder to the source; the schemas take only the plain form (`..` is left in, so they refuse it)
  return v.split("/").filter((seg) => seg !== "" && seg !== ".").join("/") || undefined;
};

const hostOf = (d: ForeignDomain): string => d.host.trim().replace(/\.+$/, "");

/** The domain an imported app is created with: the source's primary, or its first other one, that is a hostname at all. */
export function primaryDomain(app: Pick<ForeignApp, "domains">): ForeignDomain | undefined {
  const real = (app.domains ?? []).filter((d) => hostOf(d).length <= 253 && DOMAIN_RE.test(hostOf(d)));
  return real.find((d) => d.primary) ?? real[0];
}

/** The folder a static site is served from. Its root (`/`, `.`) is a place of its own (`.`); only one that was never set is left to Tugra's default (`dist`). */
const outDir = (v: string | undefined): string | undefined => (v?.trim() ? relPath(v.trim()) ?? "." : undefined);

/** An inline-Dockerfile app with no repository whose text the source can show: it becomes a Dockerfile app. */
export const isRepolessDockerfile = (app: Pick<ForeignApp, "buildPack" | "git" | "sourceExtras">): boolean => app.buildPack === "dockerfile" && !app.git && !!app.sourceExtras?.dockerfile;

/** Why the source's Dockerfile text cannot become an app (null = it can). Fixed texts only, never the content. */
export function repolessDockerfileProblem(text: string | undefined): string | null {
  if (text === undefined) return "the inline Dockerfile could not be read from the source";
  if (Buffer.byteLength(text, "utf8") > INLINE_DOCKERFILE_MAX) return "the Dockerfile is larger than 48 KiB";
  return inlineDockerfileProblem(text);
}

export function foreignAppToCreateInput(
  app: ForeignApp,
  env: Record<string, string>,
  opts: AppCreateOptions,
  flags?: Record<string, SourceEnvFlags>,
  /** The result of `mapSourceEnvFlags` when the caller already computed it (it also needs the warnings): not recomputed. */
  mappedFlags?: ReturnType<typeof mapSourceEnvFlags>,
): CreateAppInput {
  const build = mapBuildPack(app); // { source: IMAGE|GIT|COMPOSE, buildType? }
  const domain = primaryDomain(app);
  // What the source's runtime added to the container (Coolify's PORT / HOST / COOLIFY_*): only where the user's own env has no such name
  const runtime = build.source === "COMPOSE" ? [] : (app.runtimeEnv ?? []).filter((e) => !Object.prototype.hasOwnProperty.call(env, e.key));
  if (runtime.length) env = { ...env, ...Object.fromEntries(runtime.map((e) => [e.key, e.value])) };

  const input: CreateAppInput = {
    name: opts.name ?? app.name,
    serverId: opts.serverId,
    environmentId: opts.environmentId,
    source: build.source,
    env,
    deploy: false,
    tags: ["imported", ...(opts.sourceTag ? [opts.sourceTag] : [])],
    containerPort: app.ports?.[0],
    domain: opts.serviceImport || !domain ? undefined : hostOf(domain),
    https: opts.serviceImport ? undefined : domain?.https,
    exposeMode: opts.serviceImport ? "none" : domain ? "custom" : "none",
  };
  if (opts.templateSlug) input.templateSlug = opts.templateSlug;

  if (isRepolessDockerfile(app)) {
    input.inlineDockerfile = opts.inlineDockerfile; // no repository, so no branch, path or base directory
    input.buildType = "DOCKERFILE";
  } else if (build.source === "IMAGE") {
    input.image = opt(app.image);
  } else if (build.source === "COMPOSE") {
    // A compose is EITHER pasted (composeFile) OR cloned from git (gitUrl + composePath) — the DTO forbids both.
    // A stored composeFile wins (raw Dokploy / Coolify compose); only a compose with NO stored YAML but a git
    // source (YAML lives in the repo) becomes a git-compose. No baseDirectory: that is GIT-build-only.
    const composeFile = opt(app.composeFile);
    const gitUrl = opt(app.git?.url);
    if (composeFile || !gitUrl) {
      input.composeFile = composeFile; // may be absent without a read:sensitive token → create validates
    } else {
      input.gitUrl = gitUrl;
      input.gitBranch = opt(app.git?.branch);
      input.composePath = relPath(app.git?.composePath?.trim().replace(/^(?:\.?\/+)+/, ""));
      if (opts.gitSourceId) input.gitSourceId = opts.gitSourceId; // link a private GitHub-App repo to a connected GitSource
    }
  } else {
    input.gitUrl = opt(app.git?.url);
    input.gitBranch = opt(app.git?.branch);
    input.buildType = build.buildType;
    // In-repo paths are normalized to Tugra's relative form (Coolify stores them absolute). baseDirectory was
    // previously dropped entirely → an imported monorepo app built from the repo root; wire it through now.
    input.dockerfilePath = relPath(app.git?.dockerfilePath);
    input.baseDirectory = relPath(app.git?.baseDirectory);
    input.buildCommand = opt(app.buildCommand);
    input.outputDir = outDir(app.publishDirectory);
    if (opts.gitSourceId) input.gitSourceId = opts.gitSourceId; // link a private GitHub-App repo to a connected GitSource
  }
  // Per-variable flags: the source's own (Coolify) mapped onto this app, plus Multiline auto-marked on any value with a
  // line break (a line break on an unflaggable name throws: that used to silently corrupt the env file). Only set when
  // non-empty so an unflagged import keeps its exact input shape.
  const mapped = mappedFlags ?? mapSourceEnvFlags(env, flags, build.source);
  if (Object.keys(mapped.flags).length) input.envFlags = mapped.flags;
  return input;
}

/**
 * Pure: the create input of the NEW Tugra database a carried (unlisted) database container becomes (R2). The engine and version are
 * those the inventory proved; the image is Tugra's standard image of that engine and version (never the source's own), and the
 * credentials are fresh ones Tugra mints (the source password is never read by the hub: the migrator uses it on the source host).
 */
export function foreignDbToCreateInput(db: ForeignDb, opts: { serverId: string; environmentId?: string }): CreateDatabaseInput {
  return {
    name: db.name,
    serverId: opts.serverId,
    engine: db.engine as CreateDatabaseInput["engine"],
    ...(db.version ? { version: db.version } : {}),
    ...(opts.environmentId ? { environmentId: opts.environmentId } : {}),
  };
}

/** The reserved label namespace -> its reason code (the per-namespace "why" text lives in the translated string). */
const RESERVED_NS_REASON: Record<string, ImportReasonCode> = {
  "traefik.": "label_reserved_traefik",
  "tugra.": "label_reserved_tugra",
  "io.tugra.": "label_reserved_io_tugra",
  "com.docker.compose.": "label_reserved_compose",
  "com.docker.swarm.": "label_reserved_swarm",
  "com.docker.stack.": "label_reserved_stack",
};

/** `inlineDockerfileProblem` returns one of a few fixed texts: each gets a code (anything else is `dockerfile_invalid`). */
const DOCKERFILE_PROBLEM_REASON: Record<string, ImportReasonCode> = {
  [REASON_EN.dockerfile_nul]: "dockerfile_nul",
  [REASON_EN.dockerfile_not_from]: "dockerfile_not_from",
  [REASON_EN.dockerfile_no_from]: "dockerfile_no_from",
};

/** Fixed reason for replicas: they convert the app to a swarm service, so an import never applies them silently.
 *  Shared by the executor and the plan-time coverage report so the two can never drift. */
export const REPLICAS_UNMAPPED_REASON = REASON_EN.replicas;

export interface MappedLabels {
  labels: Record<string, string>;
  dropped: Unmapped[];
}

// eslint-disable-next-line no-control-regex

const LABEL_CONTROL_RE = /[\x00-\x1f\x7f]/;
const MAX_DROPPED_LABELS = 20;

/**
 * Pure, non-throwing, source-order-deterministic: filter a source's custom container labels down to the set
 * Tugra will accept, per label, using the hub gate's own constants (`deploy/label-namespaces`) so the importer
 * and the gate cannot drift. Everything dropped is reported by KEY name only (a key that fails the key regex is
 * JSON-quoted and truncated, never echoed raw) with a FIXED reason: a label VALUE never appears in the output.
 */
export function mapCustomLabels(entries: ReadonlyArray<{ key: string; value: string }>): MappedLabels {
  const L = CUSTOM_LABEL_LIMITS;
  const labels: Record<string, string> = {};
  const dropped: Unmapped[] = [];
  let droppedCount = 0;
  const seen = new Set<string>();
  let bytes = 0;
  let count = 0;
  const drop = (key: string, field: string, reason: Reasoned) => {
    droppedCount++;
    if (dropped.length < MAX_DROPPED_LABELS) dropped.push({ field, ...reason });
  };
  for (const { key, value } of entries) {
    if (key.length === 0 || key.length > L.keyMax || !CUSTOM_LABEL_KEY_RE.test(key)) {
      drop(key, `customLabel:${JSON.stringify(key.slice(0, 40))}`, why("label_invalid_key"));
      continue;
    }
    const field = `customLabel:${key}`;
    const ns = reservedLabelNamespace(key);
    if (ns) {
      drop(key, field, why(RESERVED_NS_REASON[ns] ?? "label_reserved_tugra"));
      continue;
    }
    const lower = key.toLowerCase();
    if (seen.has(lower)) {
      drop(key, field, why("label_duplicate"));
      continue;
    }
    if (value.length > L.valueMax) {
      drop(key, field, why("label_value_too_long", { max: L.valueMax }));
      continue;
    }
    if (LABEL_CONTROL_RE.test(value)) {
      drop(key, field, why("label_value_control"));
      continue;
    }
    const size = Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
    if (count + 1 > L.maxCount || bytes + size > L.totalBytes) {
      drop(key, field, why("label_over_limit"));
      continue;
    }
    seen.add(lower);
    labels[key] = value;
    count++;
    bytes += size;
  }
  if (droppedCount > dropped.length) dropped.push({ field: "customLabel:…", ...why("labels_more", { n: droppedCount - dropped.length }) });
  if (!SetCustomLabelsSchema.safeParse({ labels }).success) {
    return { labels: {}, dropped: [{ field: "customLabels", ...why("labels_rejected") }] };
  }
  return { labels, dropped };
}

/** The post-create configuration an imported app needs beyond what `CreateAppSchema` can carry — each part is
 *  the exact input of an existing ApplicationsService setter, already schema-validated. */
export interface PostCreateConfig {
  /** `setBuild` — only emitted for a Dockerfile app with a multi-stage target and/or inline Dockerfile text, and for an app
   *  whose git submodules are fetched (the build fields create can't carry). setBuild is a FULL replace, so they all live in
   *  this ONE input (never two calls), next to the build fields the create already carried. */
  build?: SetBuildInput;
  /** Build arguments of the created app (the commands of a Railpack app). */
  buildArgs?: Record<string, string>;
  /** `setSource`: a compose app from a repository whose git submodules are fetched (it has no build settings). */
  composeSubmodules?: true;
  /** `setCustomLabels` — the filtered, Tugra-safe subset of the source's container labels. */
  customLabels?: SetCustomLabelsInput;
  /** `setDomainOptions`: who may open the app, where the source's proxy labels said it. */
  accessControl?: { ipAllowlist?: string[]; forwardAuth?: string };
  /** `setWatchPaths` */
  watchPaths?: string[];
  /** `setAutoDeploy` */
  autoDeploy?: boolean;
  /** `setLimits` */
  limits?: SetLimitsInput;
  /** `setContainerCommand` */
  containerCommand?: SetContainerCommandInput;
  /** `setHealthCheck`: the health check the source ran (only a check the source had switched on). */
  healthCheck?: SetHealthCheckInput;
  /** `setRestartPolicy`: the restart policy the source's container ran with, when it is not Tugra's default. */
  restartPolicy?: SetRestartPolicyInput;
  /** `setDockerOptions`: the source's custom docker run options, as written (Tugra's own safety check still applies). */
  dockerOptions?: string;
  /** `setDeployHooks`: the source's pre / post deployment commands, as written. */
  deployHooks?: { before: string | null; after: string | null; service?: string };
  /** `setLimits({ gpus })`: the GPU access of the source app. */
  gpus?: string;
  /** `setClusterConfig.replicas` — only meaningful when the import targets a swarm cluster. */
  replicas?: number;
  /** `setNetworkAliases` — each source alias (`from`) and the single DNS label Tugra answers to (`to`). */
  networkAliases?: Array<{ from: string; to: string }>;
  /** Source fields that were present but could NOT be carried (no Tugra target, or invalid for Tugra's schema). */
  unmapped: Unmapped[];
}

/**
 * The DNS name Tugra answers to for a source network alias: the SAME name, lower-cased (`api.internal` stays `api.internal`). Docker takes
 * any valid DNS name as a network alias, so a move never renames a host other apps connect to. Undefined for a name that is no valid DNS
 * name (a label over 63 characters, an empty label, a hyphen at a label's edge) or that uses the reserved `tugra-` / `tugra_` prefix.
 */
export function importAliasOf(alias: string): string | undefined {
  const a = alias.trim().toLowerCase();
  if (!a || a.length > 253 || isReservedName(a)) return undefined;
  return a.split(".").every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) ? a : undefined;
}

/** The `gpus` value of an app's GPU settings (`all`, a count, or `device=<ids>`); what cannot be carried is reported. */
function gpuValueOf(app: ForeignApp, gpu: NonNullable<ForeignApp["gpu"]>, source: string, skip: (field: string, reason: Reasoned) => void): string | undefined {
  const refuse = (reason: Reasoned): undefined => void skip("gpus", reason);
  if (source === "COMPOSE") return refuse(why("coolify_gpu_compose"));
  if (gpu.driver && gpu.driver.toLowerCase() !== "nvidia") return refuse(why("coolify_gpu_driver", { driver: gpu.driver.slice(0, 40) }));
  if (app.replicas !== undefined && app.replicas > 1) return refuse(why("coolify_gpu_cluster"));
  // a count wins over device ids, and neither means every GPU (as the source reads them)
  const ids = (gpu.deviceIds ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const value = gpu.count ? gpu.count.toLowerCase() : ids.length ? `device=${ids.join(",")}` : "all";
  if (!SetLimitsSchema.safeParse({ gpus: value }).success) return refuse(why("coolify_gpu_invalid"));
  if (gpu.options) skip("gpuOptions", why("coolify_gpu_options"));
  return value;
}

/**
 * Pure: derive the setter inputs for the fields `foreignAppToCreateInput` cannot carry (autoDeploy, watch
 * paths, limits, exec-form command, Dockerfile build target). Every value is re-validated against the same Zod
 * schema the controller enforces, and a field that fails (or has no Tugra target) is reported in `unmapped`
 * rather than silently dropped. The executor calls the setters with these (a later slice wires that).
 */
export function foreignAppToPostCreateConfig(app: ForeignApp, extras?: SourceAppExtras): PostCreateConfig {
  const out: PostCreateConfig = { unmapped: [] };
  const skip = (field: string, reason: Reasoned) => out.unmapped.push({ field, ...reason });
  const build = mapBuildPack(app);
  const isGit = build.source === "GIT";

  // autoDeploy — a tag-triggered source must NOT become push-to-deploy, so it is turned off (and reported).
  if (app.triggerType === "tag") {
    out.autoDeploy = false;
    skip("triggerType", why("trigger_tag"));
  } else if (app.autoDeploy !== undefined && !isRepolessDockerfile(app)) {
    out.autoDeploy = app.autoDeploy; // (a Dockerfile app has no push to deploy on)
  }
  if (app.triggerType && app.triggerType !== "tag" && app.triggerType !== "push") skip("triggerType", why("trigger_unknown", { trigger: app.triggerType }));

  if (app.watchPaths?.length) {
    const parsed = SetWatchPathsSchema.safeParse({ watchPaths: app.watchPaths });
    if (parsed.success) out.watchPaths = parsed.data.watchPaths;
    else skip("watchPaths", why("watch_paths_invalid"));
  }

  if (app.limits) {
    const parsed = SetLimitsSchema.safeParse(app.limits);
    if (parsed.success) out.limits = parsed.data;
    else skip("limits", why("limits_invalid"));
  }

  if (app.containerEntrypoint?.length || app.containerCommand?.length) {
    if (build.source === "COMPOSE") {
      skip("containerCommand", why("command_compose"));
    } else {
      const parsed = SetContainerCommandSchema.safeParse({
        containerEntrypoint: app.containerEntrypoint?.length ? app.containerEntrypoint : null,
        containerCommand: app.containerCommand?.length ? app.containerCommand : null,
      });
      if (parsed.success) out.containerCommand = parsed.data;
      else skip("containerCommand", why("command_invalid"));
    }
  }

  // Inline Dockerfile text (secret-capable: in-memory only, never in `unmapped`). Pre-validated so a rejected text is
  // dropped with a FIXED reason (the validator messages carry no source text) while the target-only build survives.
  const isDockerfileBuild = isGit && build.buildType === "DOCKERFILE";
  let inline: string | undefined;
  if (extras?.dockerfile !== undefined) {
    if (!isDockerfileBuild) {
      skip("inlineDockerfile", why("dockerfile_not_build"));
    } else if (Buffer.byteLength(extras.dockerfile, "utf8") > INLINE_DOCKERFILE_MAX) {
      skip("inlineDockerfile", why("dockerfile_too_large"));
    } else {
      const problem = inlineDockerfileProblem(extras.dockerfile);
      if (problem) skip("inlineDockerfile", why(DOCKERFILE_PROBLEM_REASON[problem] ?? "dockerfile_invalid"));
      else inline = extras.dockerfile;
    }
  }

  if (app.dockerBuildTarget || inline) {
    if (isDockerfileBuild) {
      const base: Record<string, unknown> = {
        buildType: "DOCKERFILE",
        dockerfilePath: relPath(app.git?.dockerfilePath) ?? null,
        dockerBuildTarget: app.dockerBuildTarget,
        baseDirectory: relPath(app.git?.baseDirectory) ?? null,
      };
      if (!app.dockerBuildTarget) delete base.dockerBuildTarget;
      let parsed = SetBuildSchema.safeParse(inline ? { ...base, inlineDockerfile: inline } : base);
      if (!parsed.success && inline) {
        skip("inlineDockerfile", why("dockerfile_rejected"));
        inline = undefined;
        parsed = app.dockerBuildTarget ? SetBuildSchema.safeParse(base) : parsed;
      }
      if (parsed.success) out.build = parsed.data;
      else if (app.dockerBuildTarget) skip("dockerBuildTarget", why("build_target_invalid"));
    } else {
      skip("dockerBuildTarget", why("build_target_not_dockerfile"));
    }
  }

  if (app.gitSubmodules && build.source === "COMPOSE" && app.git?.url && !opt(app.composeFile)) out.composeSubmodules = true;
  // the commands the source's builder runs in place of the ones it finds in the repository: Nixpacks has a setting for each, Railpack reads a variable
  const commands: { nixpacksInstallCmd?: string; nixpacksBuildCmd?: string; nixpacksStartCmd?: string } = {};
  if (app.ownCommands && isGit && (build.buildType === "NIXPACKS" || build.buildType === "RAILPACK")) {
    const all = [
      ["nixpacksInstallCmd", "RAILPACK_INSTALL_CMD", app.installCommand],
      ["nixpacksBuildCmd", "RAILPACK_BUILD_CMD", app.buildCommand],
      ["nixpacksStartCmd", "RAILPACK_START_CMD", app.startCommand],
    ] as const;
    const vars: Record<string, string> = {};
    let refused = false;
    for (const [key, name, v] of all) {
      const cmd = v?.trim();
      if (!cmd) continue;
      if (!SetBuildSchema.safeParse({ buildType: "NIXPACKS", [key]: cmd }).success) refused = true;
      else if (build.buildType === "NIXPACKS") commands[key] = cmd;
      else vars[name] = cmd;
    }
    if (Object.keys(vars).length) out.buildArgs = vars;
    if (refused) skip("buildCommands", why("build_commands"));
  }
  if ((app.gitSubmodules || app.gitLfs || Object.keys(commands).length) && isGit) {
    const parsed = SetBuildSchema.safeParse({
      ...(out.build ?? {
        buildType: build.buildType,
        baseDirectory: relPath(app.git?.baseDirectory) ?? null,
        ...(build.buildType === "DOCKERFILE" ? { dockerfilePath: relPath(app.git?.dockerfilePath) ?? null } : {}),
        ...(build.buildType === "STATIC" ? { buildCommand: opt(app.buildCommand) ?? null, outputDir: outDir(app.publishDirectory) ?? null } : {}),
      }),
      ...commands,
      ...(app.gitSubmodules ? { gitSubmodules: true } : {}),
      ...(app.gitLfs ? { gitLfs: true } : {}),
    });
    if (parsed.success) out.build = parsed.data;
    else {
      if (app.gitSubmodules) skip("gitSubmodules", why("dokploy_submodules"));
      if (app.gitLfs) skip("gitLfs", why("git_lfs"));
      if (Object.keys(commands).length) skip("buildCommands", why("build_commands"));
    }
  }

  // Custom container labels. Skipped for a compose app (its labels live in its compose file).
  if (extras?.labels?.length) {
    if (build.source === "COMPOSE") {
      skip("customLabels", why("labels_compose"));
    } else {
      const mapped = mapCustomLabels(extras.labels);
      if (Object.keys(mapped.labels).length) out.customLabels = { labels: mapped.labels };
      out.unmapped.push(...mapped.dropped);
      const { lost, ...gate } = labelGate(extras.labels, !!app.basicAuth);
      const closed = lost === "gate" && !app.basicAuth;
      // closed until the owner decides: an app that was limited must not arrive open to more people, half its gate missing
      if (closed) out.accessControl = { ipAllowlist: [NOBODY] };
      else if (gate.ipAllowlist || gate.forwardAuth) out.accessControl = gate;
      if (lost) skip("accessControl", why(lost === "unknown" ? "access_control_elsewhere" : closed ? "access_control_closed" : "access_control_dropped"));
      else if (gate.forwardAuth) skip("accessControl", why("access_control_forward"));
    }
  }
  // Dokploy: a middleware its owner added to a domain is known by its name only, and stays behind like a gate in the labels does.
  if (app.gateMiddleware) {
    if (!app.basicAuth) out.accessControl = { ipAllowlist: [NOBODY] };
    skip("accessControl", why(app.basicAuth ? "access_control_dropped" : "access_control_closed"));
  }
  if (extras?.unmapped.length) out.unmapped.push(...extras.unmapped);

  if (app.replicas !== undefined && app.replicas > 1) out.replicas = app.replicas;

  // The health check the source RAN. Re-validated by the same schema as the controller; a check Tugra refuses is reported, never dropped silently.
  if (app.healthcheck && app.healthcheck.type && app.healthcheck.type !== "none") {
    const h = app.healthcheck;
    const candidate = {
      type: h.type === "cmd" ? "CMD" : "HTTP",
      ...(h.type === "cmd" ? { command: h.command } : { path: h.path, port: h.port, method: h.method, scheme: h.scheme, responseText: h.responseText, expectedStatus: h.expectedStatus }),
      interval: h.interval,
      timeout: h.timeout,
      retries: h.retries,
      startPeriod: h.startPeriod,
    };
    const parsed = SetHealthCheckSchema.safeParse(Object.fromEntries(Object.entries(candidate).filter(([, v]) => v !== undefined)));
    if (parsed.success) out.healthCheck = parsed.data;
    else skip("healthcheck", why("healthcheck_invalid"));
  }

  // The restart policy of the source container. `unless-stopped` is Tugra's own default: nothing to set. Only a classic Image or Git app has one.
  if (app.restart) {
    const m = /^(no|always|unless-stopped|on-failure)(?::(\d+))?$/.exec(app.restart.trim());
    if (m && m[1] !== "unless-stopped" && build.source !== "COMPOSE") {
      const parsed = SetRestartPolicySchema.safeParse({ restartPolicy: m[1], ...(m[1] === "on-failure" && m[2] ? { maxRetries: Number(m[2]) } : {}) });
      if (parsed.success) out.restartPolicy = parsed.data;
      else skip("restartPolicy", why("setting_rejected"));
    }
  }

  // GPU access: the app's GPU settings win over a `--gpus` in its run options, as on the source.
  const gpus = app.gpu ? gpuValueOf(app, app.gpu, build.source, skip) : undefined;
  if (gpus) out.gpus = gpus;
  // Custom docker run options and the pre / post deployment commands, as written on the source (the text is read at apply time).
  if (extras?.runOptions && build.source !== "COMPOSE") {
    let options = extras.runOptions;
    const rest = withoutGpusFlag(options);
    // without settings, only a list of several devices moves to the GPU setting; any other `--gpus` stays the raw flag it was
    if (out.gpus || (rest.several && !app.gpu)) {
      out.gpus ??= rest.several;
      options = rest.flags;
    }
    if (options) out.dockerOptions = options;
  }
  const service = build.source === "COMPOSE" ? app.composeHookService : undefined;
  if (extras?.hooks && (build.source !== "COMPOSE" || service) && (extras.hooks.before || extras.hooks.after)) {
    out.deployHooks = { before: extras.hooks.before ?? null, after: extras.hooks.after ?? null, ...(service ? { service } : {}) };
  }

  // The names other containers reach this app by on the source: its Coolify uuid (the hostname every `*_URL` / `*_HOST` of a neighbour
  // holds) and its custom network aliases, dotted ones included (`api.internal`). They are published VERBATIM as network aliases of the
  // Tugra container, so a connection string that names the source host still resolves (the env remap may still point a database or app link at the Tugra name; the old name keeps working either way). A compose app manages
  // its own networks, so it carries none. A name Tugra would refuse (reserved prefix, not a DNS name) is reported, and the rest still apply.
  const uuidAlias = app.internalHost && app.internalHost === app.sourceRef && !app.serviceRef ? [app.internalHost] : [];
  const wanted = [...new Set([...uuidAlias, ...(app.networkAliases ?? [])])];
  if (wanted.length) {
    if (build.source === "COMPOSE") {
      if (app.networkAliases?.length) skip("networkAliases", why("setting_rejected"));
    } else {
      const pairs: Array<{ from: string; to: string }> = [];
      let refused = false;
      for (const from of wanted) {
        const to = importAliasOf(from);
        if (to && !pairs.some((p) => p.to === to) && pairs.length < 20) pairs.push({ from, to });
        else if (!to || pairs.length >= 20) refused = true;
      }
      if (pairs.length) out.networkAliases = pairs;
      if (refused) skip("networkAliases", why("setting_rejected"));
    }
  }

  // Present on the source, but Tugra has no target — surfaced, never silently dropped.
  if (app.dockerContextPath && !/^\.?\/?$/.test(app.dockerContextPath)) skip("dockerContextPath", why("context_path"));
  if (app.staticSpa === false) skip("staticSpa", why("static_spa"));
  return out;
}

/** The ingress configuration an imported app needs beyond the ONE primary domain + guessed port that
 *  `foreignAppToCreateInput` carries — each part is the exact input of an existing ApplicationsService setter. */
export interface IngressPlan {
  /** `setExtraDomains` — classic non-primary hostnames (replace-set; the primary is excluded). */
  extraDomains: string[];
  /** `setServiceDomains` — COMPOSE per-service hostnames. */
  serviceDomains: Array<{ service: string; hostname: string; port: number }>;
  /** `setDomainOptions` — the primary domain's path routing and its canonical www / bare host. */
  domainOptions?: { pathPrefix?: string; stripPrefix?: boolean; domainRedirect?: "www" | "root" | "both" | null; gzip?: boolean };
  /** `setContainerPort` — only when the primary domain's routing port differs from the create-time guess. */
  containerPort?: number;
  /** `setExtraPorts` — raw host-published ports (classic only), minus the HTTP ingress port. */
  extraPorts: Array<{ hostPort: number; containerPort: number; protocol: "tcp" | "udp" }>;
  /** `setRedirects` — custom redirect rules (replace-set; classic + compose). */
  redirects?: Array<{ regex: string; replacement: string; permanent: boolean }>;
  /** Source ingress that could NOT be carried — reported, never silently dropped. Field names are
   *  `domain:<host> <aspect>` / `port:<host>/<proto>`; hosts and port numbers are not secret. */
  unmapped: Unmapped[];
}

const MAX_EXTRA_DOMAINS = 10;
const MAX_SERVICE_DOMAINS = 20;
const MAX_EXTRA_PORTS = 20;
const MAX_REDIRECTS = 20;

/**
 * Pure: derive the setter inputs for a foreign app's ingress beyond create (extra domains, path routing,
 * compose per-service domains, raw published ports). Hostnames/paths are re-validated against the same Zod
 * schemas the controller enforces; anything that cannot be carried faithfully is listed in `unmapped` (a
 * domain Tugra cannot route correctly is NOT applied — a mis-routed host is worse than a reported one).
 * Out of scope here (reported): DNS-01 / custom-cert bindings and https-off domains.
 */
export function foreignAppToIngressPlan(app: ForeignApp, opts?: { noPrimary?: boolean }): IngressPlan {
  const out: IngressPlan = { extraDomains: [], serviceDomains: [], extraPorts: [], unmapped: [] };
  const skip = (field: string, reason: Reasoned) => out.unmapped.push({ field, ...reason });
  /** Bound a source-supplied string interpolated into a persisted field/reason. */
  const cl = (v: string): string => v.slice(0, 200);
  const isCompose = mapBuildPack(app).source === "COMPOSE";
  const domains = app.domains ?? [];
  // `noPrimary` (a service import): there is no create-time primary, so EVERY domain with a service binding and a port
  // becomes a service-domain row (otherwise the first would be picked as an unrouted primary and silently dropped).
  const primary = opts?.noPrimary ? undefined : primaryDomain(app); // same pick as foreignAppToCreateInput; a host that is none is reported below
  const lc = (h: string) => h.trim().replace(/\.+$/, "").toLowerCase();
  const primaryHost = primary ? lc(primary.host) : undefined;
  const primaryBase = primaryHost?.replace(/^www\./, "");
  /** "/api/" → "/api"; "" / "/" / undefined → undefined (host root). */
  const normPath = (p?: string): string | undefined => {
    const t = p?.trim().replace(/^\/+/, "").replace(/\/+$/, "");
    return t ? `/${t}` : undefined;
  };

  // ── Per-domain honesty notes (every domain, primary included).
  for (const d of domains) {
    if (d.certType === "le-dns") skip(`domain:${cl(d.host)} dns-01`, why("domain_dns01"));
    else if (d.certType === "custom") skip(`domain:${cl(d.host)} custom-cert`, why("domain_custom_cert"));
    if (d.https === false || d.certType === "none") skip(`domain:${cl(d.host)} https`, why("domain_no_https"));
    if (d.redirectTo) skip(`domain:${cl(d.host)} redirect`, why("domain_redirect", { to: cl(d.redirectTo) }));
    if (d.serviceRef && !isCompose) skip(`domain:${cl(d.host)} serviceRef`, why("domain_service_not_compose"));
  }

  // ── Primary path routing (Tugra's pathPrefix is app-wide, so it mirrors the primary domain's path only).
  let primaryPath: string | undefined;
  const rawPrimaryPath = normPath(primary?.path);
  if (primary && rawPrimaryPath) {
    const stripPrefix = primary.stripPath ?? false; // Dokploy strips the matched prefix only when stripPath is set; Coolify by default (the mapper sets it)
    if (SetDomainOptionsSchema.safeParse({ pathPrefix: rawPrimaryPath, stripPrefix }).success) {
      primaryPath = rawPrimaryPath;
      out.domainOptions = { pathPrefix: rawPrimaryPath, stripPrefix };
    } else {
      skip(`domain:${cl(primary.host)} path`, why("domain_path_invalid"));
    }
  }

  // ── Compression: the source compressed the responses (Coolify's gzip middleware), so the Tugra app does too.
  if (app.gzip === true && primary && !isCompose) out.domainOptions = { ...(out.domainOptions ?? {}), gzip: true };

  // ── Canonical host: the source's www / bare redirect (or serve-both mode) becomes Tugra's own canonical-host redirect on the primary domain
  //    (it answers for both names and sends the other one to the chosen one). No primary host = nothing to redirect, no note.
  if (app.domainRedirect && domains.length) {
    const carriable =
      primaryHost !== undefined &&
      !isGeneratedHost(primaryHost) &&
      CUTOVER_HOSTNAME_RE.test(primaryBase ?? "") &&
      !(isCompose && primary?.serviceRef) &&
      SetDomainOptionsSchema.safeParse({ domainRedirect: app.domainRedirect }).success;
    if (carriable) out.domainOptions = { ...(out.domainOptions ?? {}), domainRedirect: app.domainRedirect };
    else if (app.domainRedirect === "both") skip("redirectMode", why("domain_both_mode"));
    else skip("redirectMode", why("domain_redirect_mode", { target: app.domainRedirect === "www" ? "www" : "bare" }));
  }

  // ── Hostnames beyond the primary.
  // First-seen routing tuple per host: only a TRUE duplicate (same host + path + port + serviceRef) is dropped
  // silently; a repeat with a different path/port/service is reported (Tugra serves one route per host).
  const tuple = (d: ForeignDomain): string => `${normPath(d.path) ?? ""}|${d.port ?? ""}|${d.serviceRef?.trim() ?? ""}`;
  const seen = new Map<string, string>();
  if (primary && primaryHost) seen.set(primaryHost, tuple(primary));
  const primaryPort = primary?.port;
  for (const d of domains) {
    if (d === primary) continue;
    const key = lc(d.host);
    const first = seen.get(key);
    if (first !== undefined) {
      if (first !== tuple(d)) skip(`domain:${cl(d.host)} dup`, why("domain_dup_route"));
      continue;
    }
    seen.set(key, tuple(d));
    const hostParsed = SetExtraDomainsSchema.safeParse({ domains: [d.host] });
    if (!hostParsed.success) {
      skip(`domain:${cl(d.host)} host`, why("domain_host_invalid"));
      continue;
    }
    const host = hostParsed.data.domains[0];
    // The primary's www/bare counterpart is never an extra/service domain (Tugra rejects it there). It is served only
    // when the app carries a domainRedirect (www / root / both: the router answers for both hosts); otherwise Tugra serves
    // the primary host alone, so say so instead of claiming the counterpart is served.
    if (host === primaryBase || host === `www.${primaryBase}`) {
      if (out.domainOptions?.domainRedirect) skip(`domain:${cl(d.host)} alias`, why("domain_alias"));
      else skip(`domain:${cl(d.host)} alias`, why("domain_alias_unserved"));
      continue;
    }
    if (isCompose && d.serviceRef) {
      const svc = d.serviceRef.trim();
      if (!d.port || !Number.isInteger(d.port) || d.port < 1 || d.port > 65535) {
        skip(`domain:${cl(d.host)} port`, why("domain_service_no_port"));
      } else if (d.path) {
        skip(`domain:${cl(d.host)} path`, why("domain_service_path"));
      } else if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(svc)) {
        skip(`domain:${cl(d.host)} serviceRef`, why("domain_service_name_invalid"));
      } else if (out.serviceDomains.length >= MAX_SERVICE_DOMAINS) {
        skip(`domain:${cl(d.host)} limit`, why("domain_service_limit", { max: MAX_SERVICE_DOMAINS }));
      } else {
        out.serviceDomains.push({ service: svc, hostname: host, port: d.port });
      }
      continue;
    }
    // Plain alias host (classic app, or a compose domain with no service binding).
    if (!isCompose && primaryPort !== undefined && d.port !== undefined && d.port !== primaryPort) {
      skip(`domain:${cl(d.host)} port`, why("domain_port_differs", { port: d.port, primaryPort }));
      continue;
    }
    if (normPath(d.path) !== primaryPath) {
      skip(`domain:${cl(d.host)} path`, why("domain_path_differs"));
      continue;
    }
    if (out.extraDomains.length >= MAX_EXTRA_DOMAINS) {
      skip(`domain:${cl(d.host)} limit`, why("domain_extra_limit", { max: MAX_EXTRA_DOMAINS }));
      continue;
    }
    out.extraDomains.push(host);
  }
  // ── Compose primary bound to a named service: create-time routing uses the compose-inferred web service.
  if (isCompose && primary?.serviceRef) {
    skip(`domain:${cl(primary.host)} serviceRef`, why("domain_primary_service", { service: cl(primary.serviceRef) }));
  }

  // ── Corrected ingress container port (IMAGE/GIT only; COMPOSE infers it from its YAML).
  if (!isCompose && primary?.port && Number.isInteger(primary.port) && primary.port >= 1 && primary.port <= 65535 && primary.port !== app.ports?.[0]) {
    out.containerPort = primary.port;
  }

  // ── Raw host-published ports.
  const published = app.publishedPorts ?? [];
  if (isCompose) {
    if (published.length) skip("ports", why("ports_compose"));
  } else {
    // The HTTP ingress port is already published by the proxy; re-publishing it on the host is skipped (a
    // domain-less app has no ingress, so its first published port is kept).
    const httpPort = primary ? out.containerPort ?? app.ports?.[0] : undefined;
    const taken = new Set<string>();
    for (const p of published) {
      const field = `port:${p.hostPort}/${p.protocol}`;
      if (httpPort !== undefined && p.protocol === "tcp" && p.containerPort === httpPort) {
        skip(field, why("port_is_ingress", { port: p.containerPort }));
      } else if (taken.has(`${p.hostPort}/${p.protocol}`)) {
        skip(field, why("port_duplicate"));
      } else if (out.extraPorts.length >= MAX_EXTRA_PORTS) {
        skip(field, why("ports_limit", { max: MAX_EXTRA_PORTS }));
      } else {
        taken.add(`${p.hostPort}/${p.protocol}`);
        out.extraPorts.push({ hostPort: p.hostPort, containerPort: p.containerPort, protocol: p.protocol });
      }
    }
  }
  // ── Custom redirect rules (not secret) — validated against the real Tugra schema; carried losslessly.
  if (app.redirects?.length) {
    const parsed = SetRedirectsSchema.safeParse({ redirects: app.redirects.slice(0, MAX_REDIRECTS) });
    if (parsed.success) {
      out.redirects = parsed.data.redirects;
    } else {
      // One invalid rule must not cost the rest: keep each rule that validates on its own.
      const good = app.redirects.slice(0, MAX_REDIRECTS).filter((r) => SetRedirectsSchema.safeParse({ redirects: [r] }).success);
      if (good.length) out.redirects = good;
      skip("redirects", why("redirects_invalid"));
    }
    if (app.redirects.length > MAX_REDIRECTS) skip("redirects limit", why("redirects_limit", { max: MAX_REDIRECTS }));
  }
  return out;
}

/** Why a declared mount was NOT turned into a Tugra volume. */
export type VolumeSkipReason = "file-mount" | "no-mount-path" | "invalid-path" | "duplicate-path" | "over-limit" | "compose-managed";
export interface VolumeSkip {
  mountPath: string;
  reason: VolumeSkipReason;
}
export interface MappedVolumes {
  volumes: AppVolume[];
  skipped: VolumeSkip[];
}

const MAX_APP_VOLUMES = 20; // mirrors SetVolumesSchema.max(20)
const VOLUME_PATH_RE = /^\/[A-Za-z0-9._/-]+$/; // mirrors SetVolumesSchema path rule
const VOLUME_NAME_MAX = 41; // mirrors SetVolumesSchema name rule /^[a-z0-9][a-z0-9_-]{0,40}$/

/** Canonicalize a container mount path: trim, collapse repeated slashes, strip a trailing slash. */
const canonMountPath = (raw: string | undefined): string =>
  (raw ?? "").trim().replace(/\/{2,}/g, "/").replace(/(.)\/+$/, "$1");

/** Deterministic, schema-valid volume name derived from a container path (collisions resolved by the caller). */
const slugForPath = (path: string): string => {
  const s = path
    .replace(/^\/+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, VOLUME_NAME_MAX);
  return s || "data";
};

/**
 * Pure: map a discovered foreign app's declared mounts to the EMPTY per-app named volumes Tugra will declare on
 * the created app (docker name `tugra_appv_<appId>_<slug>`), plus a report of mounts we deliberately did NOT
 * declare. This slice declares the MOUNTS only — it never copies their DATA (that is a later slice).
 *
 * Both named volumes AND host bind-mounts become EMPTY named volumes at the same container path: a source
 * bind `hostPath` is a path on the SOURCE host, so re-mounting it on the target would let an untrusted source
 * pick an arbitrary writable target path (the local-docker migrator refuses binds for the same reason).
 * `ForeignVolume.name`/`hostPath` are therefore IGNORED; the destination name is derived deterministically
 * from the container mountPath so a later data slice can recompute it from (app, mountPath).
 *
 * The importer calls ApplicationsService.setVolumes directly, bypassing the controller's SetVolumesSchema, and
 * the deploy script interpolates `-v tugra_appv_<id>_<name>:<path>` UNQUOTED into `sh -c`. So this mapper
 * enforces the schema's rules itself (lowercase name, absolute restricted path, ≤20, unique) and re-parses its
 * own output with SetVolumesSchema as a final guard.
 */
export function foreignAppToVolumes(app: ForeignApp): MappedVolumes {
  const declared = app.volumes ?? [];

  // A compose app's volumes live in its compose file; the docker-run volume args are never emitted for it, so
  // declaring them would be dead data.
  if (mapBuildPack(app).source === "COMPOSE") {
    return { volumes: [], skipped: declared.map((v) => ({ mountPath: v.mountPath ?? "", reason: "compose-managed" as const })) };
  }

  const skipped: VolumeSkip[] = [];
  const seen = new Set<string>();
  const valid: string[] = []; // canonical container paths, first-seen order
  for (const v of declared) {
    if (v.type === "file") {
      skipped.push({ mountPath: v.mountPath ?? "", reason: "file-mount" });
      continue;
    }
    const path = canonMountPath(v.mountPath);
    if (!path || path === "/") {
      skipped.push({ mountPath: v.mountPath ?? "", reason: "no-mount-path" });
      continue;
    }
    const bad = path.length > 512 || !VOLUME_PATH_RE.test(path) || path.split("/").some((seg) => seg === "." || seg === "..");
    if (bad) {
      skipped.push({ mountPath: path, reason: "invalid-path" });
      continue;
    }
    if (seen.has(path)) {
      skipped.push({ mountPath: path, reason: "duplicate-path" });
      continue;
    }
    seen.add(path);
    valid.push(path);
  }

  // Deterministic + discovery-order-independent: sort by path, then cap at the schema limit.
  valid.sort();
  const survivors = valid.slice(0, MAX_APP_VOLUMES);
  for (const path of valid.slice(MAX_APP_VOLUMES)) skipped.push({ mountPath: path, reason: "over-limit" });

  const usedNames = new Set<string>();
  const volumes: AppVolume[] = [];
  for (const path of survivors) {
    const base = slugForPath(path);
    let name = base;
    for (let n = 2; usedNames.has(name); n++) {
      const suffix = `-${n}`;
      name = base.slice(0, VOLUME_NAME_MAX - suffix.length) + suffix;
    }
    usedNames.add(name);
    volumes.push({ name, path });
  }

  // Belt-and-braces: the output must satisfy the same schema the controller would have enforced. Unreachable in
  // practice — but if it ever fails, declare nothing rather than feed an unchecked value to the deploy shell.
  if (!SetVolumesSchema.safeParse({ volumes }).success) {
    return { volumes: [], skipped: declared.map((v) => ({ mountPath: v.mountPath ?? "", reason: "invalid-path" as const })) };
  }
  return { volumes, skipped };
}
