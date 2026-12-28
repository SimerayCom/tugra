/**
 * Single source of truth for the app Configuration tab's left sub-nav.
 *
 * Each card declares which group it belongs to and when it is visible. The page
 * renders the groups that have at least one visible card, so a COMPOSE app (which
 * hides most build/resource cards) simply shows fewer menu entries. Keeping the
 * gating here — not inline in page.tsx — makes it unit-testable without rendering,
 * and the `ConfigCardId` union forces every card to have a group at compile time.
 */

import { isDockerfileApp } from "./apps";
export const CONFIG_GROUPS = [
  { key: "general", labelKey: "apps.cfgGroupGeneral" },
  { key: "build", labelKey: "apps.cfgGroupBuild" },
  { key: "environment", labelKey: "apps.cfgGroupEnvironment" },
  { key: "domains", labelKey: "apps.cfgGroupDomains" },
  { key: "storage", labelKey: "apps.cfgGroupStorage" },
  { key: "health-resources", labelKey: "apps.cfgGroupHealthResources" },
  { key: "automation", labelKey: "apps.cfgGroupAutomation" },
  { key: "danger", labelKey: "apps.cfgGroupDanger" },
] as const;

export type ConfigGroupKey = (typeof CONFIG_GROUPS)[number]["key"];
export const CONFIG_GROUP_KEYS: string[] = CONFIG_GROUPS.map((g) => g.key);
export const DEFAULT_CONFIG_GROUP: ConfigGroupKey = "general";

export type ConfigCardId =
  | "description"
  | "deploySettings"
  | "clusterDeploy"
  | "environment"
  | "move"
  | "tags"
  | "source"
  | "build"
  | "buildConfig"
  | "buildArgs"
  | "buildSecrets"
  | "dockerOptions"
  | "containerLabels"
  | "containerCommand"
  | "restartPolicy"
  | "credentials"
  | "env"
  | "databaseLinks"
  | "secretRefs"
  | "expose"
  | "domain"
  | "extraDomains"
  | "serviceDomains"
  | "domainOptions"
  | "basicAuth"
  | "redirects"
  | "extraPorts"
  | "networking"
  | "networkAliases"
  | "containerPort"
  | "customCert"
  | "volumes"
  | "hostMounts"
  | "volumeBackups"
  | "configMounts"
  | "healthCheck"
  | "limits"
  | "scheduledTasks"
  | "deployHooks"
  | "webhooks"
  | "deployGate"
  | "watchPaths"
  | "preview"
  | "danger";

/** The subset of an app's detail the gating predicates read. `AppDetail` satisfies this. */
export interface ConfigGatingFacts {
  source: string;
  isPreview: boolean;
  canWrite: boolean;
  clusterId: string | null;
  webhookToken: string | null;
  domain: string | null;
  extraDomains?: readonly string[];
  domainKind: string | null;
  volumes: readonly unknown[];
  /** A COMPOSE app's named volumes; `backedUp` = its volume backups cover it now (the owner opted it in); `backupable` = the owner can opt it in (the hub decides: never an external volume). */
  composeVolumes?: ReadonlyArray<{ key: string; backedUp?: boolean; backupable?: boolean; mounts: ReadonlyArray<{ service: string; path: string }> }>;
  hasConfigMounts: boolean;
  composePath: string | null; // set → a COMPOSE app sourced from git (editable source), vs a pasted compose
  /** Set → a compose stack still adopted from Coolify (its files and networks stay as they are): no database link until it is taken over. */
  composeAdopt?: unknown;
  /** With hasInlineDockerfile and no gitUrl: a Dockerfile app, which has no repository cards. */
  gitUrl?: string | null;
  hasInlineDockerfile?: boolean;
  /** TUGRA_PROXY_CIDR is turned on: its card stays reachable (to turn it off) even after the app's domain is removed. */
  proxyCidrEnv?: boolean;
  /** The app's stored extra ports (a swarm app keeps the card only to clear them: a swarm service never publishes them). */
  extraPorts?: readonly unknown[];
}

const notCompose = (a: ConfigGatingFacts) => a.source !== "COMPOSE";

/** An app built from a repository (a Dockerfile app is a GIT source without one). */
const hasRepo = (a: ConfigGatingFacts) => a.source === "GIT" && !isDockerfileApp(a);

/** A volume the backup card lists. `optional` marks a compose volume: it is backed up only once the owner chooses it (`chosen`). */
export interface BackupVolumeChoice {
  name: string;
  path: string;
  optional?: true;
  chosen?: boolean;
}

/** The volumes an app's volume backups can cover, as the backup card lists them: a plain app's declared volumes (always backed up); every
 *  named volume a compose app owns (never an external one), each backed up only when the owner has chosen it. */
