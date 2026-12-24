import { parse as parseYaml } from "yaml";
import { staticBuildCommand } from "../static-build";
import { namesGate } from "../label-gate";
import { why } from "../reason";
import type {
  ForeignApp,
  ForeignDb,
  ForeignDomain,
  ForeignEnv,
  ForeignFleet,
  ForeignGitProvider,
  ForeignLimits,
  ForeignLink,
  ForeignVolume,
  TugraDbEngine,
} from "../foreign-fleet";
import { versionFromImage } from "./coolify-map";
import { classifyDokployEnv, dokployEnvReport, parseDokployEnv, type DokployEnvScopes } from "./dokploy-env";

/**
 * Pure mappers: Dokploy REST JSON → the neutral {@link ForeignFleet}. Field names are taken from Dokploy's
 * Drizzle schema (verified at v0.31.0 / canary). The exact JSON SHAPES are source-derived, not live-captured
 * yet (see DOKPLOY-GOC.md S6), so every mapper tolerates missing/null fields.
 *
 * SECRET-FREE CONTRACT — CRITICAL: unlike Coolify's read token, the Dokploy API returns env VALUES, DB
 * passwords, basic-auth passwords, registry passwords and file-mount CONTENT in plaintext in the same detail
 * response as the config. These mappers therefore carry env KEYS only, DB credentials {username, database}
 * only, and never a password / env value / file-mount body. Secret values are parsed server-side at apply
 * time in DokploySource.fetchSecrets(), keyed by `secretRef` (the appName). A unit test asserts no seeded
 * secret sentinel ever appears in the serialized fleet.
 */

// ── Raw Dokploy shapes (only the fields we read) ────────────────────────────────────────────────────────

export interface DokployServer {
  serverId: string;
  name?: string | null;
  ipAddress?: string | null;
  serverType?: string | null; // "deploy" | "build" — a build server is not a workload host
}

export interface DokployDomain {
  host?: string | null;
  https?: boolean | null;
  port?: number | null; // the container port Traefik routes to
  path?: string | null;
  stripPath?: boolean | null; // Dokploy strips the matched path prefix only when this is set (default false)
  certificateType?: string | null; // "letsencrypt" | "none" | "custom"
  serviceName?: string | null; // compose: the member service this domain targets
  enabled?: boolean | null;
  domainType?: string | null; // "application" | "compose" | "preview"
  forwardAuthEnabled?: boolean | null; // only for who is logged in at Dokploy's identity provider
  middlewares?: string[] | null; // names of Traefik middlewares set by hand
  customEntrypoint?: string | null; // a Traefik entrypoint other than web/websecure
  internalPath?: string | null; // path prefix added before the app
}

export interface DokployMount {
  type?: string | null; // "volume" | "bind" | "file"
  volumeName?: string | null;
  hostPath?: string | null;
  filePath?: string | null;
  mountPath?: string | null; // container path (required by Tugra apply-map)
  // `content` (file-mount body) is deliberately NOT declared — it is a plaintext secret and must never be read here.
}

export interface DokployPort {
  publishedPort?: number | null;
  targetPort?: number | null; // the container port
  protocol?: string | null;
}

/** Dokploy `redirects` row (regex / replacement / permanent). Not secret. */
export interface DokployRedirect {
  regex?: string | null;
  replacement?: string | null;
  permanent?: boolean | null;
}

/** Dokploy `security` row = HTTP basic-auth credential. The `password` is declared ONLY so mapApplication can be
 *  proven never to read it — the mapper carries USERNAMES only (the secret-free enforcement point). */
export interface DokploySecurity {
  username?: string | null;
  password?: string | null;
  enabled?: boolean | null;
}

/** Swarm settings of an application or a database, as the import names them. */
const SWARM_SETTINGS = {
  healthCheckSwarm: "health check",
  restartPolicySwarm: "restart policy",
  placementSwarm: "placement",
  updateConfigSwarm: "update order",
  rollbackConfigSwarm: "rollback",
  modeSwarm: "service mode",
  networkSwarm: "networks",
  endpointSpecSwarm: "endpoint mode",
  ulimitsSwarm: "ulimits",
} as const;

type SwarmSettings = Partial<Record<keyof typeof SWARM_SETTINGS, unknown>>;

export interface DokployApplication extends SwarmSettings {
  applicationId: string;
  name?: string | null;
  appName: string; // swarm service name + internal DNS host (unique); read, never parsed
  sourceType?: string | null; // docker | git | github | gitlab | bitbucket | gitea | drop
  buildType?: string | null; // dockerfile | heroku_buildpacks | paketo_buildpacks | nixpacks | static | railpack
  dockerImage?: string | null; // docker source
  registryUrl?: string | null;
  dockerfile?: string | null; // Dockerfile path
  publishDirectory?: string | null;
  command?: string | null;
  args?: string[] | null;
  replicas?: number | null;
  autoDeploy?: boolean | null; // push-to-deploy switch
  watchPaths?: string[] | null; // glob patterns gating a push deploy
  triggerType?: string | null; // "push" | "tag"
  dockerBuildStage?: string | null; // dockerfile multi-stage target
  dockerContextPath?: string | null; // dockerfile build context dir (relative to buildPath)
  isStaticSpa?: boolean | null; // static builds: SPA fallback
  // Swarm resource limits/reservations. Dokploy stores raw Swarm units as text: memory in BYTES, cpu in
  // NanoCPUs (1 CPU = 1e9). A number is tolerated too.
  cpuLimit?: string | number | null;
  cpuReservation?: string | number | null;
  memoryLimit?: string | number | null;
  memoryReservation?: string | number | null;
  // Git provider link (identity ids only — never the App credentials). `githubId` is the application column;
  // `github`/`gitProviderId` appear when the API eager-loads the provider relation.
  githubId?: string | null;
  gitProviderId?: string | null;
  github?: { githubId?: string | null; gitProviderId?: string | null } | null;
  /** The linked provider row; its address is the self-hosted one when there is one. */
  gitlab?: { gitlabUrl?: string | null } | null;
  gitea?: { giteaUrl?: string | null } | null;
  env?: string | null; // dotenv blob
  buildArgs?: string | null; // dotenv blob (build-time)
  buildSecrets?: string | null; // dotenv blob (build-time secrets)
  labelsSwarm?: unknown; // Swarm SERVICE labels (object or [{name,value}] array): presence-only, never read (UNVERIFIED shape)
  // git source, per provider
  repository?: string | null;
  owner?: string | null;
  branch?: string | null;
  buildPath?: string | null;
  gitlabRepository?: string | null;
  gitlabOwner?: string | null;
  gitlabBranch?: string | null;
  gitlabBuildPath?: string | null;
  gitlabPathNamespace?: string | null;
  giteaRepository?: string | null;
  giteaOwner?: string | null;
  giteaBranch?: string | null;
  giteaBuildPath?: string | null;
  bitbucketRepository?: string | null;
  bitbucketRepositorySlug?: string | null;
  bitbucketOwner?: string | null;
  bitbucketBranch?: string | null;
  bitbucketBuildPath?: string | null;
  customGitUrl?: string | null;
  customGitBranch?: string | null;
  customGitBuildPath?: string | null;
  enableSubmodules?: boolean | null;
  registryId?: string | null;
  serverId?: string | null;
  domains?: DokployDomain[] | null;
  mounts?: DokployMount[] | null;
  ports?: DokployPort[] | null;
  redirects?: DokployRedirect[] | null;
  security?: DokploySecurity[] | null;
}

