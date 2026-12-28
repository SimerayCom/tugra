import { z } from "zod";
import { guardedRecord } from "../common/zod-record";
import { isIP as netIsIP } from "node:net";
import { CLOUDFLARE_ALLOWLIST_ENTRY } from "@tugra/shared";
import { MAX_REDIS_DB_INDEX } from "./db-link";
// Cross-module dto import: reuse the label charset from the clusters domain so app placement rules and node
// labels validate identically (dto files don't usually import each other — kept intentional + documented).
import { LABEL_KEY_RE, LABEL_VALUE_RE } from "../clusters/dto";
import { BUILD_KEY_RE, isValidUserEnvKey, isSafeEnvValue } from "../common/env-key";
import { normalizeFlags, validateEnvFlags } from "../common/env-flags";
import { isUserNetworkNameAllowed } from "../deploy/network-names";
import { EXTRA_PORT_RANGE_MAX, extraPortHostPorts, isBindableHostIp, isValidRangeEnd } from "./extra-ports";
import { parseHttpsGitUrl } from "../deploy/git-url";
import { CUSTOM_LABEL_KEY_RE, CUSTOM_LABEL_LIMITS } from "../deploy/label-namespaces";
import { PUSH_NAME_MAX, PUSH_NAME_RE, PUSH_TAG_TPL_MAX, PUSH_TAG_TPL_RE } from "../deploy/push-ref";

// Every ingress for user-supplied env goes through this: it closes the `--env-file` line-injection
// boundary (a key with '=', whitespace or a newline, or a value with a newline, would define an extra
// variable) WITHOUT imposing the strict POSIX name regex, which would reject legitimate dotted/dashed
// keys that migrated apps already use (see common/env-key).
export const EnvRecordStrictSchema = z
  .record(z.string(), z.string())
  .refine((env) => Object.keys(env).every(isValidUserEnvKey), { message: "invalid environment variable name" })
  .refine((env) => Object.values(env).every(isSafeEnvValue), { message: "environment value must not contain a newline" });
// Template envOverride has no flags, so it keeps the strict (no line break at all) schema under the old name.
export const EnvRecordSchema = EnvRecordStrictSchema;
// Writers that can carry per-variable flags: line breaks are checked by the flag-aware validator (a value may
// contain them only when its variable is marked multiline), so no newline refine here.
export const EnvRecordLooseSchema = z
  .record(z.string(), z.string())
  .refine((env) => Object.keys(env).every(isValidUserEnvKey), { message: "invalid environment variable name" });

export const EnvFlagInputSchema = z
  .object({
    buildTime: z.boolean().optional(),
    runtime: z.boolean().optional(),
    literal: z.boolean().optional(),
    multiline: z.boolean().optional(),
  })
  .strict();
export const EnvFlagsInputSchema = z.record(z.string(), EnvFlagInputSchema);

/** Context-free (no app source) flag validation shared by the SetEnv and CreateApp bodies. */
function envFlagsSuperRefine(b: { env?: Record<string, string>; flags?: Record<string, unknown> }, ctx: z.RefinementCtx): void {
  const env = b.env ?? {};
  const raw = b.flags ?? {};
  for (const k of Object.keys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(env, k)) ctx.addIssue({ code: "custom", message: `variable ${k} has flags but is not in the environment`, path: ["flags"] });
  }
  for (const i of validateEnvFlags(env, normalizeFlags(raw, Object.keys(env)), {})) ctx.addIssue({ code: "custom", message: i.message, path: ["env"] });
}

// A relative path inside the repo (dockerfile location / static output dir / monorepo build root): no
// absolute path, no ".." traversal, no shell metacharacters (the charset bars spaces/quotes/$/;/|/&).
// Declared above the schemas that use it so there is no temporal-dead-zone ReferenceError at module load.
const REPO_PATH = z.string().min(1).max(512).regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9._][A-Za-z0-9._/-]*$/, "must be a relative path without ..");
// Monorepo build root: REPO_PATH plus canonical form — rejects ".", "./x", a trailing "/", empty ("//")
// or ".git" segments — so `${bd}/${baseDirectory}` is always a plain subdirectory, never bd itself.
export const BASE_DIR = REPO_PATH.refine(
  (s) => s !== "." && !s.endsWith("/") && !s.split("/").some((seg) => seg === "" || seg === "." || seg.toLowerCase() === ".git"),
  "must be a clean relative subdirectory (no ./, trailing /, or .git)",
);
// COMPOSE-from-git: repo-relative path to the compose file in the clone (REPO_PATH charset — no leading /,
// no `..`, no shell metacharacters) that must name a YAML file. Defaulted to docker-compose.yml server-side, which means "find it" (deploy/compose-files.ts).
export const COMPOSE_PATH = REPO_PATH.refine((s) => /\.ya?ml$/i.test(s), "compose path must end in .yml or .yaml");

export const INLINE_DOCKERFILE_MAX = 48 * 1024;
/** Dockerfile text stored on an app: 48 KiB (bytes) so its base64 fits SCRIPT_MAX_BYTES. */
const DOCKERFILE_TEXT = z
  .string()
  .min(1)
  .max(INLINE_DOCKERFILE_MAX)
  .superRefine((s, ctx) => {
    const why = Buffer.byteLength(s, "utf8") > INLINE_DOCKERFILE_MAX ? "Dockerfile is larger than 48 KiB" : inlineDockerfileProblem(s);
    if (why) ctx.addIssue({ code: "custom", message: why });
  });
/** What a Dockerfile app (no repository) cannot be created with. */
const REPOSITORY_FIELDS = ["gitUrl", "gitBranch", "gitSourceId", "gitToken", "baseDirectory", "dockerfilePath", "composeFile", "composePath", "image", "buildCommand", "outputDir"] as const;
// Lenient hostname: labels split by dots, at least one dot, no scheme/port/path.
export const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

/** https/ssh only (never a local path or a value starting with `-`, which git would read as an option); an https one is a plain address. */
export const GIT_URL = z
  .string()
  .min(1)
  .regex(/^(https:\/\/|git@|ssh:\/\/)/, "git URL must be https:// or ssh")
  .refine((s) => !s.startsWith("https:") || parseHttpsGitUrl(s) !== null, "git URL must be a plain https://host/owner/repository address");

