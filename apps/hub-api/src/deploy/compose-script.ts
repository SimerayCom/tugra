/**
 * Pure builders for deploying a multi-service app from a docker-compose.yml.
 * The compose file (and an optional .env from the app's secrets) is written on
 * the server from a base64 blob, then `docker compose -p tugra_<appId>` manages
 * the whole stack. The project name namespaces the stack so it can't collide.
 */

import { composeMembersCmd } from "../common/compose-members";
import { composeImagesSteps } from "./image-label-guard";
import { stepMark } from "./failure-reason";
import { composeNetRawDropServices, NET_RAW } from "./net-raw";
import { composeDbNetworkSteps } from "./compose-db-network";
import { parseComposeYaml } from "./compose-yaml";
import { isLocalExactRef } from "../importer/exact-image";
import { carryOf, type ComposeCarry } from "./compose-carry";
import { createHash } from "node:crypto";
import {
  containerName,
  envFileB64,
  registryLoginPrelude,
  registryLogoutSteps,
  traefikLabels,
  proxyNetworkPinLabel,
  serviceDomainLabels,
  certPreludeFor,
  PROXY_NETWORK,
  NETWORK_OWNER_LABEL,
  type AppSpec,
  type ComposeNetworkRow,
  type TraefikLabelInput,
} from "./deploy-script";
import { assertScriptFits, mlPrefix, mlPrelude, planEnv } from "./env-render";
import { adoptedRecheck, networkGrantSteps } from "./network-grant-script";
import { STRICT_STANCE } from "./compose-policy-rules";
import { bindGuardSteps, guardPathsOf } from "./bind-guard-script";
import { artifactGate, gatedLifecycle, labelLifecycleSteps, publishArtifactSteps, type LifecycleOp } from "./lifecycle-script";
import { composeEnv, opEnvFile, trustedDotenv } from "./compose-env";
import { ALL_PROFILES, COMPOSE_PROFILES, parseProfiles, profileSteps, publishedProfiles } from "./compose-profiles";
import { buildEffectiveCompose } from "./compose-effective";
import { composeHookDbNetworkOverride, composeHookPlan, composeHookPostSteps, composeHookPreSteps } from "./compose-hooks";
import { composeRestartServices, DEFAULT_COMPOSE_RESTART } from "./compose-restart";
import { composeRefreshSteps, composeUpGuard } from "./image-fallback";
import { foreignStackImageSteps, usedImageSteps } from "./private-images";
import { ADOPT_IMAGE_PRELUDE, adoptedComposeCmd, adoptedComposeScript, parseComposeAdopt, type ComposeAdopt } from "./compose-adopt";
import { subnetRouteSteps } from "./compose-subnets";
import { templateShellValues } from "../templates/template-shell-values";

/** A named volume declared in a compose app's docker-compose.yml. `dockerName` is the real docker
 *  volume: `<project>_<key>` for a normal declaration, the explicit `name:` when set, or the key
 *  itself for `external: true`. `browsable` is true ONLY for Tugra-owned auto-named volumes
 *  (`tugra_<id>_<key>`), so the read-only file browser can never be pointed at an external or
 *  arbitrarily-named host volume. */
export interface ComposeVolume {
  key: string;
  dockerName: string;
  external: boolean;
  browsable: boolean;
  mounts: { service: string; path: string }[];
}

/** Parse the named volumes a COMPOSE app declares (top-level `volumes:` + the service mounts that
 *  reference them). Best-effort + safe: returns [] on a parse error; never throws. Bind mounts
 *  (`./data:/x`, `/host:/x`) are intentionally excluded — only real docker named volumes. */
export function composeVolumes(app: { id: string; composeFile?: string | null }): ComposeVolume[] {
  if (!app.composeFile) return [];
  let doc: unknown;
  try {
    doc = parseComposeYaml(app.composeFile);
  } catch {
    return [];
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return [];
  const topVolumes = (doc as { volumes?: unknown }).volumes;
  if (!topVolumes || typeof topVolumes !== "object" || Array.isArray(topVolumes)) return [];
  const proj = composeProject(app);
  const out = new Map<string, ComposeVolume>();
  for (const [key, def] of Object.entries(topVolumes as Record<string, unknown>)) {
    const d = def && typeof def === "object" && !Array.isArray(def) ? (def as Record<string, unknown>) : {};
    const external = d.external === true || (typeof d.external === "object" && d.external !== null);
    const named = typeof d.name === "string" && d.name ? d.name : undefined;
    const dockerName = named ?? (external ? key : `${proj}_${key}`);
    out.set(key, { key, dockerName, external, browsable: !external && !named && dockerName === `${proj}_${key}`, mounts: [] });
  }
  const services = (doc as { services?: unknown }).services;
  if (services && typeof services === "object" && !Array.isArray(services)) {
    for (const [svc, sdef] of Object.entries(services as Record<string, unknown>)) {
      const vols = (sdef as { volumes?: unknown })?.volumes;
      if (!Array.isArray(vols)) continue;
      for (const v of vols) {
        let src: string | undefined;
        let dst: string | undefined;
        if (typeof v === "string") {
          const parts = v.split(":");
          if (parts.length >= 2) { src = parts[0]; dst = parts[1]; }
        } else if (v && typeof v === "object" && (v as { type?: unknown }).type === "volume") {
          const vv = v as { source?: unknown; target?: unknown };
          if (typeof vv.source === "string") src = vv.source;
          if (typeof vv.target === "string") dst = vv.target;
        }
        if (src && dst && out.has(src)) out.get(src)!.mounts.push({ service: svc, path: dst });
      }
    }
  }
  return [...out.values()];
}

/** The service names declared in a COMPOSE app's YAML (best-effort; [] on parse error). Used to validate a
 *  per-service domain targets a real service when the YAML is stored on the hub. */
export function composeServiceNames(composeFile: string | null | undefined): string[] {
  if (!composeFile) return [];
  let doc: unknown;
  try {
    doc = parseComposeYaml(composeFile);
  } catch {
    return [];
  }
  const services = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as { services?: unknown }).services : null;
  if (!services || typeof services !== "object" || Array.isArray(services)) return [];
  return Object.keys(services as Record<string, unknown>);
}