/** The git columns applications and compose projects share (the same names in both Dokploy tables). */
type DokployGitColumns = Pick<
  DokployApplication,
  | "sourceType" | "repository" | "owner" | "branch" | "gitlabBranch" | "gitlabPathNamespace" | "giteaRepository" | "giteaOwner" | "giteaBranch" | "bitbucketRepository"
  | "bitbucketRepositorySlug" | "bitbucketOwner" | "bitbucketBranch" | "customGitUrl" | "customGitBranch" | "gitlab" | "gitea" | "enableSubmodules"
>;

export interface DokployCompose extends DokployGitColumns {
  composeId: string;
  name?: string | null;
  appName: string;
  composeFile?: string | null; // authoritative only for sourceType "raw"
  composePath?: string | null;
  composeType?: string | null; // "docker-compose" | "stack"
  command?: string | null; // replaces the whole `docker compose … up` command line
  env?: string | null;
  randomize?: boolean | null; // renames only with a suffix, and not when isolatedDeployment is on
  suffix?: string | null;
  isolatedDeployment?: boolean | null;
  autoDeploy?: boolean | null;
  watchPaths?: string[] | null;
  triggerType?: string | null;
  githubId?: string | null;
  gitProviderId?: string | null;
  github?: { githubId?: string | null; gitProviderId?: string | null } | null;
  serverId?: string | null;
  domains?: DokployDomain[] | null;
  mounts?: DokployMount[] | null;
}

export interface DokployDatabase extends SwarmSettings {
  // id column name differs per engine (postgresId/mysqlId/…) — the source tracks it; the mapper uses appName.
  name?: string | null;
  appName: string;
  databaseName?: string | null;
  databaseUser?: string | null;
  dockerImage?: string | null;
  externalPort?: number | null;
  env?: string | null;
  replicaSets?: boolean | null; // MongoDB: runs as the replica set rs0 with one member
  serverId?: string | null;
  mounts?: DokployMount[] | null;
  // Swarm resource limits (raw Swarm units as text: memory bytes, cpu NanoCPUs). Tugra's Database has
  // memoryMb/cpus only, so the two reservations are read for an honest warning but have no target.
  cpuLimit?: string | number | null;
  cpuReservation?: string | number | null;
  memoryLimit?: string | number | null;
  memoryReservation?: string | number | null;
  // Container command/args override (e.g. mysql ["--mysql-native-password=ON"]). Read ONLY to warn that it has
  // no Tugra target — it is never carried (an arg can embed a credential, e.g. --requirepass).
  command?: string | null;
  args?: string[] | null;
  // databasePassword / databaseRootPassword are plaintext in the API — NOT declared here (never carried).
}

export type DokployEngineTable = "postgres" | "mysql" | "mariadb" | "mongo" | "redis" | "libsql";

export interface DokployFleetInput {
  servers: DokployServer[];
  apps: Array<{ detail: DokployApplication; serverRef?: string; envScopes?: DokployEnvScopes }>;
  composes: Array<{ detail: DokployCompose; serverRef?: string; envScopes?: DokployEnvScopes }>;
  databases: Array<{ detail: DokployDatabase; engineTable: DokployEngineTable; serverRef?: string }>;
  /** project/environment dotenv blobs → sharedEnv (keys only). */
  sharedEnvBlobs: Array<{ scope: "project" | "environment"; blob?: string | null }>;
  /** Secret-free git-provider identity from discover (see DokploySource). Passed through to the fleet. */
  gitProviders?: ForeignGitProvider[];
  warnings?: string[];
}

// ── Pure helpers ────────────────────────────────────────────────────────────────────────────────────────

const TABLE_ENGINE: Record<DokployEngineTable, TugraDbEngine> = {
  postgres: "POSTGRES",
  mysql: "MYSQL",
  mariadb: "MARIADB",
  mongo: "MONGO",
  redis: "REDIS",
  libsql: "LIBSQL",
};

/** Engine is the table; a `redis` row may run a KeyDB/Dragonfly image, so sniff those two from the image. */
export function dokployEngine(table: DokployEngineTable, image?: string | null): TugraDbEngine {
  if (table === "redis") {
    const img = (image ?? "").toLowerCase();
    if (/keydb/.test(img)) return "KEYDB";
    if (/dragonfly/.test(img)) return "DRAGONFLY";
  }
  return TABLE_ENGINE[table];
}

/** Dokploy buildType/sourceType → Tugra source kind + build pack. */
export function dokployBuildPack(app: DokployApplication): { kind: ForeignApp["kind"]; buildPack: ForeignApp["buildPack"] } {
  if (app.sourceType === "docker") return { kind: "image", buildPack: "image" };
  switch (app.buildType) {
    case "dockerfile":
      return { kind: "git", buildPack: "dockerfile" };
    case "static":
      return { kind: "git", buildPack: "static" };
    case "railpack":
      return { kind: "git", buildPack: "railpack" };
    case "nixpacks":
      // with a publish directory Dokploy takes that folder out of the built image and serves it with nginx: a static site with a build
      return { kind: "git", buildPack: app.publishDirectory?.trim() ? "static" : "nixpacks" };
    case "heroku_buildpacks":
      return { kind: "git", buildPack: "herokuish" };
    case "paketo_buildpacks":
      return { kind: "git", buildPack: "paketo" };
    default:
      return { kind: "git", buildPack: "unknown" };
  }
}

