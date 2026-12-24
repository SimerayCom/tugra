import { PROJECT_MOVE_BLOCKERS, PROJECT_MOVE_WARNINGS, type ProjectMoveBlockerCode, type ProjectMoveItemKind, type ProjectMoveWarningCode } from "@tugra/shared";

/**
 * Planning a project move (lane H), pure: which of a project's items move, in what order, and what stops the move. The service loads the
 * facts, this decides. Names, ids and fixed codes only; no value of any variable or credential.
 *
 * What moves: every application (a compose "service" is an application here), every database, with their volumes and domains. An app's
 * own move (volumes, domains, the safety copy) is the existing app move; a database's data moves by a backup restored into a copy on the
 * target (the platform has no volume transfer for a database), so a database needs a backup destination both servers can reach.
 */

export { PROJECT_MOVE_BLOCKERS, PROJECT_MOVE_WARNINGS };

/** One finding of an app's own move preflight (or of a server check) with its structured parameters (names, versions, byte counts). */
export interface PlanFinding {
  code: string;
  details?: Record<string, unknown>;
}

export interface PlanBlocker {
  code: ProjectMoveBlockerCode;
  /** The item (name) or server the blocker is about. */
  ref?: string;
  /** For `app_preflight_failed`: the app move preflight's own blocker codes. */
  codes?: string[];
  /** The same blockers with their details (the web shows each with its own text and numbers): `app_preflight_failed`, `host_check_failed`; `target_disk_*` carries the disk figures in `details`. */
  items?: PlanFinding[];
  details?: Record<string, unknown>;
}

export interface PlanApp {
  id: string;
  name: string;
  serverId: string;
  status: string;
  /** Managed databases linked to this app (links are per server, so the move unlinks and relinks them). */
  linkedDbIds: string[];
  /** A swarm service: its cluster schedules it, so it is not moved (and said so). */
  clusterId?: string | null;
}
export interface PlanDb {
  id: string;
  name: string;
  engine: string;
  serverId: string;
  status: string;
  backupDestinationId: string | null;
  /** Its backup storage is an SFTP server, which a move cannot carry data through. */
  sftpStorage?: boolean;
  extraVolumes: number;
  pitrEnabled: boolean;
  /** Ids of apps outside this project that are linked to it. */
  outsideLinkedApps: string[];
}

/**
 * What the preview found about ONE Tugra-owned local image (`localhost/tugra-exact/...`, kept only on the source server) an item runs:
 * `carry` = the target lacks it and it travels with the move, `present` = the target already has the identical image, `unavailable` =
 * the source cannot give it (so the target could never run the identical image).
 */
export interface PlanImage {
  /** The name of the application or database that runs it. */
  itemName: string;
  state: "present" | "carry" | "unavailable";
  /** The image's size as the source's docker reports it; null when not known. */
  sizeBytes: number | null;
}

export interface PlanInput {
  sourceServerId: string | null;
  targetServerId: string;
  apps: PlanApp[];
  dbs: PlanDb[];
  agentOnline: { source: boolean; target: boolean };
  serversReady: { source: boolean; target: boolean };
  /** Engines whose data can be dumped and restored (the backup pipeline). */
  backupEngines: ReadonlySet<string>;
  activeProjectMove: boolean;
  /** Per app id: the app move preflight's blockers (codes only), already filtered of the ones the project move resolves itself. */
  appPreflight: Record<string, string[]>;
  appsWithActiveMove: ReadonlySet<string>;
  /** The local images of the items that move (see {@link PlanImage}); absent or empty = none. */
  images?: PlanImage[];
  /** Per app id: the app move preflight's blockers with their details (the codes above, structured). */
  appFindings?: Record<string, PlanFinding[]>;
  /** Per app id: what the app's preflight says without stopping the move (an image that is built again, a registry that could not be asked). */
  appNotices?: Record<string, PlanFinding[]>;
  /** Server checks that belong to the project as a whole (databases need them even when no app moves): per server name. */
  hostFindings?: Array<{ server: string; findings: PlanFinding[] }>;
  /** The project's whole disk need on the target, measured once; absent = nothing to size. */
  disk?: ProjectDiskInput | null;
}

export interface PlannedItem {
  kind: ProjectMoveItemKind;
  refId: string;
  name: string;
  /** Databases first: the apps that use them follow once the data is there. */
  order: number;
  /** A NEW (never deployed) database has no data: only its configuration moves. */
  configOnly: boolean;
}

export interface Plan {
  sourceServerId: string | null;
  items: PlannedItem[];
  blockers: PlanBlocker[];
  warnings: Array<{ code: ProjectMoveWarningCode; ref?: string; /** `image_carried`: the bytes that travel, when the source reported them. */ bytes?: number; /** `app_notice`: the app preflight's notes. */ items?: PlanFinding[] }>;
}

/** The preflight blockers the project move clears itself (it unlinks the app's databases and switches the database network off first). */
export const SELF_RESOLVED_APP_BLOCKERS: readonly string[] = ["db_links_exist", "db_network"];