/** Host dir + file path for a materialized config mount (sibling of the compose file, so the app's
 *  `down` `rm -rf` cleans it up). Keyed by mount INDEX to keep the host path Tugra-controlled. */
export function mountsDir(app: { id: string }): string {
  return `${composeDir(app)}/mounts`;
}
export function mountFilePath(app: { id: string }, i: number): string {
  return `${mountsDir(app)}/${i}`;
}

/** An octal file-mode string (3–4 digits), else the default 0644. Guards the value that goes into a
 *  `chmod <mode> <path>` command (so it can never inject a second shell token). */
export function mountMode(mode?: string | null): string {
  return mode && /^0?[0-7]{3,4}$/.test(mode) ? mode : "0644";
}

/** Substitute `${KEY}` in config-file content with the app env value for KEY — closed allowlist (only
 *  keys present in env). `$uri`, `${UNKNOWN}` (no env key), and `$$` are left untouched. Linear scan,
 *  ReDoS-free. This resolves the `${KEY}` placeholders persisted at rest to concrete values at write. */
export function interpolateMountContent(content: string, env: Record<string, string>): string {
  return content.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(env, key) ? env[key] : whole,
  );
}

export const COMPOSE_DIR = "/etc/tugra/compose";

export function composeDir(app: { id: string }): string {
  return `${COMPOSE_DIR}/${app.id}`;
}

export function composeFilePath(app: { id: string }): string {
  return `${composeDir(app)}/docker-compose.yml`;
}

/** Tugra-managed label-only override, layered with a second `-f` (user YAML untouched). */
export function composeOverridePath(app: { id: string }): string {
  return `${composeDir(app)}/docker-compose.tugra.yml`;
}

/** One label Tugra stamps on a compose service, split into key/value plus the original `key=value` line. */
export interface ComposeTugraLabel {
  key: string;
  value: string;
  purpose: "traefik_routing" | "proxy_network_pin" | "config_mount_fp";
  line: string;
}

/**
 * The Tugra-owned labels of a COMPOSE app, per service, in the exact order the override renders them: the
 * primary web service's Traefik set, then each per-service domain row's set, then one content fingerprint per
 * config mount. Single source for composeOverride AND the read-only applied-labels view. `dollarEscape: true`
 * doubles every `$` (the override file is interpolated by compose); the view passes false since compose
 * un-escapes `$$` at interpolation, so the running container carries the single-`$` value.
 */
export function composeTugraLabels(
  app: TraefikLabelInput & Pick<AppSpec, "composeWebService" | "serviceDomains" | "configMounts">,
  opts: { dollarEscape: boolean },
): Map<string, ComposeTugraLabel[]> {
  const out = new Map<string, ComposeTugraLabel[]>();
  const put = (svc: string, purpose: ComposeTugraLabel["purpose"], line: string) => {
    const eq = line.indexOf("=");
    (out.get(svc) ?? out.set(svc, []).get(svc)!).push({ key: line.slice(0, eq), value: line.slice(eq + 1), purpose, line });
  };
  const magic = !!(app.domain && app.composeWebService);
  const rows = app.serviceDomains ?? [];
  if (magic && app.composeWebService) {
    const name = app.composeWebService;
    // When a per-service domain also targets the web service, the container has >1 Traefik service → the
    // primary router must name its service explicitly (byte-identical when there are no such rows).
    const primaryExplicit = rows.some((row) => row.service === name);
    for (const l of traefikLabels(app, { explicitService: primaryExplicit, composeDollarEscape: opts.dollarEscape })) put(name, "traefik_routing", l);
  }
  // Per-service domains: each row gets its own HTTPS router on its named service + port.
  for (const row of rows) {
    for (const l of serviceDomainLabels(app, row, { composeDollarEscape: opts.dollarEscape })) put(row.service, "traefik_routing", l);
  }
  // Every routed service is on its project `default` network AND tugra-proxy → pin Traefik to the proxy network
  // (once per service, even when it is both the web service and a per-service-domain target).
  for (const svc of [...out.keys()]) put(svc, "proxy_network_pin", proxyNetworkPinLabel());
  (app.configMounts ?? []).forEach((m, i) => {
    // Fingerprint label so a content edit changes this service's compose config → `up -d` recreates it.
    put(m.serviceName, "config_mount_fp", `tugra.config-mount.${i}=${mountFp(m.content)}`);
  });
  return out;
}