/** `<address of the provider>/<path>.git`. An address that is missing or not a web address leaves the public host, marked as assumed. */
function providerUrl(address: string | null | undefined, publicHost: string, path: string): { url: string; hostAssumed?: true } {
  try {
    const u = new URL(address ?? "");
    if (u.protocol === "https:" || u.protocol === "http:") return { url: `${u.origin}${u.pathname.replace(/\/+$/, "")}/${path}.git` };
  } catch {
    // no provider row (deleted, or an older Dokploy that does not send it)
  }
  return { url: `https://${publicHost}/${path}.git`, hostAssumed: true };
}

/** Derive a clone URL + branch + subdir + provider from the per-provider git columns. `undefined` when the
 *  source carries no repo (a `drop`/uploaded source, or a git source with missing columns). A
 *  GitLab/Gitea address comes from the provider row `application.one` sends along (its secrets are left out there). */
export function dokployGit(app: DokployGitColumns & Pick<DokployApplication, "dockerfile" | "buildPath" | "gitlabBuildPath" | "giteaBuildPath" | "bitbucketBuildPath" | "customGitBuildPath">): ForeignApp["git"] | undefined {
  const dockerfilePath = app.dockerfile ?? undefined;
  switch (app.sourceType) {
    case "github":
      if (!app.owner || !app.repository) return undefined;
      return { url: `https://github.com/${app.owner}/${app.repository}.git`, branch: app.branch ?? undefined, baseDirectory: app.buildPath ?? undefined, dockerfilePath, provider: "github" };
    case "gitlab":
      if (!app.gitlabPathNamespace) return undefined;
      return { ...providerUrl(app.gitlab?.gitlabUrl, "gitlab.com", app.gitlabPathNamespace), branch: app.gitlabBranch ?? undefined, baseDirectory: app.gitlabBuildPath ?? undefined, dockerfilePath, provider: "gitlab" };
    case "gitea":
      if (!app.giteaOwner || !app.giteaRepository) return undefined;
      return { ...providerUrl(app.gitea?.giteaUrl, "gitea.com", `${app.giteaOwner}/${app.giteaRepository}`), branch: app.giteaBranch ?? undefined, baseDirectory: app.giteaBuildPath ?? undefined, dockerfilePath, provider: "gitea" };
    case "bitbucket": {
      if (!app.bitbucketOwner) return undefined;
      const slug = app.bitbucketRepositorySlug || app.bitbucketRepository;
      if (!slug) return undefined;
      return { url: `https://bitbucket.org/${app.bitbucketOwner}/${slug}.git`, branch: app.bitbucketBranch ?? undefined, baseDirectory: app.bitbucketBuildPath ?? undefined, dockerfilePath, provider: "bitbucket" };
    }
    case "git":
      if (!app.customGitUrl) return undefined;
      return { url: stripUrlCredentials(app.customGitUrl), branch: app.customGitBranch ?? undefined, baseDirectory: app.customGitBuildPath ?? undefined, dockerfilePath, provider: "git" };
    default:
      return undefined;
  }
}

/** Parse a dotenv-format blob into [{ key, value }]. Skips blanks, comments and malformed lines, and
 *  SWALLOWS the continuation lines of a multi-line quoted value (a PEM key, JSON, YAML) into the single
 *  entry — otherwise those lines would be mis-read as their own env keys and a FRAGMENT of the secret would
 *  leak into the fleet as a key name. Values are returned ONLY so the caller can classify a reference and
 *  then drop them — never put into the fleet. */
export function parseDotenv(blob?: string | null): Array<{ key: string; value: string }> {
  if (!blob) return [];
  const out: Array<{ key: string; value: string }> = [];
  const lines = blob.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    let key = line.slice(0, eq).trim();
    if (key.startsWith("export ")) key = key.slice("export ".length).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) continue;
    const rhs = line.slice(eq + 1).replace(/^[ \t]+/, "");
    const quote = rhs[0] === '"' || rhs[0] === "'" ? rhs[0] : undefined;
    let value: string;
    if (quote) {
      const afterOpen = rhs.slice(1);
      const close = afterOpen.indexOf(quote);
      if (close >= 0) {
        value = afterOpen.slice(0, close); // closed on the same line
      } else {
        // Multi-line value: consume following RAW lines until the closing quote (so they are not keys).
        const parts = [afterOpen];
        while (++i < lines.length) {
          const l = lines[i];
          const c = l.indexOf(quote);
          if (c >= 0) {
            parts.push(l.slice(0, c));
            break;
          }
          parts.push(l);
        }
        value = parts.join("\n");
      }
    } else {
      value = rhs.trim();
    }
    out.push({ key, value });
  }
  return out;
}

/** Remove any embedded userinfo (`user:token@`) from a free-form git URL so a credential cannot ride into the
 *  secret-free fleet. Leaves an scp-style `git@host:path` SSH URL untouched (that `git@` is the SSH user, not
 *  a secret). Mirrors the guard the Coolify mapper documents at coolify-map.ts (it avoids git_full_url). */
export function stripUrlCredentials(url: string): string {
  const u = url.trim();
  try {
    const parsed = new URL(u);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
    return u;
  } catch {
    // Unparsable (e.g. scp-like git@host:path) — strip only a scheme://userinfo@ segment if present.
    return u.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
  }
}

