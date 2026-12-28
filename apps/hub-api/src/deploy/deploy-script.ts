/**
 * Pure builders for the shell scripts the agent runs to deploy an app and to
 * run the Traefik reverse-proxy. Supports IMAGE (docker pull) and GIT
 * (clone + Nixpacks/Dockerfile build) sources, optional domain (Traefik + SSL).
 */

import { hubComposeProject } from "../common/compose-members";
import { imageLabelSteps } from "./image-label-guard";
import { buildPolicyEnv, buildPolicyWriteSteps, buildpackImageSteps, cacheNamespaceArg, privateImageBuild } from "./build-isolation";
import { isDockerfileApp } from "../applications/dockerfile-app";
import { canonicalOptionValue, parseNetworkOpt } from "./docker-run-names";
import { APP_REACHABLE_NETWORKS } from "./docker-options-safety";
import { hostBindGuardSteps } from "./host-bind-guard";
import { netRawFlags } from "./net-raw";
import { SECRETS_ID_ARG, SECRET_ARG_FLAGS, isSecretBuildVar, secretMountSteps, secretsCacheId } from "./build-secret-args";
import { buildFailedTail, buildGuardSteps, buildMeasureSteps, isMarkNonce, stableCgroupName } from "./build-cap";
import { stepMark } from "./failure-reason";
import { stageMark } from "./stage-timings";
import { healthAnswerLines, steadyTest } from "./health-answer";
import { diagnoseCall, diagnoseFunction } from "./health-diagnosis";
import { adoptedRecheck, networkGrantSteps, type NetworkGrantRef } from "./network-grant-script";
import type { ComposeCarry } from "./compose-carry";
import type { ComposePolicyStance } from "./compose-policy-rules";
import { pullOrLocalSteps } from "./image-fallback";
import { appHasImage, isForeignPrivate, usedImageSteps } from "./private-images";
import { createHash } from "node:crypto";
import { DB_NET } from "../databases/database-script"; // single source for the managed-DB network name
import { injectableBuildArgs, looksSensitiveKey } from "./build-args";
import type { EnvMeta } from "../common/env-flags";
import { trimDnsCreds } from "../common/dns-creds";
import { BUILD_KEY_RE } from "../common/env-key";
import { assertScriptFits, mlEnvFlags, mlPrefix, mlPrelude, planEnv } from "./env-render";
import { APPS_NETWORK, isUserNetworkNameAllowed } from "./network-names";
import { customLabelArgs } from "./custom-labels";
import { ORIGIN_LOCK_APP_FILE_PREFIX, ORIGIN_LOCK_SHARED_FILE, aopTlsLabels, ipGateLabels, rateLimitSourceLabels, type OriginLockFiles } from "./origin-lock-labels";
import { extraPortPublish, type ExtraPort } from "../applications/extra-ports";
import { runCarryArgs } from "./run-carry";
import { registryRepoOf, type PushAlias } from "./push-ref";
import {
  buildPanelRouterYaml,
  optionalAcmeEmail,
  PANEL_NETWORK,
  PROXY_DYNAMIC_DIR,
  PANEL_FILE,
  IP_TLS_HOST_DIR,
  type PanelResolver,
  type PanelProxyConfig,
} from "./panel-router";
import { PROXY_FIXED_IP, PROXY_NET_LABEL_KEY, PROXY_NET_LABEL_VALUE, proxyIpArgLines, proxyNetworkEnsureLines } from "./proxy-network";

export const PROXY_NETWORK = "tugra-proxy";
export { APPS_NETWORK };
export const PROXY_NAME = "tugra-proxy";

// Tugra's own infrastructure images, pinned to their multi-arch manifest-list (index) @sha256 digest
// for supply-chain integrity — a mutated tag can't silently swap the image. The tag is kept for
// readability; docker uses the digest. To bump: `docker buildx imagetools inspect <repo:tag>` and copy
// the top-level (index) Digest — it must be the index digest so it resolves on both amd64 and arm64.
//
// External health-probe image for the rolling health gate — lets us health-check a container over HTTP
// without baking curl into the app image (works for distroless).
export const HEALTH_PROBE_IMAGE =
  "curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69";

// The reverse-proxy (one per server), launched by buildProxySetupScript.
// v3.7.x (not v3.1): Traefik v3.1's bundled Docker client advertises API 1.24, which Docker Engine 29+
// rejects ("client version 1.24 is too old; minimum 1.40"), so its docker provider loaded ZERO routers and
// every app answered 404 while running healthy. v3.7+ negotiates a supported API version. (DOCKER_API_VERSION
// env does NOT help — v3.1's client ignores it.)
export const PROXY_IMAGE =
  "traefik:v3.7.16@sha256:22a759fb803abb5c3a7ba5d5a55a201c5fb0fc8993d5c72c47a89075e64f1953";

// The `docker run` label that carries the resolved proxy-LEVEL config hash on the running Traefik container.
// buildProxySetupScript's reconcile gate reads it back (docker inspect) to decide skip-vs-recreate, so a
// domained deploy whose proxy flags did not change is a zero-drop no-op (app routes hot-reload on their own).
export const PROXY_CONFIGHASH_LABEL = "tugra.proxy.confighash";

// Bumped whenever the proxy run-args / flag STRUCTURE changes (the Traefik image itself is already folded into
// the hash via PROXY_IMAGE). It forces every existing proxy to reconcile to the new definition on its next
// deploy — before the reconcile gate every domained deploy recreated unconditionally, so such a change
// propagated "for free"; now making the hash change is what carries it.
export const PROXY_SETUP_VERSION = "2";

export type Source = "IMAGE" | "GIT" | "COMPOSE";
export type BuildKind = "NIXPACKS" | "DOCKERFILE" | "STATIC" | "RAILPACK" | "HEROKU";

export interface AppSpec {
  id: string;
  source?: Source;
  image?: string | null;
  gitUrl?: string | null;
  gitBranch?: string | null;
  /** Pin the deploy to a specific commit SHA (must be reachable from gitBranch). Null → deploy the branch
   *  HEAD (shallow clone, byte-identical). When set, the clone drops `--depth 1` (full branch history) and
   *  checks out this SHA. DTO-validated as 7–40 hex, and shell-quoted here, so it can't inject. */
  gitCommit?: string | null;
  /** App move only: an image of this GIT app was already built on THIS host before the move froze the source (tag
   *  `tugra_<id>:<version>`, from commit `sha`). The deploy retags it as its own version instead of cloning and
   *  building again; when that tag is gone it builds the pinned commit as usual. Never persisted on the app row. */
  prebuilt?: { version: string; sha: string; message?: string | null } | null;
  /** The app's gate looked into this image, made on THIS host (tag `tugra_<id>:<version>`), before anything of it started. The deploy
   *  retags exactly this image id; when it is gone the deploy fails, because what is built again may be something else. Never persisted. */
  checked?: { version: string; imageId: string; commit: { sha: string; message: string | null } | null } | null;
  /** A per-deploy random hex nonce (hub-made, never persisted on the app): the markers a deploy script prints for the hub to trust
   *  (`TUGRA_TREE=`, `TUGRA_FAILURE=`) carry it, so build output cannot forge them; it also keeps a build's cgroup name unique. */
  markNonce?: string | null;
  /** The disk a build of this app needs (twice its last image, at least 5 GiB; build-cap.ts). Unset → the default. Never persisted. */
  buildDiskNeedBytes?: number | null;
  /** The operator's memory limit (MiB) for builds on the server this one runs on (build-cap.ts). Unset → automatic. Never persisted. */
  buildMemoryLimitMb?: number | null;
  /** Init + update git submodules after clone/pin. undefined/false -> none (byte-identical). */
  gitSubmodules?: boolean;
  /** true -> install-check + `git lfs pull`; false -> GIT_LFS_SKIP_SMUDGE=1 (deterministic); undefined -> untouched. */
  gitLfs?: boolean;
  /** false -> full-history clone. undefined/true -> `--depth 1` (as today). */
  gitShallowClone?: boolean;
  buildType?: BuildKind;
  dockerfilePath?: string | null;
  /** DOCKERFILE build only: the multi-stage build stage to target (`docker build --target <stage>`). */
  dockerBuildTarget?: string | null;
  baseDirectory?: string | null; // GIT monorepo: build context/root = `${bd}/${baseDirectory}`; null → repo root
  buildCommand?: string | null;
  outputDir?: string | null;
  // NIXPACKS install/build/start command overrides → NIXPACKS_*_CMD build env (null = auto-detect).
  nixpacksInstallCmd?: string | null;
  nixpacksBuildCmd?: string | null;
  nixpacksStartCmd?: string | null;
  composeFile?: string | null;
  healthCmd?: string | null;
  /** Deploy-gate health check policy. type null = auto (healthCmd→CMD, domain→HTTP, else
   *  NONE); "NONE"|"HTTP"|"CMD" force it. path/port refine an HTTP check. */
  healthCheckType?: string | null;
  healthCheckPath?: string | null;
  healthCheckPort?: number | null;
  // HTTP probe method (null/"GET" = GET) and scheme (null/"http" = plain HTTP; "https" = TLS, curl -k).
  healthCheckMethod?: string | null;
  healthCheckScheme?: string | null;
  healthCheckResponseText?: string | null; // HTTP probe: also require this literal substring in the body
  // Tunable health timings (seconds; null = built-in default) driving both the deploy gate and the
  // container's docker --health-* flags; expectedStatus pins the HTTP probe to one status code.
  healthInterval?: number | null;
  healthTimeout?: number | null;
  healthRetries?: number | null;
  healthStartPeriod?: number | null;
  healthExpectedStatus?: number | null;
  /** An app older than the strict check: a version that gives it no answer goes live with a warning (health-answer.ts). */
  healthSilentAllowed?: boolean;
  /** ROLLING path only: seconds to keep the PREVIOUS container (stopped, renamed <name>__prev) after the
   *  gate passes and traffic switches, re-probing the NEW container; a sustained failure in that window
   *  auto-reverts to the previous version (exit 4). 0/null = off (byte-identical to no soak). */
  postCutoverSoakSec?: number | null;
  memoryMb?: number | null;
  cpus?: number | null;
  /** Soft Swarm scheduling hints (`docker service --reserve-memory`/`--reserve-cpu`) — swarm-only; ignored on
   *  the classic single-container path (which has no reservation flag). See ServiceDeployOpts in service-script.ts. */
  reserveMemoryMb?: number | null;
  reserveCpus?: number | null;
  /** Classic single-container extras (ignored by compose and swarm): `--memory-swap` MB (-1 = unlimited; only
   *  emitted together with memoryMb), `--pids-limit` (-1 = unlimited), `--shm-size` MB, `--cpu-shares`, `--cpuset-cpus`. */
  memorySwapMb?: number | null;
  pidsLimit?: number | null;
  shmSizeMb?: number | null;
  cpuShares?: number | null;
  cpusetCpus?: string | null;
  /** Read-only root filesystem (`--read-only`) with a tmpfs `/tmp`, plus a tmpfs on each of `writablePaths`. Classic apps only. */
  readOnlyRootfs?: boolean | null;
  writablePaths?: string[] | null;
  /** Give the container TUGRA_PROXY_CIDR (the proxy's address, read on the host at deploy time). Opt-in; classic apps only. */
  proxyCidrEnv?: boolean | null;
  /** docker `--gpus` value (e.g. "all", "1", "device=0,1"); requires the NVIDIA container runtime on the host. */
  gpus?: string | null;
  /** Swarm service replica count (only meaningful when deployed to a cluster). null = classic single container. */
  replicas?: number | null;
  /** Swarm-only: structured placement constraints (rendered to `--constraint` expressions). */
  placementConstraints?: PlacementConstraint[] | null;
  /** Swarm-only: spread replicas across values of this node-label key (`--placement-pref spread=…`). */
  placementSpreadLabelKey?: string | null;
  volumes?: AppVolume[] | null;
  /** Host directories bind-mounted into the container (advanced; validated against the sensitive-path denylist). */
  hostMounts?: HostMount[] | null;
  gitToken?: string | null;
  /** OpenSSH private deploy key for an ssh:// or git@ repo URL (decrypted); clones via GIT_SSH_COMMAND. */
  gitSshKey?: string | null;
  registryAuth?: RegistryAuth | null;
  /** A pull request's preview: its Dockerfile is the pull request's own, so the build is not signed in to the app's registry (buildLoginSteps). */
  preview?: boolean;
  env: Record<string, string>;
  /** Per-variable flags (sparse); undefined = none, scripts byte-identical to a flag-free app. */
  envMeta?: EnvMeta;
  /** Build-time variables injected during image build (separate from runtime env). */
  buildArgs?: Record<string, string>;
  /** Sorted names of the build args that came from the per-variable Build time flag (build-log note only). */
  buildFlagKeys?: string[];
  /** Build-time flagged names ignored because a build secret with the same name exists (build-log note only). */
  buildFlagDropped?: string[];
  /** Snapshot-only: the OR with the per-deploy noCache happens in executeDeploy. */
  disableBuildCache?: boolean;
  /** DOCKERFILE only: pass the runtime env as `--build-arg` (baked into image history; the build log says so). */
  injectEnvAsBuildArgs?: boolean;
  /** undefined = nothing emitted. RUNTIME = SOURCE_COMMIT env at runtime; BUILD = also a build arg / builder env. */
  sourceCommitMode?: "OFF" | "RUNTIME" | "BUILD";
  /** Hub-injected, hex-validated SHA for scripts that never run the clone (rollback, build-server pull). */
  sourceCommit?: string | null;
  /** Build-time SECRETS for DOCKERFILE builds: each key is mounted as a BuildKit secret (`--secret id=KEY,src=file`,
   *  read via `RUN --mount=type=secret,id=KEY`), so the value never enters a layer, `docker history` or a pushed
   *  image — unlike a build arg. Keys are identifiers (DTO-validated); values are written to a 0600 file in the
   *  wiped secrets dir (the docker argv sees only the path; the script text itself does carry the base64 while
   *  the build runs). Ignored for non-Dockerfile builders (no mount contract there; the build log says so). */
  /** Hub-keyed salt of this app's secret-cache id (build-secret-args.ts); without it secret builds do not reuse cached steps. */
  buildCacheSalt?: string;
  buildSecrets?: Record<string, string>;
  /** Raw extra flags appended to `docker run` (advanced; passed through verbatim). */
  dockerOptions?: string | null;
  /** What an in-place takeover recorded from the source's container beyond the record (see run-carry.ts). Classic docker-run only. */
  runCarry?: unknown;
  /** The owner allows privileged options on this app (a recorded `--privileged` is carried only then). */
  allowPrivilegedDockerOptions?: boolean | null;
  /** Operator custom container labels {key: value} (classic docker-run + swarm). Never holds a reserved-namespace
   *  key (re-validated by customLabelArgs). null/{} → nothing emitted → byte-identical scripts. */
  customLabels?: Record<string, string> | null;
  /** Swarm only: the previous deploy carried custom labels, so the update strips container labels that are no
   *  longer wanted (stateless runtime scrub). Set by the hub, never by the user. */
  customLabelsScrub?: boolean;
  /** Exec-form argv overriding the image ENTRYPOINT (IMAGE/GIT classic). `[]` clears the image entrypoint
   *  (`--entrypoint=''`); null/undefined keeps the image default. docker's `--entrypoint` takes a single
   *  executable, so argv[1..] is prepended to the command args. */
  containerEntrypoint?: string[] | null;
  /** Exec-form argv overriding the image CMD (IMAGE/GIT classic) — appended AFTER the image ref, so docker
   *  parses it as the command, never as flags. null/undefined keeps the image default. */
  containerCommand?: string[] | null;
  /** Shell command run in a one-shot container of the NEW image before the swap (e.g. DB migrations).
   *  A non-zero exit aborts the deploy with the old container still serving. null/empty → no hook. */
  preDeployCommand?: string | null;
  /** Shell command run inside the LIVE container after the health gate passes. Best-effort: a failure is
   *  logged but never rolls back (the new version is already serving). null/empty → no hook. */
  postDeployCommand?: string | null;
  /** When set, the built image is tagged + pushed to this registry after building. */
  registryPush?: { auth: RegistryAuth; tag: string; alias?: PushAlias } | null;
  /** Config-only (never read by a script): the custom pushed repo name / alias template, recorded in the config snapshot. */
  pushImageName?: string | null;
  pushImageTag?: string | null;
  /** COMPOSE only: the service the pre/post-deploy hook (preDeployCommand / postDeployCommand) runs in. */
  composeHookService?: string | null;
  /** DOCKERFILE builds only: Dockerfile text written OUTSIDE the clone and passed with `docker build -f`. The repo
   *  stays the build context. null/undefined = the repository's own Dockerfile (byte-identical script). */
  inlineDockerfile?: string | null;
  /** When set, the local tag is produced by PULLING this registry ref (built elsewhere),
   *  not by building — for a build-server deploy, a registry-backed rollback, or a digest-pinned
   *  IMAGE rollback. `auth` is optional (a public image digest needs none). */
  registryPull?: { auth?: RegistryAuth | null; ref: string } | null;
  hostPort: number | null;
  /** Publish hostPort on 127.0.0.1 only (classic docker-run). Absent/false = every interface, the run line byte-identical to before. */
  hostPortLoopback?: boolean;
  containerPort: number | null;
  // Extra published ports beyond the ingress one — raw host:container TCP/UDP maps for apps that expose
  // more than one port (metrics, gRPC, a game server's UDP). Emitted as additional `-p` flags. DTO-validated
  // integers + tcp/udp, safe to interpolate. Classic docker-run apps only (compose declares its own ports).
  // `bind: "loopback"` publishes on 127.0.0.1 only (see applications/extra-ports.ts); absent = every interface.
  extraPorts?: ExtraPort[] | null;
  networkAliases?: string[] | null; // extra --network-alias names on the app's user-defined network
  /** Extra user Docker networks the container joins (attached after create via `docker network connect`).
   *  DTO-validated DNS labels, shell-quoted here too. Masked off for COMPOSE/swarm in toSpec. */
  networks?: string[];
  /** Hub grants for the user networks above (see applications/network-grants.ts): name -> grant. A network without one is not attached. */
  networkGrants?: Record<string, NetworkGrantRef>;
  /** The network of the app's project, joined next to its other networks (applications/project-network.ts). Absent = the setting is off. */
  projectNetwork?: string | null;
  /** Stable DNS label the container answers to on every network it joins (+ a `tugra.alias` label). */
  containerAlias?: string | null;
  /** `--restart on-failure:N` retry cap; honoured only with restartPolicy "on-failure". Bounded 1..1000. */
  restartMaxRetries?: number | null;
  /** Graceful stop window (`--stop-timeout` / `docker stop -t`). Bounded 1..3600; null = Docker default. */
  stopGracePeriodSec?: number | null;
  /** ROLLING only: seconds both containers serve after the new one is healthy, before the old is stopped. */
  drainSec?: number | null;
  /** Opt-in: also attach the container to the node-local managed-DB network (tugra-net) so it resolves
   *  tugra_db_<id> by name. Co-located classic apps only (masked off for swarm in toSpec). */
  dbNetwork?: boolean | null;
  domain?: string | null;
  domainRedirect?: "www" | "root" | "both" | null;
  extraDomains?: string[] | null; // additional hostnames (aliases) that serve the same container as `domain`
  securityHeaders?: boolean;
  gzip?: boolean; // enable a Traefik `compress` middleware on the routed app
  /** External auth service URL — protects the app via a Traefik forwardauth middleware. */
  forwardAuth?: string | null;
  /** IP allowlist (CIDRs / addresses). When non-empty, a Traefik ipallowlist middleware admits only these
   *  source ranges; added FIRST in the router's middleware chain so a disallowed client is rejected before
   *  auth. Empty → no middleware (byte-identical). */
  ipAllowlist?: string[] | null;
  /** Authenticated Origin Pulls on top of the Cloudflare lock (see CLOUDFLARE_AOP_TLS_OPTION): ignored without the lock. */
  cloudflareAop?: boolean | null;
  /** The owner's own origin-pull certificate(s) (normalized PEM): the routers trust it instead of Cloudflare's shared certificate. */
  cloudflareAopCa?: string | null;
  /** HTTP Basic Auth users: {user, hash} where hash is a Traefik-compatible bcrypt htpasswd hash (the
   *  plaintext password is never stored). When non-empty, a Traefik basicauth middleware protects the app.
   *  Empty → no middleware (byte-identical). */
  basicAuthUsers?: { user: string; hash: string }[] | null;
  /** Per-app rate limit → a Traefik ratelimit middleware (average req/period, burst). Keyed on client IP
   *  (behind a CDN/Tunnel every client shares one IP — documented caveat). Null → no limit (byte-identical). */
  rateLimit?: { average: number; burst: number; period: "1s" | "1m" | "1h" } | null;
  /** Custom redirect rules → one Traefik redirectregex middleware each, applied to the router AFTER the
   *  www/root canonical redirect and BEFORE security headers (first matching rule wins and short-circuits
   *  the chain; placed after the auth gate so a redirect never bypasses it). `regex` is a Go-RE2 pattern
   *  matched against the full request URL; `replacement` may reference capture groups (`${1}`); `permanent`
   *  → 301 vs 302. Both strings are shell/YAML-escaped at the deploy boundary. Empty/null → no middleware
   *  (byte-identical). */
  redirects?: { regex: string; replacement: string; permanent: boolean }[] | null;
  /** Docker restart policy for the app container: "no" | "always" | "unless-stopped" | "on-failure". Null →
   *  "unless-stopped" (byte-identical default). A raw dockerOptions `--restart` is emitted AFTER this flag, so
   *  it still wins (Docker last-wins) — the field is the managed default, dockerOptions the escape hatch. The
   *  value is a DTO-validated enum, so it is shell-safe interpolated here. */
  restartPolicy?: string | null;
  /** Path-prefix routing: serve the app under <host>/<prefix> (Traefik PathPrefix rule). Null/empty → the
   *  app answers at the host root (byte-identical to apps with no prefix). */
  pathPrefix?: string | null;
  /** When a pathPrefix is set, strip it before forwarding to the backend (so the app sees "/" not "/prefix").
   *  Defaults to true; set false to pass the full path through. No effect without a pathPrefix. */
  stripPrefix?: boolean | null;
  /** Cert strategy driving the Traefik router: "http"/"none" → plain HTTP; otherwise HTTPS+LE. */
  certType?: string;
  /** Server's wildcard root (e.g. apps.example.com) — for a le-dns wildcard cert. */
  wildcardDomain?: string | null;
  /** Per-host DNS-01 for a CUSTOM domain (Application.dnsChallenge): certType is le-dns but there is NO wildcard, so
   *  the primary, every alias and every compose service-domain router request their own cert via the le-dns
   *  resolver. Unset (every existing app) leaves all label output byte-identical. */
  dnsPerHost?: boolean;
  /** Server's custom Traefik resolver name — for certType "custom" WITHOUT an uploaded cert (legacy
   *  operator-defined resolver). Superseded by an uploaded cert when `certPem` is present. */
  customCertResolver?: string | null;
  /** Operator-uploaded custom cert (certType "custom"): the public PEM chain + its private key. When set,
   *  the router serves this static cert by SNI (no ACME) and the deploy writes it into the proxy's /dynamic. */
  certPem?: string | null;
  certKey?: string | null;
  /** Rolling deploy only: when set, emit a Traefik LB health check on this path so the
   *  unready rollout backend stays out of rotation until it's live (zero-downtime). */
  rollingHealthPath?: string | null;
  /** For a COMPOSE app: the service to attach the Traefik router to (magic domain).
   *  When set, buildComposeUpScript writes a label-only override joining it to the proxy. */
  composeWebService?: string | null;
  /** For a COMPOSE-from-git app: the repo-relative path to the compose file inside the clone (e.g.
   *  `docker-compose.yml`). When set (with gitUrl), the stack is cloned + rendered + run from the repo
   *  rather than from a stored composeFile. Mutually exclusive with composeFile. */
  composePath?: string | null;
  /** For a COMPOSE app adopted in place: the registered project (name, working dir, host config files). Takes over the
   *  deploy / lifecycle scripts, which then run compose on those files; see compose-adopt.ts. Absent = Tugra's own compose. */
  composeAdopt?: unknown;
  /** For a COMPOSE app: additional per-service domains — route a named compose service (on a given
   *  container port) to its own hostname. Each row becomes its own HTTPS Traefik router in the override. */
  serviceDomains?: { service: string; hostname: string; port: number }[] | null;
  /** For a COMPOSE app: template config files to materialize on the host and bind-mount read-only
   *  into their service. buildComposeUpScript writes each under the app's compose dir + adds the bind
   *  to the Tugra override. */
  configMounts?: AppConfigMount[] | null;
  /** For a COMPOSE app: hub-owned extra network attachments. Each row attaches ONE compose service to a user network
   *  (created by the deploy, labelled tugra.managed) under the given DNS aliases, so sibling apps that join the same
   *  network reach a stateful service privately by a stable name. Validated at the DTO boundary (DNS labels). */
  composeNetworks?: ComposeNetworkRow[] | null;
  /** For a COMPOSE app whose stored compose is HUB-VERIFIED catalog output (see isTrustedTemplateCompose): the exact
   *  directives (`<service>|<directive>:<value>`) its catalog template carries - docker.sock on one service, a NET_ADMIN cap...
   *  Everything else in the compose is judged as for any tenant. Absent / empty = a tenant compose, no exceptions at all. */
  composeExceptions?: string[];
  /** Volume names kept from before Tugra held this compose (a converted adopted stack): accepted by the compose policy as explicit names. */
  composeKeptVolumes?: string[];
  /** The enforcement stance of this app (see compose-policy-rules.ts): new app = strict; an existing app = its admin exceptions
   *  and the warning grace date. Absent = strict (the safe default). */
  composePolicy?: ComposePolicyStance;
  /** Repositories only other projects are known to have a login for (private-images.ts). Set at dispatch: never part of the input fingerprint. */
  foreignImageRepos?: string[];
  /** A COMPOSE app that an app move carried images for (durable: every deploy on that server, see compose-carry.ts): service -> the move-owned
   *  ref (`localhost/tugra-exact/app-<id>:<12 hex>`) its image sits under, and the ref the compose declared for it. The deploy layers a per-service override over the stack that runs each of those services
   *  from that ref with pulling off, so no shared ref (another app's `nginx:1.25`) is ever retagged and `pull_policy: always` cannot
   *  fetch a different image over the carried one. Absent = an ordinary deploy. */
  composeCarry?: ComposeCarry;
  /** Filled by the up-script builders: the part of `composeCarry` that actually applied to this compose (the services that still declare the image they were carried for). */
  composeCarryApplied?: ComposeCarry;
  /** For a COMPOSE app: the instance owner's per-app override (`allowPrivilegedDockerOptions`): host binds outside the
   *  app's own data folder are accepted. */
  allowHostBinds?: boolean;
  /** The instance owner's per-app opt-in (`allowProxyLabels`): the app's own `traefik.*` labels are accepted. */
  allowProxyLabels?: boolean;
}

/** One hub-owned network attachment of a compose service (see {@link AppSpec.composeNetworks}). */
export interface ComposeNetworkRow {
  network: string;
  service: string;
  aliases: string[];
  /** The hub grant of `network` for this app's project (attached by the deploy path, never stored on the row). */
  grant?: NetworkGrantRef;
}

/** A structured Swarm placement rule. Never a raw docker expression from the client — the hub
 *  renders it to a `docker service --constraint` string via constraintExpr(). Values are charset-validated in
 *  the DTO layer; shq() at the shell boundary is the real injection defence. */
export type PlacementConstraint =
  | { type: "hostname"; op: "eq" | "ne"; value: string }
  | { type: "nodeId"; op: "eq" | "ne"; value: string }
  | { type: "role"; op: "eq" | "ne"; value: "manager" | "worker" }
  | { type: "label"; op: "eq" | "ne"; key: string; value: string };