/**
 * A minimal override compose file that joins the app's primary web service to the
 * Traefik proxy network and stamps it with the router labels — deep-merged over the
 * user's YAML by compose. Reuses traefikLabels() (certType-aware); values are
 * JSON-quoted so backticks/special chars in the Host rule stay valid YAML.
 *
 * The web service is kept on the project `default` network AND joined to the proxy:
 * once a service declares a `networks:` key, compose drops its implicit `default`
 * membership, so we must re-list `default` or the service loses reach to its DB/
 * sibling services (e.g. WordPress → its mariadb).
 *
 * It also stamps `restart: unless-stopped` on every member that sets no restart policy of its own (see
 * compose-restart.ts), so the stack comes back after a Docker restart / reboot. `restartServices` is that member list;
 * omitted, it is read from the stored compose file (a git-compose app has none stored: its caller passes the list it
 * computed from the validated rendered stack).
 */
export function composeOverride(app: AppSpec, restartServices?: string[], netRawServices?: string[]): string {
  // An app move's carried images: those services run from the move's own ref, with pulling off (see AppSpec.composeCarry).
  const carry = Object.entries(app.composeCarry ?? {});
  const magic = !!(app.domain && app.composeWebService);
  const mounts = app.configMounts ?? [];
  // Name each service ONCE in the override (duplicate YAML mapping keys are invalid). A service may need
  // networks (the web service), a MERGED `labels:` block (traefik routing for the web service AND a
  // content-fingerprint per mount) and a shared `volumes:` block (all its config-mount binds).
  const order: string[] = [];
  const networks = new Map<string, string[]>();
  const labels = new Map<string, string[]>();
  const binds = new Map<string, string[]>();
  const touch = (name: string) => {
    if (!order.includes(name)) order.push(name);
  };
  const add = (map: Map<string, string[]>, name: string, line: string) => {
    touch(name);
    (map.get(name) ?? map.set(name, []).get(name)!).push(line);
  };

  const rows = app.serviceDomains ?? [];
  // Hub-owned extra network attachments (private reachability for sibling apps), grouped per service.
  const extraNets = new Map<string, ComposeNetworkRow[]>();
  for (const r of app.composeNetworks ?? []) (extraNets.get(r.service) ?? extraNets.set(r.service, []).get(r.service)!).push(r);
  const joinProxy = (name: string) => {
    // Keep on `default` AND join the proxy (declaring `networks:` drops implicit default membership → the
    // service would lose reach to its DB/siblings). Set once per service.
    if (!networks.has(name)) networks.set(name, ["      - default", `      - ${PROXY_NETWORK}`]);
  };
  if (magic && app.composeWebService) joinProxy(app.composeWebService);
  for (const row of rows) joinProxy(row.service);
  // The Tugra-owned labels per service (traefik routing + config-mount fingerprints), rendered as ONE
  // `labels:` block per service. Compose interpolates the override file → dollarEscape (`$` → `$$`).
  for (const [svc, entries] of composeTugraLabels(app, { dollarEscape: true })) {
    for (const e of entries) add(labels, svc, `      - ${JSON.stringify(e.line)}`);
  }
  mounts.forEach((m, i) => {
    add(binds, m.serviceName, `      - ${JSON.stringify(`${mountFilePath(app, i)}:${m.target}:ro`)}`);
  });
  for (const svc of extraNets.keys()) touch(svc);
  const restart = new Set(restartServices ?? composeRestartServicesOf(app));
  for (const svc of restart) touch(svc);
  // raw sockets only with the instance owner's opt-in: every service that does not add the capability itself is stamped with a drop (net-raw.ts)
  const dropRaw = new Set(netRawServices ?? composeNetRawDropServicesOf(app));
  for (const svc of dropRaw) touch(svc);
  for (const [svc] of carry) touch(svc);

  const lines: string[] = ["services:"];
  for (const name of order) {
    lines.push(`  ${name}:`);
    const carried = carryOf(app.composeCarry, name);
    if (carried) lines.push(`    image: ${JSON.stringify(carried.exact)}`, "    pull_policy: never");
    if (restart.has(name)) lines.push(`    restart: ${DEFAULT_COMPOSE_RESTART}`);
    if (dropRaw.has(name)) lines.push("    cap_drop:", `      - ${NET_RAW}`);
    const n = networks.get(name);
    const extra = extraNets.get(name);
    if (extra && extra.length) {
      // `default` is re-listed (declaring `networks:` drops the implicit membership), then the proxy when routed. A row
      // with aliases needs the map form (the list form cannot carry aliases); without any alias the list form is kept.
      const hasAlias = extra.some((r) => r.aliases.length > 0);
      if (!hasAlias) {
        lines.push("    networks:", "      - default", ...(n && n.length ? [`      - ${PROXY_NETWORK}`] : []), ...extra.map((r) => `      - ${r.network}`));
      } else {
        lines.push("    networks:", "      default: {}", ...(n && n.length ? [`      ${PROXY_NETWORK}: {}`] : []));
        for (const r of extra) lines.push(`      ${r.network}:`, "        aliases:", ...r.aliases.map((a) => `          - ${a}`));
      }
    } else if (n && n.length) lines.push("    networks:", ...n);
    const l = labels.get(name);
    if (l && l.length) lines.push("    labels:", ...l); // ONE labels: key (traefik + mount fingerprints)
    const b = binds.get(name);
    if (b && b.length) lines.push("    volumes:", ...b); // ONE volumes: key, all binds appended
  }
  const extraNames = [...new Set((app.composeNetworks ?? []).map((r) => r.network))];
  if (magic || rows.length || extraNames.length) {
    lines.push("networks:");
    if (magic || rows.length) lines.push(`  ${PROXY_NETWORK}:`, "    external: true");
    for (const n of extraNames) lines.push(`  ${n}:`, "    external: true");
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * The part of an app's carry that applies to THIS compose: only services the file declares, that do not build (a built service is rebuilt
 * by the deploy, never run from a carried image), that STILL declare the image they were carried for (a deliberate image change drops the
 * override for that service: the new image is deployed as any other), under a ref that is a Tugra-owned local tag. `composeYaml` is the
 * hub-resolved text (variables interpolated; its literal `$` are escaped as `$$`). Nothing else reaches the override.
 */
export function effectiveComposeCarry(carry: ComposeCarry | undefined, composeYaml: string | null | undefined): ComposeCarry {
  const out: ComposeCarry = {};
  if (!carry || !composeYaml) return out;
  let services: Record<string, unknown> = {};
  try {
    const doc = parseComposeYaml(composeYaml) as { services?: unknown } | null;
    if (doc && typeof doc === "object" && doc.services && typeof doc.services === "object" && !Array.isArray(doc.services)) services = doc.services as Record<string, unknown>;
  } catch {
    return out;
  }
  for (const name of Object.keys(carry)) {
    const rec = carryOf(carry, name);
    if (!rec || !Object.hasOwn(services, name)) continue;
    const svc = services[name];
    if (!svc || typeof svc !== "object" || Array.isArray(svc) || (svc as { build?: unknown }).build != null) continue;
    const declared = (svc as { image?: unknown }).image;
    if (typeof declared !== "string" || declared.replaceAll("$$", "$") !== rec.original) continue;
    if (isLocalExactRef(rec.exact)) out[name] = rec;
  }
  return out;
}

/** The members of this app's STORED compose file that get the default restart policy. A git-compose app keeps its YAML
 *  in the clone (not on the hub), so it yields none here: its up script is given the list from the rendered stack. */
/** The services Tugra stamps with `cap_drop: [NET_RAW]` for a stored compose (a git-compose app has none stored: its caller passes the list it
 *  computed from the validated rendered stack). */
export function composeNetRawDropServicesOf(app: AppSpec): string[] {
  return isGitCompose(app) ? [] : composeNetRawDropServices(app.composeFile, app);
}

export function composeRestartServicesOf(app: AppSpec): string[] {
  return isGitCompose(app) ? [] : composeRestartServices(app.composeFile);
}

/** Compose project name — namespaces all services of this app. An app adopted in place keeps the project name it already
 *  ran under (its containers carry that label); everything else is `tugra_<id>`. */
export function composeProject(app: { id: string; composeAdopt?: unknown }): string {
  return parseComposeAdopt(app.composeAdopt)?.project ?? `tugra_${app.id}`;
}

/** The adopted-in-place registration of a COMPOSE app (null for Tugra's own compose). Read from the spec or the DB row. */
export function adoptedCompose(app: { composeAdopt?: unknown }): ComposeAdopt | null {
  return parseComposeAdopt(app.composeAdopt);
}

// --- COMPOSE-from-git paths (shared with compose-git.ts) ---
export const COMPOSE_GIT_DIR = "/etc/tugra/compose-git";
/** Per-app working dir for a git-compose stack (holds `src/`, `.env`, `override.yml`). */
export function composeGitDir(app: { id: string }): string {
  return `${COMPOSE_GIT_DIR}/${app.id}`;
}
/** The clone root — the containment boundary for every build context and bind source. */
export function composeGitCloneDir(app: { id: string }): string {
  return `${composeGitDir(app)}/src`;
}
/** True for a COMPOSE app whose compose file lives in a git repo (vs a stored/pasted composeFile). */
export function isGitCompose(app: AppSpec): boolean {
  return !!app.composePath && !!app.gitUrl;
}
/** The compose file to pass to `-f` for any lifecycle op (logs/stop/start/restart/down): the clone path for a
 *  git-compose app (persisted across deploys until a `down`), else the stored compose file. composePath is
 *  REPO_PATH-validated at the DTO boundary (no spaces/metachars), so it is safe unquoted here as the rest. */
/** The agent-owned, hub-validated render a git-compose stack is run and managed from (see compose-git.ts). */
export function composeRenderedPath(app: { id: string }): string {
  return `${composeGitDir(app)}/rendered.yml`;
}
/** The compose file a lifecycle command (stop / start / restart / logs / down) runs against, as a shell word, with the
 *  line that selects it. A git stack runs from the VALIDATED render the last deploy stored in the agent-owned dir, never
 *  from the checkout; a stack deployed before that existed falls back to the source file until its next deploy. */
export function composeArtifact(app: AppSpec): { file: string; next: string; marker: string; workingDir: string | null } {
  if (isGitCompose(app)) {
    const d = composeGitDir(app);
    return { file: composeRenderedPath(app), next: `${d}/rendered.next.yml`, marker: `${d}/.validated`, workingDir: null };
  }
  const d = composeDir(app);
  return { file: composeFilePath(app), next: `${d}/docker-compose.next.yml`, marker: `${d}/.validated`, workingDir: d };
}
export function composeOpFile(app: AppSpec): string {
  return isGitCompose(app) ? `${composeGitCloneDir(app)}/${(app.composePath as string).replace(/^\/+/, "")}` : composeFilePath(app);
}
/** The per-app dir a `down` removes — the git-compose working dir, else the stored compose dir. */
/** The hub-written dotenv every compose call of this app passes explicitly (outside the checkout for a git stack). */
export function composeOpEnvPath(app: AppSpec): string {
  return isGitCompose(app) ? `${composeGitDir(app)}/.env` : `${composeDir(app)}/.env`;
}
export function composeOpDir(app: AppSpec): string {
  return isGitCompose(app) ? composeGitDir(app) : composeDir(app);
}

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

function b64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

/** 12-hex content fingerprint, stamped as a per-mount label on its service in the override. It changes
 *  exactly when the stored (placeholder) content changes, so `docker compose up -d` recreates that one
 *  service to load the edited file (a bind whose host path is unchanged would otherwise keep the old
 *  file loaded). Over the placeholder content, never the interpolated one, so a resolved secret never
 *  lands in a docker label. */
function mountFp(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);
}