export const CreateAppSchema = z
  .object({
    name: z.string().min(1),
    serverId: z.string().min(1),
    templateSlug: z.string().min(1).optional(),
    source: z.enum(["IMAGE", "GIT", "COMPOSE"]).optional(),
    image: z.string().min(1).optional(),
    gitUrl: GIT_URL.optional(),
    gitBranch: z.string().min(1).optional(),
    gitSourceId: z.string().min(1).optional(),
    // Personal access token for a private https repo (GitLab/Gitea/self-hosted/GitHub). Stored encrypted.
    gitToken: z.string().min(1).optional(),
    buildType: z.enum(["NIXPACKS", "DOCKERFILE", "STATIC", "RAILPACK", "HEROKU"]).optional(),
    // relative path inside the repo, no `..` traversal and no shell metacharacters (it is spliced into
    // the `docker build -f` command; the deploy script also shell-quotes it as defense-in-depth)
    dockerfilePath: z
      .string()
      .min(1)
      .regex(/^(?!\/)(?!.*\.\.)[A-Za-z0-9._][A-Za-z0-9._/-]*$/, "invalid dockerfile path")
      .optional(),
    // Monorepo: build a subdirectory of the repo. GIT apps only (ignored server-side for IMAGE/COMPOSE).
    baseDirectory: BASE_DIR.optional(),
    buildCommand: z.string().min(1).optional(),
    outputDir: z.string().min(1).optional(),
    composeFile: z.string().min(1).optional(),
    // A Dockerfile app: source GIT with this text and no repository. The build context is an empty directory.
    inlineDockerfile: DOCKERFILE_TEXT.optional(),
    // COMPOSE-from-git: with source=COMPOSE + gitUrl, the compose file lives in the repo at this path
    // (default docker-compose.yml) instead of being pasted into composeFile. The two are exclusive.
    composePath: COMPOSE_PATH.optional(),
    env: EnvRecordLooseSchema.optional(),
    // Per-variable flags (build-time / runtime / literal / multiline), keyed by variable name; sparse.
    envFlags: EnvFlagsInputSchema.optional(),
    environmentId: z.string().min(1).optional(),
    deploy: z.boolean().optional(), // kick off a best-effort first deploy after create
    hostPort: z.number().int().min(1).max(65535).optional(),
    // Where hostPort is published: every interface (default) or 127.0.0.1 only ("This server only"). See SetHostPortBindSchema.
    hostPortBind: z.enum(["public", "loopback"]).optional(),
    containerPort: z.number().int().min(1).max(65535).optional(),
    domain: z.string().trim().min(1).max(253).regex(DOMAIN_RE, "invalid domain").optional(),
    https: z.boolean().optional(),
    exposeMode: z.enum(["magic", "port", "none", "custom"]).optional(),
    tags: z.array(z.string().max(40)).max(50).optional(),
  })
  .refine(
    (d) =>
      d.source === "COMPOSE"
        ? // COMPOSE is either pasted (composeFile) or from git (gitUrl) — exactly one, never both.
          (!!d.composeFile || !!d.gitUrl) && !(d.composeFile && d.gitUrl)
        : d.source === "GIT"
          ? !!d.gitUrl || !!d.inlineDockerfile
          : !!d.image,
    {
      message:
        "image (IMAGE), gitUrl (GIT) or composeFile/gitUrl (COMPOSE) is required for the chosen source, and a COMPOSE app can't set both composeFile and gitUrl",
      path: ["source"],
    },
  )
  .refine((d) => d.inlineDockerfile === undefined || (d.source === "GIT" && REPOSITORY_FIELDS.every((k) => d[k] === undefined) && (d.buildType ?? "DOCKERFILE") === "DOCKERFILE"), {
    message: `inlineDockerfile creates an app without a repository: use source GIT, buildType DOCKERFILE (or none) and leave out ${REPOSITORY_FIELDS.join(", ")}`,
    path: ["inlineDockerfile"],
  })
  .refine((d) => !d.composePath || (d.source === "COMPOSE" && !!d.gitUrl), {
    message: "composePath is only valid for a COMPOSE app sourced from git (gitUrl)",
    path: ["composePath"],
  })
  .superRefine((d, ctx) => envFlagsSuperRefine({ env: d.env, flags: d.envFlags }, ctx));
export type CreateAppInput = z.infer<typeof CreateAppSchema>;

export const SetEnvSchema = z
  .object({
    // Reject only what actually corrupts the env file (key with '=', whitespace or newline) — not the strict POSIX
    // name regex, which would lock a user out of editing env on any app that already holds a dotted/dashed key
    // (common/env-key explains why that must not be retrofit). Line breaks in values are policed by the flag-aware
    // validator: allowed only on a variable marked multiline.
    env: EnvRecordLooseSchema,
    // OMITTED = keep the stored flags (pruned to surviving keys); PRESENT = authoritative replace ({} clears all).
    flags: EnvFlagsInputSchema.optional(),
    // Names of the variables whose value is never returned again. OMITTED = the marks stay; PRESENT = authoritative for the variables in `env`.
    // A write-only variable missing from `env` keeps its value and its mark: the caller could not have sent it.
    writeOnly: z.array(z.string().min(1).max(256)).max(1000).optional(),
    // Write-only variables to delete (leaving one out of `env` does not delete it).
    remove: z.array(z.string().min(1).max(256)).max(1000).optional(),
  })
  .strict()
  // With `flags` omitted the DTO layer cannot know the stored flags, so a line break in a value that is already
  // marked multiline must not be refused here (an old client doing read-modify-write would be locked out).
  // The service validates against the stored flags with the same rules and messages; only an explicit `flags`
  // object is checked up front.
  .superRefine((b, ctx) => {
    if (b.flags !== undefined) envFlagsSuperRefine(b, ctx);
  });
export type SetEnvInput = z.infer<typeof SetEnvSchema>;

// GET /apps/:id/env-flags: sparse by key, FULL booleans per entry; `applicable` says which flags mean something for this app type.
export const EnvFlagsResponseSchema = z.object({
  flags: z.record(z.string(), z.object({ buildTime: z.boolean(), runtime: z.boolean(), literal: z.boolean(), multiline: z.boolean() })),
  writeOnly: z.array(z.string()), // names only: these are missing from GET env
  history: z.record(z.string(), z.object({ valueChangedAt: z.date().nullable(), lastReadAt: z.date().nullable() })), // null: not known (older than the record) or never read
  applicable: z.object({ buildTime: z.boolean(), literal: z.boolean() }),
  limits: z.object({ multilineValueBytes: z.number(), multilineKeys: z.number(), multilineTotalBytes: z.number(), buildTotalBytes: z.number() }),
});

// Attach a managed database to this app (auto-inject its connection URI into the app's env at deploy).
export const LinkDatabaseSchema = z
  .object({
    databaseId: z.string().min(1),
    // Optional override; defaults to the engine's conventional name (DATABASE_URL / REDIS_URL / …).
    envVar: z.string().min(1).max(128).optional(),
    // When the chosen key already exists as a literal in the app env, remove it so the link isn't shadowed.
    adoptEnv: z.boolean().optional(),
    // Redis / KeyDB / Dragonfly only: the logical database the app uses (redis://host:port/<n>). Taken from the adopted variable when it names one.
    dbIndex: z.number().int().min(0).max(MAX_REDIS_DB_INDEX).optional(),
  })
  .strict();
export type LinkDatabaseInput = z.infer<typeof LinkDatabaseSchema>;

export const SetBuildArgsSchema = z.object({
  buildArgs: z.record(z.string(), z.string()),
});
export type SetBuildArgsInput = z.infer<typeof SetBuildArgsSchema>;

// Build-time SECRETS: BuildKit `--secret id=<KEY>,src=<file>` mounts for DOCKERFILE builds. The key is the mount
// id, interpolated into the build command unquoted → strict identifier charset (shell-safe by construction).
export const BUILD_SECRET_KEY = BUILD_KEY_RE;
// The whole deploy script (secrets included, base64 → ×4/3) travels as ONE `bash -c` argument, whose limit is
// 128KiB on Linux — so the aggregate is capped well under it rather than per value only.
export const BUILD_SECRETS_MAX_TOTAL_BYTES = 48 * 1024;
/** Build arguments to move into build secrets (their values leave the image history). */
export const MoveBuildArgsSchema = z.object({ keys: z.array(z.string().min(1).max(256)).min(1).max(200) });
export type MoveBuildArgsInput = z.infer<typeof MoveBuildArgsSchema>;

export const SetBuildSecretsSchema = z.object({
  buildSecrets: guardedRecord(z.string().regex(BUILD_SECRET_KEY, "secret ids must be identifiers (letters, digits, _)"), z.string().max(BUILD_SECRETS_MAX_TOTAL_BYTES))
    .refine((r) => Object.keys(r).length <= 64, { message: "at most 64 build secrets" })
    .refine((r) => Object.values(r).reduce((n, v) => n + Buffer.byteLength(v, "utf8"), 0) <= BUILD_SECRETS_MAX_TOTAL_BYTES, {
      message: `build secrets total at most ${BUILD_SECRETS_MAX_TOTAL_BYTES / 1024}KB`,
    }),
});
export type SetBuildSecretsInput = z.infer<typeof SetBuildSecretsSchema>;

export const RenameSchema = z.object({
  name: z.string().min(1).max(100),
});
export type RenameInput = z.infer<typeof RenameSchema>;

// Free-text operator note. Stored verbatim and only ever displayed (never interpolated into a shell/label),
// so no character restriction beyond a length cap; null/"" clears it.
export const SetDescriptionSchema = z.object({
  description: z.string().max(2000).nullable(),
});
export type SetDescriptionInput = z.infer<typeof SetDescriptionSchema>;

// A custom app icon: a base64-encoded PNG. The string cap (~96k chars ≈ 70KB decoded) keeps the JSON body
// under Express's 100KB limit; the real PNG/square/size validation is server-side in ApplicationsService.
export const SetIconSchema = z.object({
  data: z.string().min(1).max(96_000),
});
export type SetIconInput = z.infer<typeof SetIconSchema>;