export function backupVolumes(a: Pick<ConfigGatingFacts, "source" | "volumes" | "composeVolumes">): BackupVolumeChoice[] {
  if (a.source === "COMPOSE") {
    return (a.composeVolumes ?? [])
      .filter((v) => v.backupable ?? !!v.backedUp)
      .map((v) => ({ name: v.key, path: v.mounts[0]?.path ?? "", optional: true as const, chosen: !!v.backedUp }));
  }
  return (a.volumes as ReadonlyArray<{ name: string; path: string }>).map((v) => ({ name: v.name, path: v.path }));
}
/** A COMPOSE app sourced from git edits its repo/branch/path like a GIT app (vs a pasted compose). */
const isGitCompose = (a: ConfigGatingFacts) => a.source === "COMPOSE" && !!a.composePath;

/**
 * Every card, in display order within its group. The visibility predicates are
 * copied verbatim from the former inline JSX gates in page.tsx — keep them in sync.
 */
export const CONFIG_CARDS: { id: ConfigCardId; group: ConfigGroupKey; visible: (a: ConfigGatingFacts) => boolean }[] = [
  // General
  // Free-text operator note (Coolify parity). Metadata, so it shows for every app type; hidden on a
  // preview (ephemeral, inherits nothing). First card so a Coolify migrant finds the description up top.
  { id: "description", group: "general", visible: (a) => !a.isPreview },
  { id: "deploySettings", group: "general", visible: notCompose },
  { id: "clusterDeploy", group: "general", visible: notCompose },
  { id: "environment", group: "general", visible: () => true },
  // Move the app (and its data) to another server of the team. Previews follow their parent; clustered apps show it disabled.
  { id: "move", group: "general", visible: (a) => !a.isPreview },
  { id: "tags", group: "general", visible: (a) => !a.isPreview },
  // Build
  // Edit where the code/image comes from (GIT repo+branch / IMAGE ref) after create; COMPOSE edits via its file.
  { id: "source", group: "build", visible: (a) => (notCompose(a) || isGitCompose(a)) && !isDockerfileApp(a) && a.canWrite && !a.isPreview },
  // Edit how a Git app is built (build pack + its fields). GIT only.
  { id: "build", group: "build", visible: (a) => a.source === "GIT" && a.canWrite && !a.isPreview },
  { id: "buildConfig", group: "build", visible: notCompose },
  { id: "buildArgs", group: "build", visible: (a) => a.source === "GIT" },
  // BuildKit secret mounts — the card itself explains when the build pack (non-Dockerfile) cannot consume them.
  { id: "buildSecrets", group: "build", visible: (a) => a.source === "GIT" },
  { id: "dockerOptions", group: "build", visible: notCompose },
  // Container labels: the read-only applied-labels view for EVERY app type (compose + preview show a note instead
  // of the editor), so it is visible to any writer.
  { id: "containerLabels", group: "build", visible: (a) => a.canWrite },
  // Classic docker-run concept only: single-server Image/Git apps (not compose, not clustered, not a preview).
  { id: "containerCommand", group: "build", visible: (a) => notCompose(a) && a.canWrite && !a.isPreview && !a.clusterId },
  // Docker restart policy — classic docker-run apps only (compose/swarm declare their own), writer, not preview.
  { id: "restartPolicy", group: "build", visible: (a) => notCompose(a) && a.canWrite && !a.isPreview && !a.clusterId },
  { id: "credentials", group: "build", visible: () => true },
  // Environment
  { id: "env", group: "environment", visible: () => true },
  // Database links inject a managed DB's connection URI into the app's env; v1 is same-server, non-swarm apps: classic ones
  // and compose apps Tugra manages (the platform joins their containers to the DB network). Hide the card where linking can never work:
  // a preview, a swarm app, a compose stack still adopted from Coolify.
  { id: "databaseLinks", group: "environment", visible: (a) => (notCompose(a) || !a.composeAdopt) && !a.isPreview && !a.clusterId },
  // External secret-store refs resolve on every deploy path (classic, compose, swarm) — only previews carry none.
  { id: "secretRefs", group: "environment", visible: (a) => !a.isPreview },
  // Domains & Network
  { id: "expose", group: "domains", visible: (a) => a.canWrite && !a.isPreview },
  { id: "domain", group: "domains", visible: (a) => a.canWrite && !a.isPreview && a.domainKind === "custom" },
  // Extra alias hostnames: needs a primary domain + write access, classic/compose only (no swarm), not a preview. An app that is not exposed
  // still shows the ones it kept: one that another app holds now has to come off before the app can be exposed again.
  { id: "extraDomains", group: "domains", visible: (a) => a.canWrite && !a.isPreview && (a.domain ? !a.clusterId : (a.extraDomains?.length ?? 0) > 0) },
  // Per-service domains: COMPOSE apps only (route individual services to their own hostnames).
  { id: "serviceDomains", group: "domains", visible: (a) => a.source === "COMPOSE" && a.canWrite && !a.isPreview && !a.clusterId },
  { id: "domainOptions", group: "domains", visible: (a) => !!a.domain || !!a.proxyCidrEnv },
  // Basic auth protects a routed app with a username/password (Traefik basicauth) — needs a domain + write.
  { id: "basicAuth", group: "domains", visible: (a) => !!a.domain && a.canWrite && !a.isPreview },
  // Custom redirect rules (Traefik redirectregex) — needs a domain + write access, not a preview.
  { id: "redirects", group: "domains", visible: (a) => !!a.domain && a.canWrite && !a.isPreview },
  // Ingress container port — docker-run apps only (a compose app's port is inferred from its YAML).
  { id: "containerPort", group: "domains", visible: (a) => notCompose(a) && a.canWrite && !a.isPreview },
  // Extra published ports (raw TCP/UDP maps) — docker-run apps only (a compose app declares its own ports).
  { id: "extraPorts", group: "domains", visible: (a) => notCompose(a) && a.canWrite && !a.isPreview && (!a.clusterId || (a.extraPorts?.length ?? 0) > 0) },
  // Internal address + stable name + extra Docker networks — docker-run apps only (compose declares its own
  // networks; swarm deploys on the overlay, which doesn't take these).
  { id: "networking", group: "domains", visible: (a) => notCompose(a) && a.canWrite && !a.isPreview && !a.clusterId },
  // Docker network aliases — docker-run apps only (a compose app declares aliases in its YAML), and not for
  // swarm/cluster apps (the swarm deploy path does not emit --network-alias, so it would be a silent no-op).
  { id: "networkAliases", group: "domains", visible: (a) => notCompose(a) && a.canWrite && !a.isPreview && !a.clusterId },
  // Upload a custom TLS cert for this app's domain (served statically, no ACME). Needs a domain + write access.
  { id: "customCert", group: "domains", visible: (a) => a.canWrite && !a.isPreview && !!a.domain },
  // Storage
  { id: "volumes", group: "storage", visible: notCompose },
  // Host folder bind-mounts (e.g. a media library) — docker-run apps only; a COMPOSE stack declares its own.
  { id: "hostMounts", group: "storage", visible: notCompose },
  // Volume backups: a plain app's declared volumes, or the named volumes of a compose stack (the hub never takes an external one).
  // (always for a compose app that is not a preview: its database dumps are set up on this card)
  { id: "volumeBackups", group: "storage", visible: (a) => (a.source === "COMPOSE" && !a.isPreview) || backupVolumes(a).length > 0 },
  { id: "configMounts", group: "storage", visible: (a) => a.source === "COMPOSE" && a.canWrite && a.hasConfigMounts },
  // Health & Resources
  { id: "healthCheck", group: "health-resources", visible: notCompose },
  { id: "limits", group: "health-resources", visible: notCompose },
  // Automation
  { id: "scheduledTasks", group: "automation", visible: notCompose },
  // Pre/post-deploy hook commands: classic apps run them in a container of the app image; a COMPOSE app runs them
  // in a chosen service. Single-server, non-preview apps only — hide the card where execution is not wired.
  { id: "deployHooks", group: "automation", visible: (a) => (notCompose(a) || a.source === "COMPOSE") && !a.clusterId && !a.isPreview },
  { id: "webhooks", group: "automation", visible: (a) => !!a.webhookToken },
  // What a deployment has to pass before it starts; a preview follows its pull request.
  { id: "deployGate", group: "automation", visible: (a) => !a.isPreview && a.canWrite },
  // Watch paths gate which pushes deploy — git-sourced apps only (a GIT build or a compose-from-git app).
  { id: "watchPaths", group: "automation", visible: (a) => (hasRepo(a) || isGitCompose(a)) && a.canWrite && !a.isPreview },
  { id: "preview", group: "automation", visible: (a) => !a.isPreview && hasRepo(a) },
  // Danger zone — a labelled red area holding Delete, where a Coolify migrant looks for it. The header
  // "…" menu keeps a Delete shortcut too. Writers only (the whole Configuration tab is writer-gated).
  { id: "danger", group: "danger", visible: (a) => a.canWrite },
];

export interface VisibleConfigGroup {
  key: ConfigGroupKey;
  labelKey: string;
  cardIds: ConfigCardId[];
}

/** Groups that have >=1 visible card, in CONFIG_GROUPS order, each with its visible cards in display order. */
export function visibleConfigGroups(a: ConfigGatingFacts): VisibleConfigGroup[] {
  const out: VisibleConfigGroup[] = [];
  for (const g of CONFIG_GROUPS) {
    const cardIds = CONFIG_CARDS.filter((c) => c.group === g.key && c.visible(a)).map((c) => c.id);
    if (cardIds.length > 0) out.push({ key: g.key, labelKey: g.labelKey, cardIds });
  }
  return out;
}