/**
 * Deploy of a project adopted in place: the same files, project name and directory the user ran it with, so compose
 * recognises the existing containers and only touches what changed (unchanged services are NOT recreated). Nothing is
 * written into the user's project; Tugra's env / stored YAML / domain overrides do not apply (the project's own `.env`
 * and files are the source of truth). No `--remove-orphans`: services the files no longer declare are the user's to remove.
 */
function buildAdoptedComposeUpScript(a: ComposeAdopt, noCache: boolean, app: Pick<AppSpec, "foreignImageRepos" | "registryAuth" | "markNonce">): string {
  // Every image, one that a service builds included: this `up` builds nothing that is on the server under that name (see private-images.ts).
  const own = app.foreignImageRepos?.length
    ? [
        `TUGRA_IMGS=$(${adoptedComposeCmd(a, "config --images")})`,
        "for TUGRA_I in $TUGRA_IMGS; do",
        ...foreignStackImageSteps(a.project, app.foreignImageRepos, registryLoginPrelude(app.registryAuth)),
        "done",
      ]
    : [];
  const up = noCache
    ? [...composeRefreshSteps(adoptedComposeCmd(a, "config"), { upPulls: true }), composeUpGuard(adoptedComposeCmd(a, "--progress plain up -d $TUGRA_PULL"))]
    : [adoptedComposeCmd(a, "--progress plain up -d")];
  return ["set -e", ...ADOPT_IMAGE_PRELUDE, ...own, ...usedImageSteps(app, adoptedComposeCmd(a, "config --images")), ...up, adoptedComposeCmd(a, "ps")].join("\n");
}