// Pick a brand icon from the shared set; null clears the pick. The service checks the key against the set.
export const SetIconKeySchema = z.object({ iconKey: z.string().min(1).max(64).nullable() }).strict();
export type SetIconKeyInput = z.infer<typeof SetIconKeySchema>;

export const SetDockerOptionsSchema = z.object({
  dockerOptions: z.string().max(2000).nullable(),
});
export type SetDockerOptionsInput = z.infer<typeof SetDockerOptionsSchema>;

// Instance-owner-only toggle that lifts the docker-options host-escape denylist for one app.
export const SetAllowPrivilegedDockerOptionsSchema = z.object({ allow: z.boolean() }).strict();
export type SetAllowPrivilegedDockerOptionsInput = z.infer<typeof SetAllowPrivilegedDockerOptionsSchema>;
export const SetAllowProxyLabelsSchema = z.object({ allow: z.boolean() }).strict();
export type SetAllowProxyLabelsInput = z.infer<typeof SetAllowProxyLabelsSchema>;

// Pre/post-deploy hook commands. Arbitrary shell run inside a container of the app's image (pre: a
// one-shot container before the swap, e.g. DB migrations; post: inside the live container after the
// health gate). NUL bytes are rejected (they would break the shell `-c` arg); length is capped. null
// clears the hook. Execution is shell-quoted + container-scoped in the deploy script, never on the host.
export const SetDeployHooksSchema = z
  .object({
    preDeployCommand: z
      .string()
      .max(4000)
      .nullable()
      .refine((s) => s === null || !s.includes("\0"), "command must not contain a NUL byte"),
    postDeployCommand: z
      .string()
      .max(4000)
      .nullable()
      .refine((s) => s === null || !s.includes("\0"), "command must not contain a NUL byte"),
    // COMPOSE only: the service the hook runs in (a compose service key). Replace semantics when present.
    composeHookService: z
      .string()
      .max(63)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, "invalid service name")
      .nullable()
      .optional(),
  })
  .strict();
export type SetDeployHooksInput = z.infer<typeof SetDeployHooksSchema>;

// Container ENTRYPOINT/CMD override for IMAGE/GIT classic apps. Exec-form argv (one token per element),
// passed to `docker run` with no implicit shell — so it works on shell-less (distroless/scratch) images.
// For shell semantics the user sets the entrypoint to ["sh","-c"] and puts the script in the command; that
// then requires sh in the image (their explicit choice). A NUL byte is rejected (breaks the `-c` arg). Each
// field is replace-semantics: null = image default; containerEntrypoint [] clears the image entrypoint.
const ARGV_TOKEN = z.string().min(1).max(4096).refine((s) => !s.includes("\0"), "argument must not contain a NUL byte");
export const SetContainerCommandSchema = z
  .object({
    containerEntrypoint: z.array(ARGV_TOKEN).max(32).nullable(),
    containerCommand: z.array(ARGV_TOKEN).max(64).nullable(),
  })
  .strict()
  .refine(
    (d) => (d.containerCommand ?? []).join("").length + (d.containerEntrypoint ?? []).join("").length <= 16000,
    "container command is too long",
  );
export type SetContainerCommandInput = z.infer<typeof SetContainerCommandSchema>;

// Per-app custom container labels (classic docker-run + swarm). The body is the FULL desired map (replace
// semantics); `{labels:{}}` is "Reset to defaults". The zod shape bounds the input; assertSafeCustomLabels in the
// service is authoritative (reserved namespaces, case-insensitive duplicates, dockerOptions collisions).
export const SetCustomLabelsSchema = z
  .object({
    labels: guardedRecord(
        z.string().min(1).max(CUSTOM_LABEL_LIMITS.keyMax).regex(CUSTOM_LABEL_KEY_RE),
        z
          .string()
          .max(CUSTOM_LABEL_LIMITS.valueMax)
          // eslint-disable-next-line no-control-regex
          .refine((v) => !/[\x00-\x1f\x7f]/.test(v), "control characters not allowed"),
      )
      .refine((m) => Object.keys(m).length <= CUSTOM_LABEL_LIMITS.maxCount, `at most ${CUSTOM_LABEL_LIMITS.maxCount} labels`),
  })
  .strict();
export type SetCustomLabelsInput = z.infer<typeof SetCustomLabelsSchema>;

// GET /apps/:id/labels: every label Tugra applies (read-only, derived on each deploy) plus the operator's custom
// labels. The reserved prefixes / limits / key pattern ride along so the web never hardcodes them.
export const AppLabelsViewSchema = z.object({
  engine: z.enum(["docker", "compose", "swarm"]),
  editable: z.boolean(),
  editableReason: z.enum(["compose", "preview"]).nullable(),
  applyMode: z.literal("next_deploy"),
  tugra: z.array(
    z.object({
      scope: z.string(), // "container" | "service:<name>" | "swarm-service"
      key: z.string(),
      value: z.string().nullable(), // null when masked (basic-auth hashes / forward-auth address)
      masked: z.boolean(),
      purpose: z.enum(["traefik_routing", "proxy_network_pin", "alias", "config_mount_fp"]),
    }),
  ),
  custom: z.array(z.object({ key: z.string(), value: z.string() })),
  fromDockerOptions: z.array(z.object({ key: z.string(), value: z.string() })),
  reservedPrefixes: z.array(z.string()),
  limits: z.object({ maxCount: z.number(), keyMax: z.number(), valueMax: z.number(), totalBytes: z.number(), keyPattern: z.string() }),
  notes: z.array(z.enum(["rolling_health_labels", "needs_domain", "compose_user_labels", "image_labels_not_shown", "swarm_container_labels", "swarm_runtime_labels"])),
});
export type AppLabelsView = z.infer<typeof AppLabelsViewSchema>;

// Edit a COMPOSE app's docker-compose.yml after creation. Validated server-side (valid YAML + no
// privileged / host-escaping / host-bind compose) before it can reach a deploy.
export const SetComposeFileSchema = z.object({
  composeFile: z.string().min(1).max(256 * 1024),
});
export type SetComposeFileInput = z.infer<typeof SetComposeFileSchema>;

// Edit ONLY the content of one existing config mount on a COMPOSE app. The mount is addressed by its
// exact `target`; serviceName/target/mode stay server-controlled and are never accepted here (.strict()
// rejects them), so the YAML service key and index-derived host path can't be steered. Applies on the
// next deploy. Content holds `${KEY}` placeholders resolved at deploy; a NUL byte would break the jsonb
// write, so it is rejected up front.
export const SetConfigMountContentSchema = z
  .object({
    target: z.string().min(1).max(4096),
    content: z.string().max(64 * 1024).refine((s) => !s.includes("\0"), "content must not contain a NUL byte"),
  })
  .strict();
export type SetConfigMountContentInput = z.infer<typeof SetConfigMountContentSchema>;

export const SetBuildConfigSchema = z
  .object({
    registryId: z.string().min(1).nullable().optional(),
    pushToRegistry: z.boolean().optional(),
    buildServerId: z.string().min(1).nullable().optional(),
    // Custom pushed repo path (relative to the registry namespace) + mutable ALIAS tag template. undefined =
    // unchanged, null = clear. The service re-validates both against the effective registry/source.
    pushImageName: z.string().max(PUSH_NAME_MAX).regex(PUSH_NAME_RE, "invalid image name").nullable().optional(),
    pushImageTag: z.string().min(1).max(PUSH_TAG_TPL_MAX).regex(PUSH_TAG_TPL_RE, "invalid alias tag").nullable().optional(),
  })
  .strict();
export type SetBuildConfigInput = z.infer<typeof SetBuildConfigSchema>;

/** Deploy as a Docker Swarm service across a cluster, or clear it (clusterId: null) back to
 *  classic single-server deploy. replicas is clamped to >= 1 server-side. */
export const SetClusterConfigSchema = z
  .object({
    clusterId: z.string().min(1).nullable().optional(),
    replicas: z.number().int().min(1).max(100).nullable().optional(),
    /** The app's volumes are on a server this choice does not run it on: start it with empty volumes there. The data is not copied or deleted. */
    acknowledgeDataLeftBehind: z.boolean().optional(),
    /** The cluster's manager does not answer (a lost server): leave the cluster although the app's service there could not be removed. */
    acknowledgeServiceMayRun: z.boolean().optional(),
  })
  .strict();