/** The keys of a `--build-arg 'K=V' ...` flag string (as emitted by this module: each flag shq-quoted, key first). */
export function argKeysOf(flags: string): string[] {
  const out: string[] = [];
  for (const m of flags.matchAll(/--build-arg '([A-Za-z_][A-Za-z0-9_]*)=/g)) out.push(m[1]);
  return out;
}

/**
 * Steps that write `out`: the Dockerfile `src` with `ARG <key>` after every FROM line, so each build arg is visible in
 * every stage. A symlinked Dockerfile in the clone is refused (it could point at a host file). Keys are build-arg names
 * (validated identifiers), so they need no quoting inside the awk program; the program itself is shq-quoted.
 */
export function dockerfileArgSteps(src: string, out: string, keys: string[]): string[] {
  const safe = keys.filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  const args = safe.map((k) => `ARG ${k}`).join("\\n");
  const prog = `{ print } toupper($1) == "FROM" { printf "${args}\\n" }`;
  return [
    `if [ -L ${shq(src)} ]; then echo "TUGRA: the Dockerfile is a symlink - refusing to read it"; exit 1; fi`,
    `if [ ! -f ${shq(src)} ]; then echo "TUGRA: Dockerfile not found"; exit 1; fi`,
    `rm -f ${shq(out)}`,
    `( umask 077; awk ${shq(prog)} ${shq(src)} > ${shq(out)} )`,
    `echo ${shq(`TUGRA: declared ${safe.length} build argument(s) in every stage of the Dockerfile: ${safe.join(", ")}`)}`,
  ];
}

/**
 * The Dockerfile of an untrusted clone must be a file OF the clone. A committed symlink, the file itself or a folder on its way
 * (`docs -> /etc/tugra`), would otherwise have the agent read a file of the server as a Dockerfile and print it in the build log.
 * Resolved the way the base directory is; a path that cannot be resolved stops the build. `cloneDir` is the repository root.
 */
export function dockerfileInCloneSteps(src: string, cloneDir: string): string[] {
  return [
    `TUGRA_DF=$(readlink -f ${shq(src)} 2>/dev/null || realpath ${shq(src)} 2>/dev/null) || TUGRA_DF=""`,
    `if [ -z "$TUGRA_DF" ] || [ ! -f "$TUGRA_DF" ]; then echo "TUGRA: Dockerfile not found"; exit 1; fi`,
    `case "$TUGRA_DF" in "$(cd ${shq(cloneDir)} && pwd -P)"/*) ;; *) echo "TUGRA: the Dockerfile resolves outside the repository - refusing to read it"; exit 1;; esac`,
  ];
}

/**
 * Nixpacks, Railpack and pack read the repository in the agent's own container (a version file, a manifest, their config) and print what they
 * could not parse. So a committed symlink that reaches an existing file outside the clone stops the build; one that leads nowhere does not.
 */
export function builderSymlinkSteps(cloneDir: string): string[] {
  const each = `root=$1; shift; for l do [ -e "$l" ] || continue; t=$(readlink -f "$l" 2>/dev/null) || t=$(realpath "$l" 2>/dev/null) || t=; case "$t/" in "$root"/*|/dev/null/) ;; *) echo "TUGRA: the symlink \${l#"$root"/} points outside the repository - refusing to build"; exit 7;; esac; done`;
  return [
    `TUGRA_CLONE=$(cd ${shq(cloneDir)} && pwd -P)`,
    `if find "$TUGRA_CLONE" -type l -exec sh -c '${each}' _ "$TUGRA_CLONE" {} +; then :; else exit 1; fi`,
  ];
}

/**
 * BuildKit looks for `<dockerfile>.dockerignore` next to the file given with `-f`. A copy of the Dockerfile therefore needs its
 * own copy of that file: without it, what the file excludes from the build context goes into the image. A symlink is refused
 * like a symlinked Dockerfile.
 */
export function dockerfileIgnoreSteps(src: string, out: string): string[] {
  const from = shq(`${src}.dockerignore`);
  const to = shq(`${out}.dockerignore`);
  return [
    `rm -f ${to}`,
    `if [ -L ${from} ]; then echo "TUGRA: the Dockerfile's .dockerignore is a symlink - refusing to read it"; exit 1; fi`,
    `if [ -f ${from} ]; then ( umask 077; cp ${from} ${to} ); fi`,
  ];
}

/** A writable path under a read-only root: absolute, plain characters, no `..`, not the root itself (DTO-checked too). */
export const WRITABLE_PATH_RE = /^(?!.*(?:^|\/)\.\.(?:\/|$))\/[A-Za-z0-9._/-]{1,200}$/;

/**
 * `--read-only` and the tmpfs mounts that keep a hardened container working: `/tmp` always, and each of the app's writable paths
 * (`mode=1777`, so a non-root user can write; `nosuid,nodev`). Empty when the option is off. Named volumes and binds stay writable.
 */
export function readOnlyRootfsArgs(app: Pick<AppSpec, "readOnlyRootfs" | "writablePaths">): string[] {
  if (!app.readOnlyRootfs) return [];
  const paths = ["/tmp", ...(app.writablePaths ?? []).filter((p) => WRITABLE_PATH_RE.test(p) && p !== "/tmp")];
  return ["--read-only", ...[...new Set(paths)].map((p) => `--tmpfs ${shq(`${p}:rw,nosuid,nodev,mode=1777`)}`)];
}

/** Render one placement constraint to a docker swarm constraint expression (e.g. `node.hostname==web-1`). */
export function constraintExpr(c: PlacementConstraint): string {
  const op = c.op === "ne" ? "!=" : "==";
  switch (c.type) {
    case "hostname": return `node.hostname${op}${c.value}`;
    case "nodeId": return `node.id${op}${c.value}`;
    case "role": return `node.role${op}${c.value}`;
    case "label": return `node.labels.${c.key}${op}${c.value}`;
  }
}

/** Render a spread preference over a node-label key (`--placement-pref spread=node.labels.<key>`). */
export function spreadPrefExpr(labelKey: string): string {
  return `spread=node.labels.${labelKey}`;
}

/** Credentials for pulling from a private container registry. */
export interface RegistryAuth {
  url?: string;
  user: string;
  token: string;
}

/** A persistent named volume mounted into the app container. */
export interface AppVolume {
  name: string;
  path: string;
}

/** A HOST directory bind-mounted into the app container (e.g. a media library at /mnt/media). Unlike a
 *  named volume, the source is a real host path — validated against the sensitive-path denylist before it
 *  is ever stored (see validateHostMounts), and shell-quoted at deploy so a path can't inject into `sh -c`. */
export interface HostMount {
  hostPath: string;
  containerPath: string;
  readOnly?: boolean;
}

/** A template config file materialized on the host and bind-mounted read-only into a service at
 *  deploy. `content` may carry `${KEY}` placeholders resolved from the app env at write time. Mirrors
 *  templates/ConfigMount but kept local so the deploy layer stays decoupled from templates/. */
export interface AppConfigMount {
  serviceName: string;
  target: string; // absolute in-container path
  content: string;
  mode?: string; // octal file mode, default 0644
}

/** The ONLY AppSpec fields the Tugra label builders (traefikLabels, classicTugraLabelLines, appNetworkPlan) read.
 *  The applied-labels view is built from this narrow type so the compiler proves it can never touch a
 *  secret-bearing field (env, git/registry credentials, build secrets). certPem/certKey are only tested for
 *  presence; the view passes placeholders. */
export type TraefikLabelInput = Pick<
  AppSpec,
  | "id" | "source" | "domain" | "domainRedirect" | "pathPrefix" | "stripPrefix" | "certType" | "wildcardDomain" | "dnsPerHost"
  | "customCertResolver" | "certPem" | "certKey" | "containerPort" | "securityHeaders" | "gzip" | "forwardAuth"
  | "ipAllowlist" | "cloudflareAop" | "cloudflareAopCa" | "basicAuthUsers" | "rateLimit" | "redirects" | "extraDomains" | "rollingHealthPath"
  | "dbNetwork" | "networks" | "projectNetwork" | "containerAlias" | "dockerOptions"
>;

export function containerName(app: { id: string }): string {
  return `tugra_${app.id}`;
}

/** docker --cpuset-cpus charset (indices / ranges); validated at the DTO and again here before it reaches bash. */
const CPUSET_RE = /^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/;

/** Integer in [lo, hi] or null. Guards every numeric setting that is interpolated into a bash command. */
const boundedInt = (v: number | null | undefined, lo: number, hi: number): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null;

/** The single predicate for "this app lands on the shared per-server bridge (tugra-apps)": a classic app with
 *  no domain (tugra-proxy), no db link (tugra-net) and no operator-owned raw `--network`. */
function usesAppsNetwork(app: TraefikLabelInput): boolean {
  return !app.domain && !app.dbNetwork && !hasNetworkOpt(app.dockerOptions) && app.source !== "COMPOSE";
}

export interface NetworkPlan {
  primary: string | null;
  connect: string[];
  all: string[];
}
/** Which network the container is created on and which are attached after create. Single source of truth for
 *  the run line, the network prelude, the pre-deploy hook and AppView.internalHost. */
export function appNetworkPlan(app: TraefikLabelInput): NetworkPlan {
  const primary = app.domain ? PROXY_NETWORK : app.dbNetwork ? DB_NET : usesAppsNetwork(app) ? APPS_NETWORK : null;
  const connect = [
    ...(app.domain && app.dbNetwork ? [DB_NET] : []),
    ...(hasNetworkOpt(app.dockerOptions) ? [] : (app.networks ?? []).filter((n) => n !== primary)),
    ...(primary && app.projectNetwork ? [app.projectNetwork] : []), // null primary: a compose stack or a hand-written --network
  ];
  return { primary, connect, all: [...(primary ? [primary] : []), ...connect] };
}

/** Where other containers reach this app, from the same plan the run line uses. Null when unknown: a COMPOSE
 *  app (compose-generated names) or an operator-owned raw `--network` (resolution is theirs). */
export function internalHostFor(
  a: Pick<AppSpec, "id" | "domain" | "dbNetwork" | "dockerOptions" | "source" | "networks" | "networkAliases" | "containerAlias" | "containerPort">,
): { host: string; port: number; networks: string[]; aliases: string[] } | null {
  const plan = appNetworkPlan(a as TraefikLabelInput);
  if (a.source === "COMPOSE" || plan.primary === null) return null;
  return {
    host: containerName(a),
    port: a.containerPort ?? 80,
    networks: plan.all,
    aliases: [...(a.networkAliases ?? []), ...(a.containerAlias ? [a.containerAlias] : [])],
  };
}

/** Temporary name for the not-yet-live container during a rolling deploy. It carries
 *  the SAME Traefik labels as the canonical container, so both register the identical
 *  router/service (traffic overlaps cleanly) until the old one is removed + rename. */
export function rolloutName(app: { id: string }): string {
  return `${containerName(app)}__rollout`;
}

/** Name the PREVIOUS generation is renamed to (stopped) during a post-cutover soak window, so it can be
 *  brought back for an instant auto-revert if the new version breaks AFTER traffic switched. The double
 *  underscore keeps it clear of the `<prefix>-`/`<prefix>.` runtime-badge match (like `__rollout`), so a
 *  transiently-retained previous container never leaks into the app's container list. */
export function prevName(app: { id: string }): string {
  return `${containerName(app)}__prev`;
}

/** Docker volume name for an app's named volume (persists across redeploys). */
export function appVolumeName(app: { id: string }, name: string): string {
  return `tugra_appv_${app.id}_${name}`;
}

/**
 * The versioned, locally-stored image tag a deployment runs. Every deploy (GIT
 * build or IMAGE pull) is snapshotted to `tugra_<appId>:<version>` so a later
 * rollback can re-run an old version without rebuilding or re-pulling.
 */
export function runTag(app: { id: string }, version: string): string {
  return `${containerName(app)}:${version}`;
}

/** The image version a rollback to `target` runs. A rollback row records its own TARGET's tag, so rolling back to a
 *  rollback row must use that recorded tag, not the row's id (no image is ever tagged with a rollback row's id). */
export function rollbackVersion(app: { id: string }, target: { id: string; imageTag: string | null }): string {
  const seg = `${containerName(app)}:`;
  const v = target.imageTag?.startsWith(seg) ? target.imageTag.slice(seg.length) : "";
  return /^[a-z0-9]+$/.test(v) ? v : target.id;
}

/** The upstream image to pull for an IMAGE-source app. */
export function imageRef(app: AppSpec): string {
  return app.image ?? "";
}

/**
 * Extract the resolved upstream image digest from an IMAGE deploy's output. The deploy script emits
 * `TUGRA_DIGEST=<repo>@sha256:<hex>` right after `docker pull` (see prepSteps). Returns the full
 * pullable ref (e.g. `nginx@sha256:…`) or null when the image had no registry digest. CALLERS must gate on
 * pullsPublishedImage(source): a build's output carries no real marker.
 */
export function parseImageDigest(output: string): string | null {
  // a whole line holding a full ref: nothing else counts
  const m = /^TUGRA_DIGEST=([A-Za-z0-9][A-Za-z0-9._/:-]{0,300}@sha256:[a-f0-9]{64})\r?$/m.exec(output);
  return m ? m[1] : null;
}

/**
 * Extract the deployed git commit from a GIT deploy's output. prepSteps echoes, right after the clone
 * and BEFORE any user build output, `TUGRA_COMMIT=<40/64-hex>` and `TUGRA_COMMIT_MSG_B64=<base64 subject>`
 * (both unconditionally, so the real marker always precedes user output and the first anchored match wins).
 * The sha is hex-validated so arbitrary build/user output (which could print a fake `TUGRA_COMMIT=`) can't
 * poison provenance. The subject is attacker-influenceable text (public repos), so it is base64-transported,
 * then decoded, stripped of control chars, and capped. CALLERS must gate on source === "GIT" — for an
 * IMAGE/COMPOSE app no real marker is emitted, so a hook/build line could otherwise forge one. Returns
 * null when the marker is absent or the sha is not valid hex. (40 hex = sha1, 64 = sha256 repos.)
 */
export function parseCommit(output: string): { sha: string; message: string | null } | null {
  const shaM = /^TUGRA_COMMIT=([0-9a-f]{7,64})\s*$/m.exec(output);
  if (!shaM) return null;
  const msgM = /^TUGRA_COMMIT_MSG_B64=([A-Za-z0-9+/=]*)\s*$/m.exec(output);
  let message: string | null = null;
  if (msgM && msgM[1]) {
    try {
      const decoded = Buffer.from(msgM[1], "base64").toString("utf8");
      // First line only, strip control chars (incl. ANSI escapes), cap length — pure data, never shell/HTML.
      const clean = decoded.split("\n")[0].replace(/[\u0000-\u001f\u007f]/g, "").trim();
      message = clean ? clean.slice(0, 200) : null;
    } catch {
      message = null;
    }
  }
  return { sha: shaM[1], message };
}

/**
 * The git tree id of the deployed commit from a GIT deploy's output: the `TUGRA_TREE=<tree>:<nonce>` line gitCloneSteps echoes right
 * after the clone, before any build output. Only a line carrying THIS deploy's nonce counts (the first such line), the tree must be 40
 * or 64 hex. null when absent, forged (no or another nonce) or when there is no nonce to check. CALLERS must gate on the same sources as
 * {@link parseCommit}: no other deploy emits a real marker.
 */
export function parseTree(output: string, nonce: string | null | undefined): string | null {
  if (!isMarkNonce(nonce)) return null;
  for (const m of (output ?? "").matchAll(/^TUGRA_TREE=([0-9a-f]{40}|[0-9a-f]{64}):([0-9a-f]{16,64})\s*$/gm)) {
    if (m[2] === nonce) return m[1];
  }
  return null;
}

/** The registry reference the built image is pushed to:
 *  `[<host>/]<namespace>/tugra_<appId>:<version>`. Docker Hub has no host component. The
 *  namespace is the configured imagePrefix, falling back to the username — a bare
 *  `tugra_<id>` would resolve to the unwritable `library/` namespace and the push would be
 *  denied. */
export function registryImageRef(
  reg: { url?: string | null; imagePrefix?: string | null; username?: string | null },
  app: { id: string; pushImageName?: string | null },
  version: string,
): string {
  const trim = (s: string) => s.replace(/\/+$/, "");
  const host = reg.url ? `${trim(reg.url)}/` : "";
  const ns = reg.imagePrefix ? trim(reg.imagePrefix) : trim(reg.username ?? "");
  const prefix = ns ? `${ns}/` : "";
  return `${host}${prefix}${app.pushImageName || containerName(app)}:${version}`;
}

/** Build (+ push, if the spec carries registryPush) the image WITHOUT running it — for a
 *  build server that builds and pushes so a separate deploy server can pull and run. */
export function buildBuildOnlyScript(app: AppSpec, version: string, noCache = false): string {
  return fitIfFlagged(app, ["set -e", ...prepSteps(app, version, noCache)].join("\n"));
}

/** Tag the locally-built image under the registry ref and push it, reusing the stdin login
 *  (isolated DOCKER_CONFIG, token never in argv) + logout. */
export function buildRegistryPushSteps(localTag: string, pushTag: string, auth: RegistryAuth, alias?: PushAlias): string[] {
  if (!alias) {
    return [
      `docker tag ${localTag} ${shq(pushTag)}`,
      ...registryLoginPrelude(auth),
      `docker push ${shq(pushTag)}`,
      ...registryLogoutSteps(auth),
    ];
  }
  // Mutable ALIAS next to the immutable tag. The alias exists registry-side only: its local tag is removed right
  // after the push. Every shell value goes through shq(); the only unquoted expansion is the hub-derived
  // `$TUGRA_SHA12` (12 chars of `git rev-parse` hex, set from TUGRA_C by gitCloneSteps).
  const repo = registryRepoOf(pushTag);
  const usesSha = alias.parts.length > 1;
  let aliasExpr = shq(`${repo}:${alias.parts[0]}`);
  for (const lit of alias.parts.slice(1)) aliasExpr += `"$TUGRA_SHA12"${lit ? shq(lit) : ""}`;
  const logout = registryLogoutSteps(auth).join("; ");
  return [
    `docker tag ${localTag} ${shq(pushTag)}`,
    ...(usesSha
      ? [
          'TUGRA_SHA12=$(printf %s "$TUGRA_C" | cut -c1-12)',
          '[ -n "$TUGRA_SHA12" ] || { echo "TUGRA: the alias tag needs the commit sha but it is unknown"; exit 1; }',
        ]
      : []),
    `TUGRA_ALIAS=${aliasExpr}`,
    `docker tag ${localTag} "$TUGRA_ALIAS"`,
    ...registryLoginPrelude(auth),
    `docker push ${shq(pushTag)}`,
    `docker push "$TUGRA_ALIAS" || { echo "TUGRA_REGISTRY_ALIAS: push failed ($TUGRA_ALIAS) - the immutable tag was pushed; registries with immutable tags reject a moving alias, clear the alias tag to avoid this"; docker rmi "$TUGRA_ALIAS" >/dev/null 2>&1 || true; ${logout ? `${logout}; ` : ""}exit 1; }`,
    `docker rmi "$TUGRA_ALIAS" >/dev/null 2>&1 || true`,
    `echo "TUGRA_REGISTRY_ALIAS: pushed $TUGRA_ALIAS"`,
    ...registryLogoutSteps(auth),
  ];
}

export function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

/** A path as one shell word: a plain one as it is (the script stays byte-identical), anything else quoted. Not every caller passes the
 *  request schemas (an import from another panel calls the service directly), so no path is "safe unquoted" because of them. */
export function pathWord(v: string): string {
  return /^[A-Za-z0-9._/-]+$/.test(v) ? v : shq(v);
}

/** A name for a message inside a DOUBLE-quoted `echo "…"`: single quotes do not stop `$(…)` or a backtick there, so what is not plain is shown as `?`. */
export function sayName(v: string): string {
  return `'${v.replace(/[^A-Za-z0-9._/@:+#-]/g, "?")}'`;
}

/**
 * Turn an operator's raw `dockerOptions` string (advanced `docker run` flags) into a shell-SAFE argument
 * list: split it into shell words (respecting single/double quotes + backslash escapes), then shell-quote
 * EACH word. Embedded verbatim, `dockerOptions` is a host-root RCE — the deploy command runs under `sh -c`,
 * so a value like `--name x; curl evil | sh` would execute. After this, that same input becomes literal
 * argv tokens (`'--name' 'x;' 'curl' 'evil' '|' 'sh'`) that `docker run` rejects as unknown flags — the
 * shell never re-interprets them. Legitimate flags (`--cap-add=NET_ADMIN --label foo="a b"`) are preserved.
 * Throws on an unterminated quote (fail closed) so a malformed value fails the deploy instead of splitting
 * unpredictably. Empty/whitespace/null → "".
 */
export function dockerOptionsArgs(raw: string | null | undefined): string {
  const tokens = tokenizeDockerOptions(raw);
  return tokens
    .map((t, i) => {
      const glued = /^(--mount|--network|--net)=([^]*)$/.exec(t);
      if (glued) return `${glued[1]}=${canonicalOptionValue(glued[1], glued[2])}`;
      return i > 0 && !t.startsWith("-") ? canonicalOptionValue(tokens[i - 1], t) : t;
    })
    .map(shq)
    .join(" ");
}

/** Split a raw `dockerOptions` string into shell words (respecting single/double quotes + backslash
 *  escapes). Returns the raw (un-quoted) tokens — the caller shell-quotes each for {@link dockerOptionsArgs},
 *  or inspects them for dangerous flags (docker-options-safety). Throws on an unterminated quote. */
export function tokenizeDockerOptions(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const tokens: string[] = [];
  let cur = "";
  let has = false; // whether the current run is a token (handles empty quoted args like foo="")
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inSingle) {
      if (c === "'") inSingle = false;
      else cur += c;
      continue;
    }
    if (inDouble) {
      if (c === '"') inDouble = false;
      else if (c === "\\" && (raw[i + 1] === '"' || raw[i + 1] === "\\")) cur += raw[++i];
      else cur += c;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      has = true;
    } else if (c === '"') {
      inDouble = true;
      has = true;
    } else if (c === "\\" && i + 1 < raw.length) {
      cur += raw[++i];
      has = true;
    } else if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (has) {
        tokens.push(cur);
        cur = "";
        has = false;
      }
    } else {
      cur += c;
      has = true;
    }
  }
  if (inSingle || inDouble) throw new Error("dockerOptions has an unterminated quote");
  if (has) tokens.push(cur);
  return tokens;
}

/**
 * Whether the docker options declare a custom network (`--network`/`--net`). Such an app manages its own
 * networking and must not also be attached to the managed-DB bridge (tugra-net). Tokenize first (quote-aware)
 * so a quoted form like `"--network" host` or `'--net=x'` can't slip past a raw-string regex.
 */
export function hasNetworkOpt(dockerOptions: string | null | undefined): boolean {
  return tokenizeDockerOptions(dockerOptions).some((t) => /^(--network|--net)(=|$)/.test(t));
}

function b64(v: string): string {
  return Buffer.from(v, "utf8").toString("base64");
}

// Persistent known_hosts dir (bind-mounted from the host into the agent), so accept-new TOFU survives an
// agent recreate/self-update and a changed host key then HARD-FAILS (MITM caught) rather than silently re-trusting.
export const SSH_DIR = "/etc/tugra/ssh";

/** The ssh command git uses with a deploy key: the key file, no prompts, and host keys learned once and pinned in the persistent known_hosts. One definition for the build and the move preflight. */
export function gitSshCommand(identityPath: string): string {
  return `ssh -F /dev/null -i ${identityPath} -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=30 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_DIR}/known_hosts`;
}

/** An SSH-form git URL: `ssh://…` or scp-style `user@host:path`. These clone with a deploy key, not a token. */
export function isSshGitUrl(url: string): boolean {
  return /^ssh:\/\//i.test(url) || /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:/.test(url);
}

/** An address of another host. `git clone` runs as root on the server: a path or a `file://` address would copy a repository that lies there. */
export function isRemoteGitUrl(url: string): boolean {
  return /^(?:https?|git):\/\/[^/]/i.test(url) || isSshGitUrl(url);
}

/** Lower-cased host of a git URL (https://, ssh://, or scp-style user@host:path); null if unparseable (an https one is read by parseHttpsGitUrl).
 *  Used to decide whether a repo-URL edit crosses a host boundary — which must drop stored credentials
 *  so a token/key can't be sent to a different server. */
export function gitUrlHost(url: string): string | null {
  const u = (url ?? "").trim();
  if (/^https:/i.test(u)) return parseHttpsGitUrl(u)?.host ?? null;
  const scp = /^[A-Za-z0-9._-]+@([A-Za-z0-9._-]+):/.exec(u); // scp-style user@host:path
  if (scp) return scp[1].toLowerCase();
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^@/]+@)?([^:/]+)/.exec(u); // scheme://[user@]host[:port]/...
  return m ? m[1].toLowerCase() : null;
}

/** The server an https address names, with its port when that is not 443 (what a token belongs to); the host for any other form. */
export function gitUrlOrigin(url: string): string | null {
  return /^https:/i.test((url ?? "").trim()) ? parseHttpsGitUrl(url)?.origin ?? null : gitUrlHost(url);
}

import { gitAskpass, gitAuthUrl, parseHttpsGitUrl, stripHttpsUserinfo } from "./git-url";
export { gitAuthUrl, stripHttpsUserinfo };

/** Shown when a stored credential cannot go with the address as it is written. */
const GIT_URL_REFUSED = "TUGRA: the git address is not a plain https address (https://host/owner/repository) - set it again in the app settings";

/**
 * Shell prelude that creates a 0700 temp dir ($sd) for build-time secrets. Reused for git
 * askpass and isolated docker registry config so no token persists on disk. When called
 * more than once in a script (e.g. a private git clone AND a registry push), each dir is
 * accumulated into $TUGRA_SEC_DIRS and a single EXIT trap wipes ALL of them — a plain
 * `trap … "$sd"` would be replaced by the second call and orphan the first dir on disk.
 * mktemp paths under /etc/tugra/builds contain no spaces, so the unquoted expansion is safe.
 */
/** Minutes after which a leftover secrets dir is certainly orphaned: well past the longest deploy (3600s max
 *  deployTimeoutSec + soak budget), so a sweep can never remove a dir a still-running build is using. */
const SECRETS_DIR_STALE_MIN = 24 * 60;

function secretsDirPrelude(): string[] {
  return [
    "mkdir -p /etc/tugra/builds",
    // The EXIT trap below cannot run when the agent SIGKILLs a timed-out / cancelled script, so every run first
    // sweeps dirs that an earlier killed run left behind (age-gated far beyond any live build). Best-effort.
    `find /etc/tugra/builds -maxdepth 1 -type d -name '.sec.*' -mmin +${SECRETS_DIR_STALE_MIN} -exec rm -rf {} + 2>/dev/null || true`,
    "sd=$(mktemp -d /etc/tugra/builds/.sec.XXXXXX)",
    'chmod 700 "$sd"',
    'TUGRA_SEC_DIRS="${TUGRA_SEC_DIRS:+$TUGRA_SEC_DIRS }$sd"',
    "trap 'rm -rf $TUGRA_SEC_DIRS' EXIT INT TERM HUP",
  ];
}