const SECRET_KEY_RE = /KEY|SECRET|TOKEN|PASS|PRIVATE|CREDENTIAL/i;
const VAULT_REF_RE = /\$\{\{\s*vault\./i;
const REF_RE = /\$\{\{/; // any ${{project.X}} / ${{environment.X}} / ${{SELF}} reference

/** Map a dotenv blob → secret-free ForeignEnv[] (KEYS only). Dokploy has no per-var secret flag, so `secret`
 *  is a name heuristic. A value with a `${{…}}` reference is marked for resolution; a vault ref or an
 *  undecryptable `enc:v1:` value is marked unresolvable so the planner blocks loudly rather than deploying a
 *  broken value. The VALUE is never carried. */
export function mapEnvBlob(blob: string | null | undefined, opts: { buildTime?: boolean; forceSecret?: boolean; scope?: ForeignEnv["scope"] } = {}): ForeignEnv[] {
  const listed = parseDokployEnv(blob).filter((e) => !e.fragment && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(e.key));
  return listed.map(({ key, value }) => {
    const ref: ForeignEnv["ref"] = VAULT_REF_RE.test(value)
      ? { type: "vault" }
      : value.startsWith("enc:v1:")
        ? { type: "encrypted" }
        : REF_RE.test(value)
          ? { type: "shared" }
          : undefined;
    const e: ForeignEnv = { key };
    if (opts.buildTime) e.buildTime = true;
    if (opts.forceSecret || SECRET_KEY_RE.test(key)) e.secret = true;
    if (opts.scope) e.scope = opts.scope;
    if (ref) e.ref = ref;
    return e;
  });
}

const CERT: Record<string, ForeignDomain["certType"]> = { letsencrypt: "le-http", custom: "custom", none: "none" };

export function mapDomain(d: DokployDomain): ForeignDomain | undefined {
  if (!d.host) return undefined;
  if (d.domainType === "preview") return undefined; // preview-deployment domain — not imported
  if (d.enabled === false) return undefined; // explicitly disabled (absent → enabled)
  return {
    host: d.host,
    https: d.https ?? undefined,
    port: d.port ?? undefined,
    path: d.path && d.path !== "/" ? d.path : undefined,
    stripPath: d.stripPath ?? false,
    certType: d.certificateType ? CERT[d.certificateType] : undefined,
    serviceRef: d.serviceName ?? undefined,
    primary: false,
  };
}

export function mapMount(m: DokployMount, ownerRef: string): ForeignVolume | undefined {
  if (!m.mountPath) return undefined;
  switch (m.type) {
    case "volume":
      return { name: m.volumeName ?? undefined, mountPath: m.mountPath, type: "named", ownerRef };
    case "bind":
      return { hostPath: m.hostPath ?? undefined, mountPath: m.mountPath, type: "bind", ownerRef };
    case "file":
      return { name: m.filePath ?? undefined, mountPath: m.mountPath, type: "file", ownerRef }; // content NEVER carried
    default:
      return undefined;
  }
}

/** A command/args override can embed a credential (`--requirepass X`, `--token=…`, `postgres://u:pw@h`). The
 *  fleet is secret-free, so we withhold the whole override when a token carries a secret VALUE. We match the
 *  value, not a benign flag NAME: `--mysql-native-password=ON` (boolean) and `node auth-server.js` are carried;
 *  only a real secret (a credential flag's value, or URL userinfo) is withheld. Best-effort, fail-safe. */
const CRED_FLAG = String.raw`(?:pass(?:word|wd)?|secret|token|api[-_]?key|private[-_]?key|credentials?|bearer|requirepass|auth[-_]?(?:token|pass(?:word)?))`;
const COMMAND_URL_CRED_RE = /:\/\/[^/\s:@]+:[^/\s@]+@/; // scheme://user:pass@host
const CRED_ASSIGN_RE = new RegExp(String.raw`^--?${CRED_FLAG}=(?!(?:on|off|true|false|yes|no|enabled?|disabled?|\d+)$).+`, "i"); // --token=<secret>
const CRED_FLAG_RE = new RegExp(String.raw`^--?${CRED_FLAG}$`, "i"); // bare --password (secret is the NEXT token)
export function commandLooksSecret(tokens: string[]): boolean {
  return tokens.some((t, i) => {
    if (COMMAND_URL_CRED_RE.test(t) || CRED_ASSIGN_RE.test(t)) return true;
    // a bare credential flag whose value follows as the next, non-flag token
    return CRED_FLAG_RE.test(t) && i + 1 < tokens.length && !tokens[i + 1].startsWith("-");
  });
}

/** `NPM_TOKEN=abc npm run build`: a variable with a secret's name, set to a value in the command (`$NAME` is not one). */
const secretAssignment = (cmd: string): boolean => [...cmd.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=["']?([^\s"'$])/g)].some((m) => SECRET_KEY_RE.test(m[1]));

/** Dokploy's runtime Command/Args override → Tugra's exec-form argv. Swarm ContainerSpec semantics:
 *  `command` (split on whitespace) is the ENTRYPOINT, `args` is the CMD. Also yields the legacy single-string
 *  `startCommand`. `withheld` = a credential-looking token was found, so NOTHING is carried (never a leak). */
export function mapCommand(command?: string | null, args?: string[] | null): { startCommand?: string; containerEntrypoint?: string[]; containerCommand?: string[]; withheld: boolean } {
  const entry = (command ?? "").split(/\s+/).filter((p) => p.length > 0);
  const rest = (args ?? []).filter((p): p is string => typeof p === "string" && p.length > 0);
  if (!entry.length && !rest.length) return { withheld: false };
  if (commandLooksSecret([...entry, ...rest])) return { withheld: true };
  return {
    startCommand: [...entry, ...rest].join(" "),
    containerEntrypoint: entry.length ? entry : undefined,
    containerCommand: rest.length ? rest : undefined,
    withheld: false,
  };
}

/** Parse a Swarm numeric limit (text or number) → a positive finite number, else undefined. */
function swarmNumber(v: string | number | null | undefined): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "number" ? v : /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
const bytesToMb = (v: string | number | null | undefined): number | undefined => {
  const n = swarmNumber(v);
  return n === undefined ? undefined : Math.max(1, Math.round(n / (1024 * 1024)));
};
const nanoToCpus = (v: string | number | null | undefined): number | undefined => {
  const n = swarmNumber(v);
  return n === undefined ? undefined : Math.round((n / 1e9) * 1000) / 1000;
};

type RawLimits = Pick<DokployApplication, "cpuLimit" | "cpuReservation" | "memoryLimit" | "memoryReservation">;
/** Dokploy raw Swarm limits (bytes / NanoCPUs) → Tugra units (MB / CPUs). Undefined when none is set/parsable. */
export function mapLimits(r: RawLimits): ForeignLimits | undefined {
  const limits: ForeignLimits = {
    memoryMb: bytesToMb(r.memoryLimit),
    cpus: nanoToCpus(r.cpuLimit),
    reserveMemoryMb: bytesToMb(r.memoryReservation),
    reserveCpus: nanoToCpus(r.cpuReservation),
  };
  for (const k of Object.keys(limits) as Array<keyof ForeignLimits>) if (limits[k] === undefined) delete limits[k];
  return Object.keys(limits).length ? limits : undefined;
}
/** True when a raw limit field is set (non-empty, non-zero) but could not be parsed → the fleet warns instead of dropping silently. */
function hasUnparsableLimit(r: RawLimits): boolean {
  const raws = [r.memoryLimit, r.cpuLimit, r.memoryReservation, r.cpuReservation];
  return raws.some((raw) => raw !== null && raw !== undefined && raw !== "" && Number(raw) !== 0 && swarmNumber(raw) === undefined);
}

/** The connected git provider id an app/compose clones through (github only in this slice). */
function gitProviderRefOf(c: { sourceType?: string | null; githubId?: string | null; github?: { githubId?: string | null } | null }): string | undefined {
  if (c.sourceType !== "github") return undefined;
  return c.githubId || c.github?.githubId || undefined;
}

const cleanStrings = (a?: string[] | null): string[] | undefined => {
  const out = (a ?? []).filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return out.length ? out : undefined;
};

/** Container ports the app listens on: the HTTP domains' ports plus any raw publish targetPorts (apply-map
 *  uses ports[0] as the container port). */
function appPorts(app: DokployApplication): number[] {
  const set = new Set<number>();
  for (const d of app.domains ?? []) if (typeof d.port === "number" && d.port > 0) set.add(d.port);
  for (const p of app.ports ?? []) if (typeof p.targetPort === "number" && p.targetPort > 0) set.add(p.targetPort);
  return [...set];
}

/** Host-published ports, lossless: publishedPort→hostPort, targetPort→containerPort, protocol normalized to
 *  tcp/udp (default tcp). Rows missing a valid host or container port (1..65535) are skipped. Duplicate
 *  host-port+protocol rows collapse to the first (Tugra rejects a repeated host binding). */
export function mapPublishedPorts(ports?: DokployPort[] | null): NonNullable<ForeignApp["publishedPorts"]> {
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535;
  const out: NonNullable<ForeignApp["publishedPorts"]> = [];
  const seen = new Set<string>();
  for (const p of ports ?? []) {
    if (!valid(p.publishedPort) || !valid(p.targetPort)) continue;
    const protocol = typeof p.protocol === "string" && p.protocol.trim().toLowerCase() === "udp" ? "udp" : "tcp";
    const key = `${p.publishedPort}/${protocol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ hostPort: p.publishedPort, containerPort: p.targetPort, protocol });
  }
  return out;
}

/** Dokploy redirect rules, lossless (not secret). Rows missing a regex or replacement are skipped. */
export function mapRedirects(rows?: DokployRedirect[] | null): NonNullable<ForeignApp["redirects"]> {
  const out: NonNullable<ForeignApp["redirects"]> = [];
  for (const r of rows ?? []) {
    if (!r || typeof r.regex !== "string" || !r.regex || typeof r.replacement !== "string" || !r.replacement) continue;
    out.push({ regex: r.regex, replacement: r.replacement, permanent: r.permanent === true });
  }
  return out;
}

/** Basic-auth USERNAMES of the enabled `security` rows. The password is NEVER read here: the discovered fleet is
 *  secret-free, and the apply step re-fetches passwords server-side via fetchBasicAuthCredentials. */
export function mapBasicAuth(rows?: DokploySecurity[] | null): ForeignApp["basicAuth"] {
  const users: string[] = [];
  for (const r of rows ?? []) {
    if (!r || r.enabled === false) continue;
    if (typeof r.username === "string" && r.username && !users.includes(r.username)) users.push(r.username);
  }
  return users.length ? { users } : undefined;
}

function withPrimary(domains: ForeignDomain[]): ForeignDomain[] {
  if (domains.length) domains[0] = { ...domains[0], primary: true };
  return domains;
}

/** Presence only: a health check command can hold a password. */
function swarmNotCarried(row: SwarmSettings): NonNullable<ForeignApp["notCarried"]> {
  const isSet = (v: unknown) => !!v && (typeof v !== "object" || Object.keys(v).length > 0);
  const fields = (Object.keys(SWARM_SETTINGS) as Array<keyof typeof SWARM_SETTINGS>).filter((k) => isSet(row[k])).map((k) => SWARM_SETTINGS[k]);
  return fields.length ? [{ field: "swarmSettings", level: "warn", ...why("dokploy_swarm_settings", { fields: fields.join(", ") }) }] : [];
}

/** Presence-only coverage rows for Dokploy app fields no Tugra setter carries. FIXED reasons, never values.
 *  Deliberately NOT discover `warnings` (those stay byte-identical). */
function dokployNotCarried(app: DokployApplication, kind: ForeignApp["kind"]): NonNullable<ForeignApp["notCarried"]> {
  const out: NonNullable<ForeignApp["notCarried"]> = [];
  if (kind === "image" && app.registryUrl) out.push({ field: "registry", level: "info", ...why("dokploy_registry") });
  if (parseDokployEnv(app.buildSecrets).length) out.push({ field: "buildSecrets", level: "info", ...why("dokploy_build_secrets") });
  const ls = app.labelsSwarm;
  const hasSwarmLabels = Array.isArray(ls) ? ls.length > 0 : !!ls && typeof ls === "object" && Object.keys(ls).length > 0;
  if (hasSwarmLabels) out.push({ field: "customLabels", level: "info", ...why("dokploy_swarm_labels") });
  out.push(...swarmNotCarried(app));
  if ((app.domains ?? []).some((d) => !!d.host && mapDomain(d) === undefined)) out.push({ field: "domains", level: "info", ...why("dokploy_domains") });
  return out;
}

/** What stands in front of an app on its domains and has no counterpart here. Names and hosts only. */
function domainExtras(rows: DokployDomain[] | null | undefined, compose = false, password = false): { accessGate?: string[]; gateMiddleware?: true; notCarried: NonNullable<ForeignApp["notCarried"]> } {
  const domains = (rows ?? []).filter((d) => mapDomain(d) !== undefined);
  const list = (all: Array<string | null | undefined>) => {
    const names = [...new Set(all.map((n) => n?.trim()).filter((n): n is string => !!n))].sort(); // the API gives the rows in no set order, and the plan hash must not move
    return names.length > 10 ? `${names.slice(0, 10).join(", ")}, ...` : names.join(", ");
  };
  const hosts = (test: (d: DokployDomain) => boolean) => list(domains.filter(test).map((d) => d.host));
  const notCarried: NonNullable<ForeignApp["notCarried"]> = [];
  const added = domains.flatMap((d) => d.middlewares ?? []).filter((n) => n && !/^redirect-to-https(@|$)/.test(n));
  const names = list(added);
  const limits = added.some(namesGate);
  if (names) notCarried.push({ field: "domainMiddlewares", level: "warn", ...why("dokploy_middlewares", { names }) });
  if (limits && !password) notCarried.push({ field: "accessControl", level: "warn", ...why("access_control_closed") });
  const own = hosts((d) => !!d.customEntrypoint?.trim() && !/^(web|websecure)$/.test(d.customEntrypoint.trim()));
  if (own) notCarried.push({ field: "domainEntrypoint", level: "warn", ...why("dokploy_entrypoint", { hosts: own }) });
  const inner = hosts((d) => !!d.internalPath?.trim() && d.internalPath.trim() !== "/" && (compose || d.internalPath !== d.path)); // for an application Dokploy skips one that equals the path
  if (inner) notCarried.push({ field: "domainInternalPath", level: "warn", ...why("dokploy_internal_path", { hosts: inner }) });
  const gated = [...new Set(domains.filter((d) => d.forwardAuthEnabled === true).map((d) => d.host as string))].sort();
  return { ...(gated.length ? { accessGate: gated } : {}), ...(limits ? { gateMiddleware: true as const } : {}), notCarried };
}

/** Built by Nixpacks, then one folder of the result served by nginx. */
export const dokployBuiltStatic = (app: Pick<DokployApplication, "sourceType" | "buildType" | "publishDirectory">): boolean =>
  app.buildType === "nixpacks" && dokployBuildPack(app as DokployApplication).buildPack === "static";

export function mapApplication(app: DokployApplication, serverRef?: string): ForeignApp {
  const { kind, buildPack } = dokployBuildPack(app);
  // a command its variables name is Nixpacks' own way to set one (the last line of a name wins). A reference is not
  // a command, and one that carries a credential or spans lines is not taken: a build command is stored and shown as text
  const nixVar = (name: string): string | undefined => {
    const v = parseDokployEnv(app.env).filter((e) => e.key === name && !e.fragment).pop()?.value.trim();
    return !v || REF_RE.test(v) || VAULT_REF_RE.test(v) || v.startsWith("enc:v1:") || /[\r\n]/.test(v) || commandLooksSecret(v.split(/\s+/)) || secretAssignment(v) ? undefined : v;
  };
  const nixBuild = nixVar("NIXPACKS_BUILD_CMD");
  const basicAuth = mapBasicAuth(app.security);
  const front = domainExtras(app.domains, false, !!basicAuth);
  const notCarried = [...dokployNotCarried(app, kind), ...front.notCarried];
  const image = kind === "image" ? app.dockerImage ?? undefined : undefined;
  const domains = withPrimary((app.domains ?? []).map(mapDomain).filter((d): d is ForeignDomain => !!d));
  const cmd = mapCommand(app.command, app.args);
  const pub = mapPublishedPorts(app.ports);
  const redirects = mapRedirects(app.redirects);
  return {
    sourceRef: app.appName,
    name: app.name ?? app.appName,
    kind,
    buildPack,
    image,
    imageOrigin: kind === "image" ? "registry" : kind === "git" ? "built-from-git" : undefined,
    registry: kind === "image" && app.registryUrl ? { host: app.registryUrl, secretRef: app.appName } : undefined,
    git: kind === "git" ? dokployGit(app) : undefined,
    startCommand: cmd.startCommand,
    ...(dokployBuiltStatic(app) ? { buildCommand: staticBuildCommand(nixVar("NIXPACKS_INSTALL_CMD"), nixBuild), ...(nixBuild ? {} : { staticBuildUnknown: true as const }) } : {}),
    containerEntrypoint: cmd.containerEntrypoint,
    containerCommand: cmd.containerCommand,
    publishDirectory: app.publishDirectory?.trim() ? app.publishDirectory : buildPack === "static" ? "." : undefined, // Dokploy: `COPY ${publishDirectory || "."}`
    ports: appPorts(app),
    publishedPorts: pub.length ? pub : undefined,
    domains,
    redirects: redirects.length ? redirects : undefined,
    basicAuth,
    env: [
      ...mapEnvBlob(app.env, { buildTime: dokployBuiltStatic(app) }),
      ...mapEnvBlob(app.buildArgs, { buildTime: true }),
      ...mapEnvBlob(app.buildSecrets, { buildTime: true, forceSecret: true }),
    ],
    volumes: (app.mounts ?? []).map((m) => mapMount(m, app.appName)).filter((v): v is ForeignVolume => !!v),
    internalHost: app.appName,
    replicas: app.replicas ?? undefined,
    autoDeploy: app.autoDeploy ?? undefined,
    watchPaths: cleanStrings(app.watchPaths),
    limits: mapLimits(app),
    dockerBuildTarget: kind === "git" && buildPack === "dockerfile" ? app.dockerBuildStage || undefined : undefined,
    ...(kind === "git" && app.enableSubmodules ? { gitSubmodules: true as const } : {}),
    gitProviderRef: kind === "git" ? gitProviderRefOf(app) : undefined,
    triggerType: app.triggerType || undefined,
    dockerContextPath: app.dockerContextPath || undefined,
    staticSpa: buildPack === "static" ? app.isStaticSpa ?? undefined : undefined,
    serverRef,
    ...(front.accessGate ? { accessGate: front.accessGate } : {}),
    ...(front.gateMiddleware ? { gateMiddleware: true as const } : {}),
    ...(notCarried.length ? { notCarried } : {}),
  };
}

/** Repo-relative form of an in-repo file path: strip surrounding whitespace, leading "./" and "/" (Dokploy stores
 *  "./docker-compose.prod.yml"); empty / "." → undefined. */
function normalizeRepoFilePath(v?: string | null): string | undefined {
  if (!v) return undefined;
  const s = v.trim().replace(/^(?:\.?\/+)+/, "");
  return s && s !== "." ? s : undefined;
}

/** Where the services of a compose file keep data (named, anonymous and bind volumes; not the Docker socket). Anything it cannot read is "unknown". */
export function composeDataPaths(composeFile: string | null | undefined): string[] | "unknown" {
  if (!composeFile?.trim()) return "unknown";
  let services: unknown;
  try {
    services = (parseYaml(composeFile, { merge: true, maxAliasCount: 50 }) as { services?: unknown } | null)?.services;
  } catch {
    return "unknown";
  }
  if (!services || typeof services !== "object") return "unknown";
  const out = new Set<string>();
  for (const [name, svc] of Object.entries(services as Record<string, { volumes?: unknown; extends?: unknown } | null>)) {
    if (svc?.extends) return "unknown"; // the volumes of the extended service are not in this block
    if (svc?.volumes == null) continue;
    if (!Array.isArray(svc.volumes)) return "unknown";
    for (const v of svc.volumes) {
      const o = v && typeof v === "object" ? (v as { type?: unknown; source?: unknown; target?: unknown }) : null;
      if (o ? o.type === "tmpfs" : typeof v !== "string") continue;
      // `source:target[:mode]`; a `:` inside `${VAR:-default}` does not separate
      const parts = o ? [] : String(v).split(/:(?![^{}]*\})/);
      const target = o ? String(o.target ?? "") : parts.length > 1 ? parts[1] : parts[0];
      const source = o ? String(o.source ?? "") : parts.length > 1 ? parts[0] : "";
      if (target && !source.endsWith("docker.sock")) out.add(`${name} ${target}`);
    }
  }
  return [...out].sort();
}

export function mapCompose(c: DokployCompose, serverRef?: string): ForeignApp {
  const raw = c.sourceType === "raw";
  const domains = withPrimary((c.domains ?? []).map(mapDomain).filter((d): d is ForeignDomain => !!d));
  // For a git-backed compose the YAML lives in the repo (composeFile is "" in the DB) → carry the git source and let Tugra clone. Only the
  // columns of the CURRENT source type count: Dokploy keeps the ones of an earlier provider when the owner switches.
  const from = raw ? undefined : dokployGit(c);
  // composePath is the compose FILE's path in the repo (Dokploy default "./docker-compose.yml"). Not a build-context dir (Dokploy compose has
  // none), so baseDirectory is deliberately left unset.
  const git = from && { url: from.url, ...(from.hostAssumed ? { hostAssumed: from.hostAssumed } : {}), branch: from.branch, composePath: normalizeRepoFilePath(c.composePath), provider: from.provider };
  const front = domainExtras(c.domains, true);
  const notCarried = [...front.notCarried];
  if (c.composeType === "stack") notCarried.push({ field: "composeStack", level: "warn", ...why("dokploy_compose_stack") });
  if (c.randomize && c.suffix && !c.isolatedDeployment) notCarried.push({ field: "composeNames", level: "warn", ...why("dokploy_compose_randomize") });
  if (c.command?.trim()) notCarried.push({ field: "composeCommand", level: "warn", ...why("dokploy_compose_command") }); // presence only: the text can hold a secret
  return {
    sourceRef: c.appName,
    name: c.name ?? c.appName,
    kind: "compose",
    buildPack: "dockercompose",
    composeFile: raw ? c.composeFile ?? undefined : undefined,
    git,
    domains,
    env: mapEnvBlob(c.env),
    volumes: (c.mounts ?? []).map((m) => mapMount(m, c.appName)).filter((v): v is ForeignVolume => !!v),
    composeData: composeDataPaths(raw ? c.composeFile : undefined),
    internalHost: c.appName,
    autoDeploy: c.autoDeploy ?? undefined,
    watchPaths: cleanStrings(c.watchPaths),
    ...(git && c.enableSubmodules ? { gitSubmodules: true as const } : {}),
    gitProviderRef: git ? gitProviderRefOf(c) : undefined,
    triggerType: c.triggerType || undefined,
    serverRef,
    ...(front.accessGate ? { accessGate: front.accessGate } : {}),
    ...(front.gateMiddleware ? { gateMiddleware: true as const } : {}),
    ...(notCarried.length ? { notCarried } : {}),
  };
}

/** Tugra's Database has hard limits only (memoryMb/cpus) — the Swarm reservations have no target. */
function dbLimits(db: DokployDatabase): ForeignDb["limits"] {
  const l = mapLimits({ memoryLimit: db.memoryLimit, cpuLimit: db.cpuLimit });
  return l;
}

export function mapDatabase(db: DokployDatabase, engine: TugraDbEngine, serverRef?: string): ForeignDb {
  const names = [...new Set(parseDokployEnv(db.env).filter((e) => !e.fragment).map((e) => e.key))];
  const notCarried: NonNullable<ForeignDb["notCarried"]> = [
    ...(db.replicaSets === true && engine === "MONGO" ? [{ field: "replicaSet", level: "warn" as const, ...why("dokploy_db_replica_set") }] : []),
    ...(names.length ? [{ field: "environment", level: "warn" as const, ...why("dokploy_db_env", { names: names.slice(0, 10).join(", ") + (names.length > 10 ? ", ..." : "") }) }] : []),
    ...swarmNotCarried(db),
  ];
  return {
    sourceRef: db.appName,
    name: db.name ?? db.appName,
    engine,
    version: versionFromImage(db.dockerImage, engine),
    image: db.dockerImage ?? undefined,
    credentials: {
      username: db.databaseUser ?? (engine === "REDIS" || engine === "KEYDB" || engine === "DRAGONFLY" ? "default" : undefined),
      database: db.databaseName ?? undefined,
      secretRef: db.appName, // re-fetched via <engine>.one at apply time
    },
    hostInternal: db.appName,
    externalPort: db.externalPort ?? undefined,
    limits: dbLimits(db),
    volumes: (db.mounts ?? []).map((m) => mapMount(m, db.appName)).filter((v): v is ForeignVolume => !!v),
    serverRef,
    ...(notCarried.length ? { notCarried } : {}),
  };
}

/** Boundary-safe check: does `value` contain `token` as a standalone host token (not a substring of a longer
 *  slug)? Dokploy appNames are short and share prefixes, so a naive includes() would over-link. */
function containsHostToken(value: string, token: string): boolean {
  const re = new RegExp(`(^|[^a-z0-9_-])${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9_-])`, "i");
  return re.test(value);
}

/** Scan an app's raw env VALUES for the appName of any discovered DB and emit a dependency link (DB before
 *  app in the plan). Values are only read here, never carried. Links are emitted in sorted order so the
 *  derived `dependsOn` is deterministic for the planHash. */
function scanLinks(appEnv: Array<{ key: string; value: string }>, dbHosts: Map<string, string>): ForeignLink[] {
  const links = new Map<string, ForeignLink>();
  for (const { key, value } of appEnv) {
    for (const [host, ref] of dbHosts) {
      if (containsHostToken(value, host)) {
        const existing = links.get(ref);
        if (!existing) links.set(ref, { kind: "database", ref, envKey: key, internalHost: host });
      }
    }
  }
  return [...links.values()].sort((a, b) => a.ref.localeCompare(b.ref));
}

/** Assemble a full {@link ForeignFleet} from the Dokploy resources discover already fetched. */
export function buildDokployFleet(input: DokployFleetInput): ForeignFleet {
  const warnings: string[] = [...(input.warnings ?? [])];

  const databases = input.databases.map((d) => mapDatabase(d.detail, dokployEngine(d.engineTable, d.detail.dockerImage), d.serverRef));
  const dbHostToRef = new Map<string, string>(databases.map((d) => [d.hostInternal ?? d.sourceRef, d.sourceRef]));

  const apps = input.apps.map((a) => {
    const fa = mapApplication(a.detail, a.serverRef);
    const scopes = a.envScopes ?? {};
    // the EXPANDED values: a database host is often reached through a project variable
    const links = scanLinks(Object.entries(classifyDokployEnv([a.detail.env], scopes).values).map(([key, value]) => ({ key, value })), dbHostToRef);
    if (links.length) fa.links = links;
    fa.envReport = dokployEnvReport([a.detail.env, a.detail.buildArgs], scopes);
    return fa;
  });
  const composeApps = input.composes.map((c) => ({ ...mapCompose(c.detail, c.serverRef), envReport: dokployEnvReport([c.detail.env], c.envScopes ?? {}) }));

  // Honest warnings for what S1 does not fully carry.
  const dropApps = input.apps.filter((a) => a.detail.sourceType === "drop").length;
  if (dropApps > 0) warnings.push(`${dropApps} app(s) use a 'drop' (uploaded) source that lives only on the Dokploy host — re-add the source in Tugra after import`);
  const stackComposes = input.composes.filter((c) => c.detail.composeType === "stack").length;
  if (stackComposes > 0) warnings.push(`${stackComposes} compose stack(s) use Docker Swarm 'stack' mode — review service/volume names after import`);
  const dynamicComposes = input.composes.filter((c) => c.detail.randomize || c.detail.isolatedDeployment).length;
  if (dynamicComposes > 0) warnings.push(`${dynamicComposes} compose project(s) use randomize/isolated deployment — deployed names differ from the stored file`);

  // Honest warnings for the L1 fields that have NO Tugra target / were withheld / could not be parsed — never a silent drop.
  const warnApps = (pred: (a: DokployApplication) => boolean): number => input.apps.filter((a) => pred(a.detail)).length;
  const withheld = warnApps((a) => mapCommand(a.command, a.args).withheld);
  if (withheld > 0) warnings.push(`${withheld} app(s) have a start command/args that looks credential-bearing — it was NOT carried (set it in Tugra manually)`);
  const badLimits = warnApps(hasUnparsableLimit) + input.databases.filter((d) => hasUnparsableLimit(d.detail)).length;
  if (badLimits > 0) warnings.push(`${badLimits} resource(s) have a CPU/memory limit that could not be parsed — not carried`);
  const tagTriggers = warnApps((a) => a.triggerType === "tag") + input.composes.filter((c) => c.detail.triggerType === "tag").length;
  if (tagTriggers > 0) warnings.push(`${tagTriggers} resource(s) deploy on git TAGS in Dokploy — Tugra deploys on push only, so auto-deploy is turned off for them`);
  const ctxApps = warnApps((a) => !!a.dockerContextPath && !/^\.?\/?$/.test(a.dockerContextPath));
  if (ctxApps > 0) warnings.push(`${ctxApps} app(s) set a docker build context path — Tugra has no separate context (only the base directory); verify the build`);
  const nonSpa = warnApps((a) => a.buildType === "static" && a.isStaticSpa === false);
  if (nonSpa > 0) warnings.push(`${nonSpa} static app(s) disable SPA fallback — Tugra's static builds always fall back to index.html`);
  const paketoApps = warnApps((a) => a.buildType === "paketo_buildpacks");
  if (paketoApps > 0) warnings.push(`${paketoApps} app(s) build with Paketo buildpacks — Tugra builds these with the Heroku builder, which can produce a different image; verify the build or switch to Nixpacks/Dockerfile`);
  const dbArgsNames = input.databases.filter((d) => !!d.detail.command || (d.detail.args ?? []).length > 0).map((d) => d.detail.appName);
  if (dbArgsNames.length > 0) warnings.push(`${dbArgsNames.length} database(s) override the container command/args — Tugra has no target for that yet (NOT carried): ${dbArgsNames.join(", ")}. A flag like mysql's --mysql-native-password=ON changes auth behaviour, so set it on the Tugra database before clients connect.`);
  const dbReserve = input.databases.filter((d) => swarmNumber(d.detail.memoryReservation) !== undefined || swarmNumber(d.detail.cpuReservation) !== undefined).length;
  if (dbReserve > 0) warnings.push(`${dbReserve} database(s) set a CPU/memory RESERVATION — Tugra databases support hard limits only (reservation not carried)`);
  const knownProviders = new Set((input.gitProviders ?? []).map((p) => p.ref));
  const unlinked = [...apps, ...composeApps].filter((a) => a.gitProviderRef && !knownProviders.has(a.gitProviderRef)).length;
  if (unlinked > 0) warnings.push(`${unlinked} app(s) clone through a GitHub App that could not be read — they will need a GitHub connection in Tugra`);

  // appName collision across all resources (unique per table in Dokploy, but editable → cross-table clashes possible).
  const seen = new Map<string, number>();
  for (const r of [...apps, ...composeApps, ...databases]) seen.set(r.sourceRef, (seen.get(r.sourceRef) ?? 0) + 1);
  for (const [ref, n] of seen) if (n > 1) warnings.push(`service name "${ref}" is used by ${n} resources — their internal-host rewrite may be ambiguous`);

  // sharedEnv: project/environment dotenv blobs (keys only), deduped by key+scope (first scope wins per key).
  const sharedSeen = new Set<string>();
  const sharedEnv: ForeignEnv[] = [];
  for (const b of input.sharedEnvBlobs) {
    for (const e of mapEnvBlob(b.blob, { scope: b.scope })) {
      const k = `${b.scope}:${e.key}`;
      if (sharedSeen.has(k)) continue;
      sharedSeen.add(k);
      sharedEnv.push(e);
    }
  }

  return {
    servers: input.servers
      .filter((s) => s.serverType !== "build")
      .map((s) => ({ ref: s.serverId, name: s.name ?? undefined, ip: s.ipAddress ?? undefined })),
    apps: [...apps, ...composeApps],
    databases,
    services: [], // Dokploy compose is mapped as a compose app (not a ForeignService); full stacks are slice S5
    volumes: [],
    sharedEnv,
    gitProviders: input.gitProviders ?? [],
    warnings,
  };
}