/** The server that is the move's source: the one named, else the only one the project's items sit on. */
export function resolveSource(requested: string | undefined, apps: readonly { serverId: string }[], dbs: readonly { serverId: string }[]): { serverId: string | null; several: boolean } {
  if (requested) return { serverId: requested, several: false };
  const servers = new Set([...apps.map((a) => a.serverId), ...dbs.map((d) => d.serverId)]);
  if (servers.size === 1) return { serverId: [...servers][0], several: false };
  return { serverId: null, several: servers.size > 1 };
}

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** What the whole project puts on the target: every app volume, every carried image and every database's data (restored there), measured on the source. */
export interface ProjectDiskInput {
  /** Sum of everything that ends up in the target's Docker root. */
  totalBytes: number;
  /** The biggest single item (staging holds one at a time). */
  largestBytes: number;
  /** Free space on the target: Docker's root and the staging area; null = could not be read. */
  targetDockerFreeBytes: number | null;
  targetStagingFreeBytes: number | null;
  /** Both areas on one device (an unknown id counts as one: the stricter rule). */
  sameDevice: boolean;
  /** A database or volume whose size could not be read: the verdict is "unknown", never "fits". */
  unsizedItems: string[];
  server: string;
}

/**
 * The project-wide disk rule: the target's Docker root must hold everything (5 percent + 512 MiB margin) and staging must hold the biggest
 * item (2 percent + 512 MiB); on one device both at once (5 percent of the total + 2 percent of the biggest + 1 GiB). Same shape as one app move's rule (move-preflight diskVerdict), summed.
 */
export function projectDiskVerdict(d: ProjectDiskInput): PlanBlocker | null {
  if (d.unsizedItems.length) return { code: "target_disk_unknown", ref: d.server, details: { items: d.unsizedItems } };
  if (d.totalBytes <= 0) return null;
  if (d.targetDockerFreeBytes == null || d.targetStagingFreeBytes == null) return { code: "target_disk_unknown", ref: d.server };
  const dockerNeed = 1.05 * d.totalBytes + 512 * MiB;
  const stageNeed = 1.02 * d.largestBytes + 512 * MiB;
  if (d.sameDevice) {
    const need = Math.ceil(1.05 * d.totalBytes + 1.02 * d.largestBytes + GiB);
    return d.targetDockerFreeBytes < need ? { code: "target_disk_insufficient", ref: d.server, details: { needBytes: need, freeBytes: d.targetDockerFreeBytes, area: "shared" } } : null;
  }
  if (d.targetDockerFreeBytes < dockerNeed) return { code: "target_disk_insufficient", ref: d.server, details: { needBytes: Math.ceil(dockerNeed), freeBytes: d.targetDockerFreeBytes, area: "docker" } };
  if (d.targetStagingFreeBytes < stageNeed) return { code: "target_disk_insufficient", ref: d.server, details: { needBytes: Math.ceil(stageNeed), freeBytes: d.targetStagingFreeBytes, area: "staging" } };
  return null;
}