export type SetClusterConfigInput = z.infer<typeof SetClusterConfigSchema>;

export const SetDeploySettingsSchema = z
  .object({
    deployStrategy: z.enum(["ROLLING", "RECREATE"]).optional(),
    rollbackOnFailure: z.boolean().optional(),
    // Rollback images retained for keep-N pruning; null resets to the built-in default (5).
    imagesToKeep: z.number().int().min(1).max(20).nullable().optional(),
    // ROLLING path: seconds to keep the previous container after cutover and re-probe the new one; a
    // sustained failure in that window auto-reverts to the previous version. 0 = off (<= the deploy-timeout
    // headroom). A per-app setting: new apps default to 30 (0 for compose), existing apps keep their stored value.
    postCutoverSoakSec: z.number().int().min(0).max(600).optional(),
    // Graceful-stop window (--stop-timeout / docker stop -t). null clears to Docker's default (10s).
    stopGracePeriodSec: z.number().int().min(1).max(3600).nullable().optional(),
    // ROLLING only: seconds both containers serve after the new one is healthy, before the old is stopped. 0 = off.
    drainSec: z.number().int().min(0).max(300).nullable().optional(),
  })
  .strict();
export type SetDeploySettingsInput = z.infer<typeof SetDeploySettingsSchema>;

// docker --gpus value: "all", a positive count, or "device=<ids>" (indices or GPU-UUIDs). "" clears it.
// Conservative charset (validated here, shell-quoted at deploy) so it can never inject into `docker run`.
const GPU_RE = /^(all|[1-9][0-9]*|device=[A-Za-z0-9,_.:-]+)$/;

// docker --cpuset-cpus value: cpu indices / ranges ("0-3", "0,2", "0-1,4"). "" clears it. Charset-restricted here and
// shell-quoted at deploy; range ordering is checked below.
const CPUSET_RE = /^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/;
/** Highest cpu index named by a (regex-valid) cpuset, or -1 when a range is reversed. */
export function cpusetMax(v: string): number {
  let max = 0;
  for (const part of v.split(",")) {
    const [lo, hi] = part.split("-").map(Number);
    const top = hi ?? lo;
    if (top < lo) return -1;
    max = Math.max(max, top);
  }
  return max;
}

export const SetLimitsSchema = z
  .object({
    memoryMb: z.number().int().min(16).max(1024 * 1024).nullable().optional(),
    cpus: z.number().min(0.1).max(64).nullable().optional(),
    // Soft swarm scheduling hints (advisory placement, not runtime ceilings). Swarm-only.
    reserveMemoryMb: z.number().int().min(16).max(1024 * 1024).nullable().optional(),
    reserveCpus: z.number().min(0.1).max(64).nullable().optional(),
    gpus: z.union([z.string().regex(GPU_RE), z.literal("")]).nullable().optional(),
    deployTimeoutSec: z.number().int().min(30).max(3600).nullable().optional(),
    // Classic (Image/Git) apps only — the service refuses non-null values for compose/swarm apps.
    // -1 = unlimited swap; otherwise total memory+swap in MB (>= memoryMb, checked against the stored value too).
    memorySwapMb: z.union([z.literal(-1), z.number().int().min(16).max(1024 * 1024)]).nullable().optional(),
    // -1 = unlimited; 0 is rejected (Docker treats it as "no limit" inconsistently).
    pidsLimit: z.union([z.literal(-1), z.number().int().min(1).max(4194304)]).nullable().optional(),
    shmSizeMb: z.number().int().min(1).max(1024 * 1024).nullable().optional(),
    cpuShares: z.number().int().min(2).max(262144).nullable().optional(),
    cpusetCpus: z.union([z.string().max(64).regex(CPUSET_RE), z.literal("")]).nullable().optional(),
  })
  // healthCmd moved to PUT /health-check; reject (not silently drop) a stale client still
  // sending it so a lost edit surfaces as an error instead of vanishing.
  .strict()
  // A reservation above the hard limit can never be scheduled. Only checkable when BOTH are sent in the same
  // call (the web form always does); a partial PATCH that omits the limit is left to Docker to reject at deploy.
  .refine((v) => v.reserveMemoryMb == null || v.memoryMb == null || v.reserveMemoryMb <= v.memoryMb, {
    message: "reserveMemoryMb must not exceed memoryMb",
    path: ["reserveMemoryMb"],
  })
  .refine((v) => v.reserveCpus == null || v.cpus == null || v.reserveCpus <= v.cpus, {
    message: "reserveCpus must not exceed cpus",
    path: ["reserveCpus"],
  })
  // Same-payload checks only; the service re-validates against the stored values (authoritative).
  .refine((v) => v.memorySwapMb == null || v.memorySwapMb === -1 || v.memoryMb == null || v.memorySwapMb >= v.memoryMb, {
    message: "memorySwapMb must not be below memoryMb",
    path: ["memorySwapMb"],
  })
  .refine((v) => !v.cpusetCpus || cpusetMax(v.cpusetCpus) >= 0, {
    message: "cpusetCpus has a reversed range",
    path: ["cpusetCpus"],
  });
export type SetLimitsInput = z.infer<typeof SetLimitsSchema>;

// placement: structured rules, never a raw docker expression from the client. The picker never emits
// type "nodeId" (it offers hostname/role/label — hostname is the human-legible, live-list-sourced id); nodeId
// is accepted for advanced API/PAT callers only.
export const PlacementConstraintSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hostname"), op: z.enum(["eq", "ne"]).default("eq"), value: z.string().min(1).max(253).regex(/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/) }),
  z.object({ type: z.literal("nodeId"), op: z.enum(["eq", "ne"]).default("eq"), value: z.string().regex(/^[a-z0-9]{5,50}$/i) }),
  z.object({ type: z.literal("role"), op: z.enum(["eq", "ne"]).default("eq"), value: z.enum(["manager", "worker"]) }),
  z.object({ type: z.literal("label"), op: z.enum(["eq", "ne"]).default("eq"), key: z.string().regex(LABEL_KEY_RE), value: z.string().regex(LABEL_VALUE_RE) }),
]);
export const SetPlacementSchema = z
  .object({
    constraints: z.array(PlacementConstraintSchema).max(10),
    spreadLabelKey: z.string().regex(LABEL_KEY_RE).nullable(),
  })
  .strict();
export type SetPlacementInput = z.infer<typeof SetPlacementSchema>;

export const SetHealthCheckSchema = z
  .object({
    type: z.enum(["NONE", "HTTP", "CMD"]).nullable().optional(), // null = auto-derive
    // A URL path — the probe interpolates it into the deploy script's curl URL. Restrict to
    // safe path characters with NO shell/URL-control metacharacters (no whitespace, quotes,
    // and crucially no '&'/'?'/'#' which would either background a command or split the URL).
    // A probe path never needs a query/fragment. Combined with single-quoting at the call
    // site this is defence-in-depth against shell injection.
    path: z
      .string()
      .max(200)
      .regex(/^\/[A-Za-z0-9\-._~/%=]*$/, "path must start with / and use URL-safe characters")
      .nullable()
      .optional(),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    // HTTP method for the probe. null/"GET" = GET. A fixed allow-list (no free text → no curl-flag
    // injection); the deploy script passes it as `-X <METHOD>` only when it is not GET.
    method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]).nullable().optional(),
    // HTTP scheme for the probe. null/"http" = plain HTTP. "https" probes over TLS with cert
    // verification skipped (curl -k) so a self-signed/internal HTTPS health endpoint still checks.
    scheme: z.enum(["http", "https"]).nullable().optional(),
    // HTTP check: require this literal substring in the response body (null = status-only; the web card
    // sends null, never ""). It is matched with `grep -F` (fixed string, no regex) against the body and
    // single-quoted at the call site, so it is injection-safe; newlines/CR/NUL are rejected so it can never
    // break the one-line probe, and a whitespace-only needle is rejected (it would match almost any body).
    responseText: z
      .string()
      .max(200)
      .regex(/^[^\n\r\0]+$/, "responseText must be a single line without control characters")
      .refine((v) => v.trim().length > 0, "responseText cannot be only whitespace")
      .nullable()
      .optional(),
    command: z.string().min(1).max(1000).nullable().optional(),
    // Timing knobs (seconds), null = use the built-in default. Bounded so a typo can't wedge a deploy for
    // hours: a slow-booting app raises startPeriod/retries; interval/timeout tune the poll cadence.
    interval: z.number().int().min(1).max(300).nullable().optional(),
    timeout: z.number().int().min(1).max(120).nullable().optional(),
    retries: z.number().int().min(1).max(100).nullable().optional(),
    startPeriod: z.number().int().min(0).max(1800).nullable().optional(),
    // For an HTTP check: require this exact status (e.g. 200) instead of the default "any code < 500".
    expectedStatus: z.number().int().min(100).max(599).nullable().optional(),
  })
  .refine((v) => v.type !== "CMD" || (v.command != null && v.command.trim().length > 0), {
    message: "a CMD health check requires a command",
    path: ["command"],
  });