export function traefikLabels(app: TraefikLabelInput, opts: { router?: string; explicitService?: boolean; composeDollarEscape?: boolean } = {}): string[] {
  if (!app.domain) return [];
  // Every writer checks the hostname; a row stored before that check must not write a second host or path into the rule either.
  if (/[^\p{L}\p{N}._*-]/u.test(app.domain)) throw new Error("the app's domain is not a hostname: set it again in the app's domain settings");
  // `router` overrides the router/service/middleware name prefix (per-service compose domains pass a hashed
  // one); `explicitService` emits `routers.*.service=` so routing stays unambiguous once a container carries
  // more than one Traefik service. Both default to today's single-router behaviour (byte-identical).
  const r = opts.router ?? containerName(app);
  const port = app.containerPort ?? 80;
  const redirect = app.domainRedirect ?? null;
  const base = app.domain.replace(/^www\./i, "");
  const www = `www.${base}`;
  // When a canonical redirect (or `both`) is set, answer for both bare + www hosts. `both` serves the two hosts
  // with NO redirect middleware: the same two-host rule (so Traefik orders a cert covering both) minus the 301.
  const hostRuleBare = redirect ? `Host(\`${base}\`) || Host(\`${www}\`)` : `Host(\`${app.domain}\`)`;
  // Path-prefix routing: add `&& PathPrefix(...)`. Parens wrap a www-canonical OR only when a prefix is
  // present, so an app WITHOUT a prefix emits the byte-identical old rule (existing snapshots unchanged).
  const rule = app.pathPrefix
    ? `${redirect ? `(${hostRuleBare})` : hostRuleBare} && PathPrefix(\`${app.pathPrefix}\`)`
    : hostRuleBare;
  // Magic domains (and anything pinned to certType "http"/"none") are served over
  // plain HTTP on the `web` entrypoint — no TLS, no Let's Encrypt, no HTTP→HTTPS
  // redirect. Everything else (custom domains, certType "le-http") keeps the HTTPS
  // router with a cert and the :80→:443 redirect.
  const httpOnly = app.certType === "http" || app.certType === "none";
  const scheme = httpOnly ? "http" : "https";

  // HTTPS cert resolver: DNS-01 wildcard (le-dns), a custom operator resolver, or
  // the default HTTP-01 (le) for le-http / any other HTTPS mode.
  // An operator-uploaded cert (certType "custom" + certPem) is served statically: the router gets TLS with
  // NO certresolver, so Traefik matches the cert we wrote into /dynamic by SNI instead of asking ACME.
  const uploadedCert = app.certType === "custom" && !!app.certPem && !!app.certKey;
  const resolver =
    app.certType === "le-dns" ? "le-dns" : app.certType === "custom" ? app.customCertResolver || "le" : "le";

  const labels = ["traefik.enable=true", `traefik.http.routers.${r}.rule=${rule}`];
  if (httpOnly) {
    labels.push(
      `traefik.http.routers.${r}.entrypoints=web`,
      `traefik.http.services.${r}.loadbalancer.server.port=${port}`,
    );
  } else {
    labels.push(
      `traefik.http.routers.${r}.entrypoints=websecure`,
      uploadedCert
        ? `traefik.http.routers.${r}.tls=true`
        : `traefik.http.routers.${r}.tls.certresolver=${resolver}`,
      `traefik.http.services.${r}.loadbalancer.server.port=${port}`,
      `traefik.http.routers.${r}-web.rule=${rule}`,
      `traefik.http.routers.${r}-web.entrypoints=web`,
      `traefik.http.routers.${r}-web.middlewares=${r}-redirect`,
      `traefik.http.middlewares.${r}-redirect.redirectscheme.scheme=https`,
    );
    // A DNS-01 wildcard cert covers *.wildcardDomain (+ the apex as a SAN), so every
    // magic app on the server shares one cert instead of one per host.
    if (app.certType === "le-dns" && app.wildcardDomain) {
      labels.push(
        `traefik.http.routers.${r}.tls.domains[0].main=*.${app.wildcardDomain}`,
        `traefik.http.routers.${r}.tls.domains[0].sans=${app.wildcardDomain}`,
      );
    }
  }
  // Pin the router→service link once a container defines more than one Traefik service (a compose service
  // that is both the primary web service and carries a per-service domain, or has several). With one service
  // Traefik auto-links, so this is emitted only on request → byte-identical for the common case.
  if (opts.explicitService) {
    labels.push(`traefik.http.routers.${r}.service=${r}`);
    if (!httpOnly) labels.push(`traefik.http.routers.${r}-web.service=${r}`);
  }

  // Rolling deploy only: an active Traefik load-balancer health check so the not-yet-
  // ready rollout backend is kept OUT of rotation until it answers 2xx/3xx on the
  // health path — otherwise Traefik would round-robin live traffic onto a booting
  // container (502s) during the overlap. Set only by buildRollingDeployScript; a
  // hard-cutover deploy never carries it (no behaviour change for existing apps).
  // Traefik's check counts only 2xx/3xx as UP (its `.status` label is a single int, not a range), so
  // buildRollingDeployScript re-creates the live container WITHOUT this label when the deploy gate
  // accepted a >= 400 probe response (see `relabel` there) — else that app would 503 after the rename.
  if (app.rollingHealthPath) {
    labels.push(
      `traefik.http.services.${r}.loadbalancer.healthcheck.path=${app.rollingHealthPath}`,
      // Generous on purpose: once live, this container is the only backend, and a page that renders slowly (server-side data,
      // 3-6 s) must not be marked down and answered with 503 (isbulkibris 4 Dec 2026). A dead backend still fails within 15 s.
      `traefik.http.services.${r}.loadbalancer.healthcheck.interval=5s`,
      `traefik.http.services.${r}.loadbalancer.healthcheck.timeout=15s`,
    );
  }

  const mw: string[] = [];
  if (redirect === "www" || redirect === "root") {
    const esc = (s: string) => s.replace(/\./g, "\\.");
    const from = redirect === "root" ? www : base; // non-canonical host
    const to = redirect === "root" ? base : www; // canonical host
    labels.push(
      `traefik.http.middlewares.${r}-canon.redirectregex.regex=^${scheme}://${esc(from)}/(.*)`,
      `traefik.http.middlewares.${r}-canon.redirectregex.replacement=${scheme + "://" + to + "/${1}"}`,
      `traefik.http.middlewares.${r}-canon.redirectregex.permanent=true`,
    );
    mw.push(`${r}-canon`);
  }
  // Custom redirect rules → one redirectregex middleware each. The regex/replacement are USER input, so on the
  // COMPOSE path (the override file is interpolated by compose) every `$` is doubled to `$$` — a replacement's
  // `${1}` capture ref or a regex end-anchor `$` must survive as a literal, exactly like the basic-auth hash
  // above. On the docker-run path shq() single-quotes each label, so `$` is already literal (no doubling).
  const redirects = (app.redirects ?? []).filter((rd) => rd && rd.regex && rd.replacement);
  redirects.forEach((rd, i) => {
    const name = `${r}-rd${i}`;
    const dollar = (s: string) => (opts.composeDollarEscape ? s.replace(/\$/g, "$$$$") : s);
    labels.push(
      `traefik.http.middlewares.${name}.redirectregex.regex=${dollar(rd.regex)}`,
      `traefik.http.middlewares.${name}.redirectregex.replacement=${dollar(rd.replacement)}`,
      `traefik.http.middlewares.${name}.redirectregex.permanent=${rd.permanent ? "true" : "false"}`,
    );
    mw.push(name);
  });
  if (app.securityHeaders) {
    labels.push(
      `traefik.http.middlewares.${r}-sec.headers.stsSeconds=31536000`,
      `traefik.http.middlewares.${r}-sec.headers.stsIncludeSubdomains=true`,
      `traefik.http.middlewares.${r}-sec.headers.contentTypeNosniff=true`,
      `traefik.http.middlewares.${r}-sec.headers.frameDeny=true`,
      `traefik.http.middlewares.${r}-sec.headers.referrerPolicy=strict-origin-when-cross-origin`,
    );
    mw.push(`${r}-sec`);
  }
  if (app.gzip) {
    // Traefik compress middleware: gzip/brotli the response. It skips already-small or already-compressed
    // responses by default. A server-sent event stream is never compressed: the encoder holds each event
    // until it has enough bytes, so a live stream would arrive late or not at all. A response-phase
    // middleware, so chain position is immaterial — pushed with the other response middlewares.
    labels.push(`traefik.http.middlewares.${r}-compress.compress=true`);
    labels.push(`traefik.http.middlewares.${r}-compress.compress.excludedcontenttypes=text/event-stream`);
    mw.push(`${r}-compress`);
  }
  if (app.forwardAuth) {
    labels.push(
      `traefik.http.middlewares.${r}-fa.forwardauth.address=${app.forwardAuth}`,
      `traefik.http.middlewares.${r}-fa.forwardauth.trustForwardHeader=true`,
      `traefik.http.middlewares.${r}-fa.forwardauth.authResponseHeaders=Remote-User,Remote-Groups,Remote-Name,Remote-Email`,
    );
    mw.unshift(`${r}-fa`); // auth runs first in the chain
  }
  const basicAuth = (app.basicAuthUsers ?? []).filter((u) => u && u.user && u.hash);
  if (basicAuth.length) {
    // `users=user:$2b$..,user2:$2b$..`. On the COMPOSE path the override file is interpolated by compose, so
    // the bcrypt `$` must be doubled to `$$` (a classic docker-run label is single-quoted → `$` is literal).
    const usersRaw = basicAuth.map((u) => `${u.user}:${u.hash}`).join(",");
    const users = opts.composeDollarEscape ? usersRaw.replace(/\$/g, "$$$$") : usersRaw;
    labels.push(`traefik.http.middlewares.${r}-ba.basicauth.users=${users}`);
    mw.unshift(`${r}-ba`);
  }
  if (app.rateLimit) {
    // Rate limit sits AFTER the IP gate but BEFORE auth (unshifted here, then ip is unshifted below →
    // final chain: ip -> rl -> ba -> fa -> canon -> sec -> compress). Traefik keys on the source IP by default.
    labels.push(
      `traefik.http.middlewares.${r}-rl.ratelimit.average=${app.rateLimit.average}`,
      `traefik.http.middlewares.${r}-rl.ratelimit.burst=${app.rateLimit.burst}`,
      `traefik.http.middlewares.${r}-rl.ratelimit.period=${app.rateLimit.period}`,
      // Behind the Cloudflare lock every request comes from a Cloudflare edge address, so keying on it would put
      // unrelated visitors in one bucket. CF-Connecting-IP is the visitor there, and the lock guarantees Cloudflare set it.
      ...rateLimitSourceLabels(r, app.ipAllowlist),
    );
    mw.unshift(`${r}-rl`);
  }
  // Traefik v3: ipallowlist admits only these source ranges (the `cloudflare` entry = Cloudflare's edge, plus the
  // removal of the client-address headers Cloudflare passes through, both in the proxy's file provider; see
  // origin-lock-labels.ts). Unshifted LAST so the gate sits at the FRONT of the chain — a disallowed client is rejected
  // before forward-auth/security-headers run.
  const ipGate = ipGateLabels(r, app.ipAllowlist, app.id);
  labels.push(...ipGate.labels);
  mw.unshift(...ipGate.middlewares);
  // Authenticated Origin Pulls: the HTTPS router refuses a TLS client that is not Cloudflare (an http-only router has no TLS to check)
  if (!httpOnly) labels.push(...aopTlsLabels(r, app));
  // Strip the path prefix before forwarding to the backend (app sees "/" not "/prefix"), unless opted out.
  // Pushed LAST so the auth/security middlewares above still see the full request path.
  if (app.pathPrefix && app.stripPrefix !== false) {
    labels.push(`traefik.http.middlewares.${r}-strip.stripprefix.prefixes=${app.pathPrefix}`);
    mw.push(`${r}-strip`);
  }
  if (mw.length) labels.push(`traefik.http.routers.${r}.middlewares=${mw.join(",")}`);

  // Multi-domain aliases: additional hostnames that serve the SAME container/service as the primary. Each
  // alias gets its OWN HTTPS router (+ an HTTP->HTTPS redirect twin) so a bad/undelegated alias can't fail the
  // primary's cert, and reuses the primary's auth/security-headers chain (an alias must never bypass
  // forward-auth) but NOT the www/bare canonical redirect. Appended AFTER the primary labels, so an app with
  // no extras emits a byte-identical set. Classic/compose only — the service layer rejects extras for
  // clustered (swarm) apps (stale-label removal on `docker service update` is a follow-up).
  const extras = (app.extraDomains ?? []).filter((h) => !!h && h !== app.domain && h !== base && h !== www);
  if (extras.length) {
    const aliasMw = mw.filter((m) => m !== `${r}-canon`); // reuse fa/sec, drop the primary-only canonical redirect
    // Aliases are always HTTPS; if the primary is plain HTTP (magic host) its -redirect middleware wasn't
    // defined above, so define it once here.
    if (httpOnly) labels.push(`traefik.http.middlewares.${r}-redirect.redirectscheme.scheme=https`);
    // Aliases never use the le-dns wildcard (it doesn't cover them) — fall back to HTTP-01 (le).
    // A per-host DNS-01 custom domain (dnsPerHost) has no wildcard: its aliases issue their own le-dns cert.
    const aliasResolver = app.dnsPerHost ? resolver : resolver === "le-dns" ? "le" : resolver;
    for (const h of extras) {
      const x = extraRouterName(r, h);
      labels.push(
        `traefik.http.routers.${x}.rule=Host(\`${h}\`)`,
        `traefik.http.routers.${x}.entrypoints=websecure`,
        `traefik.http.routers.${x}.service=${r}`, // explicitly target the primary's single service
        uploadedCert ? `traefik.http.routers.${x}.tls=true` : `traefik.http.routers.${x}.tls.certresolver=${aliasResolver}`,
        `traefik.http.routers.${x}-web.rule=Host(\`${h}\`)`,
        `traefik.http.routers.${x}-web.entrypoints=web`,
        `traefik.http.routers.${x}-web.service=${r}`,
        `traefik.http.routers.${x}-web.middlewares=${r}-redirect`,
      );
      if (aliasMw.length) labels.push(`traefik.http.routers.${x}.middlewares=${aliasMw.join(",")}`);
      labels.push(...aopTlsLabels(x, app));
    }
  }
  return labels;
}

/** Router name for a multi-domain alias host. Hashed (not indexed) so adding/removing/reordering an alias
 *  never renames the others, and the `-d` prefix can't collide with the primary's -web/-redirect/-canon/
 *  -sec/-fa names. */
export function extraRouterName(r: string, host: string): string {
  return `${r}-d${createHash("sha1").update(host.toLowerCase()).digest("hex").slice(0, 8)}`;
}

/** Router/service name for a per-service compose domain. Hashed on service+hostname so adding/removing/
 *  reordering rows never renames the others; the `-s` prefix can't collide with the primary's suffixes. */
export function serviceRouterName(r: string, service: string, host: string): string {
  return `${r}-s${createHash("sha1").update(`${service}\n${host.toLowerCase()}`).digest("hex").slice(0, 8)}`;
}

/** Traefik labels for ONE per-service compose domain row — its own HTTPS router (HTTP-01, or the app's
 *  uploaded cert), on the row's port, reusing the app's forward-auth/security-headers chain but never the
 *  le-dns wildcard or the www/bare canonical redirect. Built via traefikLabels on a derived spec. */
export function serviceDomainLabels(
  app: TraefikLabelInput & Pick<AppSpec, "dbNetwork">,
  row: { service: string; hostname: string; port: number },
  opts: { composeDollarEscape?: boolean } = {},
): string[] {
  const r = serviceRouterName(containerName(app), row.service, row.hostname);
  const derived: TraefikLabelInput = {
    ...app,
    domain: row.hostname,
    containerPort: row.port,
    extraDomains: [],
    domainRedirect: null,
    rollingHealthPath: null,
    wildcardDomain: null,
    // le-dns wildcard doesn't cover an arbitrary service host → force per-host HTTP-01 (keep an uploaded cert).
    certType: app.certType === "custom" ? "custom" : app.dnsPerHost ? "le-dns" : "le-http",
  };
  // serviceDomainLabels is only ever used in the COMPOSE override (compose interpolates the file), so a
  // basic-auth hash's `$` must be escaped to `$$`.
  return traefikLabels(derived, { router: r, explicitService: true, composeDollarEscape: opts.composeDollarEscape ?? true });
}

/** Generated Dockerfile for a STATIC site: optional node build stage, then nginx. */
export function staticDockerfile(buildCommand?: string | null, outputDir?: string | null, argKeys: readonly string[] = []): string {
  const dir = outputDir?.trim();
  const out = dir ? dir.split("/").filter((seg) => seg !== "" && seg !== ".").join("/") || "." : "dist";
  // the words of a COPY split at a space: any other path takes the JSON form, where it is one string on one line
  const copy = (from: string) => (/^[\w./@+-]+$/.test(from) ? `${from} /usr/share/nginx/html` : JSON.stringify([from, "/usr/share/nginx/html"]));
  // the root holds more than the site: the clone's history, its env files, and what the image itself is built from are not served
  const junk = ".git .env .env.* .gitmodules .dockerignore Dockerfile Dockerfile.tugra tugra-nginx.conf nginx.conf docker-compose.yml docker-compose.yaml compose.yml compose.yaml";
  const glob = /[*?[]/.test(out);
  const root = out === "." || glob || /(?:^|\/)\.\.(?:\/|$)/.test(out);
  // what is built is cleaned before the copy, so it is in no layer of the image; what a pattern matches is laid out only by the copy itself
  const tidyBuilt = root ? [`RUN cd /app && rm -rf ${junk}`] : [];
  const tidyServed = root && (glob || !buildCommand) ? [`RUN cd /usr/share/nginx/html && rm -rf ${junk}`] : [];
  if (buildCommand) {
    // a build variable is seen only when it is declared (the final image is another stage: they are not in its history)
    const args = [...new Set(argKeys)].filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && k !== "PATH");
    return [
      "FROM node:20-alpine AS build",
      "WORKDIR /app",
      "COPY . .",
      ...args.map((k) => `ARG ${k}`),
      // with NODE_ENV=production the package managers leave out devDependencies, where the build tools of a site are (Yarn 1 reads the npm
      // name too; a YARN_* one would stop Yarn 2+, which refuses a setting it does not know)
      ...(args.includes("NODE_ENV") ? ["ENV NPM_CONFIG_INCLUDE=dev NPM_CONFIG_PRODUCTION=false"] : []),
      `RUN ${buildCommand}`,
      ...tidyBuilt,
      "FROM nginx:alpine",
      `COPY --from=build ${copy(`/app/${out}`)}`,
      ...tidyServed,
      "COPY tugra-nginx.conf /etc/nginx/conf.d/default.conf",
    ].join("\n");
  }
  // No build step: the repo already ships the built static files.
  return [
    "FROM nginx:alpine",
    `COPY ${copy(out)}`,
    ...tidyServed,
    "COPY tugra-nginx.conf /etc/nginx/conf.d/default.conf",
  ].join("\n");
}

/** nginx config for a static/SPA site: serve files, fall back to index.html. */
export function staticNginxConf(): string {
  return [
    "server {",
    "  listen 80;",
    "  root /usr/share/nginx/html;",
    "  index index.html;",
    "  location / { try_files $uri $uri/ /index.html; }",
    "}",
  ].join("\n");
}

/**
 * What the branch an app deploys points at on the remote RIGHT NOW, read with the deploy's own credentials (the same deploy key or token a
 * clone would use) and a bounded time (`timeout` when the host has it, and the hub bounds the command too). Prints one line
 * `TUGRA_HEAD=<sha>:<nonce>` (the sha empty when the remote did not answer). The push-skip decision compares it with the pushed head: a
 * stale delivery (the branch moved on since) must not be taken for the current code.
 */
export function gitRemoteHeadScript(app: AppSpec, nonce: string): string {
  if (!isMarkNonce(nonce)) throw new Error("gitRemoteHeadScript: invalid nonce");
  const branch = app.gitBranch || "main";
  const stripped = stripHttpsUserinfo(app.gitUrl ?? "");
  const url = stripped.url; // never a credential in git's arguments
  const gitTokenValue = app.gitToken || stripped.secret;
  const ssh = isSshGitUrl(url);
  const useSsh = !!app.gitSshKey && ssh;
  const useToken = !!gitTokenValue && /^https:/i.test(url);
  const repo = useToken ? parseHttpsGitUrl(app.gitUrl) : null;
  const steps = ["set -e"];
  let env = "GIT_TERMINAL_PROMPT=0";
  let target = url;
  if (useSsh) {
    env = `GIT_SSH_COMMAND="ssh -F /dev/null -i $sd/id -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_DIR}/known_hosts" GIT_TERMINAL_PROMPT=0`;
    steps.push(...secretsDirPrelude(), `printf %s ${shq(b64(app.gitSshKey!))} | base64 -d > "$sd/id"`, 'chmod 600 "$sd/id"', `mkdir -p ${SSH_DIR}`);
  } else if (ssh || !isRemoteGitUrl(url) || (useToken && !repo)) {
    // an SSH repo with no deploy key cannot be asked, and a local or malformed address is not read: no answer (the caller deploys)
    return [...steps, `echo "TUGRA_HEAD=:${nonce}"`].join("\n");
  } else if (repo) {
    env = `GIT_ASKPASS="$sd/askpass" GIT_TERMINAL_PROMPT=0`;
    target = gitAuthUrl(repo.url);
    steps.push(
      ...secretsDirPrelude(),
      `printf %s ${shq(b64(gitTokenValue!))} | base64 -d > "$sd/token"`,
      'chmod 600 "$sd/token"',
      `printf %s ${shq(b64(gitAskpass(repo.origin)))} | base64 -d > "$sd/askpass"`,
      'chmod 700 "$sd/askpass"',
    );
  }
  steps.push(
    `TUGRA_LT=""; command -v timeout >/dev/null 2>&1 && TUGRA_LT="timeout 20"`,
    `TUGRA_H=$(${env} $TUGRA_LT git ls-remote -- ${shq(target)} ${shq(`refs/heads/${branch}`)} 2>/dev/null | awk -v r=${shq(`refs/heads/${branch}`)} '$2==r{print $1; exit}') || TUGRA_H=""`,
    `echo "TUGRA_HEAD=$TUGRA_H:${nonce}"`,
  );
  return steps.join("\n");
}

/** The branch head a {@link gitRemoteHeadScript} run printed (40 or 64 hex, lower-case), only from the line carrying THIS run's nonce; else null. */
export function parseRemoteHead(output: string, nonce: string | null | undefined): string | null {
  if (!isMarkNonce(nonce)) return null;
  for (const m of (output ?? "").matchAll(/^TUGRA_HEAD=([0-9a-f]{40}|[0-9a-f]{64}):([0-9a-f]{16,64})\s*$/gm)) {
    if (m[2] === nonce) return m[1];
  }
  return null;
}

/**
 * Clone the app's git repo into `dir` and echo the deployed-commit markers (TUGRA_COMMIT /
 * TUGRA_COMMIT_MSG_B64). Shared by the GIT build path (prepSteps) and the COMPOSE-from-git
 * render/up scripts so both authenticate the clone identically (ssh deploy key / https token via
 * GIT_ASKPASS / public) and record provenance. The caller supplies `set -e` and any surrounding prelude.
 */
export function gitCloneSteps(app: AppSpec, dir: string): string[] {
  const branch = app.gitBranch || "main";
  const stripped = stripHttpsUserinfo(app.gitUrl ?? "");
  const url = stripped.url; // never a URL with a credential in it: git gets the secret through GIT_ASKPASS below
  const gitTokenValue = app.gitToken || stripped.secret;
  // Pin to a commit → full branch history (drop --depth 1) so the SHA is reachable for checkout; else shallow.
  const depthFlag = app.gitCommit || app.gitShallowClone === false ? "" : "--depth 1 ";
  const shallow = depthFlag !== "";
  const lfsManaged = typeof app.gitLfs === "boolean"; // toSpec always sets it for GIT; raw specs leave it undefined
  const wantLfs = app.gitLfs === true;
  const wantSub = app.gitSubmodules === true;
  const ssh = isSshGitUrl(url);
  const useSsh = !!app.gitSshKey && ssh;
  const useToken = !!gitTokenValue && /^https:/i.test(url);
  const repo = useToken ? parseHttpsGitUrl(app.gitUrl) : null;
  if (!isRemoteGitUrl(url)) return ['echo "TUGRA: the git address must be a remote one (https, http, git or ssh) with its host - set it in the app settings"; exit 1'];
  if (useToken && !repo) return [`echo "${GIT_URL_REFUSED}"; exit 1`];
  const steps = [`rm -rf ${dir} && mkdir -p ${dir}`];
  if (lfsManaged) {
    // Never let a host-global smudge filter pull LFS during clone/checkout/submodule update; deterministic across hosts.
    steps.push("export GIT_LFS_SKIP_SMUDGE=1");
  }
  let authEnv = "GIT_TERMINAL_PROMPT=0"; // env for the follow-up git commands (submodules / lfs); replaced per branch below
  if (useSsh) {
    // Private SSH clone: the deploy key is written to a 0600 temp file (base64-piped, never in argv),
    // and host keys are learned/pinned in a persistent known_hosts (accept-new TOFU).
    const sshEnv = `GIT_SSH_COMMAND="${gitSshCommand("$sd/id")}" GIT_TERMINAL_PROMPT=0`;
    authEnv = sshEnv;
    steps.push(
      ...secretsDirPrelude(),
      `command -v ssh >/dev/null 2>&1 || { echo "TUGRA: this agent image has no ssh client — update the agent to clone over SSH"; exit 1; }`,
      `printf %s ${shq(b64(app.gitSshKey!))} | base64 -d > "$sd/id"`,
      'chmod 600 "$sd/id"',
      `mkdir -p ${SSH_DIR}`,
      `${sshEnv} git clone ${depthFlag}--branch ${shq(branch)} -- ${shq(url)} ${dir}`,
    );
  } else if (ssh) {
    // An SSH repo URL but no deploy key configured — fail clearly instead of prompting / hanging.
    steps.push(`echo "TUGRA: this is an SSH repo but no deploy key is set — generate one and add it to the repo"; exit 1`);
  } else if (repo) {
    // Private clone: token via GIT_ASKPASS (never in argv / URL / .git/config).
    const tokEnv = `GIT_ASKPASS="$sd/askpass" GIT_TERMINAL_PROMPT=0`;
    authEnv = tokEnv;
    steps.push(
      ...secretsDirPrelude(),
      `printf %s ${shq(b64(gitTokenValue!))} | base64 -d > "$sd/token"`,
      'chmod 600 "$sd/token"',
    );
    // A redirect, a submodule or LFS can reach OTHER hosts (a PR author controls .gitmodules): the askpass answers for the repo's own server only.
    steps.push(`printf %s ${shq(b64(gitAskpass(repo.origin)))} | base64 -d > "$sd/askpass"`);
    steps.push('chmod 700 "$sd/askpass"', `${tokEnv} git clone ${depthFlag}--branch ${shq(branch)} -- ${shq(gitAuthUrl(repo.url))} ${dir}`);
  } else {
    steps.push(`git clone ${depthFlag}--branch ${shq(branch)} -- ${shq(url)} ${dir}`);
  }
  // Pin to a specific commit: detach onto the SHA (present thanks to the full-history clone above). Fails
  // clearly if the SHA is not reachable from the branch. The SHA is DTO-validated as 7–40 hex and shq'd here.
  if (app.gitCommit) {
    steps.push(
      `git -C ${dir} -c advice.detachedHead=false checkout ${shq(app.gitCommit)} || { echo "TUGRA: pinned commit not found on branch ${sayName(branch)}"; exit 1; }`,
    );
  }
  // Submodules / LFS run AFTER the pin so a pinned SHA is checked out before submodules sync (which is why
  // --recurse-submodules on the clone is not used). file/ext transports are refused: a hostile .gitmodules must not
  // reach local paths or run commands.
  if (wantSub) {
    // a clone over https has no ssh key: a submodule named by the ssh address of the same or a public host is fetched over https, as Coolify does
    // (the repository's own host only when it answers on the usual https port: the ssh address does not say another one)
    const own = /^https:\/\/([a-z0-9.-]+)\//i.exec(parseHttpsGitUrl(url)?.url ?? "")?.[1];
    const hosts = ssh ? [] : [...new Set([...(own ? [own] : []), "github.com", "gitlab.com", "bitbucket.org"])];
    const https = hosts.map((h) => ` -c url.https://${h}/.insteadOf=git@${h}: -c url.https://${h}/.insteadOf=ssh://git@${h}/`).join("");
    const sub = `${authEnv} git -C ${dir} -c protocol.file.allow=never -c protocol.ext.allow=never${https} submodule update --init --recursive`;
    steps.push(
      // a nested repository committed by mistake is a submodule no .gitmodules names: git refuses it, and there is nothing to fetch
      `if [ -f ${dir}/.gitmodules ]; then`,
      shallow
        ? `${sub} --depth 1 || ${sub} || { echo "TUGRA: submodule clone failed"; exit 1; }` // some servers refuse a shallow fetch of an unadvertised SHA
        : `${sub} || { echo "TUGRA: submodule clone failed"; exit 1; }`,
      "fi",
    );
  }
  if (wantLfs) {
    // only a repository that tracks files with LFS is asked for them: the setting comes on by default from an import, and `git lfs pull` opens a
    // session with the host (and needs git-lfs in the agent) even where there is nothing to fetch
    const uses = `grep -qI "filter=lfs" -- "*.gitattributes"`;
    steps.push(
      `if git -C ${dir} ${uses}; then`,
      `command -v git-lfs >/dev/null 2>&1 || { echo "TUGRA: this agent image has no git-lfs - update the agent or turn Git LFS off"; exit 1; }`,
      `${authEnv} git -C ${dir} lfs pull || { echo "TUGRA: git lfs pull failed"; exit 1; }`,
      "fi",
    );
    if (wantSub) steps.push(`[ ! -f ${dir}/.gitmodules ] || ${authEnv} git -C ${dir} submodule foreach --recursive 'if git ${uses}; then git lfs pull; fi' || { echo "TUGRA: git lfs pull failed in a submodule"; exit 1; }`);
  } else if (lfsManaged) {
    steps.push(`grep -qs 'filter=lfs' ${dir}/.gitattributes && echo "TUGRA: this repository uses Git LFS but LFS is off - large files are pointer stubs; enable Git LFS in Build settings" || true`);
  }
  if (lfsManaged) steps.push("unset GIT_LFS_SKIP_SMUDGE"); // scope it to the clone phase; do not leak into the build
  // Record the deployed commit right after the clone and BEFORE any build output — build/user output is
  // noisy (could push a late marker past the agent's 64KB head-capped buffer) and could print a fake
  // `TUGRA_COMMIT=` line (parseCommit takes the first anchored, hex-validated match, so earliest wins).
  // All best-effort + set-e-safe via `|| true`; the subject is base64-transported (never raw on a marker).
  steps.push(
    `TUGRA_C=$(git -C ${dir} rev-parse HEAD 2>/dev/null || true)`,
    `echo "TUGRA_COMMIT=$TUGRA_C"`,
    `TUGRA_CM=$(git -C ${dir} log -1 --format=%s 2>/dev/null | head -c 300 | base64 | tr -d '\\n' || true)`,
    `echo "TUGRA_COMMIT_MSG_B64=$TUGRA_CM"`,
    // the tree of that commit: what a later push is compared with to tell "same code, new commit" from a real change
    ...(isMarkNonce(app.markNonce)
      ? [`TUGRA_TR=$(git -C ${dir} rev-parse 'HEAD^{tree}' 2>/dev/null || true)`, `echo "TUGRA_TREE=$TUGRA_TR:${app.markNonce}"`]
      : []),
  );
  return steps;
}