export function buildComposeUpScript(app: AppSpec, noCache = false): string {
  const adopted = adoptedCompose(app);
  if (adopted) return buildAdoptedComposeUpScript(adopted, noCache, app);
  const dir = composeDir(app);
  // The new artifact is written beside the active one and only PUBLISHED (renamed into place, hash recorded) after the deploy
  // succeeded: a failed deploy leaves the previous artifact - what stop / down act on - exactly as it was.
  const art = composeArtifact(app);
  const file = art.next;
  const proj = composeProject(app);
  const env = app.env && typeof app.env === "object" ? app.env : {};
  // What the agent is to run. EVERY stored compose that is about to run (deploy, redeploy and rollback all end up here) is
  // checked here, not only when it was written, so a compose stored before a rule existed fails THIS deploy with a clear
  // 400 (a pre-swap failure: the running stack is left alone).
  //  - A TENANT compose (pasted, edited, imported, git-less): the hub resolves its ${VAR} references against the app's own
  //    resolved variables, runs the FULL policy (keys and values) on that resolved model, and ships the agent exactly that
  //    model with every `$` escaped (`$$`), so Compose cannot interpolate - and so change - it afterwards.
  //  - A compose the HUB generated from a catalog template (provenance: slug + content hash, never a client claim) is resolved
  //    and validated the same way; it is excused ONLY the specific directives its catalog template carries
  //    (`composeExceptions`: e.g. docker.sock on that one service), nothing blanket.
  const composeText = buildEffectiveCompose(templateShellValues(app.composeFile ?? ""), env, {
    project: proj,
    dataRoot: dir,
    allowHostBinds: !!app.allowHostBinds,
    allowProxyLabels: !!app.allowProxyLabels,
    hubNetworks: (app.composeNetworks ?? []).map((r) => r.network),
    exceptions: new Set(app.composeExceptions ?? []),
    keptVolumeNames: app.composeKeptVolumes ?? [],
    foreignImageRepos: app.foreignImageRepos,
  }, app.composePolicy ?? STRICT_STANCE);
  // Multiline / literal variables bypass the interpolating `.env` and ride the compose process environment
  // (decoded into unexported shell vars, attached to the one `docker compose ... up` by prefix assignment).
  const plan = planEnv(env, app.envMeta, "compose");
  const envPath = `${dir}/.env`;
  // Route the web service through Traefik (magic/custom domain) via a label override.
  const magic = !!(app.domain && app.composeWebService);
  const mounts = app.configMounts ?? [];
  const overridePath = composeOverridePath(app);
  // The Tugra override carries the proxy labels (primary and/or per-service domains), the config-mount binds AND/OR the
  // default restart policy of members that set none — write it for any of them.
  const extraNetworks = [...new Set((app.composeNetworks ?? []).map((r) => r.network))];
  const restartServices = composeRestartServicesOf(app);
  const carry = effectiveComposeCarry(app.composeCarry, composeText);
  app.composeCarryApplied = carry;
  // judged on the hub-resolved text (what runs), not on the stored file
  const netRawServices = composeNetRawDropServices(composeText, app);
  const writeOverride = magic || mounts.length > 0 || (app.serviceDomains?.length ?? 0) > 0 || extraNetworks.length > 0 || restartServices.length > 0 || Object.keys(carry).length > 0 || netRawServices.length > 0;

  const lines = [
    "set -e",
    `mkdir -p ${dir}`,
    `printf %s ${shq(b64(composeText))} | base64 -d > ${file}`,
    // Write an uploaded custom cert into the proxy's /dynamic (empty for non-custom apps → byte-identical),
    // so a COMPOSE app whose router carries tls=true actually has a cert to serve.
    ...certPreludeFor(app),
  ];
  // Materialize each config file (interpolating ${KEY} from the resolved env) next to the compose, so
  // the override's read-only bind resolves and `down`'s `rm -rf` of the compose dir cleans it up.
  if (mounts.length > 0) {
    lines.push(`mkdir -p ${mountsDir(app)}`);
    mounts.forEach((m, i) => {
      const path = mountFilePath(app, i);
      lines.push(
        `printf %s ${shq(b64(interpolateMountContent(m.content, env)))} | base64 -d > ${path}`,
        `chmod ${mountMode(m.mode)} ${path}`,
      );
    });
  }
  // The hub-owned shared networks must exist before `up` (external in the override). Labelled so only a network Tugra
  // created can ever be pruned; idempotent and tolerant of an existing one.
  for (const n of extraNetworks) {
    const grant = (app.composeNetworks ?? []).find((r) => r.network === n)?.grant;
    // verified by the grant's label before anything joins it; without a grant the deploy stops (never attach by name alone)
    if (grant) lines.push(...networkGrantSteps(n, grant));
    else lines.push(`echo ${shq(`TUGRA: the network ${n} has no network grant for this project, so it was not attached`)}; exit 1`);
  }
  if (writeOverride) {
    lines.push(`printf %s ${shq(b64(composeOverride({ ...app, composeCarry: carry }, restartServices, netRawServices)))} | base64 -d > ${overridePath}`);
  }
  // ALWAYS an explicit, hub-written env file (empty when the app has none), passed with --env-file on every compose call:
  // without one Compose reads a `.env` it finds next to the compose file and, in some versions, lets COMPOSE_* settings in
  // it pick other env files or projects. Of the COMPOSE_* / DOCKER_* names only checked COMPOSE_PROFILES are written to it.
  const profiles = profileSteps({ project: proj, dir, compose: composeText, profiles: parseProfiles(plan.fileEnv[COMPOSE_PROFILES]) });
  lines.push(
    ...profiles.first,
    `printf %s ${shq(envFileB64(trustedDotenv(plan.fileEnv)))} | base64 -d > ${envPath}`,
    `chmod 600 ${envPath}`,
  );
  lines.push(...mlPrelude(plan.shell));
  // The agent re-checks, where the files are, every bind source and env file under the app's data folder: no symbolic link
  // on the way, and the real path stays inside the folder (the hub's own check is lexical and cannot see a symlink).
  lines.push(...bindGuardSteps(dir, guardPathsOf(composeText, dir)));
  // Private registry: log in (isolated config) before pulling, log out after.
  lines.push(...stepMark(app.markNonce, "pull"), ...registryLoginPrelude(app.registryAuth));
  const envArg = `--env-file ${envPath} `;
  const overrideArg = writeOverride ? `-f ${overridePath} ` : "";
  // Pre/post-deploy hooks (null -> nothing emitted, byte-identical). Throws BadRequestException (a pre-swap failure)
  // when the hook service is not in the stored file.
  const hooks = composeHookPlan(app, app.composeFile ?? "");
  // a legacy network (Tugra-made before grants, or Coolify-made) is checked again right before anything joins it: just before the
  // pre-deploy hook's container runs and just before `up` (after a forced deploy's image refresh)
  const recheck = extraNetworks.filter((n) => (app.composeNetworks ?? []).find((r) => r.network === n)?.grant?.members).map((n) => `${adoptedRecheck(n)} || exit 1`);
  const hookDbYaml = hooks ? composeHookDbNetworkOverride(app, hooks.service, composeText) : null;
  const hookOpts = { proj, files: `-f ${file} ${overrideArg}`, envArg, prefix: mlPrefix(plan.shell), dbNet: hookDbYaml ? { yaml: hookDbYaml, file: overridePath.replace(/\.yml$/, ".hook-db.yml") } : null };
  // A forced deploy (`--pull always`) pulls each image on its own first: a registry that refuses an image that is already on the server
  // never fails the deploy (see image-fallback.ts). A plain deploy only pulls what is missing and is unchanged.
  const stem = (global = "") => `${composeEnv(mlPrefix(plan.shell))}docker compose ${global}-p ${proj} -f ${file} ${overrideArg}${envArg}`;
  if (noCache) lines.push(...composeRefreshSteps(`${composeEnv(mlPrefix(plan.shell))}docker compose -p ${proj} -f ${file} ${overrideArg}${envArg}config`));
  lines.push(...subnetRouteSteps(proj, composeText));
  lines.push(...composeImagesSteps(stem, { forced: noCache, build: null, proxyLabels: app.allowProxyLabels, foreign: { project: proj, repos: app.foreignImageRepos }, used: app, hook: hooks?.pre ? hooks : null }));
  const pre = hooks ? composeHookPreSteps(app, hooks, hookOpts) : [];
  if (pre.length) lines.push(...pre.slice(0, -1), ...recheck, pre[pre.length - 1]);
  lines.push(...stepMark(app.markNonce, "start"), ...recheck);
  const upCmd = `${stem("--progress plain ")}up -d --pull never --remove-orphans`;
  lines.push(
    ...profiles.before,
    // `--progress plain`: emit clean, append-only pull/build status (no TTY `\r`-animated "Downloading
    // [===>] MB" bars) so the deploy log reads like a tidy build log, not hundreds of progress frames.
    noCache ? composeUpGuard(upCmd) : upCmd,
    ...registryLogoutSteps(app.registryAuth),
    // `ps` interpolates the same config as `up`, so it carries the same prefix (a `${VAR:?}` or a flagged value in a
    // port / image would otherwise fail the final step of an otherwise successful deploy).
    `${composeEnv(mlPrefix(plan.shell))}docker compose -p ${proj} -f ${file} ${overrideArg}${envArg}ps`,
  );
  lines.push(...composeDbNetworkSteps(app, proj));
  if (hooks) lines.push(...composeHookPostSteps(app, hooks, hookOpts));
  lines.push(...publishArtifactSteps(art.next, art.file, art.marker), ...profiles.publish, ...profiles.done);
  const script = lines.join("\n");
  if (plan.shell.length > 0 || hooks) assertScriptFits(script);
  return script;
}