export type SetHealthCheckInput = z.infer<typeof SetHealthCheckSchema>;

export const SetCredentialsSchema = z
  .object({
    gitToken: z.string().min(1).nullable().optional(),
    // The login the app's images are pulled with, for any kind of app (a Git build: its base images): one of the team's registries, or one
    // written by hand. null removes it.
    registry: z
      .union([
        z.object({ registryId: z.string().min(1) }).strict(),
        z.object({
          url: z.string().min(1).optional(),
          user: z.string().min(1),
          token: z.string().min(1),
        }),
      ])
      .nullable()
      .optional(),
  })
  .refine((d) => d.gitToken !== undefined || d.registry !== undefined, {
    message: "provide gitToken and/or registry",
  });
export type SetCredentialsInput = z.infer<typeof SetCredentialsSchema>;

export const SetEnvironmentSchema = z.object({
  environmentId: z.string().min(1), // required: every app belongs to an environment
});
export type SetEnvironmentInput = z.infer<typeof SetEnvironmentSchema>;

// An IPv4/IPv6 address or CIDR (a Traefik ipallowlist source range). Validated with node:net (no brittle
// IPv6 regex): the address part must parse, and a `/prefix` must be in range for the family.
const IP_OR_CIDR = z.string().min(1).max(49).refine((s) => {
  const [addr, prefix, ...rest] = s.split("/");
  if (rest.length) return false;
  const fam = netIsIP(addr);
  if (fam === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const p = Number(prefix);
  return fam === 4 ? p <= 32 : p <= 128;
}, "must be an IPv4/IPv6 address or CIDR");

// One IP allowlist entry: an address, a CIDR, or `cloudflare` (Cloudflare's edge ranges, expanded at deploy time;
// the origin lock). The entry is case-sensitive on purpose: one spelling is stored and compared everywhere.
const IP_ALLOWLIST_ENTRY = z.union([z.literal(CLOUDFLARE_ALLOWLIST_ENTRY), IP_OR_CIDR]);

export const SetDomainOptionsSchema = z
  .object({
    domainRedirect: z.enum(["www", "root", "both"]).nullable().optional(),
    securityHeaders: z.boolean().optional(),
    gzip: z.boolean().optional(),
    forwardAuth: z.string().url().nullable().optional(),
    // IP allowlist (CIDRs/addresses, and `cloudflare` for Cloudflare's edge only); empty array clears it (open to
    // all). Capped at 50 entries.
    ipAllowlist: z.array(IP_ALLOWLIST_ENTRY).max(50).optional(),
    // Authenticated Origin Pulls on top of the Cloudflare lock (`cloudflare` in ipAllowlist): the HTTPS routers also require
    // Cloudflare's origin-pull client certificate. Turning it on is refused without the lock; removing the lock turns it off.
    cloudflareAop: z.boolean().optional(),
    // The owner's own origin-pull certificate(s) in PEM (public certificates only, up to 5); null = Cloudflare's shared certificate.
    cloudflareAopCa: z.string().max(32_768).nullable().optional(),
    // Path-prefix routing: must start with "/", only URL-path characters (it is interpolated into a Traefik
    // rule, so no whitespace/backtick/control chars). null/"" clears it (serve at host root).
    pathPrefix: z
      .string()
      .regex(/^\/[A-Za-z0-9._~\-/]*$/, "pathPrefix must start with / and contain only URL-path characters")
      .max(256)
      .nullable()
      .optional(),
    stripPrefix: z.boolean().optional(),
    // Issue this custom domain's certificate with DNS-01 (per host, no wildcard) through the server's DNS-01
    // resolver. Enabling is refused unless the server holds usable DNS-01 credentials.
    dnsChallenge: z.boolean().optional(),
    // Per-app rate limit; null clears it. average/burst are requests, period is the window.
    rateLimit: z
      .object({
        average: z.number().int().min(1).max(1_000_000),
        burst: z.number().int().min(1).max(1_000_000),
        period: z.enum(["1s", "1m", "1h"]),
      })
      .nullable()
      .optional(),
  })
  .refine(
    (d) =>
      d.domainRedirect !== undefined ||
      d.securityHeaders !== undefined ||
      d.gzip !== undefined ||
      d.forwardAuth !== undefined ||
      d.ipAllowlist !== undefined ||
      d.cloudflareAop !== undefined ||
      d.cloudflareAopCa !== undefined ||
      d.pathPrefix !== undefined ||
      d.stripPrefix !== undefined ||
      d.dnsChallenge !== undefined ||
      d.rateLimit !== undefined,
    { message: "provide domainRedirect, securityHeaders, gzip, forwardAuth, ipAllowlist, cloudflareAop, cloudflareAopCa, pathPrefix, stripPrefix, dnsChallenge and/or rateLimit" },
  );
export type SetDomainOptionsInput = z.infer<typeof SetDomainOptionsSchema>;

// HTTP Basic Auth users. The username can't hold `:` or `,` (the htpasswd `user:hash,user:hash` separators);
// the password is hashed server-side (bcrypt) and NEVER stored, so only basic sanity limits apply. Replace-
// set semantics: the whole list is sent each time; an empty array clears basic auth. Capped at 20 users.
export const SetBasicAuthSchema = z.object({
  users: z
    .array(
      z.object({
        user: z.string().min(1).max(64).regex(/^[A-Za-z0-9._@-]+$/, "username may use letters, digits and . _ @ -"),
        password: z.string().min(1).max(128).refine((s) => !/[\r\n\0]/.test(s), "password must be a single line"),
      }).strict(),
    )
    .max(20)
    .refine((us) => new Set(us.map((u) => u.user)).size === us.length, { message: "duplicate username" }),
}).strict();
export type SetBasicAuthInput = z.infer<typeof SetBasicAuthSchema>;

// Custom redirect rules → one Traefik redirectregex middleware each. `regex` (a Go-RE2 pattern, matched
// against the full request URL) and `replacement` (may reference capture groups via ${1}) are interpolated
// into Traefik labels, so both are single-line (no CR/LF/NUL — they must stay one label value) and length-
// capped; the deploy boundary shell/YAML-escapes them. `permanent` → 301 (true) vs 302. Replace-set
// semantics: the whole list is sent each time; an empty array clears all redirects. Capped at 20 rules.
export const SetRedirectsSchema = z.object({
  redirects: z
    .array(
      z
        .object({
          regex: z.string().min(1).max(1024).refine((s) => !/[\r\n\0]/.test(s), "regex must be a single line"),
          replacement: z.string().min(1).max(1024).refine((s) => !/[\r\n\0]/.test(s), "replacement must be a single line"),
          permanent: z.boolean(),
        })
        .strict(),
    )
    .max(20),
}).strict();
export type SetRedirectsInput = z.infer<typeof SetRedirectsSchema>;

// Docker restart policy for the app container. One of Docker's standard policies; null clears it back to the
// "unless-stopped" default. A raw dockerOptions `--restart` still overrides it at deploy time (escape hatch).
// `maxRetries` caps on-failure restarts (rendered as `on-failure:N`); only valid with that policy.
export const SetRestartPolicySchema = z.object({
  restartPolicy: z.enum(["no", "always", "unless-stopped", "on-failure"]).nullable(),
  maxRetries: z.number().int().min(1).max(1000).nullable().optional(),
}).strict().refine(
  (d) => d.maxRetries == null || d.restartPolicy === "on-failure",
  { message: "maxRetries only applies to the on-failure restart policy", path: ["maxRetries"] },
);
export type SetRestartPolicyInput = z.infer<typeof SetRestartPolicySchema>;

// Upload a custom TLS cert (certType "custom"). The 64 KiB cap mirrors parseCustomCert's; the real
// validation (PEM shape, key-to-cert match, domains/expiry) happens server-side in the service.
export const SetCustomCertSchema = z.object({
  cert: z.string().min(1).max(65536),
  key: z.string().min(1).max(65536),
});
export type SetCustomCertInput = z.infer<typeof SetCustomCertSchema>;

// Clone an app into a new one (same server + environment). Only the new name is operator-settable; the
// domain/cert/webhook/host-ports are reset server-side, not carried over.
export const CloneAppSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    // Target server for the clone (must be in the same team). Omitted / same as source = same-server clone.
    serverId: z.string().min(1).optional(),
    // Target environment (must be in the same team). Omitted = the source's environment. Used by
    // environment clone to place the copy in a new environment.
    environmentId: z.string().min(1).optional(),
  })
  .strict();