/** How long a build waits for its own lock (only the sweeper, briefly, can hold it) before it gives up instead of touching the checkout. */
export const BUILD_LOCK_WAIT_SEC = 60;

/**
 * The invocation's own lock, and a sweep of what OTHER invocations of this app left behind.
 *
 * Acquisition comes first and is not optional: the build opens `<dir>.lock` (created if missing), takes `flock` on it (waiting, then failing the
 * deploy: it never goes on without the lock), and then checks that the path still names the file it locked (`-ef`, same device and inode). The
 * sweeper deletes a lock file only while holding it, so a build that won the open but lost the lock to a sweep finds its path gone or replaced,
 * and reopens: the path and the lock stay bound to one inode from acquisition to cleanup. Only then does the checkout exist. The lock is held on
 * fd 9 for the life of the deploy shell and everything it starts.
 *
 * The sweep takes each OTHER invocation's lock with `flock -n`, re-checks that the path is still the file it holds, and only then deletes the
 * checkout, its generated files and the lock file. A build still running holds its lock, so it is never swept however long it has been going;
 * the age of a directory decides nothing. A host without `flock` neither locks nor sweeps.
 */
export function buildDirLockSteps(appId: string, bid: string, waitSec: number = BUILD_LOCK_WAIT_SEC): string[] {
  const lock = `/etc/tugra/builds/${bid}.lock`;
  return [
    "mkdir -p /etc/tugra/builds",
    `TUGRA_LK=${lock}`,
    `if command -v flock >/dev/null 2>&1; then`,
    `  TUGRA_LOCKED=""`,
    `  for TUGRA_TRY in 1 2 3 4 5 6 7 8; do`,
    `    exec 9>>"$TUGRA_LK" || { echo "TUGRA: cannot open the build lock"; exit 1; }`,
    `    flock -w ${Math.max(1, Math.round(waitSec))} 9 || { echo "TUGRA: could not take the build lock"; exit 1; }`,
    `    if [ "$TUGRA_LK" -ef /proc/self/fd/9 ]; then TUGRA_LOCKED=1; break; fi`,
    `  done`,
    `  [ -n "$TUGRA_LOCKED" ] || { echo "TUGRA: could not take the build lock"; exit 1; }`,
    `  for lk in /etc/tugra/builds/${appId}-*.lock; do`,
    `    [ -e "$lk" ] || continue`,
    `    [ "$lk" = "$TUGRA_LK" ] && continue`,
    `    ( flock -n 9 || exit 0; [ "$lk" -ef /proc/self/fd/9 ] || exit 0; b="\${lk%.lock}"; rm -rf "$b" "$b.Dockerfile" "$b.args.Dockerfile" "$b.args.Dockerfile.dockerignore" "$b.plan.json" "$b.plan.json.tmp" "$b.sources.json" "$b.sources.json.log"; rm -f "$lk" ) 9>>"$lk" 2>/dev/null || true`,
    `  done`,
    `fi`,
  ];
}

/** Build the prep steps (clone+build, or pull) that produce `tugra_<appId>:<version>`. */
function prepSteps(app: AppSpec, version: string, noCache = false): string[] {
  const tag = runTag(app, version);
  // The build's own cgroup: unique per deploy (the nonce), else per app, so two builds sharing a version (every early build) never share one.
  const cgUniq = isMarkNonce(app.markNonce) ? app.markNonce : createHash("sha256").update(app.id).digest("hex").slice(0, 16);
  // App move: the image was built on this host before the freeze. Retag it (no clone, no build in the downtime window);
  // if it is gone, fall back to the normal build of the same pinned commit. Hex-validated sha, base64 subject.
  if (app.prebuilt && app.source === "GIT" && !app.registryPull && /^[0-9a-fA-F]{7,64}$/.test(app.prebuilt.sha)) {
    const { prebuilt, ...plain } = app;
    const pre = runTag(app, prebuilt.version);
    return [
      `if docker image inspect ${pre} >/dev/null 2>&1; then`,
      `echo "TUGRA: using the image that was built before the move"`,
      `TUGRA_C=${shq(prebuilt.sha)}`,
      `echo "TUGRA_COMMIT=$TUGRA_C"`,
      `echo "TUGRA_COMMIT_MSG_B64=${Buffer.from(prebuilt.message ?? "", "utf8").toString("base64")}"`,
      `docker tag ${pre} ${tag}`,
      `docker rmi ${pre} >/dev/null 2>&1 || true`,
      ...pushSteps(app, tag),
      "else",
      `echo "TUGRA: the image built before the move is gone; building the pinned commit now"`,
      ...prepSteps(plain, version, noCache),
      "fi",
    ];
  }
  // registryPull: materialise the local tag by PULLING a specific registry ref instead of
  // building — the image was already built+pushed elsewhere (a build server, or a previous
  // deploy for a registry-backed rollback). Mutually exclusive with a build/push in one
  // script, so return early (never appends the registryPush steps below).
  if (app.registryPull) {
    return [
      ...stepMark(app.markNonce, "pull"),
      ...registryLoginPrelude(app.registryPull.auth),
      ...pullOrLocalSteps(app.registryPull.ref),
      // a move's pull by the recorded digest (IMAGE app) keeps the digest on the new deployment row: the next move and a rollback need it
      ...(app.source === "IMAGE" && /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,200}@sha256:[a-f0-9]{64}$/.test(app.registryPull.ref) ? [`echo ${shq(`TUGRA_DIGEST=${app.registryPull.ref}`)}`] : []),
      `docker tag ${shq(app.registryPull.ref)} ${tag}`,
      ...registryLogoutSteps(app.registryPull.auth),
    ];
  }
  if (app.checked) {
    const { version: from, imageId, commit } = app.checked;
    if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) throw new Error("deploy-script: not an image id");
    const pre = runTag(app, from);
    return [
      `[ "$(docker image inspect -f '{{.Id}}' ${pre} 2>/dev/null)" = '${imageId}' ] || { echo "TUGRA: the image that was looked at is gone; deploy again"; exit 1; }`,
      ...(commit && app.source === "GIT" && /^[0-9a-fA-F]{7,64}$/.test(commit.sha)
        ? [`TUGRA_C=${shq(commit.sha)}`, `echo "TUGRA_COMMIT=$TUGRA_C"`, `echo "TUGRA_COMMIT_MSG_B64=${Buffer.from(commit.message ?? "", "utf8").toString("base64")}"`]
        : []),
      `docker tag ${pre} ${tag}`,
      `docker rmi ${pre} >/dev/null 2>&1 || true`,
      ...pushSteps(app, tag),
    ];
  }
  const nc = noCache ? "--no-cache " : "";
  // Build-time variables: `--build-arg K=V` for docker build, `--env K=V` for
  // the CNB/nixpacks/railpack builders. Empty → no flags (regression-safe).
  const ba = app.buildArgs && Object.keys(app.buildArgs).length ? app.buildArgs : null;
  const buildArgFlags = ba
    ? Object.entries(ba).map(([k, v]) => `--build-arg ${shq(`${k}=${v}`)}`).join(" ") + " "
    : "";
  const buildEnvFlags = ba
    ? " " + Object.entries(ba).map(([k, v]) => `--env ${shq(`${k}=${v}`)}`).join(" ")
    : "";
  // sourceCommitMode BUILD: also hand the deployed SHA to the build (Dockerfile `ARG SOURCE_COMMIT`, or the
  // builder's env). TUGRA_C is hex from `git rev-parse`, set by gitCloneSteps earlier in this same script. A value
  // the user set themselves (build arg or env) always wins. BUILD busts the layer cache from the ARG onward.
  const userKey = (k: string) => !!(app.buildArgs && k in app.buildArgs) || !!(app.env && k in app.env);
  const commitBuild = app.source === "GIT" && app.sourceCommitMode === "BUILD" && !userKey("SOURCE_COMMIT");
  const commitArg = commitBuild ? `--build-arg "SOURCE_COMMIT=$TUGRA_C" ` : "";
  const commitEnv = commitBuild ? ` --env "SOURCE_COMMIT=$TUGRA_C"` : "";
  const buildEnvFlagsC = buildEnvFlags + commitEnv; // railpack / pack / nixpacks only; STATIC + DOCKERFILE use buildArgFlags
  // Build SECRETS (DOCKERFILE only): one 0600 file per secret inside the wiped secrets dir, mounted with BuildKit
  // `--secret id=K,src=$sd/bs_K`. The Dockerfile reads it at `/run/secrets/K` inside `RUN --mount=type=secret,
  // id=K …` — the image, its history and a pushed copy keep no trace of it, and the docker argv carries only the
  // file path. HONEST LIMIT: the value (base64) is part of this script, i.e. of the agent shell's command line
  // on the build host while the build runs (root-readable there, like the git/registry tokens already are); a
  // protocol-level side channel is the stronger fix. The file is removed right after the build and the dir with
  // the EXIT trap (+ the stale sweep for killed runs). DOCKER_BUILDKIT=1 is set explicitly so an older daemon
  // default can't silently fall back to the legacy builder (which would reject --secret and fail loudly).
  const bs = app.buildSecrets && Object.keys(app.buildSecrets).length ? app.buildSecrets : null;
  const secretKeys = bs ? Object.keys(bs).filter((k) => BUILD_KEY_RE.test(k)) : [];
  const secretSteps = secretKeys.length
    ? [
        ...secretsDirPrelude(),
        ...secretKeys.flatMap((k) => [`printf %s ${shq(b64(bs![k]))} | base64 -d > "$sd/bs_${k}"`, `chmod 600 "$sd/bs_${k}"`]),
      ]
    : [];
  const secretFlags = secretKeys.map((k) => `--secret id=${k},src="$sd/bs_${k}" `).join("");
  // Secrets stored while the app was a Dockerfile build, then the build pack changed: say so in the build log
  // instead of silently building without them (never fall back to --build-arg/--env — that would bake them in).
  const secretsIgnoredNote =
    secretKeys.length && !(app.source === "GIT" && app.buildType === "DOCKERFILE")
      ? [`echo "TUGRA: ${secretKeys.length} build secret(s) are set but this build pack cannot mount them (Dockerfile builds only) — they were NOT passed to the build"`]
      : [];
  if (app.source === "GIT") {
    // Every deploy invocation (a nonce on the spec) clones into its OWN directory and writes its own generated files: another invocation of
    // the same app (an early prebuild, a move's build, a retry) can never re-clone under a build that already read its tree. Without a
    // nonce (a caller that does not run concurrently) the old per-app directory is kept.
    const bid = isMarkNonce(app.markNonce) ? `${app.id}-${app.markNonce.slice(0, 12)}` : app.id;
    const bd = `/etc/tugra/builds/${bid}`;
    // Monorepo: the repo is still cloned WHOLE into `bd` (clone / rm / commit-markers stay on the repo root);
    // only the build CONTEXT and the builder ROOT move to the subdirectory. `baseDirectory` is validated by
    // BASE_DIR on a request, but an import does not pass it: every use below is one shell word (`pathWord`). When it
    // is null `base === bd`, keeping every build command byte-identical to the pre-monorepo output.
    // A Dockerfile app has no repository: nothing is cloned and the context is a new, empty directory of its own.
    const noRepo = isDockerfileApp(app);
    const base = app.baseDirectory && !noRepo ? `${bd}/${app.baseDirectory}` : bd;
    const baseW = pathWord(base);
    const login = buildLoginSteps(app);
    // what the build may ask of the registry with the app's login: a preview asks as anybody on this server does
    const own: AppSpec = app.preview ? { ...app, registryAuth: undefined } : app;
    const steps = [...login.open, ...stepMark(app.markNonce, "source"), ...(bid !== app.id ? buildDirLockSteps(app.id, bid) : []), ...(noRepo ? [`rm -rf ${bd} && mkdir -p ${bd}`] : gitCloneSteps(app, bd))];
    if (app.baseDirectory && !noRepo) {
      // The clone is untrusted: a `baseDirectory` like `apps/api` could be a symlink to `/` or `/etc`, which
      // docker/nixpacks would then use as the build context and `COPY . .` would bake host files into the
      // image. The BASE_DIR regex can't catch a symlink, so resolve both paths (`pwd -P`, POSIX — no realpath
      // on slim agents) and hard-fail unless the base stays inside the clone. A missing dir fails too (never
      // silently fall back to the repo root and deploy the wrong code).
      steps.push(
        `TUGRA_BD=$(cd ${bd} && pwd -P)`,
        `TUGRA_BASE=$(cd ${shq(base)} 2>/dev/null && pwd -P) || { echo "TUGRA: base directory not found in the repository"; exit 1; }`,
        `case "$TUGRA_BASE/" in "$TUGRA_BD"/*) ;; *) echo "TUGRA: base directory resolves outside the repository"; exit 1;; esac`,
      );
    }
    steps.push(...buildFlagNote(app));
    if (app.buildType !== "DOCKERFILE" && app.buildType !== "STATIC") steps.push(...builderSymlinkSteps(bd));
    // what this build may read of other apps (see build-isolation.ts); BuildKit is asked for by name, the old builder knows neither rule
    const policy = `/etc/tugra/builds/${bid}.sources.json`;
    const cacheNs = cacheNamespaceArg(app);
    if (app.buildType !== "RAILPACK" && app.buildType !== "HEROKU") steps.push(...buildPolicyWriteSteps(app.id, policy, app.foreignImageRepos), `export ${buildPolicyEnv(policy)}DOCKER_BUILDKIT=1`);
    if (app.buildType === "DOCKERFILE") {
      // shq the -f path: dockerfilePath is caller/importer-supplied; unquoted it was a host-root shell
      // injection (e.g. `Dockerfile; curl evil|sh`). The `--` before each clone URL likewise stops a
      // URL that begins with `-` from being parsed as a git option. The path is relative to `base` (the
      // monorepo subdirectory, or the repo root when no base is set).
      const df = app.dockerfilePath || "Dockerfile";
      // `--target <stage>` builds a specific multi-stage Dockerfile stage (e.g. a lean "production" stage).
      // DTO-validated charset (no metachars) + shq, so it can't inject into the build command.
      const targetFlag = app.dockerBuildTarget ? `--target ${shq(app.dockerBuildTarget)} ` : "";
      // injectEnvAsBuildArgs: the runtime env rides `--build-arg` (explicit build args win, secrets + non-identifier
      // keys are skipped). Flag off -> the original string, byte-identical. Messages carry key NAMES only.
      const inj = app.injectEnvAsBuildArgs ? injectableBuildArgs(app) : null;
      // Secret-looking variables never ride --build-arg (it is written into the image history): they become BuildKit secrets
      // (build-secret-args.ts). Without one of those the flags are exactly the build args.
      const allArgs: Record<string, string> = inj ? inj.args : (ba ?? {});
      const hidden = Object.fromEntries(Object.entries(allArgs).filter(([k, v]) => isSecretBuildVar(k, v)));
      const hasHidden = Object.keys(hidden).length > 0;
      const plainArgs = Object.fromEntries(Object.entries(allArgs).filter(([k]) => !(k in hidden)));
      const injectedPlain = Object.keys(plainArgs);
      if (hasHidden || secretKeys.length) plainArgs[SECRETS_ID_ARG] = secretsCacheId(app.buildCacheSalt, { ...(bs ?? {}), ...hidden }, cgUniq);
      const dfArgFlags = Object.entries(plainArgs).map(([k, v]) => `--build-arg ${shq(`${k}=${v}`)}`).join(" ") + (Object.keys(plainArgs).length ? " " : "");
      const injNote = inj && inj.keys.length
        ? [
            ...(injectedPlain.length ? [`echo ${shq(`TUGRA: injectEnvAsBuildArgs is on - ${injectedPlain.length} variable(s) are baked into the image history (docker history): ${injectedPlain.join(", ")}`)}`] : []),
            ...(inj.flaggedOnly
              ? [`echo ${shq("TUGRA: the app marks its build-time variables, so only those are passed as build arguments; the rest of the environment stays out of the image")}`]
              : inj.skipped
                ? [`echo ${shq(`TUGRA: injectEnvAsBuildArgs skipped ${inj.skipped} variable(s) (not valid build-arg names, build secrets, or NODE_ENV)`)}`]
                : []),
          ]
        : [];
      // Inline Dockerfile override: the text is written to a SIBLING of the clone dir (`<bd>.Dockerfile`) — outside the
      // untrusted clone, so a symlink planted in the repo can never redirect the write, and the `rm -rf` of the clone
      // never touches it. The path is built only from the hub cuid. The repo is still the build context (`${base}`).
      const ip = app.inlineDockerfile ? `/etc/tugra/builds/${bid}.Dockerfile` : null;
      const srcDf = ip ?? `${base}/${df}`;
      // Build args reach a Dockerfile only through an `ARG` it declares. Coolify (and other PaaS) add `ARG <key>` after
      // every FROM, so a project built there never declared them, and its NEXT_PUBLIC_ / VITE_ values silently fell back to
      // defaults here. Do the same: a copy of the Dockerfile, written beside the clone (never into it), with the ARG lines.
      const argKeys = [...new Set([...argKeysOf(dfArgFlags), ...(commitArg ? ["SOURCE_COMMIT"] : [])])];
      const ap = argKeys.length || hasHidden ? `/etc/tugra/builds/${bid}.args.Dockerfile` : null;
      const dfFlag = shq(ap ?? srcDf);
      const inlineWrite = ip ? [`rm -f ${shq(ip)}`, `( umask 077; printf %s ${shq(b64(app.inlineDockerfile as string))} | base64 -d > ${shq(ip)} )`] : [];
      const argWrite = !ap ? [] : hasHidden ? secretMountSteps(srcDf, ap, argKeys, hidden) : dockerfileArgSteps(srcDf, ap, argKeys);
      // only a copy of the repository's own file: an inline Dockerfile is written outside the clone and never had one
      const ignored = ap && !ip ? `${ap}.dockerignore` : null;
      const ignoreWrite = ap && !ip ? dockerfileIgnoreSteps(srcDf, ap) : [];
      const tidy = [ip, ap, ignored].filter((x): x is string => !!x).map((x) => shq(x)).join(" ");
      const inlineFail = buildFailedTail(tidy ? `rm -f ${tidy}` : "");
      steps.push(
        ...secretSteps,
        ...(hasHidden && !secretKeys.length ? secretsDirPrelude() : []),
        ...injNote,
        ...inlineWrite,
        ...(ip ? [] : dockerfileInCloneSteps(srcDf, bd)),
        ...argWrite,
        ...ignoreWrite,
        ...buildGuardSteps(version, app.buildDiskNeedBytes ?? undefined, app.markNonce ?? undefined, cgUniq, stableCgroupName(app.id), undefined, app.buildMemoryLimitMb),
        ...stepMark(app.markNonce, "build"),
        privateImageBuild(`docker build $TUGRA_CGP${nc}${targetFlag}${dfArgFlags}${commitArg}${secretFlags}${hasHidden ? SECRET_ARG_FLAGS : ""}${cacheNs}-t ${tag} -f ${dfFlag} ${baseW}`, {
          appId: app.id,
          policy,
          foreignRepos: app.foreignImageRepos,
          login: registryLoginPrelude(own.registryAuth),
          used: own,
        }) + inlineFail,
      );
      if (tidy) steps.push(`rm -f ${tidy}`);
      steps.push(...buildMeasureSteps(tag, app.markNonce ?? undefined));
      // The secret files are needed only by the build: shred them at once rather than at script exit (the rest of
      // the deploy — push, health gate, soak — can run for minutes). The EXIT trap remains the backstop.
      if (secretKeys.length) steps.push('rm -f "$sd"/bs_*');
      if (hasHidden) steps.push('rm -f "$sd"/ba_*');
    } else if (app.buildType === "STATIC") {
      // Generate an nginx (+ optional node build stage) Dockerfile and config.
      const genDockerfile = pathWord(`${base}/Dockerfile.tugra`);
      const genNginx = pathWord(`${base}/tugra-nginx.conf`);
      // as in a Dockerfile build: a variable that looks like a secret is mounted for the build command, never a build argument
      const vars = app.buildCommand ? (ba ?? {}) : {};
      const hidden = Object.fromEntries(Object.entries(vars).filter(([k, v]) => isSecretBuildVar(k, v)));
      const hasHidden = Object.keys(hidden).length > 0;
      const plain: Record<string, string> = Object.fromEntries(Object.entries(vars).filter(([k]) => !(k in hidden)));
      if (hasHidden) plain[SECRETS_ID_ARG] = secretsCacheId(app.buildCacheSalt, hidden, cgUniq);
      const flags = hasHidden ? Object.entries(plain).map(([k, v]) => `--build-arg ${shq(`${k}=${v}`)} `).join("") : buildArgFlags;
      const mounted = hasHidden ? `/etc/tugra/builds/${bid}.args.Dockerfile` : null; // beside the clone, never into it
      steps.push(...secretsIgnoredNote);
      if (commitBuild && !app.buildCommand) steps.push(`echo "TUGRA: sourceCommitMode BUILD has no effect on a Static site without a build command; SOURCE_COMMIT is set at runtime only"`);
      steps.push(
        // the clone is untrusted: a committed symlink under either name would make the redirect below write through it into the agent's
        // own files (/etc/tugra, /root/.tugra). Remove whatever is there first so the files are always created fresh inside the clone.
        `rm -f ${genDockerfile} ${genNginx}`,
        `printf %s ${shq(b64(staticDockerfile(app.buildCommand, app.outputDir, [...argKeysOf(flags), ...(commitBuild ? ["SOURCE_COMMIT"] : [])])))} | base64 -d > ${genDockerfile}`,
        `printf %s ${shq(b64(staticNginxConf()))} | base64 -d > ${genNginx}`,
        ...(mounted ? [...secretsDirPrelude(), ...secretMountSteps(`${base}/Dockerfile.tugra`, mounted, [], hidden, { firstStageOnly: true })] : []),
        ...buildGuardSteps(version, app.buildDiskNeedBytes ?? undefined, app.markNonce ?? undefined, cgUniq, stableCgroupName(app.id), undefined, app.buildMemoryLimitMb),
        ...stepMark(app.markNonce, "build"),
        `docker build $TUGRA_CGP${nc}${flags}${app.buildCommand ? commitArg : ""}${mounted ? SECRET_ARG_FLAGS : ""}${cacheNs}-t ${tag} -f ${mounted ? shq(mounted) : genDockerfile} ${baseW}${buildFailedTail(mounted ? `rm -f ${shq(mounted)}` : "")}`,
        ...(mounted ? [`rm -f ${shq(mounted)}`, 'rm -f "$sd"/ba_*'] : []),
        ...buildMeasureSteps(tag, app.markNonce ?? undefined),
      );
    } else if (app.buildType === "RAILPACK") {
      // Railpack (Railway's modern builder) — builds an OCI image via BuildKit.
      steps.push(...secretsIgnoredNote);
      steps.push(
        ...BUILDER_TOOLS_PATH,
        `command -v railpack >/dev/null 2>&1 || curl -sSL https://railpack.com/install.sh | RAILPACK_BIN_DIR=${BUILDER_TOOLS_DIR} sh -s -- --bin-dir ${BUILDER_TOOLS_DIR} --yes`,
        ...builderToolCheck("railpack"),
        ...stepMark(app.markNonce, "build"),
        `railpack build ${baseW} --name ${tag}${buildEnvFlagsC}`,
        ...buildMeasureSteps(tag, app.markNonce ?? undefined),
      );
    } else if (app.buildType === "HEROKU") {
      // Heroku / Cloud Native Buildpacks via the pack CLI.
      steps.push(...secretsIgnoredNote);
      steps.push(
        ...BUILDER_TOOLS_PATH,
        `command -v pack >/dev/null 2>&1 || { curl -sSL https://github.com/buildpacks/pack/releases/download/v0.36.0/pack-v0.36.0-linux.tgz | tar -C ${BUILDER_TOOLS_DIR} -xz pack; }`,
        ...builderToolCheck("pack"),
        ...stepMark(app.markNonce, "build"),
        ...buildpackImageSteps(pathWord(`${base}/project.toml`), app.foreignImageRepos, registryLoginPrelude(own.registryAuth), own),
        `pack build ${tag} --path ${baseW} --builder heroku/builder:24 --pull-policy if-not-present${noCache ? " --clear-cache" : ""}${buildEnvFlagsC}`,
        ...buildMeasureSteps(tag, app.markNonce ?? undefined),
      );
    } else {
      // Nixpacks: materialise the build plan first so we can (a) inject curl/wget into the
      // setup phase — a health-cmd like `curl …` must exist inside an otherwise slim image —
      // and (b) pass a per-app --cache-key for fast layer-reuse across deploys. `--env` flags
      // go to BOTH plan and build. jq is best-effort: if it's absent we skip injection (the
      // external HTTP probe still works) rather than install arbitrary packages on the host.
      // The plan lives OUTSIDE bd (a sibling path) so Nixpacks' `COPY . /app` never bakes it
      // into the image; it's removed after the build.
      steps.push(...secretsIgnoredNote);
      const plan = `/etc/tugra/builds/${bid}.plan.json`;
      // First-class command overrides → NIXPACKS_*_CMD env, passed to BOTH plan and build (alongside the
      // user's build args). shq makes each `K=V` one shell word; the command runs inside Nixpacks' build
      // container (the install/build/start phase), never in this deploy shell.
      const nixpacksCmdEnv = (
        [
          ["NIXPACKS_INSTALL_CMD", app.nixpacksInstallCmd],
          ["NIXPACKS_BUILD_CMD", app.nixpacksBuildCmd],
          ["NIXPACKS_START_CMD", app.nixpacksStartCmd],
        ] as const
      )
        .filter(([, v]) => v)
        .map(([k, v]) => `--env ${shq(`${k}=${v}`)}`)
        .join(" ");
      const nixEnv = nixpacksCmdEnv ? `${buildEnvFlagsC} ${nixpacksCmdEnv}` : buildEnvFlagsC;
      steps.push(
        ...BUILDER_TOOLS_PATH,
        `command -v nixpacks >/dev/null 2>&1 || curl -sSL https://nixpacks.com/install.sh | NIXPACKS_BIN_DIR=${BUILDER_TOOLS_DIR} bash -s -- --bin-dir ${BUILDER_TOOLS_DIR} --yes`,
        ...builderToolCheck("nixpacks"),
        ...stepMark(app.markNonce, "build"),
        `nixpacks plan -f json${nixEnv} ${baseW} > ${plan}`,
        "if command -v jq >/dev/null 2>&1; then",
        `  jq '.phases.setup.aptPkgs = ((.phases.setup.aptPkgs // []) + ["curl","wget"] | unique)' ${plan} > ${plan}.tmp && mv ${plan}.tmp ${plan}`,
        "else",
        '  echo "TUGRA: jq not found — skipping curl/wget health-tool injection into the Nixpacks plan" >&2',
        "fi",
        privateImageBuild(`nixpacks build -c ${plan} --cache-key ${shq(app.id)} --name ${tag}${noCache ? " --no-cache" : ""}${nixEnv} ${baseW}`, {
          appId: app.id,
          policy,
          foreignRepos: app.foreignImageRepos,
          login: registryLoginPrelude(own.registryAuth),
          used: own,
        }),
        `rm -f ${plan} ${plan}.tmp`,
        ...buildMeasureSteps(tag, app.markNonce ?? undefined),
      );
    }
    steps.push(...login.close);
    // Push the freshly-built image to the team registry when requested.
    steps.push(...pushSteps(app, tag));
    // The image is built (and pushed); the clone is dead weight now. Reclaim the working tree + .git so a
    // build dir doesn't linger per GIT app between deploys (the next deploy re-clones anyway) or after an app
    // is deleted. Runs only on success — set -e aborts earlier on a build failure, leaving the tree to debug.
    steps.push(`rm -rf ${bd} ${policy}`);
    return steps;
  }
  // IMAGE: pull upstream (optionally authenticating), then snapshot to the tag.
  const imgSteps = [
    ...stepMark(app.markNonce, "pull"),
    ...registryLoginPrelude(app.registryAuth),
    // `-q` keeps the pull output to a single line so the TUGRA_DIGEST marker below can never be pushed
    // past the agent's 64KB head-capped output buffer by a large multi-layer image's progress noise.
    ...pullOrLocalSteps(imageRef(app), { quiet: true, copyIsOwn: isForeignPrivate(imageRef(app), app.foreignImageRepos) ? appHasImage(app.id, imageRef(app)) : null }),
    // Record the immutable upstream digest of what we just pulled (provenance + byte-exact rollback).
    // Best-effort + set-e-safe: a locally-loaded image with no RepoDigests just emits nothing.
    `TUGRA_D=$(docker inspect --format '{{index .RepoDigests 0}}' ${shq(imageRef(app))} 2>/dev/null || true)`,
    `if [ -n "$TUGRA_D" ]; then echo "TUGRA_DIGEST=$TUGRA_D"; fi`,
    `docker tag ${shq(imageRef(app))} ${tag}`,
    ...registryLogoutSteps(app.registryAuth),
    ...usedImageSteps(app, `printf '%s\\n' ${shq(imageRef(app))}`),
    ...pushSteps(app, tag),
  ];
  return imgSteps;
}