function hasFlags(app: AppSpec): boolean {
  return !!app.envMeta && Object.keys(app.envMeta).length > 0;
}

/**
 * EVERY `docker compose` subcommand interpolates the project config, and literal / multiline variables no longer
 * live in the auto-read `.env` (they ride the CLI process environment). So each lifecycle command carries the same
 * decode prelude + `env KEY=...` prefix as `up`. Empty - the command stays byte-identical - when the app has none.
 * Tolerant on purpose: a stop / down must never fail because the stored env cannot be planned.
 */
function composeOpEnv(app: AppSpec): { pre: string[]; prefix: string } {
  const env = app.env && typeof app.env === "object" ? app.env : {};
  if (Object.keys(env).length === 0 || !hasFlags(app)) return { pre: [], prefix: "" };
  try {
    const plan = planEnv(env, app.envMeta, "compose");
    return { pre: mlPrelude(plan.shell), prefix: mlPrefix(plan.shell) };
  } catch {
    return { pre: [], prefix: "" };
  }
}

/** `<prelude>\n<prefix>docker compose -p P -f F <sub>`; just the command when there is nothing to carry. `reach` "all": one
 *  that must not miss a service. "deployed" (start, restart): the services of the last successful deploy, because Compose waits for the
 *  dependencies of a service that has no container too. A repository's rendered file has only those, so there it is all of them. */