export type CloneAppInput = z.infer<typeof CloneAppSchema>;

// --- Edit source/build settings after create (day-2 config) ---
const BUILD_TYPES = ["NIXPACKS", "DOCKERFILE", "STATIC", "RAILPACK", "HEROKU"] as const;
// A git branch: safe chars, no "..", no leading "-", capped.
export const BRANCH = z.string().min(1).max(255).regex(/^[A-Za-z0-9._#/-]+$/).refine((b) => !b.includes("..") && !b.startsWith("-"), "invalid branch");
// A docker image ref: no whitespace, no leading "-" (option injection), capped.
const IMAGE = z.string().min(1).max(512).refine((s) => !/\s/.test(s) && !s.startsWith("-"), "invalid image reference");
// (REPO_PATH + BASE_DIR are declared above CreateAppSchema — shared with the create path.)
// A build command injected into a generated Dockerfile — reject newlines/NUL (which would add instructions).
/** Inline Dockerfile sanity: no NUL, and the first non-ARG instruction must be FROM (BOM, blank lines, comments and
 *  parser directives are skipped). Returns a reason, or null when acceptable. Shared shape with the web check. */
export function inlineDockerfileProblem(text: string): string | null {
  if (text.includes("\0")) return "Dockerfile must not contain a NUL byte";
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let cont = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (cont) {
      cont = line.endsWith("\\");
      continue;
    }
    if (line === "" || line.startsWith("#")) continue;
    if (/^ARG(\s|$)/i.test(line)) {
      cont = line.endsWith("\\");
      continue;
    }
    return /^FROM(\s|$)/i.test(line) ? null : "the first instruction of the Dockerfile must be FROM (only ARG may precede it)";
  }
  return "the Dockerfile has no FROM instruction";
}

const BUILD_CMD = z.string().min(1).max(1000).refine((s) => !/[\r\n\0]/.test(s), "must be a single line");

// Change where the app's code/image comes from (same source TYPE only — the service enforces by app.source).
export const SetSourceSchema = z
  .object({
    gitUrl: GIT_URL.optional(),
    gitBranch: BRANCH.optional(),
    // Pin to a specific commit SHA (7–40 hex). null = unpin → deploy the branch HEAD. GIT / git-compose only.
    gitCommit: z.string().regex(/^[0-9a-fA-F]{7,40}$/, "commit must be a 7–40 character hex SHA").nullable().optional(),
    gitSourceId: z.string().min(1).nullable().optional(), // null = unlink the GitHub App
    image: IMAGE.optional(),
    composePath: COMPOSE_PATH.optional(), // COMPOSE-from-git only: move to a different compose file in the repo
    gitSubmodules: z.boolean().optional(), // COMPOSE-from-git only (a GIT app has it in its build settings): fetch the submodules after the clone
  })
  .strict()
  .refine((d) => Object.keys(d).length > 0, { message: "provide at least one field to change" });
export type SetSourceInput = z.infer<typeof SetSourceSchema>;

// Change the build strategy (GIT apps only). Fields not valid for the chosen type must be absent.
export const SetBuildSchema = z
  .object({
    buildType: z.enum(BUILD_TYPES),
    dockerfilePath: REPO_PATH.nullable().optional(),
    // DOCKERFILE build: multi-stage target stage. Safe charset (a Dockerfile stage name), shq'd in the script.
    dockerBuildTarget: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/, "invalid build target").nullable().optional(),
    buildCommand: BUILD_CMD.nullable().optional(),
    outputDir: REPO_PATH.nullable().optional(),
    // NIXPACKS install/build/start command overrides (null = Nixpacks auto-detect). Single-line commands,
    // shq'd into the `--env NIXPACKS_*_CMD=…` flags and run by Nixpacks inside the build container.
    nixpacksInstallCmd: BUILD_CMD.nullable().optional(),
    nixpacksBuildCmd: BUILD_CMD.nullable().optional(),
    nixpacksStartCmd: BUILD_CMD.nullable().optional(),
    // DOCKERFILE build only: Dockerfile text used with `-f` (written outside the clone; the repo is still the build
    // context). null/absent = the repository's Dockerfile. Replace semantics. 48 KiB so the base64 fits SCRIPT_MAX_BYTES.
    inlineDockerfile: DOCKERFILE_TEXT.nullable().optional(),
    // Monorepo build root — valid for every build type, so no type-gated refine (unlike the fields above).
    baseDirectory: BASE_DIR.nullable().optional(),
    // Git clone + build behaviour. All optional: omitted = keep the stored value (importer / old clients).
    gitSubmodules: z.boolean().optional(),
    gitLfs: z.boolean().optional(),
    gitShallowClone: z.boolean().optional(),
    disableBuildCache: z.boolean().optional(),
    injectEnvAsBuildArgs: z.boolean().optional(),
    sourceCommitMode: z.enum(["OFF", "RUNTIME", "BUILD"]).optional(),
  })
  .strict()
  .refine((d) => d.buildType === "DOCKERFILE" || (d.dockerfilePath == null && d.dockerBuildTarget == null && d.inlineDockerfile == null), { message: "dockerfilePath/dockerBuildTarget/inlineDockerfile apply only to the DOCKERFILE build type" })
  .refine((d) => d.buildType === "STATIC" || (d.buildCommand == null && d.outputDir == null), { message: "buildCommand/outputDir apply only to the STATIC build type" })
  .refine((d) => d.buildType === "NIXPACKS" || (d.nixpacksInstallCmd == null && d.nixpacksBuildCmd == null && d.nixpacksStartCmd == null), { message: "nixpacks command overrides apply only to the NIXPACKS build type" })
  .refine((d) => d.buildType === "DOCKERFILE" || d.injectEnvAsBuildArgs !== true, { message: "injectEnvAsBuildArgs applies only to the DOCKERFILE build type" })
  .refine((d) => d.buildType !== "RAILPACK" || d.disableBuildCache !== true, { message: "disableBuildCache is not supported for the Railpack build pack" });
export type SetBuildInput = z.infer<typeof SetBuildSchema>;