/** The push of a fresh image to the team registry; its repository is the project's (see usedImageSteps). Nothing without one. */
function pushSteps(app: AppSpec, tag: string): string[] {
  const p = app.registryPush;
  if (!p) return [];
  return [
    ...stepMark(app.markNonce, "push"),
    ...buildRegistryPushSteps(tag, p.tag, p.auth, p.alias),
    ...usedImageSteps({ registryAuth: p.auth, markNonce: app.markNonce }, `printf '%s\\n' ${shq(p.tag)}`),
  ];
}

/** Login to a private registry into an isolated DOCKER_CONFIG ($sd), password via stdin. */
export function registryLoginPrelude(auth?: RegistryAuth | null, timeoutSec?: number): string[] {
  if (!auth) return [];
  const host = auth.url ? ` ${shq(auth.url)}` : "";
  // Optional bound for callers that must not hang on a tarpit login endpoint (the update-check probe). The `timeout`
  // binary is optional on the host: without it the login runs unbounded exactly like a deploy's.
  const bounded = Number.isInteger(timeoutSec) && (timeoutSec as number) > 0;
  return [
    ...secretsDirPrelude(),
    'export DOCKER_CONFIG="$sd"',
    ...(bounded ? [`TUGRA_LT=""; command -v timeout >/dev/null 2>&1 && TUGRA_LT="timeout ${timeoutSec}"`] : []),
    `printf %s ${shq(b64(auth.token))} | base64 -d | ${bounded ? "$TUGRA_LT " : ""}docker --config "$sd" login${host} -u ${shq(auth.user)} --password-stdin`,
  ];
}

export function registryLogoutSteps(auth?: RegistryAuth | null): string[] {
  if (!auth) return [];
  const host = auth.url ? ` ${shq(auth.url)}` : "";
  return [`docker --config "$sd" logout${host} || true`];
}

/**
 * The app's registry login for the whole build of a Git app: a base image the Dockerfile (or a builder) names may be private. The login has a
 * folder of its own, so the build's `$sd` stays free for its secrets, and the Docker CLI still finds the plugins and the settings (a proxy,
 * another registry) of the usual folder. Settings that name a credential helper stay out: the login would be written to the server's own store.
 * A refused login does not stop the build: it may need no private image, and says so itself when it does. `close` gives the environment back
 * before anything else pulls or pushes. Nothing without a login: such a script stays as it was. A preview builds without it, and says so.
 */
export function buildLoginSteps(app: Pick<AppSpec, "registryAuth" | "preview">): { open: string[]; close: string[] } {
  const auth = app.registryAuth;
  if (!auth) return { open: [], close: [] };
  if (app.preview) return { open: [`echo ${shq("TUGRA: a preview is built without the app's registry login")}`], close: [] };
  const prelude = registryLoginPrelude(auth, 60);
  const signIn = prelude.pop()!;
  return {
    open: [
      'TUGRA_DOCKER_CONFIG="${DOCKER_CONFIG:-}"',
      'TUGRA_DOCKER_HOME="${DOCKER_CONFIG:-${HOME:-/root}/.docker}"',
      ...prelude,
      'TUGRA_LOGIN="$sd"',
      // the plugins, the contexts the settings may name, and the chosen builder
      'for TUGRA_L in cli-plugins contexts buildx; do if [ -d "$TUGRA_DOCKER_HOME/$TUGRA_L" ]; then ln -s "$TUGRA_DOCKER_HOME/$TUGRA_L" "$TUGRA_LOGIN/$TUGRA_L"; fi; done',
      `if [ -f "$TUGRA_DOCKER_HOME/config.json" ] && ! grep -qE 'credsStore|credHelpers' "$TUGRA_DOCKER_HOME/config.json"; then cp "$TUGRA_DOCKER_HOME/config.json" "$TUGRA_LOGIN/config.json" || true; fi`,
      `${signIn} || echo ${shq("TUGRA: the registry did not accept this app's login; building without it")}`,
    ],
    close: [
      `docker --config "$TUGRA_LOGIN" logout${auth.url ? ` ${shq(auth.url)}` : ""} || true`,
      'rm -rf "$TUGRA_LOGIN"',
      'if [ -n "$TUGRA_DOCKER_CONFIG" ]; then export DOCKER_CONFIG="$TUGRA_DOCKER_CONFIG"; else unset DOCKER_CONFIG; fi',
    ],
  };
}

export const ENV_DIR = "/etc/tugra/env";

export function envFilePath(app: { id: string }): string {
  return `${ENV_DIR}/${app.id}.env`;
}

/**
 * docker --env-file body: one KEY=VALUE per line (values are literal). FAIL-CLOSED: a key that is empty or has
 * `=`, CR, LF or NUL, or a value with CR/LF/NUL, would define an extra variable (or truncate one), so it THROWS
 * (naming the key, never the value). Keys in `b64Keys` are emitted as `KEY:b64=<base64>` (swarm multiline).
 */
export function envFileContent(env: Record<string, string>, b64Keys?: ReadonlySet<string>, what?: string): string {
  const label = what ?? "environment variable"; // `what` names a non-app-env caller (DNS credential, service variable)
  return Object.entries(env)
    .map(([k, v]) => {
      if (k.length === 0 || /[=\r\n\u0000]/.test(k)) {
        throw new Error(`TUGRA: ${label} ${JSON.stringify(k.slice(0, 40))} is not valid for an env file`);
      }
      if (b64Keys?.has(k)) return `${k}:b64=${Buffer.from(v, "utf8").toString("base64")}`;
      if (/[\r\n\u0000]/.test(v)) {
        throw new Error(`TUGRA: ${label} ${JSON.stringify(k.slice(0, 40))} contains a line break or NUL (${what ? "remove it" : "mark it multiline or remove it"})`);
      }
      return `${k}=${v}`;
    })
    .join("\n");
}

/** base64 of the env file, so it can be written on the host without quoting issues. */
export function envFileB64(env: Record<string, string>, b64Keys?: ReadonlySet<string>, what?: string): string {
  return Buffer.from(envFileContent(env, b64Keys, what), "utf8").toString("base64");
}

/** base64 env body for the proxy's DNS-01 credentials. Values are trimmed first so a legacy token stored with a
 *  trailing newline keeps rendering (it used to be a harmless blank line); a line break INSIDE a value still throws. */
export function dnsCredsB64(creds: Record<string, string>): string {
  return envFileB64(trimDnsCreds(creds), undefined, "DNS credential");
}

/**
 * Build the deploy script for a specific image version (= deployment id).
 * `build=true` (normal deploy) produces the versioned image first; `build=false`
 * (rollback) skips all prep and just runs the pre-existing versioned tag.
 */
/**
 * Build-log notes for the per-variable Build time flag (GIT builds only; empty - byte-identical - when no variable
 * carries it). Key NAMES only, never values. The flagged values themselves already ride `spec.buildArgs`, so the
 * existing `--build-arg` (Dockerfile/static) or `--env` (nixpacks/railpack/pack) emission applies unchanged.
 */
function buildFlagNote(app: AppSpec): string[] {
  const keys = app.buildFlagKeys ?? [];
  const dropped = app.buildFlagDropped ?? [];
  if (keys.length === 0 && dropped.length === 0) return [];
  const out: string[] = [];
  if (keys.length) {
    out.push(`echo ${shq(`TUGRA_BUILD_ENV: ${keys.length} variable(s) passed to the build (Build time flag): ${keys.join(", ")}`)}`);
    if (app.buildType === "STATIC") {
      const sensitive = keys.filter((k) => looksSensitiveKey(k) && !isSecretBuildVar(k, app.buildArgs?.[k] ?? "")); // those are mounted, not build arguments
      if (sensitive.length) {
        out.push(`echo ${shq(`TUGRA: WARNING - build variables are baked into the image history (docker history); use Build secrets for secrets: ${sensitive.join(", ")}`)}`);
      }
    }
  }
  for (const k of dropped) out.push(`echo ${shq(`TUGRA: build variable ${k} ignored - a build secret with the same name exists`)}`);
  return out;
}

/** Write the app's plain variables to a 0600 --env-file (empty when there are no env vars). Plain values never
 *  appear in docker's argv. Multiline values are decoded into unexported shell variables and passed to docker by
 *  name (`-e KEY`), so they are in neither the env file nor docker's argv. Both are base64-embedded in the deploy
 *  script itself, which travels as one `bash -c` argument. */
function envPreludeFor(app: AppSpec): string[] {
  const env = app.env && typeof app.env === "object" ? app.env : {};
  // An app whose flags moved EVERY variable out of the file (multiline / build-only) must not keep the previous
  // deploy's plaintext file on the host: remove it. Gated on flags being present, so a flag-free app is unchanged.
  const hasFlags = !!app.envMeta && Object.keys(app.envMeta).length > 0;
  if (Object.keys(env).length === 0) return hasFlags ? [`rm -f ${envFilePath(app)}`] : [];
  const plan = planEnv(env, app.envMeta, "docker");
  const lines: string[] = [];
  if (Object.keys(plan.fileEnv).length > 0) {
    const envPath = envFilePath(app);
    lines.push(`mkdir -p ${ENV_DIR}`, `printf %s ${shq(envFileB64(plan.fileEnv))} | base64 -d > ${envPath}`, `chmod 600 ${envPath}`);
  } else if (hasFlags) {
    lines.push(`rm -f ${envFilePath(app)}`);
  }
  // Multiline values never ride the env file: decoded into UNEXPORTED shell variables and attached to the one
  // `docker run` by scoped prefix assignment (see env-render).
  lines.push(...mlPrelude(plan.shell));
  return lines;
}

/** `--env-file <path>` for the file-borne env plus `-e KEY` (by name; the value comes from the docker CLI's own
 *  process environment) for each multiline variable; '' when there is no env at all. */
function envRunFlags(app: AppSpec): { flags: string; prefix: string } {
  const env = app.env && typeof app.env === "object" ? app.env : {};
  const plan = planEnv(env, app.envMeta, "docker");
  const flags = [Object.keys(plan.fileEnv).length > 0 ? `--env-file ${envFilePath(app)}` : "", mlEnvFlags(plan.shell), proxyCidrEnvFlag(app)].filter(Boolean).join(" ");
  return { flags, prefix: mlPrefix(plan.shell) };
}

export const PROXY_CIDR_ENV = "TUGRA_PROXY_CIDR";
/** The ranges to trust when the proxy network has no fixed address (an older server): the private ranges, as Tugra's templates do. */
export const PROXY_CIDR_FALLBACK = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16";

/**
 * `-e TUGRA_PROXY_CIDR=<proxy>` for an app that opted in (classic apps; never for one whose own variables set the name, which wins).
 * The value is read on the host when the container starts: the proxy's fixed address on a server whose proxy network is on the fixed
 * subnet, else the private ranges. Not a secret (an address), so it may sit in docker's argv.
 */
export function proxyCidrEnvFlag(app: Pick<AppSpec, "proxyCidrEnv" | "env" | "source">): string {
  if (!app.proxyCidrEnv || app.source === "COMPOSE") return "";
  if (app.env && typeof app.env === "object" && Object.prototype.hasOwnProperty.call(app.env, PROXY_CIDR_ENV)) return "";
  const label = `docker network inspect -f '{{index .Labels "${PROXY_NET_LABEL_KEY}"}}' ${PROXY_NETWORK} 2>/dev/null`;
  return `-e "${PROXY_CIDR_ENV}=$(if [ "$(${label})" = "${PROXY_NET_LABEL_VALUE}" ]; then echo ${PROXY_FIXED_IP}/32; else echo ${PROXY_CIDR_FALLBACK}; fi)"`;
}

/** The script travels as ONE `bash -c` argument; a multiline value is base64-embedded in it and a build-time value
 *  is shell-quoted into it (each `'` costs 4 bytes), so fail early and clearly (only when one of those transports is
 *  in use: an unflagged oversize env keeps today's behaviour). */
function fitIfFlagged(app: AppSpec, script: string): string {
  if ((app.envMeta && Object.values(app.envMeta).some((f) => f.multiline)) || (app.buildFlagKeys?.length ?? 0) > 0 || app.inlineDockerfile) assertScriptFits(script);
  return script;
}

/** The networks named by `--network` / `--net` in the app's Docker options (not a mode such as `none` or `bridge`). */
function rawNetworks(app: AppSpec): string[] {
  const t = tokenizeDockerOptions(app.dockerOptions);
  const vals = t.flatMap((x, i) => {
    const glued = /^(?:--network|--net)=([^]*)$/.exec(x);
    return glued ? [glued[1]] : (x === "--network" || x === "--net") && t[i + 1] !== undefined ? [t[i + 1]] : [];
  });
  return [...new Set(vals.map((v) => parseNetworkOpt(v).target))].filter((n) => !/^(none|host|bridge|default|container:.*)$/.test(n));
}

/**
 * Docker finds a network by its name or by any part of its id that is unique, so the name in the options says little about which one it is.
 * What Docker resolves is judged by the rule of the options check: one of Tugra's own networks (the hub's, with its database, is one) is
 * refused unless the instance owner opted the app in; the ones an app reaches by its settings are fine.
 */
function rawNetworkSteps(app: AppSpec): string[] {
  if (app.allowPrivilegedDockerOptions) return [];
  return rawNetworks(app).flatMap((n) => {
    const shown = sayName(n);
    return [
      `TUGRA_RN=$(docker network inspect -f '{{.Name}} {{index .Labels "com.docker.compose.project"}}' ${shq(n)} 2>/dev/null) || { echo "TUGRA: the Docker network ${shown} in the Docker options does not exist on this server"; exit 1; }`,
      `case "$TUGRA_RN" in ${[...APP_REACHABLE_NETWORKS].map((x) => `"${x} "*`).join("|")}) ;; tugra-*|tugra_*|*${shq(` ${hubComposeProject()}`)}) echo "TUGRA: ${shown} in the Docker options is a Tugra-managed network (the instance owner can allow it for this app)"; exit 1;; esac`,
    ];
  });
}

/** Ensure every network the container joins exists before it does (idempotent; tolerates a pruned or
 *  never-created network): the managed-DB network, the shared tugra-apps bridge, and any user networks. Empty
 *  for a routed app with no db link and no extra networks, so those scripts stay byte-identical. */
function dbNetPreludeFor(app: AppSpec): string[] {
  const plan = appNetworkPlan(app);
  // A user-named network is created with an ownership label: it's the only thing that lets app deletion tell a
  // network Tugra created (safe to prune, once unused) from one the operator made by hand. tugra-net / tugra-apps
  // stay unlabelled and are never pruned.
  // A user-named network is attached only through the hub's grant for it, and the Docker network must carry that grant's
  // label (see network-grant-script.ts); without a grant the deploy stops rather than join a network by its name alone.
  const make = (n: string): string[] =>
    n === DB_NET || n === APPS_NETWORK
      ? [`docker network create ${n} 2>/dev/null || true`]
      : app.networkGrants?.[n]
        ? networkGrantSteps(n, app.networkGrants[n])
        : [`echo ${shq(`TUGRA: the network ${n} has no network grant for this project, so it was not attached`)}; exit 1`];
  return [
    ...rawNetworkSteps(app),
    ...(app.dbNetwork ? make(DB_NET) : []), // first line byte-identical to the db-only form
    ...(plan.primary === APPS_NETWORK ? make(APPS_NETWORK) : []),
    ...plan.connect.filter((n) => n !== DB_NET).flatMap(make),
  ];
}

/** Host dir for operator-uploaded custom certs, UNDER PROXY_DYNAMIC_DIR so the proxy (which mounts that
 *  dir read-only at /dynamic) can read them without a second mount. */
const PROXY_CERT_DIR = `${PROXY_DYNAMIC_DIR}/certs`;

/** Traefik file-provider YAML registering one app's uploaded cert. The paths are CONTAINER paths
 *  (/dynamic/...), which is where the proxy reads them from inside its read-only mount. The appId is a
 *  system-generated id (safe to embed). */
export function buildCustomCertYaml(appId: string): string {
  return [
    "tls:",
    "  certificates:",
    `    - certFile: /dynamic/certs/${appId}.crt`,
    `      keyFile: /dynamic/certs/${appId}.key`,
    "",
  ].join("\n");
}

/** Remove one app's uploaded cert (yaml + cert + key) from the proxy's /dynamic. Used by the service when
 *  the cert is cleared, certType leaves "custom", or the app is deleted — removal is NOT in the deploy
 *  script so non-custom deploys stay byte-identical. */
export function buildCustomCertRemoveScript(appId: string): string {
  return [
    "set -e",
    `rm -f ${PROXY_DYNAMIC_DIR}/tls-${appId}.yml ${PROXY_CERT_DIR}/${appId}.crt ${PROXY_CERT_DIR}/${appId}.key`,
  ].join("\n");
}

/** Write an uploaded custom cert into the proxy's /dynamic (atomic temp→mv; key file 0600). Empty for every
 *  app NOT serving an uploaded cert, so default deploy scripts remain byte-identical. Exported so the
 *  compose deploy path writes the same cert files as the docker-run path. */
export function certPreludeFor(app: AppSpec): string[] {
  if (app.certType !== "custom" || !app.certPem || !app.certKey) return [];
  const id = app.id;
  return [
    // 0700 dir + a umask-077 subshell for the key write, so the private key is never world-readable — not
    // even in the brief window between creating the temp file and the mv (chmod-after-write would leave it
    // 0644 until the chmod ran).
    `mkdir -p -m 700 ${PROXY_CERT_DIR}`,
    `printf %s ${shq(b64(app.certPem))} | base64 -d > ${PROXY_CERT_DIR}/.${id}.crt.tmp`,
    `mv ${PROXY_CERT_DIR}/.${id}.crt.tmp ${PROXY_CERT_DIR}/${id}.crt`,
    `(umask 077; printf %s ${shq(b64(app.certKey))} | base64 -d > ${PROXY_CERT_DIR}/.${id}.key.tmp)`,
    `mv ${PROXY_CERT_DIR}/.${id}.key.tmp ${PROXY_CERT_DIR}/${id}.key`,
    `printf %s ${shq(b64(buildCustomCertYaml(id)))} | base64 -d > ${PROXY_DYNAMIC_DIR}/.tls-${id}.yml.tmp`,
    `mv ${PROXY_DYNAMIC_DIR}/.tls-${id}.yml.tmp ${PROXY_DYNAMIC_DIR}/tls-${id}.yml`,
  ];
}

/** Disk file name for an operator-authored Traefik dynamic-config file. Namespaced with a `user-` prefix so
 *  it can never collide with a Tugra-managed file (panel.yml, tls-*.yml) in the same /dynamic dir. `name` is a
 *  DTO-validated slug (lowercase alnum + `-`), so it is shell- and path-safe. */
export function proxyUserDynamicFile(name: string): string {
  return `user-${name}.yml`;
}

/** Write an operator-authored Traefik dynamic-config file into the proxy's /dynamic (atomic hidden-temp→mv, so
 *  the file provider never reads a half-written file). Mirrors the custom-cert write. The content is piped via
 *  base64, so it can't inject shell. */
export function buildProxyDynamicWriteScript(name: string, content: string): string {
  const file = proxyUserDynamicFile(name);
  return [
    "set -e",
    `mkdir -p ${PROXY_DYNAMIC_DIR}`,
    `printf %s ${shq(b64(content))} | base64 -d > ${PROXY_DYNAMIC_DIR}/.${file}.tmp`,
    `mv ${PROXY_DYNAMIC_DIR}/.${file}.tmp ${PROXY_DYNAMIC_DIR}/${file}`,
  ].join("\n");
}

/** Remove an operator-authored dynamic-config file from the proxy's /dynamic. */
export function buildProxyDynamicRemoveScript(name: string): string {
  return `rm -f ${PROXY_DYNAMIC_DIR}/${proxyUserDynamicFile(name)}`;
}

/** json-file log rotation for every long-running managed container (app / database / proxy / tunnel). The
 *  default json-file driver keeps every log byte forever, so one chatty container can fill the host disk —
 *  10MB x 3 files caps each at ~30MB. Applied to the fully-managed containers unconditionally; for apps it
 *  defers to an operator who sets their own logging (see logRotationArgs). */
export const LOG_ROTATION_ARGS = "--log-driver json-file --log-opt max-size=10m --log-opt max-file=3";

/** LOG_ROTATION_ARGS unless the app's raw docker options already set `--log-driver`/`--log-opt` — then we
 *  emit nothing and let the operator own logging, since our json-file opts would clash with a different
 *  driver (e.g. `max-size` is rejected for journald). */
export function logRotationArgs(dockerOptions?: string | null): string {
  const hasLogFlag = tokenizeDockerOptions(dockerOptions).some(
    (tok) => tok === "--log-driver" || tok === "--log-opt" || tok.startsWith("--log-driver=") || tok.startsWith("--log-opt="),
  );
  return hasLogFlag ? "" : LOG_ROTATION_ARGS;
}

/** The `docker run -d --name <name> ...` line shared by every deploy strategy —
 *  identical flags (net/labels/env/limits/volumes/image) regardless of the container
 *  name, so a rolling container gets the exact same routing as the canonical one. */
/**
 * Runtime `SOURCE_COMMIT` for a GIT app (sourceCommitMode RUNTIME or BUILD). A hub-injected hex SHA (rollback /
 * build-server pull, where this script never clones) is emitted literally; otherwise the self-guarding
 * `${TUGRA_C:+…}` expansion reads the SHA the clone step recorded and emits nothing when it is unset/empty. A value
 * the user set in env wins (nothing emitted). Word-splits unquoted into `-e` + `SOURCE_COMMIT=<sha>`.
 */
function sourceCommitRunToken(app: AppSpec): string {
  if (app.source !== "GIT" || !app.sourceCommitMode || app.sourceCommitMode === "OFF") return "";
  if (app.env && Object.prototype.hasOwnProperty.call(app.env, "SOURCE_COMMIT")) return "";
  if (app.sourceCommit && /^[0-9a-f]{7,64}$/.test(app.sourceCommit)) return `-e SOURCE_COMMIT=${app.sourceCommit}`;
  return "${TUGRA_C:+-e SOURCE_COMMIT=$TUGRA_C}";
}

/** `traefik.docker.network=tugra-proxy`: tells Traefik's docker provider which of a container's networks to take
 *  the backend IP from. Every Tugra-routed container carries it (also covers a proxy started before
 *  `--providers.docker.network` was added to the proxy flags). */
export function proxyNetworkPinLabel(): string {
  return `traefik.docker.network=${PROXY_NETWORK}`;
}

/** The Tugra-owned label lines a classic `docker run` carries for ingress: the Traefik set (domain apps only)
 *  plus the proxy-network pin. Every routed container gets the pin (a dbNetwork / extra-network / compose
 *  default-network app is on >1 network and Traefik may otherwise pick an IP on a network it is not on and hang).
 *  Previews and rolling-deploy twins share this builder. Single source for the deploy script AND the read-only
 *  applied-labels view. */
export function classicTugraLabelLines(app: TraefikLabelInput): string[] {
  if (!app.domain) return [];
  return [...traefikLabels(app), proxyNetworkPinLabel()];
}

/** The stable-alias label (`tugra.alias=<alias>`), stamped so the alias is discoverable from `docker inspect`.
 *  NOT in traefikLabels (swarm/compose share that and it returns nothing without a domain). Null when the app
 *  has no alias or sits on an operator-owned raw `--network` (aliases are meaningless there). */
export function classicAliasLabelLine(app: TraefikLabelInput): string | null {
  return appNetworkPlan(app).primary !== null && app.containerAlias ? `tugra.alias=${app.containerAlias}` : null;
}

/** The extra DNS names the app's container answers to on its networks: the carried network aliases and the stable container alias. */
export function appAliasNames(app: Pick<AppSpec, "networkAliases" | "containerAlias">): string[] {
  return [...(app.networkAliases ?? []), ...(app.containerAlias ? [app.containerAlias] : [])];
}

/**
 * Give a running container the app's aliases on the extra networks it was connected to (an alias can only be set when a container joins a
 * network): leave the network and join it again with the names. The primary network is never touched (its aliases come with `docker run`). Used for a rolling copy AFTER it passed the health gate and BEFORE the old container stops: for that
 * moment both answer to the names, and both are healthy, so peers never reach a copy that is not ready and never find no copy at all. A step that
 * fails runs `onFail` (the copy is dropped, the old container keeps serving).
 */
export function aliasAttachLines(app: AppSpec, name: string, onFail: string): string[] {
  const names = appAliasNames(app);
  if (names.length === 0) return [];
  const args = names.map((a) => `--alias ${shq(a)}`).join(" ");
  // Only the networks connected AFTER create: the primary network gets its aliases at `docker run` (see runContainerArgs). A
  // disconnect/reconnect gives the container a new address on that network, and the primary address is what the container's
  // own hostname resolves to; an app bound to it (Next.js standalone with HOSTNAME=<container id>) would stop answering.
  return appNetworkPlan(app).connect.map((n) => {
    const net = n === DB_NET ? n : shq(n);
    const re = app.networkGrants?.[n]?.members ? `${adoptedRecheck(n)} && ` : "";
    return `  if ! { ${re}docker network disconnect ${net} ${name} && docker network connect ${args} ${net} ${name}; }; then ${onFail}; fi`;
  });
}

/** The `docker run -p` value of a domainless app's main port: `[127.0.0.1:]host:container`. Inputs are DTO-validated integers. */
export function hostPortPublish(app: Pick<AppSpec, "hostPort" | "hostPortLoopback" | "containerPort">): string {
  return `${app.hostPortLoopback ? "127.0.0.1:" : ""}${app.hostPort}:${app.containerPort ?? 80}`;
}