function composeOpScript(app: AppSpec, sub: string, after = "", op: LifecycleOp, reach: "all" | "deployed"): string {
  const adopted = adoptedCompose(app);
  if (adopted) return adoptedComposeScript(adopted, `${sub}${after}`);
  const { pre, prefix } = composeOpEnv(app);
  const envf = opEnvFile(composeOpEnvPath(app));
  const art = composeArtifact(app);
  const published = reach === "deployed" && !isGitCompose(app) ? publishedProfiles(composeOpDir(app)) : null;
  const cmd = `${composeEnv(prefix)}docker compose -p ${composeProject(app)} -f ${art.file} ${envf.arg}${published ? published.arg : ALL_PROFILES}${sub}${after}`;
  // Only a VALIDATED artifact is read; otherwise the stack's Docker objects are acted on by their Compose labels.
  const script = [...pre, envf.pre, ...(published ? [published.pre] : []), ...gatedLifecycle(artifactGate(art.file, art.marker), cmd, labelLifecycleSteps(composeProject(app), art.workingDir, op))].join("\n");
  assertScriptFits(script);
  return script;
}

export function buildComposeStopScript(app: AppSpec): string {
  return composeOpScript(app, "stop", "", { kind: "stop" }, "all");
}

export function buildComposeStartScript(app: AppSpec): string {
  return composeOpScript(app, "start", "", { kind: "start" }, "deployed");
}