// Watch paths: repo-relative glob patterns (leading `!` = exclude) gating whether a push deploys. The charset
// allows glob metacharacters (*?{}[],!) + path chars but bars whitespace / quotes / $ ; | & backtick / NUL —
// so a pattern can never be more than a glob (it is matched in-process, never shell-interpolated). Capped at
// 50 patterns, each <= 256 chars. An empty array clears them (back to deploy-on-every-push).
const WATCH_GLOB = z
  .string()
  .min(1)
  .max(256)
  .regex(/^!?[A-Za-z0-9_./*?{}\[\],-]+$/, "invalid watch-path glob");
export const SetWatchPathsSchema = z.object({
  watchPaths: z.array(WATCH_GLOB).max(50),
}).strict();
export type SetWatchPathsInput = z.infer<typeof SetWatchPathsSchema>;

// Per-app push-to-deploy switch.
export const SetAutoDeploySchema = z.object({ enabled: z.boolean() }).strict();

/** A read-only root filesystem: the container writes only to /tmp, its volumes and these paths (each a tmpfs). */
export const SetReadOnlyRootfsSchema = z
  .object({
    enabled: z.boolean(),
    writablePaths: z
      .array(z.string().max(200).regex(/^(?!.*(?:^|\/)\.\.(?:\/|$))\/[A-Za-z0-9._/-]{1,200}$/, "an absolute path of letters, digits, . _ - and /"))
      .max(16)
      .default([]),
  })
  .strict();
export type SetReadOnlyRootfsInput = z.infer<typeof SetReadOnlyRootfsSchema>;
export type SetAutoDeployInput = z.infer<typeof SetAutoDeploySchema>;

// Per-app "image update available" check switch (IMAGE apps): off stops the scheduled probes for this app.
export const SetImageUpdateCheckSchema = z.object({ enabled: z.boolean() }).strict();
export type SetImageUpdateCheckInput = z.infer<typeof SetImageUpdateCheckSchema>;

// Extra published ports beyond the ingress one (raw host:container TCP/UDP maps). Capped at 20; a host
// port + protocol can't repeat (two maps can't bind the same one). An empty array clears them.
export const SetExtraPortsSchema = z.object({
  ports: z
    .array(
      z.object({
        hostPort: z.number().int().min(1).max(65535),
        containerPort: z.number().int().min(1).max(65535),
        protocol: z.enum(["tcp", "udp"]).default("tcp"),
        // Which host address the port is published on: every interface (default, what a published port always did) or
        // 127.0.0.1 only, so the port is reachable from the server itself (an SSH tunnel, a local agent) and not from outside.
        // A public port bypasses the proxy (IP allowlist, Cloudflare lock, auth) and Docker opens it past the host firewall.
        bind: z.enum(["public", "loopback"]).optional(),
        // Published on this one host address only (a private, VPN or Tailscale address): reachable there and nowhere else. A literal
        // IPv4/IPv6 address, never the unspecified one (that is "public"), and never together with "loopback".
        hostIp: z.string().max(45).refine(isBindableHostIp, { message: "hostIp must be a literal IPv4 or IPv6 address other than 0.0.0.0 / ::" }).optional(),
        // A range: host ports hostPort..hostPortEnd to container ports containerPort.. (at most 1000 ports).
        hostPortEnd: z.number().int().min(2).max(65535).optional(),
      }).strict()
        .refine((p) => !(p.hostIp !== undefined && p.bind === "loopback"), { message: "a port is either loopback or bound to hostIp, not both" })
        .refine((p) => p.hostPortEnd === undefined || isValidRangeEnd(p.hostPort, p.hostPortEnd, p.containerPort), { message: `hostPortEnd must follow hostPort, span at most ${EXTRA_PORT_RANGE_MAX} ports, and keep the container range within 65535` }),
    )
    .max(20)
    // two entries of one protocol may not share a host port, a range counted port by port
    .refine((ps) => {
      const seen = new Set<string>();
      for (const p of ps) for (const port of extraPortHostPorts(p)) {
        const k = `${port}/${p.protocol}`;
        if (seen.has(k)) return false;
        seen.add(k);
      }
      return true;
    }, { message: "a host port + protocol can't repeat (ranges included)" }),
}).strict();
export type SetExtraPortsInput = z.infer<typeof SetExtraPortsSchema>;

// Which host address an app's main host port is published on: every interface ("public", what a published port always did) or
// 127.0.0.1 only ("loopback"): reachable from the server itself (an SSH tunnel, a local service), never from outside. A public host
// port bypasses the proxy (IP allowlist, Cloudflare lock, auth) and Docker opens it past the host firewall. Applies on the next deploy.
export const SetHostPortBindSchema = z.object({ bind: z.enum(["public", "loopback"]) }).strict();
export type SetHostPortBindInput = z.infer<typeof SetHostPortBindSchema>;

// Docker network aliases: extra DNS names the container answers to on its user-defined network. Each must be
// a DNS label (lowercase letters/digits/hyphen, not starting/ending with a hyphen) — the same shape Docker
// accepts for --network-alias — so a value can never inject a flag; it is shell-quoted at the call site too.
// Replace-set (the whole list each time); empty clears. Capped at 20.
export const DNS_LABEL = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "a network alias must be a DNS label (a-z, 0-9, hyphen)")
  // SECURITY: a `tugra-`/`tugra_`-prefixed alias on the shared network (tugra-proxy / tugra-net) would add a
  // second DNS answer for a Tugra-managed container (traefik=tugra-proxy, the panel routers tugra-panel-hub/
  // -web, the agent, tugra_db_<id>) and let a tenant intercept panel/ingress/other-tenant traffic. Mirror the
  // compose container_name guard (RESERVED_CONTAINER_NAME = /^tugra[-_]/i).
  .regex(/^(?!tugra[-_])/i, "a network alias cannot start with 'tugra-' (reserved for Tugra-managed containers)");
export const SetNetworkAliasesSchema = z
  .object({
    aliases: z.array(DNS_LABEL).max(20).refine((a) => new Set(a).size === a.length, { message: "an alias can't repeat" }),
  })
  .strict();
export type SetNetworkAliasesInput = z.infer<typeof SetNetworkAliasesSchema>;

// Extra user Docker networks the app joins + a stable container alias. Names are DNS labels (no underscore, which
// also excludes compose default networks and docker_gwbridge) and never a Docker built-in or a Tugra-managed
// network (except the shared per-server `tugra-apps` bridge). The alias reuses the DNS_LABEL guard (incl. the
// tugra- prefix refusal). undefined = keep, null (alias) = clear.
export const NETWORK_NAME = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "a network name must be a DNS label (a-z, 0-9, hyphen)")
  .refine(isUserNetworkNameAllowed, "reserved network name ('tugra-*' except 'tugra-apps', or a docker built-in)");
export const SetNetworksSchema = z
  .object({
    networks: z
      .array(NETWORK_NAME)
      .max(10)
      .refine((a) => new Set(a).size === a.length, { message: "a network can't repeat" })
      .optional(),
    containerAlias: DNS_LABEL.nullable().optional(),
  })
  .strict()
  .refine((d) => d.networks !== undefined || d.containerAlias !== undefined, { message: "nothing to update" });
export type SetNetworksInput = z.infer<typeof SetNetworksSchema>;

// Hub-owned extra network attachments of a COMPOSE app's services: attach ONE compose service to a user network (created
// by the deploy) under DNS aliases, so sibling apps that join the same network reach a stateful service privately.
// Replace-set (the whole list each time); empty clears. At most 8 rows. The shared `tugra-apps` bridge is refused here
// (its lifecycle is not the compose deploy's).
export const SetComposeNetworksSchema = z
  .object({
    networks: z
      .array(
        z
          .object({
            network: NETWORK_NAME.refine((n) => n !== "tugra-apps", "the shared tugra-apps bridge cannot be attached to a compose service"),
            service: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/, "invalid compose service name"),
            aliases: z.array(DNS_LABEL).max(4).refine((a) => new Set(a).size === a.length, { message: "an alias can't repeat" }),
          })
          .strict(),
      )
      .max(8, "at most 8 network attachments")
      .refine((rows) => new Set(rows.map((r) => `${r.network}\u0000${r.service}`)).size === rows.length, { message: "a service can join a network only once" }),
  })
  .strict();
export type SetComposeNetworksInput = z.infer<typeof SetComposeNetworksSchema>;

// The ingress container port an IMAGE/GIT app listens on inside the container (proxy routes here). Editable
// after create so a wrong imported value (default 80) can be fixed without recreating the app. COMPOSE apps
// infer this from their YAML, so the setter rejects them.
export const SetContainerPortSchema = z.object({
  containerPort: z.number().int().min(1).max(65535),
}).strict();
export type SetContainerPortInput = z.infer<typeof SetContainerPortSchema>;

export const SetDomainSchema = z.object({
  domain: z.string().trim().min(1).max(253).regex(DOMAIN_RE, "invalid domain").nullable(),
});
export type SetDomainInput = z.infer<typeof SetDomainSchema>;