function runContainerArgs(app: AppSpec, version: string, name: string, opts: { noAliases?: boolean } = {}): string {
  const ref = runTag(app, version);
  const { flags: envArg, prefix: envPrefix } = envRunFlags(app);

  const plan = appNetworkPlan(app);
  let netExpose: string;
  if (app.domain) {
    netExpose = `--network ${PROXY_NETWORK} ` + classicTugraLabelLines(app).map((l) => `--label ${shq(l)}`).join(" ");
  } else if (app.dbNetwork) {
    // No ingress → run ON the DB network as the sole network (single --network works on any engine), so the
    // app resolves tugra_db_<id> by name. Keep the optional host-port publish.
    netExpose = `--network ${DB_NET}` + (app.hostPort ? ` -p ${hostPortPublish(app)}` : "");
  } else if (usesAppsNetwork(app)) {
    // No domain, no db link, no raw --network → the shared per-server bridge, so the container resolves by its
    // stable name/aliases instead of sitting on the default bridge (no DNS). Keep the optional host-port publish.
    netExpose = `--network ${APPS_NETWORK}` + (app.hostPort ? ` -p ${hostPortPublish(app)}` : "");
  } else {
    netExpose = app.hostPort ? `-p ${hostPortPublish(app)}` : ""; // raw --network in dockerOptions: unchanged
  }

  // Optional resource limits + container health check.
  const limitArgs: string[] = [];
  if (app.memoryMb) limitArgs.push(`--memory ${app.memoryMb}m`);
  // Swap needs a memory limit (Docker rejects --memory-swap alone). -1 is valid, so test != null, never truthiness.
  const swap = app.memorySwapMb === -1 ? -1 : boundedInt(app.memorySwapMb, 16, 1048576);
  if (app.memoryMb && swap != null) limitArgs.push(`--memory-swap ${swap === -1 ? "-1" : `${swap}m`}`);
  if (app.cpus) limitArgs.push(`--cpus ${app.cpus}`);
  const shares = boundedInt(app.cpuShares, 2, 262144);
  if (shares != null) limitArgs.push(`--cpu-shares ${shares}`);
  if (app.cpusetCpus && CPUSET_RE.test(app.cpusetCpus)) limitArgs.push(`--cpuset-cpus ${shq(app.cpusetCpus)}`);
  const pids = app.pidsLimit === -1 ? -1 : boundedInt(app.pidsLimit, 1, 4194304);
  if (pids != null) limitArgs.push(`--pids-limit ${pids}`);
  const shm = boundedInt(app.shmSizeMb, 1, 1048576);
  if (shm != null) limitArgs.push(`--shm-size ${shm}m`);
  // GPU passthrough — the value is validated at the DTO (all | count | device=…) and shell-quoted here.
  // Docker reads it as CSV, so a device list needs its own literal quotes or "1" becomes a separate field.
  if (app.gpus) limitArgs.push(`--gpus ${shq(app.gpus.startsWith("device=") && app.gpus.includes(",") ? `"${app.gpus}"` : app.gpus)}`);
  limitArgs.push(...readOnlyRootfsArgs(app));
  // Graceful-stop window baked into the container so a plain stop/restart/remove honours it. Bounded int.
  const stopT = boundedInt(app.stopGracePeriodSec, 1, 3600);
  if (stopT) limitArgs.push(`--stop-timeout ${stopT}`);
  if (app.healthCmd) {
    limitArgs.push(
      `--health-cmd ${shq(app.healthCmd)}`,
      // Defaults (10s interval / 5s timeout / 3 retries / 30s start) keep Docker's health status fresh for
      // the deploy gate while tolerating a moderately slow boot; a per-app override widens them for a slow
      // starter. The values are DTO-bounded integers, safe to interpolate.
      `--health-interval=${app.healthInterval ?? 10}s`,
      `--health-timeout=${app.healthTimeout ?? 5}s`,
      `--health-retries=${app.healthRetries ?? 3}`,
      `--health-start-period=${app.healthStartPeriod ?? 30}s`,
    );
  }

  // Persistent named volumes (data survives redeploys; auto-created by docker).
  const volArgs = (app.volumes ?? [])
    .map((v) => `-v ${appVolumeName(app, v.name)}:${v.path}`)
    .join(" ");

  // Host bind-mounts (e.g. a media library). The whole `host:ctr[:ro]` value is a user-supplied path, so
  // shell-quote it as ONE word — it can't inject into the `sh -c` deploy command. Paths were validated
  // against the sensitive-path denylist (+ no `:`) before storage, so docker's `-v` parse is unambiguous.
  const hostMountArgs = (app.hostMounts ?? [])
    .map((m) => `-v ${shq(`${m.hostPath}:${m.containerPath}${m.readOnly ? ":ro" : ""}`)}`)
    .join(" ");

  // Extra published ports (beyond the ingress hostPort) — raw host:container TCP/UDP maps, on 127.0.0.1 when loopback-bound.
  const extraPortArgs = (app.extraPorts ?? [])
    // an IPv6 address is written in brackets, a shell glob: quoted (the other values are bare digits and dots, kept byte-identical)
    .map((p) => { const v = extraPortPublish(p); return `-p ${v.includes("[") ? shq(v) : v}`; })
    .join(" ");

  // Docker network aliases — extra DNS names other containers resolve this one by. Only emitted when the
  // app is on a user-defined network (a domain → tugra-proxy, or a db link → tugra-net): `--network-alias`
  // requires a `--network` on the same `docker run`, and on the default bridge aliases are meaningless.
  // Names are DTO-validated DNS labels; shell-quoted as defence-in-depth.
  // `noAliases`: a rolling copy starts WITHOUT the shared names, so peers never resolve a not-yet-healthy copy; it takes them once healthy
  // (see aliasAttachLines). The alias label stays: it only records the name.
  // The PRIMARY network keeps its aliases from the start even on a rolling copy: adding them later means a disconnect/reconnect,
  // which changes the address the container's hostname resolves to (an app bound to it stops answering). Peers on the primary
  // network may reach the copy while its gate runs; the extra networks take the names only once it is healthy.
  const aliasNames = opts.noAliases ? [] : appAliasNames(app);
  const onUserNetwork = plan.primary !== null; // domain→proxy, db→tugra-net, else tugra-apps; null only for an operator-owned --network
  const aliasArgs = onUserNetwork ? appAliasNames(app).map((a) => `--network-alias ${shq(a)}`).join(" ") : "";
  // The stable alias is also stamped as a label so it is discoverable from `docker inspect`. NOT in traefikLabels
  // (swarm/compose share that and it returns nothing without a domain).
  const aliasLabelLine = classicAliasLabelLine(app);
  const aliasLabel = aliasLabelLine ? `--label ${shq(aliasLabelLine)}` : "";
  // The container is CONNECTED to every extra network after create, so its aliases must be repeated on each
  // connect (`--alias`) or peers on those networks couldn't resolve them.
  const connectAliasArgs = aliasNames.map((a) => `--alias ${shq(a)}`).join(" ");

  // Container command override (exec-form argv). `--entrypoint` replaces the image ENTRYPOINT and takes a
  // single executable, so argv[1..] is prepended to the command args; words AFTER the image ref replace the
  // image CMD (and are never parsed by docker as flags). `[]` resets the entrypoint via `--entrypoint=''`.
  // Both null/undefined → no tokens emitted → byte-identical run line. A set entrypoint and a raw
  // dockerOptions `--entrypoint` can't coexist (rejected at set-time in both directions).
  const ep = app.containerEntrypoint;
  const epFlag = ep ? `--entrypoint=${shq(ep[0] ?? "")}` : "";
  const argvTail = [...(ep ? ep.slice(1) : []), ...(app.containerCommand ?? [])].map(shq).join(" ");

  const retries = app.restartPolicy === "on-failure" ? boundedInt(app.restartMaxRetries, 1, 1000) : null;
  // what the source's container ran with beyond the record (an in-place takeover's carry); the record's own settings win
  const carry = app.runCarry
    ? runCarryArgs(app.runCarry, {
        env: app.env,
        optionTokens: tokenizeDockerOptions(app.dockerOptions),
        memoryMb: app.memoryMb,
        memorySwapMb: app.memorySwapMb,
        cpus: app.cpus,
        cpuShares: app.cpuShares,
        cpusetCpus: app.cpusetCpus,
        pidsLimit: app.pidsLimit,
        shmSizeMb: app.shmSizeMb,
        allowPrivilegedDockerOptions: app.allowPrivilegedDockerOptions,
        volumePaths: (app.volumes ?? []).map((v) => v.path),
        hostMountPaths: (app.hostMounts ?? []).map((m) => m.containerPath),
        sourceCommitSet: sourceCommitRunToken(app) !== "",
      })
    : { flags: "", ownLog: false };
  const run = [
    `${envPrefix}docker run -d`,
    `--name ${name}`,
    // Null → "unless-stopped" (byte-identical). Enum value (DTO-validated) → shell-safe without quoting.
    `--restart ${app.restartPolicy ?? "unless-stopped"}${retries ? ":" + retries : ""}`,
    // Cap json-file logs; skipped when the operator sets their own --log-driver/--log-opt (dockerOptions).
    carry.ownLog ? "" : logRotationArgs(app.dockerOptions),
    limitArgs.join(" "),
    carry.flags,
    // raw sockets (forged source addresses, ARP replies) only with the instance owner's opt-in: see net-raw.ts
    netRawFlags(app),
    extraPortArgs,
    epFlag,
    // Operator-supplied raw flags (advanced) — tokenized + shell-quoted per word so they can't inject
    // shell into the `sh -c` deploy command (host-root RCE); see dockerOptionsArgs.
    dockerOptionsArgs(app.dockerOptions),
    // Operator custom labels. Placed BEFORE Tugra's own `--label`s (netExpose/aliasLabel below): docker is
    // last-wins on a duplicate key, so Tugra's labels always win a collision, behind the reserved-namespace
    // check. "" for null/{} → dropped by filter(Boolean) → byte-identical for existing apps.
    customLabelArgs(app.customLabels),
    envArg,
    sourceCommitRunToken(app),
    netExpose.trim(),
    aliasArgs,
    aliasLabel,
    volArgs,
    hostMountArgs,
    shq(ref),
    argvTail,
  ]
    .filter(Boolean)
    .join(" ");

  // A DOMAIN dbNetwork app ran on tugra-proxy (for ingress); attach tugra-net too — AFTER create, which
  // works on any Docker engine (multiple --network at `docker run` needs Engine 25+). A no-domain dbNetwork
  // app already runs ON tugra-net as its sole network, so it needs no connect.
  //
  // The chain is `run && connect || { rm; false }`: in a `&&` list only the FINAL command triggers `set -e`,
  // so a bare `run && connect` would let a FAILED `docker run` slip past errexit. The trailing `|| { … false }`
  // makes ANY failure (run or connect) remove the half-created container and end non-zero — so set -e aborts
  // a bare use (buildRunScript), and an `if <this>; then` gate (rolling/recreate/relabel/rollback) takes its
  // failure branch with no labelled-but-unreachable container left in rotation.
  // User networks always attach via `connect` too (works below Engine 25 and keeps `--network` single at run);
  // ONE trailing cleanup covers a failed run and any failed connect.
  if (plan.connect.length === 0) return run;
  const connects = plan.connect.map(
    (n) =>
      `${app.networkGrants?.[n]?.members ? `${adoptedRecheck(n)} && ` : ""}docker network connect ${connectAliasArgs ? connectAliasArgs + " " : ""}${n === DB_NET ? n : shq(n)} ${name}`,
  );
  return `${run} && ${connects.join(" && ")} || { docker rm -f ${name} 2>/dev/null; false; }`;
}

/** Container flags for a one-shot PRE-deploy run: the app's env file (so DATABASE_URL etc. are present),
 *  the managed-DB network when the app is DB-linked (so a migration can reach the DB), and the same
 *  named/host volumes. Deliberately NOT the --name/-p/labels/--restart/health/dockerOptions of the live
 *  container — the hook is a throwaway job, not a second copy of the app in rotation. */
function preDeployContainerArgs(app: AppSpec): string {
  const { flags: envArg } = envRunFlags(app);
  // The managed-DB net when db-linked, else the app's first user network (so a migration can reach its database;
  // `docker run` takes one --network on any engine). Never tugra-apps; none when a raw --network is set.
  const net = app.dbNetwork
    ? `--network ${DB_NET}`
    : app.networks?.length && !hasNetworkOpt(app.dockerOptions)
      ? `--network ${shq(app.networks[0])}`
      : "";
  const volArgs = (app.volumes ?? []).map((v) => `-v ${appVolumeName(app, v.name)}:${v.path}`).join(" ");
  const hostMountArgs = (app.hostMounts ?? [])
    .map((m) => `-v ${shq(`${m.hostPath}:${m.containerPath}${m.readOnly ? ":ro" : ""}`)}`)
    .join(" ");
  return [envArg, net, netRawFlags(app), volArgs, hostMountArgs].filter(Boolean).join(" ");
}

/** PRE-deploy hook: run the user command in a one-shot container of the NEW image, BEFORE the swap. Returns
 *  [] when unset so default scripts stay byte-identical. The command runs via `sh -c <shq>` (single-quoted,
 *  so arbitrary multi-line shell is literal — no injection into the deploy `sh -c`). A non-zero exit (hook
 *  failure OR the daemon refusing the run) is normalized to `exit 1` — never 3 (the auto-rollback code) — so
 *  the deploy aborts with the old container still serving. Must be placed under `set -e`, after the env/DB
 *  prelude and BEFORE the first destructive step. */
function preDeploySteps(app: AppSpec, version: string): string[] {
  const cmd = app.preDeployCommand?.trim();
  if (!cmd) return [];
  const args = preDeployContainerArgs(app);
  const ref = runTag(app, version);
  // the hook joins the app's first user network: a legacy one is checked again right before it does, and the hook runs under a name the
  // member check knows as this app's (`tugra_<id>__hook`)
  const hookNet = !app.dbNetwork && app.networks?.length && !hasNetworkOpt(app.dockerOptions) ? app.networks[0] : null;
  const recheck = hookNet && app.networkGrants?.[hookNet]?.members ? `${adoptedRecheck(hookNet)} || exit 1` : null;
  const name = `${containerName(app)}__hook`;
  return [
    ...stepMark(app.markNonce, "hook"),
    `echo "TUGRA_PREDEPLOY: running"`,
    // a hook container left by an agent that died mid-hook (the run is --rm)
    `docker container rm -f ${name} >/dev/null 2>&1 || true`,
    ...(recheck ? [recheck] : []),
    `if ${envRunFlags(app).prefix}docker run --rm ${args ? args + " " : ""}--name ${name} --entrypoint sh ${shq(ref)} -c ${shq(cmd)}; then echo "TUGRA_PREDEPLOY: ok"; else echo "TUGRA_PREDEPLOY: failed"; exit 1; fi`,
    ...stepMark(app.markNonce, "start"),
  ];
}

/** POST-deploy hook, issued as a SEPARATE command AFTER a confirmed-successful classic deploy (so the
 *  delicate health-gate exit paths are left untouched): run the user command INSIDE the now-live container.
 *  Best-effort — the new version is already serving, so a failure is logged via the marker but never rolls
 *  back. The `&& … || …` form always exits 0, so it is safe under either `set -e` or `set +e`. */
export function buildPostDeployScript(app: AppSpec): string {
  const cmd = app.postDeployCommand?.trim() ?? "";
  const name = containerName(app);
  return [
    `echo "TUGRA_POSTDEPLOY: running"`,
    `docker exec ${name} sh -c ${shq(cmd)} && echo "TUGRA_POSTDEPLOY: ok" || echo "TUGRA_POSTDEPLOY: failed (ignored)"`,
  ].join("\n");
}

/**
 * Where nixpacks / railpack / pack live. The build scripts run in the agent's container, whose own layer is discarded at every
 * self-update: installed under /usr/local/bin each first build after an update downloaded them again (and failed behind an egress
 * allow-list). /etc/tugra is the host directory the agent mounts, so they are installed there once and put first on PATH.
 */
export const BUILDER_TOOLS_DIR = "/etc/tugra/bin";
const BUILDER_TOOLS_PATH = [`mkdir -p ${BUILDER_TOOLS_DIR}`, `export PATH="${BUILDER_TOOLS_DIR}:$PATH"`];
/** Before the build step: a tool that could not be downloaded is the server's network, not the app's build. */
const builderToolCheck = (tool: string): string[] => [`command -v ${tool} >/dev/null 2>&1 || { echo "TUGRA: ${tool} could not be installed on this server"; exit 1; }`];

/**
 * Hard-cutover deploy: `docker rm -f` the old container, then run the new one under
 * the same stable name. Brief downtime during the swap. Used for non-rolling apps
 * (host-port, risky docker options, named volumes) and rollback (build=false).
 */
export function buildRunScript(app: AppSpec, version: string, build = true, noCache = false): string {
  const name = containerName(app);
  const ref = runTag(app, version);
  return fitIfFlagged(app, [
    "set -e",
    ...(build ? prepSteps(app, version, noCache) : []),
    ...stepMark(app.markNonce, "start"),
    ...envPreludeFor(app),
    ...dbNetPreludeFor(app),
    ...certPreludeFor(app),
    ...hostBindGuardSteps(app),
    ...(build ? imageLabelSteps(ref, { proxyLabels: app.allowProxyLabels, hubProject: hubComposeProject() }) : []),
    ...(build ? preDeploySteps(app, version) : []),
    // Rollback (build=false) re-runs a retained LOCAL image without rebuilding or pulling. If that tag was
    // removed from the host (an old blanket `docker system prune`, a manual `docker rmi`, disk pressure), the
    // `docker run` below would fail AFTER `docker rm -f` had already removed the live container — turning a
    // rollback into an outage. Refuse up front (exit 7) when the image is gone, WITHOUT touching the running
    // container, so the current version keeps serving and the caller reports a clean failure instead.
    // An outside cleanup (Coolify's nightly docker cleanup on a server it still lists) can take the NAME away from an image the
    // live container still runs: the image is on disk, only its tag is gone. Name it again from that container first (same image
    // by id, nothing pulled or built), so re-running the version that is live never fails for a lost name.
    ...(build ? [] : retagFromContainerLines(ref, [name, `${name}__prev`], "TUGRA_ROLLBACK")),
    ...(build
      ? []
      : [`if ! docker image inspect ${ref} >/dev/null 2>&1; then echo "TUGRA_ROLLBACK: image ${ref} not found locally; keeping the running container"; exit 7; fi`, ...imageLabelSteps(ref, { proxyLabels: app.allowProxyLabels, hubProject: hubComposeProject() })]),
    ...gracefulStopLines(app, name),
    `docker rm -f ${name} 2>/dev/null || true`, // still the guaranteed remover
    runContainerArgs(app, version, name),
    `docker ps --filter name=${name} --format '{{.Status}}'`,
  ].join("\n"));
}

/**
 * When `ref` is missing but one of `containers` was made from it (its `.Config.Image` is `ref`), give that container's image (by id)
 * the name again. Nothing is pulled, built or removed; a container that does not exist or runs another image is left alone.
 */
export function retagFromContainerLines(ref: string, containers: readonly string[], marker: string): string[] {
  return [
    `if ! docker image inspect ${ref} >/dev/null 2>&1; then for c in ${containers.join(" ")}; do if [ "$(docker inspect -f '{{.Config.Image}}' "$c" 2>/dev/null)" = "${ref}" ]; then docker tag "$(docker inspect -f '{{.Image}}' "$c")" ${ref} && echo "${marker}: image ${ref} had lost its name; named it again from container $c (same image)" && break; fi; done; fi`,
  ];
}

/** Graceful stop before the hard `rm -f` of a container about to be replaced, honouring the app's grace window.
 *  Empty when unset (byte-identical). `|| true`: a missing container (first deploy) or a stop error must not
 *  abort the swap — the `rm -f` that follows is the guaranteed remover. */
function gracefulStopLines(app: AppSpec, name: string): string[] {
  const t = boundedInt(app.stopGracePeriodSec, 1, 3600);
  return t ? [`docker stop -t ${t} ${name} 2>/dev/null || true`] : [];
}

/** How to health-check a container before treating a deploy as live. */
export type HealthProbe =
  | { kind: "native" } // the container has a --health-cmd; poll docker's health status
  | { kind: "httpExternal"; port: number; path: string; onHost?: boolean; expectedStatus?: number | null; timeoutSec?: number; method?: string | null; scheme?: string | null; responseText?: string | null; silentAllowed?: boolean } // pinned probe container; onHost → host network + localhost (host-port apps), else tugra-proxy + container name
  | { kind: "stableWait" }; // no port/health-cmd → require it to stay Running

/** Timing knobs for the health gate. */
export interface HealthGate {
  retries: number;
  intervalSec: number;
  startPeriodSec: number;
}

/** The deploy-gate timings for an app: per-app health overrides when set, else the rolling defaults
 *  (20 retries x 3s after a 5s start ≈ a 65s window). A slow-booting app raises startPeriod/retries. */
export function resolveHealthGate(app: AppSpec): HealthGate {
  return {
    retries: app.healthRetries ?? 20,
    intervalSec: app.healthInterval ?? 3,
    startPeriodSec: app.healthStartPeriod ?? 5,
  };
}

/** Consecutive bad post-cutover probes before an auto-revert fires. A FIXED constant (not a per-app column)
 *  so the soak stays to one new setting: `fails` resets to 0 on any passing probe, so only a SUSTAINED
 *  failure (never a single blip) trips the revert. */
export const SOAK_FAIL_THRESHOLD = 3;

/** Post-cutover soak window (seconds) a NEW app starts with. Existing rows are deliberately not backfilled. */
export const DEFAULT_POST_CUTOVER_SOAK_SEC = 30;

/** Default soak for a newly created app of the given source. A COMPOSE app never rolls (the soak only applies to
 *  rolling single-container deploys), so showing 30 for it would mislead. */
export function defaultSoakFor(source: string): number {
  return source === "COMPOSE" ? 0 : DEFAULT_POST_CUTOVER_SOAK_SEC;
}

/** Post-cutover soak timings. windowSec is the bounded watch after traffic switched (0 = off); intervalSec
 *  reuses the gate interval. soakRetries() derives the loop count. */
export interface SoakWindow {
  windowSec: number;
  intervalSec: number;
  /** Set (with windowSec 0) when a configured window was dropped because it can never trip: the configured seconds. */
  skippedSec?: number;
}

/** The post-cutover soak window for an app: the per-app postCutoverSoakSec (seconds; 0/null = off), re-probed
 *  on the same interval the deploy gate uses. Mirrors resolveHealthGate. */
export function resolveSoak(app: AppSpec): SoakWindow {
  const configured = Math.max(0, app.postCutoverSoakSec ?? 0);
  const intervalSec = app.healthInterval ?? 3;
  // The revert needs SOAK_FAIL_THRESHOLD consecutive failed probes, one per interval. A window shorter than
  // THRESHOLD intervals could never trip: it would delay every deploy and promise a revert that cannot happen.
  // So it is skipped (honestly logged by the deploy script) rather than run as a no-op; the user can widen the
  // window or shorten the health interval to turn the soak back on.
  if (configured > 0 && Math.floor(configured / Math.max(1, intervalSec)) < SOAK_FAIL_THRESHOLD) {
    return { windowSec: 0, intervalSec, skippedSec: configured };
  }
  return { windowSec: configured, intervalSec };
}

/** Number of soak probe iterations: one per interval across the window, at least 1 when the soak is on. When
 *  soakRetries < SOAK_FAIL_THRESHOLD the watch could never trip; resolveSoak() therefore never hands such a window
 *  to the deploy script (it skips the soak instead). */
export function soakRetries(s: SoakWindow): number {
  return Math.max(1, Math.floor(s.windowSec / Math.max(1, s.intervalSec)));
}

/**
 * Pick the deploy-gate probe from the app's health-check config. `healthCheckType`:
 * null = auto (a container health-cmd → native; a routed OR host-port app → HTTP; else a
 * liveness wait); "CMD"/"HTTP"/"NONE" force it. An HTTP check reaches a routed app by its
 * container name over tugra-proxy, or a host-port app via localhost on the host network;
 * with neither reachable it degrades to a liveness wait.
 */
export function resolveHealthCheckType(a: Pick<AppSpec, "healthCheckType" | "healthCmd" | "domain">): "CMD" | "HTTP" | "NONE" {
  return (a.healthCheckType ?? (a.healthCmd ? "CMD" : a.domain ? "HTTP" : "NONE")) as "CMD" | "HTTP" | "NONE";
}

export function resolveHealthProbe(app: AppSpec): HealthProbe {
  const type = resolveHealthCheckType(app);
  if (type === "CMD") return { kind: "native" };
  if (type === "HTTP") {
    const path = app.healthCheckPath || "/";
    // an exact status or a text in the answer was never met by silence, so there is nothing to keep for those
    const silent = app.healthSilentAllowed ? { silentAllowed: !app.healthExpectedStatus && !app.healthCheckResponseText } : {};
    // Routed app: probe its own container on the proxy network (a custom port still only
    // reaches this app's container). Host-port app: probe localhost over the host network —
    // pinned to the app's OWN published port, never an arbitrary one, so it can't be turned
    // into a host-wide localhost port scanner.
    const extra = { expectedStatus: app.healthExpectedStatus ?? null, timeoutSec: app.healthTimeout ?? 5, method: app.healthCheckMethod ?? null, scheme: app.healthCheckScheme ?? null, responseText: app.healthCheckResponseText ?? null, ...silent };
    if (app.domain) return { kind: "httpExternal", port: app.healthCheckPort ?? app.containerPort ?? 80, path, ...extra };
    if (app.hostPort) return { kind: "httpExternal", port: app.hostPort, path, onHost: true, ...extra };
    return { kind: "stableWait" }; // HTTP configured but no reachable endpoint
  }
  return { kind: "stableWait" }; // NONE
}

/** The port INSIDE the container a failed health check asked, when there is one to look for: null for a container on the host's own network. */
function diagnosedPort(app: AppSpec, probe: HealthProbe): number | null {
  if (probe.kind !== "httpExternal") return null;
  if (!probe.onHost) return probe.port;
  return hasNetworkOpt(app.dockerOptions) ? null : (app.containerPort ?? 80);
}

/** One probe attempt against `target`, decomposed so the deploy GATE (break-on-first-success) and the
 *  post-cutover SOAK (count-consecutive-failures) share the exact same probe primitive. `capture` are the
 *  lines that read the container's state into a shell var; `pass` is the test expression that is TRUE when
 *  this attempt passed; `failFast` (native only) is a test expression that means "stop early, it's broken".
 *  The strings are byte-for-byte what buildHealthGateFragment emitted before this was factored out. */
interface ProbeStep {
  capture: string[];
  pass: string;
  failFast?: string;
}

function buildProbeStep(target: string, probe: HealthProbe): ProbeStep {
  if (probe.kind === "native") {
    return {
      capture: [`st=$(docker inspect --format '{{json .State.Health.Status}}' ${target} 2>/dev/null || echo '""')`],
      pass: `[ "$st" = '"healthy"' ]`,
      failFast: `[ "$st" = '"unhealthy"' ]`,
    };
  }
  if (probe.kind === "httpExternal") {
    // Reach a routed app by its container name over the proxy network; reach a host-port
    // app via localhost on the host network (onHost). "Reachable and serving" = any HTTP
    // response below 500: a booted app commonly answers the probe path with 404 (API root),
    // 401/403 (auth-gated), or 400 (a strict Host allow-list rejecting the container-name
    // Host header) — those must NOT fail the gate. Only a refused/timed-out connection
    // (curl → "000") or a 5xx counts as unhealthy.
    const net = probe.onHost ? "host" : PROXY_NETWORK;
    const host = probe.onHost ? "localhost" : target;
    // "https" probes over TLS; -k skips cert verification so a self-signed/internal endpoint (or a cert
    // issued for the public host, not the container name we dial) still checks. Default stays plain HTTP.
    const scheme = probe.scheme === "https" ? "https" : "http";
    const insecure = scheme === "https" ? "-k " : "";
    // Method: GET by default. HEAD MUST use -I/--head, not `-X HEAD`: with `-X HEAD` curl keeps waiting
    // for a response body a HEAD never sends, stalls to --max-time, exits non-zero and the probe reads as
    // unhealthy. Other non-GET methods pass as `-X <METHOD>`. The value is a fixed server-side allow-list
    // (GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS), so it is a safe bare token here.
    const methodArg = probe.method === "HEAD" ? "-I " : probe.method && probe.method !== "GET" ? `-X ${probe.method} ` : "";
    // Single-quote the URL so the probe path can never break out of the docker-run word
    // even if the path validation is ever loosened (defence-in-depth).
    const url = shq(`${scheme}://${host}:${probe.port}${probe.path}`);
    const maxTime = probe.timeoutSec ?? 5;
    // Default "healthy" = any code below 500 (a booted app often answers 404/401/400 on the probe path);
    // when the app pins an exact expected status, require exactly that code instead.
    const pass = probe.expectedStatus
      ? `[ "$code" = "${probe.expectedStatus}" ]`
      : `[ "$code" != "000" ] && [ "$code" -lt 500 ]`;
    // Optional response-body match: a SECOND probe fetches the body and greps for the literal needle
    // (grep -F, single-quoted → injection-safe; `--` guards a needle starting with `-`). ANDed onto the
    // status check, so the gate passes only when both hold. The status capture above is left byte-for-byte
    // unchanged (no body/stream parsing of the proven line). Empty/failed body → no match → not healthy.
    // The body probe is always a plain GET, NOT the status method: a HEAD status check has no body to grep
    // (its `-I` would make curl print headers, so a needle could match a header or a body string could never
    // match), and a non-idempotent status method (POST/PUT/…) must not be fired a second time just to read
    // the body. Scheme is kept (-k for https).
    // The body is captured first and matched only when the fetch itself succeeded: in a plain `curl | grep` pipeline the exit status is
    // grep's, so a transfer cut off after the needle arrived (curl 18/28/56) would still pass. A partial body is not a healthy answer.
    const bodyMatch = probe.responseText
      ? ` && body=$(docker run --rm --network ${net} ${HEALTH_PROBE_IMAGE} ${insecure}-s --max-time ${maxTime} ${url} 2>/dev/null) && printf '%s' "$body" | grep -qF -- ${shq(probe.responseText)}`
      : "";
    // curl prints "000" itself when it gets no answer: the fallback replaces what it printed, it is never added to it ("000000" is a number
    // below 500, and an app that answers nothing would pass).
    return {
      capture: [`code=$(docker run --rm --network ${net} ${HEALTH_PROBE_IMAGE} ${methodArg}${insecure}-s -o /dev/null -w '%{http_code}' --max-time ${maxTime} ${url} 2>/dev/null) || code=000`],
      pass: `${pass}${bodyMatch}`,
    };
  }
  // stableWait: no capture; the test is an inline inspect of the container's running state.
  return {
    capture: [],
    pass: `[ "$(docker inspect --format '{{.State.Running}}' ${target} 2>/dev/null)" = "true" ]`,
  };
}

const silentAllowed = (p: HealthProbe): boolean => p.kind === "httpExternal" && p.silentAllowed === true;

/**
 * Shell fragment (runs under `set +e`) that sets `healthy=1` iff the target container
 * passes its probe within the bounded window, else leaves it 0. Guards every probe
 * with `if` so a failed check never aborts the surrounding script.
 */