export function buildComposeRestartScript(app: AppSpec): string {
  return composeOpScript(app, "restart", "", { kind: "restart" }, "deployed");
}

export interface ContainerInfo {
  name: string;
  state: string;
}

/** List the app's containers (compose: all services by project label; else the one). */
export function buildContainersScript(app: Pick<AppSpec, "id" | "source"> & { composeAdopt?: unknown }): string {
  if (app.source === "COMPOSE") return composeMembersCmd(composeProject(app), { all: true, strict: true, state: true });
  return `docker ps -a --filter name=^${containerName(app)}$ --format '{{.Names}}\t{{.State}}'`;
}

/** Parse `docker ps --format '{{.Names}}\t{{.State}}'` output into a list. */
export function parseContainers(output: string): ContainerInfo[] {
  return output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, state] = l.split("\t");
      return { name: name ?? "", state: state ?? "" };
    })
    .filter((c) => c.name);
}

/** A Docker volume name as Docker accepts it (and nothing a shell would read as more than a word). */
const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;

/** Tail the running container's logs (compose: whole stack; else the app container). */
export function buildLogsScript(app: AppSpec, tail = 200): string {
  const n = Math.max(1, Math.min(2000, Math.floor(tail)));
  if (app.source === "COMPOSE") {
    return composeOpScript(app, `logs --no-color --tail ${n}`, " 2>&1", { kind: "logs", tail: n }, "all");
  }
  return `docker logs --tail ${n} ${containerName(app)} 2>&1`;
}

export function buildComposeDownScript(
  app: AppSpec,
  opts: { volumes?: boolean; keepVolumeNames?: readonly string[] } = {},
): string {
  const adopted = adoptedCompose(app);
  // An adopted project is the user's own: removing it never deletes its volumes and never removes its directory.
  if (adopted) return adoptedComposeScript(adopted, "down");
  // A converted stack's kept volumes (the customer's own data from before) must outlive it: `down -v` would take them, so the stack goes
  // down without it and then only the volumes THIS project created (its Compose label) are removed, never a kept name. A kept name that
  // is not a plain volume name removes nothing at all.
  const keep = opts.keepVolumeNames ?? [];
  const selective = !!opts.volumes && keep.length > 0;
  const keepSafe = keep.every((n) => VOLUME_NAME_RE.test(n));
  const vol = opts.volumes && !selective ? " -v" : "";
  const { pre, prefix } = composeOpEnv(app);
  const envf = opEnvFile(composeOpEnvPath(app));
  const art = composeArtifact(app);
  // `down -v` removes volumes: it must only ever act on a VALIDATED artifact, or - for a stack that has none - on the stack's
  // own Docker objects found by their Compose labels (never on whatever file is on disk).
  return [
    ...pre,
    envf.pre,
    ...gatedLifecycle(
      artifactGate(art.file, art.marker),
      // a stack that keeps volumes goes down without -v: its containers are removed first with their anonymous volumes (`rm -v` never
      // touches a named one), and its own named volumes are removed by label below
      selective
        ? `${composeEnv(prefix)}docker compose -p ${composeProject(app)} -f ${art.file} ${envf.arg}${ALL_PROFILES}rm -s -f -v >/dev/null 2>&1; ${composeEnv(prefix)}docker compose -p ${composeProject(app)} -f ${art.file} ${envf.arg}${ALL_PROFILES}down 2>/dev/null || true`
        : `${composeEnv(prefix)}docker compose -p ${composeProject(app)} -f ${art.file} ${envf.arg}${ALL_PROFILES}down${vol} 2>/dev/null || true`,
      labelLifecycleSteps(composeProject(app), art.workingDir, { kind: "down", volumes: !!opts.volumes && !selective, anonymousVolumes: selective }),
    ),
    ...(selective && keepSafe
      ? [
          `for TUGRA_V in $(docker volume ls -q --filter label=com.docker.compose.project=${composeProject(app)} 2>/dev/null); do case "$TUGRA_V" in ${keep.map(shq).join("|")}) ;; *) docker volume rm "$TUGRA_V" >/dev/null 2>&1 || true ;; esac; done`,
        ]
      : []),
    `rm -rf ${composeOpDir(app)} 2>/dev/null || true`,
  ].join("\n");
}