// Multi-domain alias hostnames. Same charset as the primary (DOMAIN_RE bars backticks/spaces/wildcards →
// no Traefik-rule injection) but additionally: lowercased + trailing-dot stripped (so the panel-domain /
// dedup checks are exact), each DNS label <= 63 chars, and the last label not all-digits (rejects IP
// literals, which DOMAIN_RE accepts but Let's Encrypt can't issue for). Capped at 10 per app, no duplicates.
const ALIAS_HOST = z
  .string()
  .trim()
  .transform((h) => h.replace(/\.+$/, "").toLowerCase())
  .refine((h) => h.length >= 1 && h.length <= 253 && DOMAIN_RE.test(h), "invalid domain")
  .refine((h) => h.split(".").every((l) => l.length <= 63), "a DNS label exceeds 63 characters")
  .refine((h) => !/^\d+$/.test(h.split(".").pop() ?? ""), "the top-level label can't be all digits (not a hostname)");
export const SetExtraDomainsSchema = z
  .object({ domains: z.array(ALIAS_HOST).max(10, "at most 10 extra domains") })
  .strict()
  .refine((d) => new Set(d.domains).size === d.domains.length, { message: "duplicate domains" });
export type SetExtraDomainsInput = z.infer<typeof SetExtraDomainsSchema>;

// Per-service domains for a COMPOSE app: route a named service (on a container port) to its own hostname.
// `service` is written as a raw YAML key + hashed into a router name, so the charset is load-bearing (no
// spaces/colons/quotes/newlines). Hostnames reuse the alias rules; no duplicate hostnames; capped at 20.
const COMPOSE_SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export const SetServiceDomainsSchema = z
  .object({
    domains: z
      .array(
        z.object({
          service: z.string().trim().regex(COMPOSE_SERVICE_RE, "invalid compose service name"),
          hostname: ALIAS_HOST,
          port: z.number().int().min(1).max(65535),
        }).strict(),
      )
      .max(20, "at most 20 service domains"),
  })
  .strict()
  .refine((d) => new Set(d.domains.map((x) => x.hostname)).size === d.domains.length, { message: "duplicate hostnames" });
export type SetServiceDomainsInput = z.infer<typeof SetServiceDomainsSchema>;

// One-click custom-domain DNS auto-setup (Cloudflare). `dryRun` returns the plan without writing. `overwrite`
// is required before any pre-existing record pointing elsewhere is touched. Records are always DNS-only
// (proxied=false) — proxying is not exposed in v1 because a proxied record + Flexible SSL causes a redirect loop.
export const AutoSetupDomainSchema = z.object({
  domain: z.string().trim().min(1).max(253).regex(DOMAIN_RE, "invalid domain"),
  credentialId: z.string().min(1).optional(),
  includeWww: z.boolean().optional(),
  overwrite: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});
export type AutoSetupDomainInput = z.infer<typeof AutoSetupDomainSchema>;

// (Re)expose an existing app. A custom mode requires a domain; the other modes ignore it.
export const ExposeSchema = z
  .object({
    mode: z.enum(["magic", "port", "none", "custom"]),
    domain: z.string().trim().min(1).max(253).regex(DOMAIN_RE, "invalid domain").optional(),
  })
  .refine((d) => d.mode !== "custom" || !!d.domain, {
    message: "domain is required for custom mode",
    path: ["domain"],
  });
export type ExposeInput = z.infer<typeof ExposeSchema>;

export const PreviewConfigSchema = z.object({
  enabled: z.boolean(),
  // Env var names to DROP from a PR preview's copied env, so prod secrets never land in an ephemeral preview.
  // Validated like env keys; capped. Omitted = leave the current exclusion list unchanged.
  excludeEnvKeys: z.array(z.string().min(1).max(256).refine(isValidUserEnvKey, "invalid environment variable name")).max(100).optional(),
  // Max concurrent previews (a new PR beyond it evicts the oldest); null clears it (unlimited).
  limit: z.number().int().min(1).max(100).nullable().optional(),
  // Remove a preview after this many hours without a deploy; null = keep it until the request closes.
  ttlHours: z.number().int().min(1).max(8760).nullable().optional(),
  // Only requests that carry one of these labels get a preview; [] = every request.
  labels: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
});
export type PreviewConfigInput = z.infer<typeof PreviewConfigSchema>;

export const DeploySchema = z.object({
  noCache: z.boolean().optional(),
  /** Answer as soon as the deploy has started or is queued, instead of when it is over. */
  detach: z.boolean().optional(),
});
export type DeployInput = z.infer<typeof DeploySchema>;

export const FromTemplateSchema = z.object({
  name: z.string().min(1),
  serverId: z.string().min(1),
  environmentId: z.string().min(1).optional(),
  deploy: z.boolean().optional(), // one-call install: create + best-effort deploy
  fields: z.record(z.string(), z.string()).optional(), // user-entered install values (override generated defaults)
  composeOverride: z.string().min(1).optional(), // fork-free compose edit (validated for host-escape)
  envOverride: EnvRecordSchema.optional(), // extra/override env entries (encrypted, layered last)
});
export type FromTemplateInput = z.infer<typeof FromTemplateSchema>;

export const SetVolumesSchema = z.object({
  volumes: z
    .array(
      z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/, "lowercase name, [a-z0-9_-]"),
        // Absolute path, safe charset ONLY — no ','/'=' so it can never break docker `--mount`'s
        // comma/equals-delimited grammar (e.g. turn a named-volume mount into a `type=bind,source=/` host mount).
        path: z.string().regex(/^\/[A-Za-z0-9._/-]+$/, "absolute container path ([A-Za-z0-9._/-])"),
      }),
    )
    .max(20)
    .refine((vs) => new Set(vs.map((v) => v.name)).size === vs.length, {
      message: "volume names must be unique",
    }),
  /** Go on although volumes of these names are, or may be, on another server than the one the clustered app will run on. */
  acknowledgeDataLeftBehind: z.boolean().optional(),
});
export type SetVolumesInput = z.infer<typeof SetVolumesSchema>;

export const SetHostMountsSchema = z.object({
  hostMounts: z
    .array(
      z.object({
        // Absolute paths, safe charset only — no ':' (breaks docker's `-v host:ctr` grammar) and no ','/'='.
        // The service additionally rejects the docker socket + sensitive system paths (validateHostMounts).
        hostPath: z.string().regex(/^\/[A-Za-z0-9._/-]+$/, "absolute host path ([A-Za-z0-9._/-])"),
        containerPath: z.string().regex(/^\/[A-Za-z0-9._/-]+$/, "absolute container path ([A-Za-z0-9._/-])"),
        readOnly: z.boolean().optional(),
      }),
    )
    .max(20),
});
export type SetHostMountsInput = z.infer<typeof SetHostMountsSchema>;

// --- Runtime state (crash timeline) response views -------------------------------------------------
// Last-known container state + recent crash/OOM episodes for an app, surfaced read-only from the
// container-health poll's ContainerState / ContainerEvent tables. Dates are ISO strings; the raw log
// tail is gated server-side (null + logRedacted:true for callers without read:secrets + apps:config).
export const ContainerStateViewSchema = z.object({
  containerName: z.string(),
  status: z.string(),
  exitCode: z.number().int(),
  oomKilled: z.boolean(),
  restartCount: z.number().int(),
  health: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export const ContainerEventViewSchema = z.object({
  id: z.string(),
  containerName: z.string(),
  ts: z.string(),
  kind: z.string(),
  exitCode: z.number().int(),
  oomKilled: z.boolean(),
  restartCount: z.number().int(),
  restartDelta: z.number().int(),
  reason: z.string().nullable(),
  logTail: z.string().nullable(),
  logRedacted: z.boolean(),
});
/**
 * Do the app's settings differ from what its serving deployment dispatched? `changed`: a deploy would run something else (a variable, a domain,
 * a limit...); `same`: it would dispatch exactly the serving deployment's spec; `unknown`: it cannot be told cheaply (linked databases or external
 * secrets, a preview, a cluster app, an app not running, a deployment that predates the record) or the check failed. Never a list of what changed.
 */
export const AppPendingChangesSchema = z.object({ state: z.enum(["same", "changed", "unknown"]) });
export type AppPendingChanges = z.infer<typeof AppPendingChangesSchema>;

export const AppRuntimeStateSchema = z.object({
  containers: z.array(ContainerStateViewSchema),
  events: z.array(ContainerEventViewSchema),
});
export type ContainerStateView = z.infer<typeof ContainerStateViewSchema>;
export type ContainerEventView = z.infer<typeof ContainerEventViewSchema>;
export type AppRuntimeState = z.infer<typeof AppRuntimeStateSchema>;