export function buildHealthGateFragment(target: string, probe: HealthProbe, t: HealthGate, nonce?: string | null): string[] {
  const lines = ["healthy=0", ...(silentAllowed(probe) ? ["silent=0"] : []), `sleep ${t.startPeriodSec}`];
  const step = buildProbeStep(target, probe);
  if (probe.kind === "stableWait") {
    // already slept the start period; require the container still Running (no retry loop).
    lines.push(`if ${step.pass}; then healthy=1; fi`);
    return lines;
  }
  lines.push(`for i in $(seq 1 ${t.retries}); do`);
  for (const c of step.capture) lines.push(`  ${c}`);
  lines.push(`  if ${step.pass}; then healthy=1; break; fi`);
  if (step.failFast) lines.push(`  if ${step.failFast}; then break; fi`); // native: fail fast on unhealthy
  if (silentAllowed(probe)) lines.push('  if [ "$code" = 000 ]; then silent=1; fi');
  lines.push(`  sleep ${t.intervalSec}`, "done");
  if (probe.kind === "httpExternal" && probe.silentAllowed !== undefined) lines.push(...healthAnswerLines(target, nonce, probe.silentAllowed)); // an older app, until its first pass
  return lines;
}

/**
 * Post-cutover SOAK watch (runs under `set +e`, INLINE on the agent after traffic switched). Re-probes the
 * now-live `target` over the soak window and sets `soak_ok=0` iff the NEW version fails SOAK_FAIL_THRESHOLD
 * consecutive probes (sustained failure), else leaves `soak_ok=1`. `fails` resets on any passing probe, so a
 * single transient blip never trips the revert, and the loop makes exactly ONE decision at its end (no
 * oscillation). Reuses the gate's probe primitive, so distroless apps are covered by the external probe image.
 */
export function buildSoakWatchFragment(target: string, probe: HealthProbe, soak: SoakWindow): string[] {
  const step = buildProbeStep(target, probe);
  const retries = soakRetries(soak);
  const lines = ["soak_ok=1", "fails=0", `for i in $(seq 1 ${retries}); do`, `  sleep ${soak.intervalSec}`];
  for (const c of step.capture) lines.push(`  ${c}`);
  lines.push(`  if ${step.pass}; then probe_ok=1; else probe_ok=0; fi`);
  // the same rule as the gate: silence alone never takes such an app back to its previous version
  if (silentAllowed(probe)) lines.push(`  if [ "$code" = 000 ] && ${steadyTest(target)}; then probe_ok=1; fi`);
  lines.push(
    `  if [ "$probe_ok" = 1 ]; then fails=0; else fails=$((fails+1)); if [ "$fails" -ge ${SOAK_FAIL_THRESHOLD} ]; then soak_ok=0; break; fi; fi`,
    "done",
  );
  return lines;
}

/**
 * After a RUNNING zero-downtime deploy is cancelled (its script SIGKILLed at any line), leave exactly ONE container of the app serving:
 *  - the previous container still runs → the new copy (`__rollout`, possibly already in the proxy's rotation by its labels) is removed;
 *  - the previous one was already stopped/removed mid-cutover and the new copy runs → the cutover is finished instead (the previous one,
 *    when still there, is kept stopped as `__prev`), never leaving the app with nothing;
 *  - neither runs but a soak's `__prev` is there → the previous container is put back and started.
 * Prints `TUGRA_CANCEL_SETTLE: <kept_previous|kept_new|restored_previous|nothing>`. Touches only the app's own three names, never a volume.
 */
export function buildRollingCancelSettleScript(app: { id: string }): string {
  const c = containerName(app);
  const r = rolloutName(app);
  const p = prevName(app);
  const running = (n: string) => `[ "$(docker inspect -f '{{.State.Running}}' ${n} 2>/dev/null)" = true ]`;
  return [
    `if ${running(c)}; then`,
    `  docker rm -f ${r} >/dev/null 2>&1 || true; echo "TUGRA_CANCEL_SETTLE: kept_previous"`,
    `elif ${running(r)}; then`,
    `  if docker inspect ${c} >/dev/null 2>&1; then docker rm -f ${p} >/dev/null 2>&1 || true; docker rename ${c} ${p} >/dev/null 2>&1 || docker rm -f ${c} >/dev/null 2>&1 || true; fi`,
    `  docker rename ${r} ${c} && echo "TUGRA_CANCEL_SETTLE: kept_new"`,
    `elif docker inspect ${p} >/dev/null 2>&1; then`,
    `  docker rm -f ${r} >/dev/null 2>&1 || true`,
    `  if docker inspect ${c} >/dev/null 2>&1; then docker start ${c} >/dev/null 2>&1 && echo "TUGRA_CANCEL_SETTLE: kept_previous"; else docker rename ${p} ${c} && docker start ${c} >/dev/null && echo "TUGRA_CANCEL_SETTLE: restored_previous"; fi`,
    `else`,
    `  docker rm -f ${r} >/dev/null 2>&1 || true; echo "TUGRA_CANCEL_SETTLE: nothing"`,
    `fi`,
  ].join("\n");
}

/**
 * Zero-downtime rolling deploy for a routed (domain) app. Builds the new image, starts
 * it under a temporary name carrying the SAME Traefik labels (so both versions serve
 * during the overlap), health-gates it, then on success removes the old container and
 * renames the new one into place (exit 0); on failure removes the new container and
 * leaves the old one serving untouched (exit 3 — auto-rollback, zero downtime).
 *
 * POST-CUTOVER SOAK (opt-in, opts.soak.windowSec > 0): instead of destroying the old container at cutover,
 * stop + rename it to `<name>__prev` and keep it for a bounded window while re-probing the NEW container. On
 * a SUSTAINED failure in that window auto-revert to __prev (exit 4 — a distinct post-cutover marker); on
 * staying healthy, GC __prev and exit 0. The whole soak/revert branch is emitted ONLY when the window is on,
 * so a soak==0 (default) deploy is byte-identical to the pre-soak success block.
 */
/**
 * Whether the rollout may keep its Traefik LB-check label once it is live. Traefik counts only 2xx/3xx on the health path as
 * up, so the label stays only when a FRESH probe right before cutover answers 2xx/3xx: the gate's own `$code` may come from an
 * early answer during boot that the app no longer gives (a live app then sat behind a 503 with a "healthy" deploy). Sets
 * `lb_up=1` to keep the label; anything else (4xx, 5xx, no answer) recreates the live container without it. The code is logged.
 */
function lbDecisionLines(rollout: string, probe: HealthProbe): string[] {
  const step = buildProbeStep(rollout, probe);
  return [
    ...step.capture.map((c) => `  ${c}`),
    `  lb_up=0; case "$code" in 2[0-9][0-9]|3[0-9][0-9]) lb_up=1;; esac`,
    `  echo "TUGRA: health path answered $code before cutover$([ "$lb_up" = 1 ] || echo '; the live container runs without the load-balancer check')"`,
  ];
}

/** What a deploy that went live says of itself: nothing was asked of the app when all the gate could see is a container that keeps running. */
const passedState = (probe: HealthProbe): "healthy" | "unverified" => (probe.kind === "stableWait" ? "unverified" : "healthy");

export function buildRollingDeployScript(
  app: AppSpec,
  version: string,
  opts: { build?: boolean; noCache?: boolean; probe: HealthProbe; soak?: SoakWindow } & HealthGate,
): string {
  const canonical = containerName(app);
  const rollout = rolloutName(app);
  const prev = prevName(app);
  const build = opts.build ?? true;
  const soakActive = (opts.soak?.windowSec ?? 0) > 0;
  const drainN = boundedInt(app.drainSec, 1, 300); // 0/null = off
  const graceN = boundedInt(app.stopGracePeriodSec, 1, 3600);
  // Drain: both containers are in Traefik's rotation while we sleep, so in-flight requests on the old one can
  // finish before it is stopped. Not a deregister — SIGTERM + the grace window is the actual shutdown.
  const drainLines = (indent: string): string[] =>
    drainN ? [`${indent}echo "TUGRA: draining ${drainN}s before removing the previous container"; sleep ${drainN}`] : [];
  // Give the rollout a Traefik LB health check so it stays out of rotation until ready
  // (only meaningful for a routed app; the external probe already gates the cutover).
  const hcPath = opts.probe.kind === "httpExternal" ? opts.probe.path : "/";
  // Only an HTTP-probed app gets the LB check: without a probe nothing says what the health path answers (a 404 at `/` would keep
  // the rollout out of rotation for good, and after the rename every request would be a 503).
  const rApp: AppSpec = { ...app, rollingHealthPath: app.domain && opts.probe.kind === "httpExternal" ? hcPath : null };
  const head = [
    "set -e",
    ...(build ? prepSteps(app, version, opts.noCache ?? false) : []),
    ...stepMark(app.markNonce, "start"),
    ...envPreludeFor(app),
    ...dbNetPreludeFor(app),
    ...certPreludeFor(app),
    ...hostBindGuardSteps(app),
    ...imageLabelSteps(runTag(app, version), { proxyLabels: app.allowProxyLabels, hubProject: hubComposeProject() }),
    ...(build ? preDeploySteps(app, version) : []),
    `docker rm -f ${rollout} 2>/dev/null || true`, // clear any stale rollout
    runContainerArgs(rApp, version, rollout, { noAliases: true }),
    // A configured soak that can never trip was dropped (resolveSoak): say so instead of silently not soaking.
    ...(opts.soak?.skippedSec
      ? [`echo "TUGRA: post-cutover soak skipped: ${opts.soak.skippedSec}s is shorter than ${SOAK_FAIL_THRESHOLD} health intervals of ${opts.soak.intervalSec}s, so it could never revert; widen the soak window or shorten the health interval"`]
      : []),
    "set +e", // the health gate must not abort the script on a failed probe
    ...diagnoseFunction(app.markNonce, { port: diagnosedPort(app, opts.probe), probeImage: HEALTH_PROBE_IMAGE }),
    ...stepMark(app.markNonce, "health"),
    ...buildHealthGateFragment(rollout, opts.probe, opts, app.markNonce),
  ];
  // Gate FAILED (pre-cutover): the old container was never touched → drop the new, keep the old, exit 3.
  const gateFailBranch = [
    "else",
    ...diagnoseCall(app.markNonce, rollout).map((l) => `  ${l}`),
    `  docker rm -f ${rollout} 2>/dev/null || true`, // old container stays; zero downtime
    `  echo "TUGRA_ROLLOUT: rolled_back"; exit 3`,
    "fi",
  ];

  if (!soakActive) {
    // Traefik's LB check (its `healthcheck.status` label is a single int, not a range) only counts 2xx/3xx
    // as UP, but the httpExternal gate accepts any code < 500 (404/401/403/400 = booted). Labels are
    // immutable across `docker rename`, so when the gate passed on a >= 400 code the renamed rollout would be
    // marked DOWN by its own check label (every request 503, deploy reported success). In that case re-create
    // the live container from `app` (NO LB-check label) instead of renaming the labelled rollout. `$code` is
    // the passing probe's status (set by the httpExternal gate fragment).
    const relabel =
      opts.probe.kind === "httpExternal"
        ? [
            ...lbDecisionLines(rollout, opts.probe),
            `  if [ "$lb_up" != 1 ]; then`,
            `    docker rm -f ${rollout} 2>/dev/null || true`,
            `    if ${runContainerArgs(app, version, canonical)}; then echo "TUGRA_ROLLOUT: healthy"; exit 0; else echo "TUGRA_ROLLOUT: relabel_failed"; exit 1; fi`,
            "  fi",
          ]
        : [];
    return fitIfFlagged(app, [
      ...head,
      `if [ "$healthy" = 1 ]; then`,
      ...aliasAttachLines(app, rollout, `docker rm -f ${rollout} 2>/dev/null || true; echo "TUGRA_ROLLOUT: alias_failed"; exit 3`),
      ...stageMark(app.markNonce, "cutover").map((l) => `  ${l}`),
      ...drainLines("  "),
      ...(graceN ? [`  docker stop -t ${graceN} ${canonical} 2>/dev/null || true`] : []),
      `  docker rm -f ${canonical} 2>/dev/null || true`,
      ...relabel,
      // Gate success on the rename actually landing — otherwise the live container keeps
      // the temp name and every lifecycle command (stop/start/logs) would miss it.
      `  if docker rename ${rollout} ${canonical}; then echo "TUGRA_ROLLOUT: ${passedState(opts.probe)}"; exit 0; else echo "TUGRA_ROLLOUT: rename_failed"; exit 1; fi`,
      ...gateFailBranch,
    ].join("\n"));
  }

  // --- Post-cutover soak path (opts.soak.windowSec > 0) --------------------------------------------------
  const soak = opts.soak!;
  // CUTOVER, soak variant: identical placement logic to the no-soak relabel/rename, but each arm FALLS
  // THROUGH to the soak watch instead of `exit 0`. The old live container has already been renamed to __prev
  // (below), so the canonical name is free for either arm. `:` is a no-op success so the else arm can fail.
  const cutover =
    opts.probe.kind === "httpExternal"
      ? [
          ...lbDecisionLines(rollout, opts.probe),
          `  if [ "$lb_up" != 1 ]; then`, // Traefik's LB check would mark it down → recreate canonical WITHOUT the LB-check label
          `    docker rm -f ${rollout} 2>/dev/null || true`,
          `    if ${runContainerArgs(app, version, canonical)}; then :; else echo "TUGRA_ROLLOUT: relabel_failed"; exit 1; fi`,
          `  else`,
          `    if docker rename ${rollout} ${canonical}; then :; else echo "TUGRA_ROLLOUT: rename_failed"; exit 1; fi`,
          `  fi`,
        ]
      : [`  if docker rename ${rollout} ${canonical}; then :; else echo "TUGRA_ROLLOUT: rename_failed"; exit 1; fi`];
  return fitIfFlagged(app, [
    ...head,
    `if [ "$healthy" = 1 ]; then`,
    ...aliasAttachLines(app, rollout, `docker rm -f ${rollout} 2>/dev/null || true; echo "TUGRA_ROLLOUT: alias_failed"; exit 3`),
    ...stageMark(app.markNonce, "cutover").map((l) => `  ${l}`),
    ...drainLines("  "),
    // RETENTION: keep the OLD container (renamed __prev, stopped) through the soak window instead of
    // destroying it, so an instant auto-revert is possible if the new version breaks after cutover.
    `  docker rm -f ${prev} 2>/dev/null || true`, // reap a __prev orphaned by a prior SIGKILLed soak
    `  docker stop${graceN ? ` -t ${graceN}` : ""} ${canonical} 2>/dev/null || true`, // graceful stop → Traefik deregisters it (no crash/oom episode)
    `  docker rename ${canonical} ${prev} 2>/dev/null || true`, // keep it, stopped (|| true: a first-ever deploy has no old container)
    // First-ever deploy guard: with no previous generation there is nothing to revert to, so waiting out the window
    // would only delay the deploy. Remember whether __prev exists and skip the watch when it does not.
    `  had_prev=0; docker inspect ${prev} >/dev/null 2>&1 && had_prev=1`,
    ...cutover,
    // POST-CUTOVER SOAK: re-probe the now-live canonical container; a SUSTAINED failure reverts to __prev.
    `  if [ "$had_prev" = 1 ]; then`,
    ...stageMark(app.markNonce, "soak").map((l) => `    ${l}`),
    soakRetries(soak) >= SOAK_FAIL_THRESHOLD
      ? `    echo "TUGRA: post-cutover soak: watching the new version for ${soak.windowSec}s; reverting automatically after ${SOAK_FAIL_THRESHOLD} consecutive failed checks"`
      : `    echo "TUGRA: post-cutover soak: watching the new version for ${soak.windowSec}s; this window is too short to trigger a revert"`,
    ...buildSoakWatchFragment(canonical, opts.probe, soak).map((l) => "    " + l),
    `  else soak_ok=1; fi`,
    `  if [ "$soak_ok" = 1 ]; then`,
    `    docker rm -f ${prev} 2>/dev/null || true`, // survived the window → drop the retained old generation
    `    echo "TUGRA_ROLLOUT: ${passedState(opts.probe)}"; exit 0`,
    `  else`,
    // AUTO-REVERT — only when we actually have a __prev to go back to. Remove the broken new FIRST (so Traefik
    // never round-robins to it), then bring __prev back; a docker start event re-registers it with the proxy's
    // docker provider (its preserved Traefik labels).
    `    if docker inspect ${prev} >/dev/null 2>&1; then`,
    ...diagnoseCall(app.markNonce, canonical).map((l) => `      ${l}`),
    `      docker stop ${canonical} 2>/dev/null || true`,
    `      docker rm -f ${canonical} 2>/dev/null || true`,
    `      if docker rename ${prev} ${canonical} && docker start ${canonical}; then echo "TUGRA_ROLLOUT: reverted"; exit 4; else echo "TUGRA_ROLLOUT: revert_failed"; exit 1; fi`,
    `    else`,
    // No previous generation to revert to (e.g. a first-ever deploy). The NEW version PASSED the health gate at
    // cutover and is the only thing we have, so KEEP it running rather than take the app fully down — exactly
    // today's no-soak outcome (a gate-passed version that later degrades is a monitoring concern). The marker
    // records that the soak tripped but could not revert.
    ...diagnoseCall(app.markNonce, canonical).map((l) => `      ${l}`),
    `      echo "TUGRA_ROLLOUT: soak_failed_no_prev"; exit 0`,
    `    fi`,
    `  fi`,
    ...gateFailBranch,
  ].join("\n"));
}

/**
 * Recreate deploy with a health gate + auto-rollback for apps that CANNOT run two
 * containers at once (host-port, custom `--network`/`--name`/`-p`, named volumes, or an
 * explicit RECREATE strategy). Builds the new image, stops the old container, starts the
 * new one under the SAME canonical name, then health-gates it. On success exit 0. On
 * failure it removes the unhealthy new container and — if a previous good image exists —
 * re-runs that image under the canonical name (exit 3, app back on the previous version);
 * with no previous version, or if the rollback re-run itself fails, it exits non-zero so
 * the app is honestly reported FAILED (never a false "kept the previous version").
 *
 * Unlike rolling this has a brief downtime window (old removed before new is gated), which
 * is unavoidable when a temporary overlapping container is impossible.
 */
export function buildRecreateDeployScript(
  app: AppSpec,
  version: string,
  opts: { build?: boolean; noCache?: boolean; prevVersion?: string | null; prevCommit?: string | null; probe: HealthProbe } & HealthGate,
): string {
  const canonical = containerName(app);
  const build = opts.build ?? true;
  // prevVersion is the previous successful deployment id → its retained image is
  // runTag(app, prevVersion). Re-run it (no rebuild) to restore service.
  // The rollback runs the PREVIOUS image, so SOURCE_COMMIT must be the previous commit (literal, hex-validated) or
  // absent - never the `${TUGRA_C:+...}` expansion, which would read the NEW clone's SHA recorded earlier in this script.
  const prevSha = opts.prevCommit && /^[0-9a-f]{7,64}$/.test(opts.prevCommit) ? opts.prevCommit : null;
  const prevApp: AppSpec = { ...app, sourceCommit: prevSha, sourceCommitMode: prevSha ? app.sourceCommitMode : "OFF" };
  const rollback = opts.prevVersion
    ? `  if ${runContainerArgs(prevApp, opts.prevVersion, canonical)}; then echo "TUGRA_ROLLOUT: rolled_back"; exit 3; else echo "TUGRA_ROLLOUT: rollback_failed"; exit 1; fi`
    : `  echo "TUGRA_ROLLOUT: failed"; exit 1`;
  return fitIfFlagged(app, [
    "set -e",
    ...(build ? prepSteps(app, version, opts.noCache ?? false) : []),
    ...stepMark(app.markNonce, "start"),
    ...envPreludeFor(app),
    ...dbNetPreludeFor(app),
    ...certPreludeFor(app),
    ...hostBindGuardSteps(app),
    ...imageLabelSteps(runTag(app, version), { proxyLabels: app.allowProxyLabels, hubProject: hubComposeProject() }),
    ...(build ? preDeploySteps(app, version) : []),
    ...gracefulStopLines(app, canonical),
    `docker rm -f ${canonical} 2>/dev/null || true`, // stop old (brief downtime begins)
    "set +e", // from here a start/health failure must reach the rollback branch, not abort
    ...diagnoseFunction(app.markNonce, { port: diagnosedPort(app, opts.probe), probeImage: HEALTH_PROBE_IMAGE }),
    // Guard the start itself: a `docker run` rejected by the daemon (port clash, bad mount,
    // invalid flag, memory below Docker's minimum) must fall through to rollback — under a
    // bare `set -e` it would abort the script and leave the app down with the old container
    // already removed and the previous image never restored.
    `if ${runContainerArgs(app, version, canonical)}; then`,
    ...[...stepMark(app.markNonce, "health"), ...buildHealthGateFragment(canonical, opts.probe, opts, app.markNonce)].map((l) => "  " + l),
    "else",
    "  healthy=0", // new container failed to even start → treat as unhealthy
    "fi",
    `if [ "$healthy" = 1 ]; then`,
    `  echo "TUGRA_ROLLOUT: ${passedState(opts.probe)}"; exit 0`,
    "else",
    ...diagnoseCall(app.markNonce, canonical).map((l) => `  ${l}`),
    `  docker rm -f ${canonical} 2>/dev/null || true`, // drop the unhealthy/failed new container
    rollback,
    "fi",
  ].join("\n"));
}

/** Remove a versioned image by deriving its tag from the deployment id. */
export function buildImageRemoveScript(app: { id: string }, version: string): string {
  return `docker rmi ${runTag(app, version)} 2>/dev/null || true`;
}

/** Remove ALL of an app's locally-stored image tags (`tugra_<appId>:*`) — used on delete when the operator
 *  opts to reclaim image disk. Scoped by a reference filter to the app's OWN tag namespace, so it never
 *  touches another app's image, a shared/base image, or anything via a bare `docker images` wildcard. Each TAG
 *  is removed on its own, never forced and never by image id: an in-place takeover keeps the exact image it
 *  runs with a pin (a created, never started container of it), and a forced removal by id would delete that
 *  image with all its other tags (the pin does not stop `-f`). Plain `docker rmi <tag>` only drops the name when
 *  the image has other tags and refuses the last name of an image a container still uses; a refusal is swallowed,
 *  and an empty match does nothing. */
export function buildAppImagesRemoveScript(app: { id: string }): string {
  const ref = `${containerName(app)}:*`;
  return `for t in $(docker images --filter=reference=${shq(ref)} --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | sort -u); do docker rmi "$t" >/dev/null 2>&1 || true; done`;
}

/** Remove an image by its exact stored tag — a rollback records the TARGET's tag, not its own
 *  deployment id, so pruning must key off the recorded tag rather than reconstruct it. */
/** Remove one or more of an app's OWN image tags (keep-N pruning / teardown). Every tag must sit in the app's
 *  `tugra_<id>:` namespace — as a bare local tag, or as the trailing segment of a registry ref
 *  (`<host>/<ns>/tugra_<id>:<v>`) — so a tampered DB row can never `rmi` an arbitrary image. No `-f`: plain
 *  `docker rmi` refuses to drop the last tag of an image a running container still uses (a free safety net),
 *  and an already-absent tag is a no-op, so retrying is idempotent. Exits non-zero ONLY when a tag that was
 *  present failed to remove, so the caller can gate on success. */
export function buildImageRemoveScriptForTags(
  appId: string,
  tags: Array<string | null | undefined>,
  ownedVersions?: ReadonlySet<string>,
): string {
  const seg = `${containerName({ id: appId })}:`; // tugra_<id>:
  // An app with a CUSTOM pushed name (Application.pushImageName) has refs outside the `tugra_<id>:` namespace.
  // Those are accepted ONLY when the caller passes the app's own deployment ids AND the tag's version (the part
  // after the last ":") is one of them: versions are Tugra-generated cuids, so `nginx:latest`, a foreign repo and a
  // tampered row can never match. The repo part is charset-checked as well (it is shq'd regardless).
  const ownedCustom = (t: string): boolean => {
    if (!ownedVersions) return false;
    const i = t.lastIndexOf(":");
    if (i < 0 || i < t.lastIndexOf("/")) return false;
    return ownedVersions.has(t.slice(i + 1)) && /^[a-z0-9][a-z0-9._\/:-]*$/.test(t.slice(0, i));
  };
  const uniq = [
    ...new Set(tags.filter((t): t is string => !!t && (t.startsWith(seg) || t.includes(`/${seg}`) || ownedCustom(t)))),
  ];
  if (uniq.length === 0) return "exit 0";
  // Try the rmi; treat ONLY an explicit "No such image" as success (the tag is already gone → idempotent).
  // Any other failure — the daemon is down/unreachable, a permission error, or the image is in use by a
  // running container (rmi has no -f) — sets rc=1 so the caller does NOT forget a tag whose image is still
  // on disk. (A plain `docker image inspect` existence test can't tell "absent" from "daemon down".)
  // A tag whose image any container (running or stopped) uses is never removed: `docker rmi` of one of several names of an
  // in-use image succeeds and leaves the container pointing at a name that no longer exists (rollback/recreate then
  // find no image). Kept and reported as not removed (rc=1), so the caller keeps its record and retries later.
  const lines = uniq.map(
    (t) =>
      `if [ -n "$(docker ps -aq --filter ancestor=${shq(t)} 2>/dev/null)" ]; then rc=1; ` +
      `elif ! out=$(docker rmi ${shq(t)} 2>&1); then printf %s "$out" | grep -qi 'no such image' || rc=1; fi`,
  );
  return `rc=0\n${lines.join("\n")}\nexit $rc`;
}

/**
 * The arguments of the agent's `images.remove` catalog operation (protocol v3) for buildImageRemoveScriptForTags's inputs: the agent filters and
 * builds that very script (agent/internal/opcatalog, held to packages/shared/fixtures/op-images-remove.json). null when the input cannot travel
 * as an operation (an app id outside its shape, a tag or version with a comma: the list separator), so the caller sends the signed script.
 */
export function imageRemoveOpArgs(appId: string, tags: Array<string | null | undefined>, ownedVersions?: ReadonlySet<string>): Record<string, string> | null {
  if (!/^[a-z0-9]{1,64}$/.test(appId)) return null;
  const list = tags.filter((t): t is string => !!t);
  const owned = [...(ownedVersions ?? [])];
  if ([...list, ...owned].some((v) => v.includes(",") || v === "")) return null;
  return { appId, tags: list.join(","), owned: owned.join(",") };
}

export const PROXY_DNS_ENV_DIR = "/etc/tugra/proxy";
export const PROXY_DNS_ENV_PATH = `${PROXY_DNS_ENV_DIR}/dns.env`;

// Traffic Analytics: host dir the proxy writes its JSON access log into (bind-mounted at the in-container
// dir below) so the agent can read the file. Only mounted/created when the server's analytics flag is ON.
export const PROXY_ACCESSLOG_DIR = "/etc/tugra/proxy-logs";
export const PROXY_ACCESSLOG_CONTAINER_DIR = "/var/log/traefik";
export const PROXY_ACCESSLOG_FILE = `${PROXY_ACCESSLOG_CONTAINER_DIR}/access.json`;
// The ONLY access-log fields kept (Traefik v3 static config). Everything else — notably every request/response
// header except the two in PROXY_ACCESSLOG_HEADERS — stays dropped by default, and query strings are stripped
// from RequestPath (Traefik keeps them unless fields.queryparameters is dropped too) — privacy: no
// cookies/tokens/?token=... on disk. The two kept headers (User-Agent, Referer) ARE written raw to the host
// access log, so that log is root-only (see proxyAccessLogDirSteps) and size-rotated; only the agent's
// locally computed aggregates ever leave the host.
export const PROXY_ACCESSLOG_FIELDS = [
  "ClientHost",
  "RequestHost",
  "RequestPath",
  "RequestMethod",
  "DownstreamStatus",
  "DownstreamContentSize",
  "Duration",
  "StartUTC",
  "RouterName",
  "EntryPointName",
] as const;

// The ONLY request headers kept. They are written (raw) to the on-host, root-only (0700 dir / 0600 file),
// size-rotated access log and processed
// LOCALLY by the agent (browser/OS/device/bot and referrer host); they are never forwarded anywhere —
// only the agent's aggregates leave the host. Cookie / Authorization / everything else stays dropped.
export const PROXY_ACCESSLOG_HEADERS = ["User-Agent", "Referer"] as const;

/** Traefik v3 static flags that turn on the field-minimal JSON access log. Shared by the classic and swarm proxies. */
export function proxyAccessLogFlags(): string[] {
  return [
    "--accesslog=true",
    "--accesslog.format=json",
    `--accesslog.filepath=${PROXY_ACCESSLOG_FILE}`,
    "--accesslog.fields.defaultmode=drop",
    // Separate switch from fields.defaultmode: query parameters default to KEEP, which would leave
    // `?token=...` in RequestPath and make path cardinality unbounded.
    "--accesslog.fields.queryparameters.defaultmode=drop",
    ...PROXY_ACCESSLOG_FIELDS.map((f) => `--accesslog.fields.names.${f}=keep`),
    // Headers: drop all, keep exactly the allow-list above (never forwarded; read locally by the agent).
    "--accesslog.fields.headers.defaultmode=drop",
    ...PROXY_ACCESSLOG_HEADERS.map((h) => `--accesslog.fields.headers.names.${h}=keep`),
  ];
}