export function planProjectMove(input: PlanInput): Plan {
  const blockers: PlanBlocker[] = [];
  const warnings: Plan["warnings"] = [];
  const block = (b: PlanBlocker) => blockers.push(b);
  const src = input.sourceServerId;

  const onSource = input.apps.filter((a) => a.serverId === src);
  // A swarm service is scheduled by its cluster, not pinned to a server: it is never moved (the project says so) and stays where it is.
  const swarm = onSource.filter((a) => !!a.clusterId);
  const apps = onSource.filter((a) => !a.clusterId);
  const dbs = input.dbs.filter((d) => d.serverId === src);
  const behind = input.apps.length - onSource.length + (input.dbs.length - dbs.length);

  if (!src) block({ code: "items_on_several_servers" });
  if (src && src === input.targetServerId) block({ code: "same_server" });
  if (src && apps.length + dbs.length === 0) block({ code: "empty_project" });
  if (input.activeProjectMove) block({ code: "project_move_active" });
  if (!input.agentOnline.source) block({ code: "agent_offline_source", ref: src ?? undefined });
  if (!input.agentOnline.target) block({ code: "agent_offline_target", ref: input.targetServerId });
  if (!input.serversReady.source || !input.serversReady.target) block({ code: "server_not_ready" });
  if (behind > 0) warnings.push({ code: "items_left_behind" });
  for (const a of swarm) warnings.push({ code: "swarm_service_not_moved", ref: a.name });

  const inProject = new Set([...apps.map((a) => a.id)]);
  for (const d of dbs) {
    const configOnly = d.status === "NEW";
    if (!configOnly && d.status !== "RUNNING") block({ code: "db_not_ready", ref: d.name });
    if (configOnly) {
      warnings.push({ code: "db_config_only", ref: d.name });
      continue;
    }
    if (!input.backupEngines.has(d.engine)) block({ code: "db_engine_unsupported", ref: d.name });
    if (!d.backupDestinationId || d.sftpStorage) block({ code: "db_needs_s3_destination", ref: d.name });
    // the extra volumes travel with the database: copied volume by volume while it is stopped, after its data was restored
    if (d.extraVolumes > 0) warnings.push({ code: "db_extra_volumes_carried", ref: d.name });
    if (d.outsideLinkedApps.some((id) => !inProject.has(id))) block({ code: "db_linked_outside", ref: d.name });
    if (d.pitrEnabled) warnings.push({ code: "pitr_not_carried", ref: d.name });
  }

  for (const a of apps) {
    if (input.appsWithActiveMove.has(a.id)) block({ code: "app_move_active", ref: a.name });
    const codes = (input.appPreflight[a.id] ?? []).filter((c) => !SELF_RESOLVED_APP_BLOCKERS.includes(c));
    if (codes.length) {
      const items = (input.appFindings?.[a.id] ?? []).filter((f) => codes.includes(f.code));
      block({ code: "app_preflight_failed", ref: a.name, codes, ...(items.length ? { items } : {}) });
    }
    const notes = input.appNotices?.[a.id] ?? [];
    if (notes.length) warnings.push({ code: "app_notice", ref: a.name, items: notes });
    if (a.linkedDbIds.length) warnings.push({ code: "app_redeploy_after_relink", ref: a.name });
  }

  // A local image the source alone holds: it travels with the move (a warning, with its size) or, when the source cannot give it, the move
  // must not start (it would fail after the copy was made). One line per item however many images it has.
  const byItem = new Map<string, PlanImage[]>();
  for (const img of input.images ?? []) byItem.set(img.itemName, [...(byItem.get(img.itemName) ?? []), img]);
  for (const [name, imgs] of byItem) {
    if (imgs.some((i) => i.state === "unavailable")) block({ code: "image_unavailable", ref: name });
    else if (imgs.some((i) => i.state === "carry")) {
      const carried = imgs.filter((i) => i.state === "carry");
      const known = carried.every((i) => i.sizeBytes !== null);
      warnings.push({ code: "image_carried", ref: name, ...(known ? { bytes: carried.reduce((n, i) => n + (i.sizeBytes ?? 0), 0) } : {}) });
    }
  }

  for (const h of input.hostFindings ?? []) if (h.findings.length) block({ code: "host_check_failed", ref: h.server, items: h.findings });
  if (input.disk) {
    const d = projectDiskVerdict(input.disk);
    if (d) block(d);
  }

  const items: PlannedItem[] = [
    ...dbs.map((d, i) => ({ kind: "database" as const, refId: d.id, name: d.name, order: i, configOnly: d.status === "NEW" })),
    ...apps.map((a, i) => ({ kind: "application" as const, refId: a.id, name: a.name, order: dbs.length + i, configOnly: false })),
  ];
  return { sourceServerId: src, items, blockers, warnings };
}

/** Pure ordering helper: apps that use no database first would shorten nothing here; keep input order, databases before apps. */
export const isTerminalPhase = (p: string): boolean => p === "COMPLETED" || p === "ROLLED_BACK" || p === "FAILED";

/** Does a variable value name this host as a host (a URL host, a bare value, `host:port`)? A longer word that merely contains it does not count. */
export function valueNamesHost(value: string, host: string): boolean {
  const esc = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[@/=,;\\s])${esc}($|[:/?,;\\s])`, "i").test(value);
}

/**
 * The connection strings the move must keep working. A project move's copy of a database keeps its login and answers to the names the
 * source answered to (its container name and the names Coolify gave it), so an app whose own variables name the database (no link) keeps
 * reaching it unchanged. What would break: an app OUTSIDE the project that names a moving database (the source is set aside: it loses it,
 * a blocker), and a moving app that reaches a database by the old server's address (that address changes, a warning). An app whose
 * variables could not be read is said, never taken as "uses nothing".
 */
export function envDbReferences(input: {
  dbs: Array<{ name: string; names: string[] }>;
  apps: Array<{ name: string; moving: boolean; values: string[] | null }>;
  sourceAddresses: string[];
}): { blockers: PlanBlocker[]; warnings: Plan["warnings"] } {
  const blockers: PlanBlocker[] = [];
  const warnings: Plan["warnings"] = [];
  for (const a of input.apps) {
    if (a.values === null) {
      warnings.push({ code: "env_unreadable", ref: a.name });
      continue;
    }
    if (!a.moving) {
      const used = input.dbs.find((d) => d.names.some((n) => a.values!.some((v) => valueNamesHost(v, n))));
      if (used) blockers.push({ code: "db_used_outside", ref: a.name });
      continue;
    }
    if (input.sourceAddresses.some((ip) => a.values!.some((v) => valueNamesHost(v, ip)))) warnings.push({ code: "db_reached_by_address", ref: a.name });
  }
  return { blockers, warnings };
}