// Traefik never rotates its access log and the container log driver does not see the file. The size bound is NOT a host logrotate
// drop-in: the script below runs inside the agent's container, which has no logrotate and whose /etc/logrotate.d is not the host's,
// so such a file could never be installed. The agent, the only reader of the file (agent/internal/traffic/rotate.go), rotates it
// itself: at 50 MB it copies the fully read log to access.json.1.gz (three copies kept) and truncates it in place.

/**
 * Shell lines that create the access-log dir and lock it down BEFORE the proxy starts: the raw User-Agent and
 * Referer URL (path/query) land in access.json, so dir 0700 + file 0600 (root only; the agent reads it as root
 * in its container). The file is pre-created so Traefik appends to it instead of creating it with its default
 * (group/world-readable) mode; the agent's rotated .gz copies are written 0600, and the 0700 dir keeps them root-only as well. Idempotent: also tightens a dir/file from an older install.
 */
export function proxyAccessLogDirSteps(): string[] {
  return [
    `mkdir -p ${PROXY_ACCESSLOG_DIR}`,
    `chmod 700 ${PROXY_ACCESSLOG_DIR}`,
    `touch ${PROXY_ACCESSLOG_DIR}/access.json && chmod 600 ${PROXY_ACCESSLOG_DIR}/access.json`,
    `chmod 600 ${PROXY_ACCESSLOG_DIR}/access.json.* 2>/dev/null || true`,
  ];
}

/** Remove the access log (it holds client IPs) and its rotated copies. Run after Traffic Analytics is turned OFF. */
export function buildProxyAccessLogCleanupScript(): string {
  return `rm -f ${PROXY_ACCESSLOG_DIR}/access.json ${PROXY_ACCESSLOG_DIR}/access.json.*`;
}

/** Key types the proxy may ask Let's Encrypt for. EC384 unless the operator chose RSA4096 (ACME_KEY_TYPE). */
export type AcmeKeyType = "EC384" | "RSA4096";
export const acmeKeyTypeOf = (v: string | null | undefined): AcmeKeyType => (v?.trim() === "RSA4096" ? "RSA4096" : "EC384");

export interface ProxySetupOpts {
  acmeEmail?: string | null;
  acmeKeyType?: AcmeKeyType | null;
  dnsProvider?: string | null;
  dnsCreds?: Record<string, string> | null;
  bind?: string | null;
  // Traffic Analytics: when true the proxy writes a JSON access log to PROXY_ACCESSLOG_DIR on the host.
  // Default (undefined/false) emits none of it — the script is byte-identical to before.
  accessLog?: boolean;
  // Panel-TLS (DİLİM 1): object => (re)write the panel router file; null => remove it; undefined => leave it.
  //   domain null + ipRoute => the host-less http://<ip>/ panel of a plain install; `also` = extra hosts served at the
  //   same time (the old host while a domain change is verified).
  //   agentHosts / agentIp = grace routing of the agent path on an old address; ipTls = the :443 self-signed certificate.
  panel?: PanelProxyConfig | null;
  // Explicit operator "recreate" (Start / Restart / traffic-analytics toggle / panel-apply): omit the reconcile
  // gate and ALWAYS rm+run, regardless of the on-host hash. The ordinary domained-deploy path leaves this false,
  // so an unchanged proxy is a zero-drop no-op. `force` is NOT a hashed input — it never changes the label.
  force?: boolean;
  // The Cloudflare lock's files for this server (origin-lock-labels.ts): written in place before the gate, only when their content
  // differs, so a change of Cloudflare's ranges never recreates the proxy. undefined = leave them as they are. Not hashed.
  originLock?: OriginLockFiles;
}

/** Normalize the proxy opts to EXACTLY the values the script renders — shared by {@link buildProxySetupScript}
 *  (to render) and {@link proxyConfigHash} (to hash), so the running container's confighash label can never
 *  disagree with what was actually launched. */
function resolveProxyRender(opts: ProxySetupOpts) {
  // The panel path takes a REAL email or none at all (no admin@example.com fallback — Let's Encrypt rejects it; a
  // blank email just leaves the resolver without a contact); the classic app path keeps the fallback so existing
  // http deploys never break.
  const email: string | undefined = opts.panel ? optionalAcmeEmail(opts.acmeEmail) : opts.acmeEmail || "admin@example.com";
  const dns =
    opts.dnsProvider && opts.dnsCreds && Object.keys(opts.dnsCreds).length > 0
      ? { provider: opts.dnsProvider, creds: opts.dnsCreds }
      : null;
  // How the proxy binds the host's :80/:443, so Tugra can share a box that already runs something on those
  // ports (e.g. CloudPanel's nginx):
  //  - "public" (default): publish on all interfaces — unchanged behavior.
  //  - "loopback": publish on 127.0.0.1 only — reachable through a front proxy on the box, not from outside.
  //  - "none": publish nothing — reachable only on the tugra-proxy docker network (Cloudflare tunnel).
  const bind = opts.bind === "loopback" || opts.bind === "none" ? opts.bind : "public";
  const accessLog = opts.accessLog === true;
  // httpOnly when the proxy publishes no host ports (CF tunnel terminates TLS).
  const panelHttpOnly = bind === "none";
  // The resolver buildPanelRouterYaml actually renders: "le-dns" only when explicitly requested, else "le".
  const panelResolver: PanelResolver = opts.panel?.resolver === "le-dns" ? "le-dns" : "le";
  const keyType = acmeKeyTypeOf(opts.acmeKeyType);
  return { email, dns, bind, accessLog, panelHttpOnly, panelResolver, keyType };
}

/** The exact pre-image the proxy confighash is computed over — the normalized proxy-LEVEL values the script
 *  renders, and nothing else. Exported so a test can prove PROXY_IMAGE + PROXY_SETUP_VERSION are folded in and
 *  the plaintext DNS token never is (creds enter only as a sha of their env-file body). It carries NO per-app
 *  input (no app id, container name or router/service label) — those hot-reload via Traefik's docker + file
 *  providers with no recreate, which is the whole reason the recreate can become conditional. */
export function proxyConfigPreimage(opts: ProxySetupOpts = {}): string {
  const r = resolveProxyRender(opts);
  const dnsPart = r.dns
    ? `dns=${r.dns.provider}:${createHash("sha256").update(dnsCredsB64(r.dns.creds)).digest("hex")}`
    : "dns=none";
  const panelPart = opts.panel
    ? `panel=${opts.panel.domain ?? "-"}:${r.panelResolver}:${r.panelHttpOnly ? "http" : "tls"}` +
      // Only added when used, so a pre-existing single-domain proxy keeps its hash (no needless recreate on upgrade).
      (opts.panel.also?.length ? `:also=${opts.panel.also.join(",")}` : "") +
      (opts.panel.ipRoute ? ":ip" : "")
    : "panel=none";
  // NOT folded into the hash: the agent grace routes (agentHosts / agentIp) and the IP certificate. They live in the
  // dynamic router file + cert files, which Traefik hot-reloads: a grace starting or ending (unattended, on a straggler's
  // report or at expiry) must never recreate the proxy and drop every routed app. The reconcile gate rewrites those
  // files in place instead (see hotPanelWriteSteps).
  return [
    `v=${PROXY_SETUP_VERSION}`,
    `img=${PROXY_IMAGE}`,
    `email=${r.email ?? ""}`,
    `bind=${r.bind}`,
    `net=${PROXY_NETWORK}`,
    dnsPart,
    panelPart,
    `access=${r.accessLog ? "1" : "0"}`,
    // Only the operator's own choice is hashed: the EC384 default must not recreate every proxy that was made before it.
    ...(r.keyType === "EC384" ? [] : [`key=${r.keyType}`]),
  ].join("|");
}

/** The resolved proxy-LEVEL config hash (sha256, 12 hex) stamped on the running Traefik container as
 *  {@link PROXY_CONFIGHASH_LABEL}. See {@link proxyConfigPreimage} for exactly what it folds (and excludes). */
export function proxyConfigHash(opts: ProxySetupOpts = {}): string {
  return createHash("sha256").update(proxyConfigPreimage(opts)).digest("hex").slice(0, 12);
}

/**
 * Idempotent, SELF-RECONCILING setup of the Traefik proxy on a server: always a Let's Encrypt HTTP-01 resolver
 * `le`, and — when the server has DNS-01 creds — a second `le-dns` resolver for wildcard certificates. The DNS
 * provider credentials are written to a 0600 --env-file (never `-e`/argv), so they never appear on the process
 * list.
 *
 * Reconcile gate (unless `force`): the running container's PROXY_CONFIGHASH_LABEL is compared to the DESIRED
 * hash of the resolved proxy-level config. When it matches AND the container is running, the script is a clean
 * no-op (`exit 0`) that touches nothing on the host — app routes keep hot-reloading via Traefik's docker + file
 * providers, so a deploy whose proxy flags did not change never drops the edge. On any mismatch — a changed
 * proxy flag, an absent container, or a non-running one (exited/dead/crash-loop) — it falls through and
 * recreates (self-heal). `force` omits the gate for an explicit operator recreate (always rm+run).
 */
export function buildProxySetupScript(opts: ProxySetupOpts = {}): string {
  const { email, dns, bind, accessLog, panelHttpOnly, panelResolver, keyType } = resolveProxyRender(opts);
  const hash = proxyConfigHash(opts);

  const portPublish =
    bind === "none" ? [] : [bind === "loopback" ? "-p 127.0.0.1:80:80 -p 127.0.0.1:443:443" : "-p 80:80 -p 443:443"];

  const runArgs = [
    `docker run -d --name ${PROXY_NAME} --restart unless-stopped`,
    LOG_ROTATION_ARGS,
    // Stamp the resolved proxy-level config hash so the NEXT deploy's reconcile gate can skip an unchanged proxy.
    `--label ${PROXY_CONFIGHASH_LABEL}=${shq(hash)}`,
    // The proxy's fixed address on a fixed proxy network (proxy-network.ts); empty on an older network, which keeps working as it did.
    `--network ${PROXY_NETWORK} $TUGRA_PROXY_IP_ARG`,
    ...portPublish,
    "-v /var/run/docker.sock:/var/run/docker.sock:ro",
    "-v /etc/tugra/letsencrypt:/letsencrypt",
    // Panel (+ future dynamic) routers live here, read-only, hot-reloaded by the file provider below.
    `-v ${PROXY_DYNAMIC_DIR}:/dynamic:ro`,
    ...(accessLog ? [`-v ${PROXY_ACCESSLOG_DIR}:${PROXY_ACCESSLOG_CONTAINER_DIR}`] : []),
    // DNS creds via a 0600 env-file, never -e — kept off the process list / docker inspect.
    ...(dns ? [`--env-file ${PROXY_DNS_ENV_PATH}`] : []),
    PROXY_IMAGE,
    // Trust-wedge: no phone-home. Traefik checks upstream for a new version + sends anonymous usage by
    // default; both off so a fresh proxy makes zero outbound calls of its own.
    "--global.checknewversion=false",
    "--global.sendanonymoususage=false",
    "--providers.docker=true",
    "--providers.docker.exposedbydefault=false",
    // Deterministic backend selection: a container on >1 network (compose default + tugra-proxy, db/app nets)
    // otherwise lets Traefik pick ANY of its IPs, and the one it picks may be on a network Traefik is not on
    // (every request then hangs). The proxy network is the only one Traefik is guaranteed to share.
    `--providers.docker.network=${PROXY_NETWORK}`,
    // File provider for the panel router. ALWAYS on (even without a panel) so ANY recreate path keeps an
    // already-written panel.yml; apps keep routing via docker labels.
    "--providers.file.directory=/dynamic",
    "--providers.file.watch=true",
    "--entrypoints.web.address=:80",
    "--entrypoints.websecure.address=:443",
    ...(accessLog ? proxyAccessLogFlags() : []),
    ...(email ? [`--certificatesresolvers.le.acme.email=${shq(email)}`] : []),
    "--certificatesresolvers.le.acme.storage=/letsencrypt/acme.json",
    // The key type of NEW certificates only: Traefik renews a certificate with the key it already has (RSA 4096 for those issued before
    // this flag). The EC384 default is not in the config hash, so an update never restarts every proxy of the fleet at once.
    `--certificatesresolvers.le.acme.keytype=${keyType}`,
    "--certificatesresolvers.le.acme.httpchallenge=true",
    "--certificatesresolvers.le.acme.httpchallenge.entrypoint=web",
    // Wildcard cert via DNS-01 — separate ACME storage from the HTTP-01 resolver.
    ...(dns
      ? [
          ...(email ? [`--certificatesresolvers.le-dns.acme.email=${shq(email)}`] : []),
          "--certificatesresolvers.le-dns.acme.storage=/letsencrypt/acme-dns.json",
          `--certificatesresolvers.le-dns.acme.keytype=${keyType}`,
          "--certificatesresolvers.le-dns.acme.dnschallenge=true",
          `--certificatesresolvers.le-dns.acme.dnschallenge.provider=${shq(dns.provider)}`,
        ]
      : []),
  ].join(" ");

  // Panel router file: object => atomic write (tmp+mv INSIDE the mounted dir so fsnotify fires); null =>
  // remove; undefined => leave untouched.
  const panelYaml = (p: PanelProxyConfig) =>
    buildPanelRouterYaml({
      domain: p.domain,
      resolver: panelResolver,
      httpOnly: panelHttpOnly,
      also: p.also,
      ipRoute: p.ipRoute,
      agentHosts: p.agentHosts,
      agentIp: p.agentIp,
      ipTls: p.ipTls,
    });
  const panelWriteSteps =
    opts.panel === undefined
      ? []
      : opts.panel === null
        ? [`rm -f ${PROXY_DYNAMIC_DIR}/${PANEL_FILE}`]
        : [
            // The certificate files first: the router file references them and Traefik reads both on its first load.
            ...(opts.panel.ipTls && !panelHttpOnly ? ipTlsWriteSteps(opts.panel.ipTls) : []),
            `printf %s ${shq(b64(panelYaml(opts.panel)))} | base64 -d > ${PROXY_DYNAMIC_DIR}/.${PANEL_FILE}.tmp`,
            `mv ${PROXY_DYNAMIC_DIR}/.${PANEL_FILE}.tmp ${PROXY_DYNAMIC_DIR}/${PANEL_FILE}`,
          ];
  // When a panel is configured Traefik must join the dedicated tugra-panel network (attachment is lost on
  // every recreate, so it is re-done here); fail loudly if the network is missing or the attach didn't take.
  const panelConnectSteps = opts.panel
    ? [
        `docker network inspect ${PANEL_NETWORK} >/dev/null 2>&1 || { echo "${PANEL_NETWORK} network missing - run: docker compose up -d" >&2; exit 1; }`,
        `docker network connect ${PANEL_NETWORK} ${PROXY_NAME} 2>/dev/null || true`,
        `docker inspect -f '{{json .NetworkSettings.Networks}}' ${PROXY_NAME} | grep -q ${PANEL_NETWORK} || { echo "proxy failed to attach to ${PANEL_NETWORK}" >&2; exit 1; }`,
      ]
    : [];

  // Reconcile gate (skipped when `force`): compare the running proxy's stamped hash + state to DESIRED, and
  // skip (zero drop) ONLY when the hash matches AND it is running. Self-heal is inherent: absent ⇒ CUR="" &
  // STATE=absent ⇒ recreate; exited/dead/restarting(crash-loop) ⇒ STATE!=running ⇒ recreate — regardless of the
  // hash. Traefik carries no HEALTHCHECK, so .State.Status==running IS the health signal. The `|| echo` guards
  // keep `set -e` from aborting on a missing container.
  const gate = opts.force
    ? []
    : [
        `DESIRED=${shq(hash)}`,
        `CUR=$(docker inspect -f '{{index .Config.Labels "${PROXY_CONFIGHASH_LABEL}"}}' ${PROXY_NAME} 2>/dev/null || echo "")`,
        `STATE=$(docker inspect -f '{{.State.Status}}' ${PROXY_NAME} 2>/dev/null || echo absent)`,
        // Up to date: only the hot-reloaded panel files (grace routes, IP certificate) may still need to change — written in
        // place, and only when their content differs, so the proxy is never recreated for them.
        ...(opts.panel
          ? [
              `if [ "$CUR" = "$DESIRED" ] && [ "$STATE" = "running" ]; then`,
              ...hotPanelWriteSteps(opts.panel, panelHttpOnly, panelYaml(opts.panel)).map((l) => `  ${l}`),
              `  echo "${PROXY_NAME} up to date ($DESIRED)"; exit 0; fi`,
            ]
          : [`if [ "$CUR" = "$DESIRED" ] && [ "$STATE" = "running" ]; then echo "${PROXY_NAME} up to date ($DESIRED)"; exit 0; fi`]),
      ];

  // Everything that TOUCHES the host — the destructive container replace, the acme / dns-env-file / panel /
  // access-log writes, the `docker run`, and the panel network (re)attach — lives below the gate, so a skipped
  // reconcile is a pure no-op (zero edge drop, zero host churn).
  const recreate = [
    `docker rm -f ${PROXY_NAME} 2>/dev/null || true`,
    `mkdir -p ${PROXY_DYNAMIC_DIR}`,
    ...(accessLog ? proxyAccessLogDirSteps() : []),
    "mkdir -p /etc/tugra/letsencrypt && touch /etc/tugra/letsencrypt/acme.json && chmod 600 /etc/tugra/letsencrypt/acme.json",
    ...(dns
      ? [
          "touch /etc/tugra/letsencrypt/acme-dns.json && chmod 600 /etc/tugra/letsencrypt/acme-dns.json",
          `mkdir -p ${PROXY_DNS_ENV_DIR}`,
          `printf %s ${shq(dnsCredsB64(dns.creds))} | base64 -d > ${PROXY_DNS_ENV_PATH}`,
          `chmod 600 ${PROXY_DNS_ENV_PATH}`,
        ]
      : []),
    ...panelWriteSteps,
    // Arm a failure-cleanup around container creation: if any step AFTER `docker run` (e.g. the panel-network
    // attach) fails, remove the freshly-created container so it can't linger RUNNING carrying the success
    // confighash — otherwise the next reconcile's gate would see hash-match + running and skip it forever,
    // never completing the attach (a self-heal hole). Disarmed once every post-run step has succeeded.
    `trap 'rc=$?; if [ "$rc" -ne 0 ]; then docker rm -f ${PROXY_NAME} >/dev/null 2>&1 || true; fi' EXIT`,
    ...proxyIpArgLines(),
    runArgs,
    ...panelConnectSteps,
    "trap - EXIT",
  ];

  return [
    "set -e",
    // Idempotent + harmless whether or not we recreate, so it can sit before the gate. A missing network is created on the fixed
    // subnet; an existing one is never touched (proxy-network.ts).
    ...proxyNetworkEnsureLines(),
    // The Cloudflare lock's files: in place and only when changed, before the gate, so they are current whether or not the proxy is
    // recreated (a locked app's router names them; without them it is not served).
    ...(opts.originLock ? originLockWriteSteps(opts.originLock) : []),
    ...gate,
    ...recreate,
  ].join("\n");
}

/** Write `body` to `dest` atomically and ONLY when it differs from what is there (an unchanged file must not make Traefik reload). */
function writeIfChanged(dest: string, body: string, umask: string): string {
  const tmp = `${dest.replace(/[^/]+$/, ".$&")}.tmp`;
  return `( umask ${umask}; printf %s ${shq(b64(body))} | base64 -d > ${tmp} && { cmp -s ${tmp} ${dest} && rm -f ${tmp} || mv ${tmp} ${dest}; } )`;
}

/** A per-app origin-lock file name the steps below may write or keep (the hub renders them from cuid app ids; anything else is skipped). */
const ORIGIN_LOCK_APP_FILE_RE = new RegExp(`^${ORIGIN_LOCK_APP_FILE_PREFIX}[A-Za-z0-9_-]+\\.yml$`);

/**
 * Writes the Cloudflare lock's files into the proxy's /dynamic in place (the file provider watches it, so the new ranges apply at once
 * and nothing restarts), each only when its content differs, and removes the per-app files nothing uses any more (a lock switched off, an app
 * moved away). "Uses" is read from the server, not only from the settings: a container keeps the labels it was started with, so after a
 * settings change its router still names the old file until a deploy replaces it, and a router whose file is gone answers every visitor 404.
 * A file is therefore removed only when no container names it (stopped ones count: a failed deploy starts the previous one again), and none
 * is removed when the containers cannot be listed. The proxy may be up or not: the directory is the host's.
 */
export function originLockWriteSteps(files: OriginLockFiles): string[] {
  const apps = files.apps.filter((f) => ORIGIN_LOCK_APP_FILE_RE.test(f.name));
  const keep = [...new Set([...apps.map((f) => f.name), ...(files.keep ?? [])])].filter((n) => ORIGIN_LOCK_APP_FILE_RE.test(n));
  return [
    `mkdir -p ${PROXY_DYNAMIC_DIR}`,
    writeIfChanged(`${PROXY_DYNAMIC_DIR}/${ORIGIN_LOCK_SHARED_FILE}`, files.shared, "022"),
    ...apps.map((f) => writeIfChanged(`${PROXY_DYNAMIC_DIR}/${f.name}`, f.body, "022")),
    `if __olk_used=$(docker ps -a --no-trunc --format '{{.Labels}}' 2>/dev/null); then`,
    `  for f in ${PROXY_DYNAMIC_DIR}/${ORIGIN_LOCK_APP_FILE_PREFIX}*.yml; do`,
    `    [ -e "$f" ] || continue`,
    `    case "\${f##*/}" in ${[...keep, "''"].join("|")}) continue ;; esac`,
    // a file stays while any container still names one of its definitions (the allowlist or the TLS option)
    `    __olk_n="\${f##*/}"; __olk_n="\${__olk_n%.yml}"`,
    `    case "$__olk_used" in *"$__olk_n-ip@file"*|*"$__olk_n-aop@file"*) ;; *) rm -f "$f" ;; esac`,
    `  done`,
    `fi`,
  ];
}

/** The origin-lock files alone, for a refresh that must not touch the proxy container (a release with new Cloudflare ranges). */
export function buildOriginLockFilesScript(files: OriginLockFiles): string {
  return ["set -e", ...originLockWriteSteps(files)].join("\n");
}

/** The in-place (no recreate) refresh of the panel's dynamic files, run when the proxy is already up to date. */
function hotPanelWriteSteps(panel: PanelProxyConfig, httpOnly: boolean, yaml: string): string[] {
  const d = IP_TLS_HOST_DIR;
  return [
    `mkdir -p ${PROXY_DYNAMIC_DIR}`,
    ...(panel.ipTls && !httpOnly
      ? [`mkdir -p ${d}`, writeIfChanged(`${d}/key.pem`, panel.ipTls.keyPem, "077"), writeIfChanged(`${d}/cert.pem`, panel.ipTls.certPem, "022")]
      : []),
    writeIfChanged(`${PROXY_DYNAMIC_DIR}/${PANEL_FILE}`, yaml, "022"),
  ];
}

/** Write the IP-mode certificate + key next to the router file: 0600 key (umask), atomic (tmp + mv) so Traefik never reads half a PEM. */
function ipTlsWriteSteps(m: { certPem: string; keyPem: string }): string[] {
  const d = IP_TLS_HOST_DIR;
  return [
    `mkdir -p ${d}`,
    `( umask 077; printf %s ${shq(b64(m.keyPem))} | base64 -d > ${d}/.key.pem.tmp && mv ${d}/.key.pem.tmp ${d}/key.pem )`,
    `( umask 022; printf %s ${shq(b64(m.certPem))} | base64 -d > ${d}/.cert.pem.tmp && mv ${d}/.cert.pem.tmp ${d}/cert.pem )`,
  ];
}

/**
 * Just (re)write or remove the panel router file — for a hot-reload re-apply that must NOT recreate the
 * proxy (no app downtime). The file provider picks the change up via --providers.file.watch.
 */
export function buildPanelRouterWriteScript(panel: (PanelProxyConfig & { httpOnly?: boolean }) | null): string {
  if (panel === null) {
    return ["set -e", `rm -f ${PROXY_DYNAMIC_DIR}/${PANEL_FILE}`].join("\n");
  }
  return [
    "set -e",
    `mkdir -p ${PROXY_DYNAMIC_DIR}`,
    ...(panel.ipTls && !panel.httpOnly ? ipTlsWriteSteps(panel.ipTls) : []),
    `printf %s ${shq(b64(buildPanelRouterYaml(panel)))} | base64 -d > ${PROXY_DYNAMIC_DIR}/.${PANEL_FILE}.tmp`,
    `mv ${PROXY_DYNAMIC_DIR}/.${PANEL_FILE}.tmp ${PROXY_DYNAMIC_DIR}/${PANEL_FILE}`,
  ].join("\n");
}

/** Stop the Traefik proxy container. */
export function buildProxyStopScript(): string {
  return `docker stop ${PROXY_NAME}`;
}

/** Restart the Traefik proxy container. */
export function buildProxyRestartScript(): string {
  return `docker restart ${PROXY_NAME}`;
}

/** Report the proxy container state ("running"/"exited"/… or "absent"). */
export function buildProxyStatusScript(): string {
  return `docker inspect -f '{{.State.Status}}' ${PROXY_NAME} 2>/dev/null || echo absent`;
}

/** Tail the proxy container logs (combined stdout+stderr). */
export function buildProxyLogsScript(tail = 200): string {
  const n = Math.max(1, Math.min(1000, Math.floor(tail)));
  return `docker logs --tail ${n} ${PROXY_NAME} 2>&1`;
}

export function buildStopScript(app: { id: string }): string {
  return `docker stop ${containerName(app)} 2>/dev/null || true`;
}

/** Start a stopped app container (no rebuild). */
export function buildStartScript(app: { id: string }): string {
  return `docker start ${containerName(app)}`;
}

/** Prune dangling Docker build cache on a host. `docker builder prune` without `-a` drops only unreferenced
 *  records, so cache an in-flight build holds is spared. The cache is host-global (no per-app purge exists), so
 *  this is the honest host-wide cleanup, distinct from the scheduled `builder prune -af --filter until=` sweep. */
export function buildBuildCachePruneScript(): string {
  return "docker builder prune -f 2>/dev/null || true";
}

/** Restart the app container (no rebuild). */
export function buildRestartScript(app: { id: string }): string {
  return `docker restart ${containerName(app)}`;
}

/** `docker network create --label` ownership marker for the user-named networks a deploy creates. */
export const NETWORK_OWNER_LABEL = "tugra.managed=true";

/** Remove the per-invocation checkouts and generated build files of an app that a failed build left behind (`/etc/tugra/builds/<id>-<nonce>…`). */
export function buildInvocationDirsRemoveScript(app: { id: string }): string {
  return `find /etc/tugra/builds -maxdepth 1 -name '${app.id}-*' -exec rm -rf {} + 2>/dev/null || true`;
}

/**
 * Remove an app's container, volumes and build tree. With `opts.networks` it also removes those user networks, but
 * only the ones carrying the Tugra ownership label (a hand-made or pre-label network is left alone) and only while
 * nothing is attached (docker refuses otherwise). Reserved and shared names are re-filtered here, so a buggy
 * caller still can't remove tugra-proxy / tugra-net / tugra-apps or a docker built-in.
 */
export function buildRemoveScript(app: { id: string; inlineDockerfile?: string | null }, volumes: AppVolume[] = [], opts: { networks?: string[] } = {}): string {
  // Removing an app destroys its container and its named volumes (intentional).
  const nets = [...new Set(opts.networks ?? [])].filter((n) => n !== APPS_NETWORK && isUserNetworkNameAllowed(n));
  return [
    `docker rm -f ${containerName(app)} 2>/dev/null || true`,
    ...volumes.map((v) => `docker volume rm ${appVolumeName(app, v.name)} 2>/dev/null || true`),
    ...nets.map(
      (n) => `docker network inspect -f '{{index .Labels "tugra.managed"}}' ${shq(n)} 2>/dev/null | grep -qx true && docker network rm ${shq(n)} 2>/dev/null || true`,
    ),
    // Reclaim any leftover build working tree + Nixpacks plan (GIT apps clone into /etc/tugra/builds/<id>);
    // nothing references these once the app is gone, so they'd otherwise be orphaned on disk forever.
    `rm -rf /etc/tugra/builds/${app.id} /etc/tugra/builds/${app.id}.plan.json /etc/tugra/builds/${app.id}.sources.json${app.inlineDockerfile ? ` /etc/tugra/builds/${app.id}.Dockerfile` : ""}`,
  ].join("\n");
}
