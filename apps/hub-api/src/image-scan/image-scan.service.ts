import { ConflictException, HttpException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { ImageScan, Prisma } from "@prisma/client";
import { AgentCommandTimeoutException } from "../agent-gateway/agent-offline.exception";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AuditService } from "../audit/audit.service";
import { loadProjectCtx, loadProjectCtxMany } from "../common/resource-project";
import { TeamAccessService, canAccessResource } from "../common/team-access.service";
import { mapLimit } from "../importer/sources/map-limit";
import { composeAppsByProject, resolveContainerLabel } from "../metrics/container-metrics.service";
import { PrismaService } from "../prisma/prisma.service";
import { sendTemplated } from "../server-ops/template-ops";
import type { AppImageScanView, ImageScanSettingsView, ImageScanSummaryView, ScanStatus } from "./dto";
import { newerRelease, supportEnded } from "./eol";
import { VulnFeedService, unjudged } from "./feed.service";
import { TOO_MANY_LIBRARIES, buildLibraryListScript, parseLibraryList, type Library, type LibraryKind } from "./libraries";
import { FEEDS, LIBRARY_FEED, OS_FEEDS, countFindings, ecosystemOf, matchPackages, sortFindings, type Feed, type Finding, type SeverityCounts } from "./osv";
import { buildPackageListScript, parsePackageList, type OsPackage } from "./packages";
import { updatesOf, type LibraryFinding, type LibraryUpdate } from "./updates";

export const LIST_TIMEOUT_MS = 4 * 60_000;
/** Reading the libraries streams the container's whole filesystem on its server. */
export const LIBRARIES_TIMEOUT_MS = 11 * 60_000; // the script may read the container's files twice, 5 minutes each
/** The packages of a container do not change; one that installs something at run time is read again after this. */
const REREAD_MS = 7 * 24 * 3_600_000;
const RETRY_FAILED_MS = 6 * 3_600_000;
/** Containers read per server in one pass, one after the other: a scan never competes with a deploy for the whole host. */
const PER_SERVER = 5;
const SERVERS_AT_ONCE = 3;
/** Findings stored and shown per image; the counts are always of all of them. */
const MAX_FINDINGS = 500;
const MAX_UPDATES = 100;
/** The lists are asked for every day. One this old misses what was published since: "no issues" in it is not said as such. */
export const STALE_LIST_MS = 3 * 24 * 3_600_000;
const NO_COUNTS: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0 };
export const LIBRARY_KINDS: readonly LibraryKind[] = ["npm", "pypi"];
const MANUAL_THROTTLE_MS = 60_000;
/** ContainerState is written every minute or so; an older row says nothing about what runs now. */
const STATE_MAX_AGE_MS = 10 * 60_000;
const APP_SELECT = { id: true, name: true, teamId: true, serverId: true, environmentId: true, clusterId: true, source: true, composeAdopt: true } as const;

interface Target {
  appId: string;
  serverId: string;
  container: string;
  containerId: string;
}

type AppRow = { id: string; name: string; teamId: string; serverId: string; environmentId: string; clusterId: string | null; source: string; composeAdopt: unknown };

/**
 * Known vulnerabilities in the images apps run. The packages are read on the app's server without starting anything of the image, and
 * matched in the hub against public advisory files it downloaded. Off by default (the owner's switch, since the hub then downloads).
 * What cannot be judged (another distribution, no package database, a failed read) is said, never shown as clean.
 */
@Injectable()
export class ImageScanService {
  private readonly logger = new Logger(ImageScanService.name);
  private readonly manual = new Map<string, number>();
  private pass: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly feeds: VulnFeedService,
  ) {}

  async enabled(): Promise<boolean> {
    return (await this.prisma.imageScanSettings.findUnique({ where: { id: "singleton" } }))?.enabled ?? false;
  }

  async settings(): Promise<ImageScanSettingsView> {
    const rows = await this.prisma.vulnFeed.findMany();
    return {
      enabled: await this.enabled(),
      feeds: rows
        .filter((r): r is typeof r & { id: Feed } => (FEEDS as readonly string[]).includes(r.id))
        .map((r) => ({ id: r.id, records: r.records, fetchedAt: r.fetchedAt?.toISOString() ?? null, error: r.error })),
    };
  }

  /** The instance owner's switch (the controller guards it). Turning it off also removes what was collected. */
  async setEnabled(userId: string, enabled: boolean): Promise<ImageScanSettingsView> {
    await this.prisma.imageScanSettings.upsert({ where: { id: "singleton" }, create: { id: "singleton", enabled }, update: { enabled } });
    if (enabled) void this.runPass();
    else await this.wipe();
    await this.audit.log({ actor: userId, action: "instance.image_scan.update", target: "instance", meta: { enabled } });
    return this.settings();
  }

  // ---- reads ----

  private async loadApp(userId: string, appId: string): Promise<AppRow> {
    const app = await this.prisma.application.findUnique({ where: { id: appId }, select: APP_SELECT });
    if (!app) throw new NotFoundException("application not found");
    await this.access.requireResourceAccess(userId, app.teamId, { resourceId: app.id, resolveProjectId: async () => (await loadProjectCtx(this.prisma, app.environmentId)).projectId });
    return app;
  }

  async appView(userId: string, appId: string): Promise<AppImageScanView> {
    const app = await this.loadApp(userId, appId);
    const [enabled, rows, perms] = await Promise.all([
      this.enabled(),
      this.prisma.imageScan.findMany({ where: { applicationId: app.id }, orderBy: { container: "asc" } }),
      this.access.membershipPermissions(userId, app.teamId),
    ]);
    const now = new Date();
    return {
      enabled,
      canScan: enabled && !app.clusterId && !!perms?.has("apps:deploy"),
      images: enabled
        ? rows.map((r) => ({
            container: r.container,
            distro: r.distro,
            release: r.release,
            status: statusOf(r),
            packageCount: r.packageCount,
            critical: r.critical,
            high: r.high,
            medium: r.medium,
            low: r.low,
            unknown: r.unknown,
            fixable: r.fixable,
            supportEnded: endOf(r, now),
            newerRelease: newerOf(r),
            readAt: r.readAt.toISOString(),
            matchedAt: r.matchedAt?.toISOString() ?? null,
            listStale: listStale(r, now),
            findings: r.findings as unknown as Finding[],
            libraries: librariesView(r),
          }))
        : [],
    };
  }

  /** One line per app the caller may open, the worst first. */
  async summary(userId: string, teamId?: string): Promise<ImageScanSummaryView> {
    const enabled = await this.enabled();
    if (!enabled) return { enabled, apps: [] };
    const byTeam = await this.access.accessByTeam(userId);
    const teams = [...byTeam.keys()].filter((t) => !teamId || t === teamId);
    const rows = await this.prisma.imageScan.findMany({
      where: { application: { teamId: { in: teams } } },
      select: {
        serverId: true, distro: true, release: true, status: true, matchedAt: true, critical: true, high: true, medium: true, low: true, unknown: true, fixable: true, readAt: true,
        containerId: true, libStatus: true, libContainerId: true, libMatchedAt: true, libCounts: true,
        application: { select: { id: true, name: true, teamId: true, environmentId: true } },
      },
    });
    const projects = await loadProjectCtxMany(this.prisma, rows.map((r) => r.application.environmentId));
    const now = new Date();
    const out = new Map<string, ImageScanSummaryView["apps"][number]>();
    // anything but "ok" says more than "ok": a part of the app was not judged
    const rank: Record<ScanStatus, number> = { failed: 4, uncovered: 3, pending: 2, empty: 1, ok: 0 };
    for (const r of rows) {
      const app = r.application;
      if (!canAccessResource(byTeam.get(app.teamId), app.id, projects.get(app.environmentId)?.projectId ?? null)) continue;
      const libs = libCountsOf(r);
      const n = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0 };
      for (const k of COUNTED) n[k] = r[k] + libs[k];
      const os = statusOf(r);
      const read = libStatusOf(r);
      const lib = read === "too_many" ? "failed" : read;
      const status = (lib === "failed" || lib === "pending") && rank[lib] > rank[os] ? lib : os === "empty" && lib === "ok" ? "ok" : os;
      const e = out.get(app.id);
      if (!e) {
        out.set(app.id, {
          appId: app.id, name: app.name, serverId: r.serverId, status, images: 1, ...n,
          supportEnded: endOf(r, now) !== null, listStale: listStale(r, now), readAt: r.readAt.toISOString(),
        });
        continue;
      }
      e.images++;
      for (const k of COUNTED) e[k] += n[k];
      if (rank[status] > rank[e.status]) e.status = status;
      e.supportEnded ||= endOf(r, now) !== null;
      e.listStale ||= listStale(r, now);
      if (r.readAt.toISOString() < e.readAt) e.readAt = r.readAt.toISOString();
    }
    return { enabled, apps: [...out.values()].sort((a, b) => b.critical - a.critical || b.high - a.high || b.medium - a.medium || a.name.localeCompare(b.name)) };
  }

  /** "Scan now" on one app: read its containers again and match them. */
  async scanApp(userId: string, appId: string): Promise<AppImageScanView> {
    const app = await this.loadApp(userId, appId);
    await this.access.requirePermission(userId, app.teamId, "apps:deploy");
    if (!(await this.enabled())) throw new ConflictException("image scanning is turned off on this instance");
    if (app.clusterId) throw new ConflictException("the images of a swarm app are not scanned yet");
    const last = this.manual.get(app.id) ?? 0;
    if (Date.now() - last < MANUAL_THROTTLE_MS) return this.appView(userId, appId);
    if (!this.agentWs.isOnline(app.serverId)) throw new ServiceUnavailableException("the app's server is offline");
    const targets = (await this.targets([app.serverId])).filter((t) => t.appId === app.id);
    if (!targets.length) throw new ConflictException("this app has no running container to scan");
    if (this.manual.size > 5_000) this.manual.clear();
    this.manual.set(app.id, Date.now());
    for (const t of targets.slice(0, PER_SERVER * 2)) if (await this.enabled()) await this.read(t);
    await this.match({ applicationId: app.id });
    // the libraries take longer than a request may: the pass started below reads them
    await this.prisma.imageScan.updateMany({ where: { applicationId: app.id }, data: { libReadAt: null } });
    if (!(await this.enabled())) {
      await this.wipe();
      throw new ConflictException("image scanning was turned off meanwhile");
    }
    void this.runPass(); // fetches the advisories of a release seen here for the first time (minutes, so not inside this request)
    await this.audit.log({ actor: userId, action: "app.image_scan.run", target: app.id, meta: { containers: targets.length } });
    return this.appView(userId, appId);
  }

  // ---- the hub's own passes ----

  /** One pass over the fleet: read what is new, refresh the advisories when due, match. Overlapping calls share it. Never throws. */
  runPass(): Promise<void> {
    this.pass ??= this.passOnce()
      .catch((e) => this.logger.warn(`image scan pass failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        this.pass = null;
      });
    return this.pass;
  }

  private async passOnce(): Promise<void> {
    if (!(await this.enabled())) return;
    try {
      await this.scanFleet();
    } finally {
      // switched off while this pass ran: what it wrote after the clean-up goes too
      if (!(await this.enabled())) await this.wipe();
    }
  }

  private async scanFleet(): Promise<void> {
    const servers = await this.prisma.server.findMany({ where: { status: "ONLINE" }, select: { id: true } });
    const online = servers.map((s) => s.id).filter((id) => this.agentWs.isOnline(id));
    const targets = await this.targets(online);
    const rows = await this.prisma.imageScan.findMany({ where: { serverId: { in: online } }, select: { id: true, applicationId: true, container: true, containerId: true, serverId: true, status: true, readAt: true } });
    const byKey = new Map(rows.map((r) => [`${r.applicationId}/${r.container}`, r]));
    const now = Date.now();
    const due = targets.filter((t) => {
      const r = byKey.get(`${t.appId}/${t.container}`);
      if (!r || r.containerId !== t.containerId) return true;
      return now - r.readAt.getTime() > (r.status === "failed" ? RETRY_FAILED_MS : REREAD_MS);
    });
    // A result of a container that is gone (removed, renamed, moved to another server) is not this app's any more.
    const running = new Set(targets.map((t) => `${t.appId}/${t.container}`));
    const seen = new Set(await this.reportingServers(online));
    const gone = rows.filter((r) => seen.has(r.serverId) && !running.has(`${r.applicationId}/${r.container}`)).map((r) => r.id);
    if (gone.length) await this.prisma.imageScan.deleteMany({ where: { id: { in: gone } } });

    const perServer = new Map<string, Target[]>();
    for (const t of due) perServer.set(t.serverId, [...(perServer.get(t.serverId) ?? []), t]);
    await mapLimit([...perServer.values()], SERVERS_AT_ONCE, async (list) => {
      for (const t of list.slice(0, PER_SERVER)) if (await this.enabled()) await this.read(t);
    });
    if (!(await this.enabled())) return;
    const changed = await this.refreshFeeds();
    // new rows have no match yet; a new advisory file is matched against every stored list
    await this.match(changed ? {} : { matchedAt: null });
    await this.scanLibraries(online, targets);
  }

  /** The same for the npm and Python packages, after the system packages: their file is by far the largest download. */
  private async scanLibraries(online: string[], targets: Target[]): Promise<void> {
    const rows = await this.prisma.imageScan.findMany({ where: { serverId: { in: online } }, select: { applicationId: true, container: true, containerId: true, libContainerId: true, libStatus: true, libReadAt: true } });
    const byKey = new Map(rows.map((r) => [`${r.applicationId}/${r.container}`, r]));
    const now = Date.now();
    const perServer = new Map<string, Target[]>();
    for (const t of targets) {
      const r = byKey.get(`${t.appId}/${t.container}`);
      if (!r || r.containerId !== t.containerId) continue; // its system packages come first, on the next pass
      if (r.libContainerId === r.containerId && r.libReadAt && now - r.libReadAt.getTime() <= (r.libStatus === "failed" ? RETRY_FAILED_MS : REREAD_MS)) continue;
      perServer.set(t.serverId, [...(perServer.get(t.serverId) ?? []), t]);
    }
    await mapLimit([...perServer.values()], SERVERS_AT_ONCE, async (list) => {
      for (const t of list.slice(0, PER_SERVER)) if (await this.enabled()) await this.readLibraries(t);
    });
    if (!(await this.enabled())) return;
    const changed = await this.refreshLibraryFeeds();
    await this.matchLibraries(changed ? {} : { libMatchedAt: null });
  }

  private async wipe(): Promise<void> {
    await this.prisma.$transaction([this.prisma.imageScan.deleteMany({}), this.prisma.vulnAdvisory.deleteMany({}), this.prisma.vulnHarmfulNames.deleteMany({}), this.prisma.vulnFeed.deleteMany({})]);
  }

  /** Servers whose container states are fresh: only there "not in the list" means "gone". */
  private async reportingServers(serverIds: string[]): Promise<string[]> {
    const rows = await this.prisma.containerState.findMany({ where: { serverId: { in: serverIds }, updatedAt: { gt: new Date(Date.now() - STATE_MAX_AGE_MS) } }, select: { serverId: true }, distinct: ["serverId"] });
    return rows.map((r) => r.serverId);
  }

  /** The running containers of (non-swarm) apps on these servers, from what the health poll last saw. */
  private async targets(serverIds: string[]): Promise<Target[]> {
    if (!serverIds.length) return [];
    const [states, apps] = await Promise.all([
      this.prisma.containerState.findMany({
        where: { serverId: { in: serverIds }, status: "running", updatedAt: { gt: new Date(Date.now() - STATE_MAX_AGE_MS) } },
        select: { serverId: true, containerName: true, containerId: true, composeProject: true },
        orderBy: { containerName: "asc" },
      }),
      this.prisma.application.findMany({ where: { serverId: { in: serverIds }, clusterId: null }, select: APP_SELECT }),
    ]);
    const out: Target[] = [];
    for (const serverId of serverIds) {
      const here = apps.filter((a) => a.serverId === serverId);
      const names = new Map(here.map((a) => [a.id, a.name]));
      const projects = composeAppsByProject(here);
      for (const s of states) {
        if (s.serverId !== serverId) continue;
        const l = resolveContainerLabel(s.containerName, names, new Map(), undefined, projects.get(s.composeProject ?? ""));
        if (l.kind === "app" && l.resourceId) out.push({ appId: l.resourceId, serverId, container: s.containerName, containerId: s.containerId });
      }
    }
    return out;
  }

  /** Read one container's packages and store them (or that they could not be read). Never throws for the server's sake. */
  private async read(t: Target): Promise<void> {
    let list: ReturnType<typeof parsePackageList> = null;
    try {
      const r = await sendTemplated(this.agentWs, t.serverId, "image.packages", { container: t.container }, buildPackageListScript(t.container), LIST_TIMEOUT_MS);
      if (r.exitCode === 0) list = parsePackageList(r.output);
    } catch (e) {
      // offline or not permitted on this server: nothing was learnt, the old result stays (a read that ran out of time did fail)
      if (e instanceof HttpException && !(e instanceof AgentCommandTimeoutException)) return;
      this.logger.warn(`package list failed on server ${t.serverId}: ${e instanceof Error ? e.constructor.name : "error"}`);
    }
    const status = !list ? "failed" : list.kind === "none" ? "empty" : ecosystemOf(list) ? "ok" : "uncovered";
    const data = {
      serverId: t.serverId,
      containerId: t.containerId,
      imageId: list?.imageId ?? null,
      distro: list?.distro ?? "",
      release: list?.release ?? "",
      status,
      packages: (list?.packages ?? []) as unknown as Prisma.InputJsonValue,
      packageCount: list?.packages.length ?? 0,
      ...countFindings([]),
      findings: [] as Prisma.InputJsonValue,
      readAt: new Date(),
      matchedAt: null,
    };
    try {
      await this.prisma.imageScan.upsert({
        where: { applicationId_container: { applicationId: t.appId, container: t.container } },
        create: { applicationId: t.appId, container: t.container, ...data },
        update: data,
      });
    } catch (e) {
      // the app was deleted meanwhile
      this.logger.warn(`image scan of ${t.appId} not stored: ${e instanceof Error ? e.constructor.name : "error"}`);
    }
  }

  /** Read one container's npm and Python packages next to its stored system packages. Never throws for the server's sake. */
  private async readLibraries(t: Target): Promise<void> {
    const row = await this.prisma.imageScan.findUnique({ where: { applicationId_container: { applicationId: t.appId, container: t.container } }, select: { packages: true } });
    if (!row) return;
    let list: Library[] | null = null;
    let tooMany = false;
    try {
      const r = await this.agentWs.sendCommand(t.serverId, buildLibraryListScript(t.container), "bulk", LIBRARIES_TIMEOUT_MS);
      if (r.exitCode === 0) list = parseLibraryList(r.output, new Set((row.packages as unknown as OsPackage[]).map((p) => p.name)));
      tooMany = r.exitCode === TOO_MANY_LIBRARIES;
    } catch (e) {
      if (e instanceof HttpException && !(e instanceof AgentCommandTimeoutException)) return;
      this.logger.warn(`library list failed on server ${t.serverId}: ${e instanceof Error ? e.constructor.name : "error"}`);
    }
    // the container can be replaced while its filesystem is read: then this list belongs to no row any more
    await this.prisma.imageScan.updateMany({
      where: { applicationId: t.appId, container: t.container, containerId: t.containerId },
      data: {
        libStatus: tooMany ? "too_many" : !list ? "failed" : list.length ? "ok" : "empty",
        libContainerId: t.containerId,
        libReadAt: new Date(),
        libMatchedAt: null,
        libPackages: (list ?? []) as unknown as Prisma.InputJsonValue,
        libCount: list?.length ?? 0,
        libCounts: { ...NO_COUNTS },
        libFindings: [],
        libUpdates: [],
      },
    });
  }

  /** The languages' advisory files, once an image has packages of that language. */
  private async refreshLibraryFeeds(): Promise<boolean> {
    const due: LibraryKind[] = [];
    for (const kind of LIBRARY_KINDS) if (await this.feeds.due(LIBRARY_FEED[kind], [LIBRARY_FEED[kind]])) due.push(kind);
    // a new package can have a harmful-package record in the file that was left out when nothing used it
    const waiting = await this.prisma.imageScan.findMany({ where: { libStatus: "ok", libMatchedAt: null }, select: { id: true } });
    if (!due.length && !waiting.length) return false;
    const rows = await this.prisma.imageScan.findMany({ where: { libStatus: "ok" }, select: { libPackages: true } });
    const names = new Map<LibraryKind, Set<string>>(LIBRARY_KINDS.map((k) => [k, new Set<string>()]));
    for (const r of rows) for (const l of r.libPackages as unknown as Library[]) names.get(l.kind)?.add(l.name);
    let changed = false;
    for (const kind of waiting.length ? LIBRARY_KINDS : due) {
      const used = names.get(kind)!;
      const feed = LIBRARY_FEED[kind];
      if (used.size && (await this.feeds.alone(feed, () => this.feeds.refresh(feed, [feed], new Date(), used)))) changed = true;
    }
    return changed;
  }

  /** Match stored libraries with the kept advisories; a list that needs a file which is not here yet stays unmatched. */
  private async matchLibraries(where: Prisma.ImageScanWhereInput): Promise<void> {
    const ids = await this.prisma.imageScan.findMany({ where: { ...where, libStatus: "ok" }, select: { id: true } });
    const cover = new Map<LibraryKind, { at: Date; known: boolean } | null>();
    const harmful = new Map<LibraryKind, ReadonlySet<string> | null>();
    for (const kind of LIBRARY_KINDS) if (ids.length) {
      cover.set(kind, await this.feeds.coverage(LIBRARY_FEED[kind], LIBRARY_FEED[kind]));
      harmful.set(kind, await this.feeds.harmfulNames(LIBRARY_FEED[kind]));
    }
    for (const { id } of ids) {
      const row = await this.prisma.imageScan.findUnique({ where: { id } });
      if (!row) continue;
      const libs = row.libPackages as unknown as Library[];
      const kinds = LIBRARY_KINDS.filter((k) => libs.some((l) => l.kind === k));
      if (!kinds.every((k) => cover.get(k)?.known)) continue;
      const found: LibraryFinding[] = [];
      let unknown = false;
      const open = new Map<LibraryKind, Awaited<ReturnType<VulnFeedService["lookup"]>>>();
      for (const kind of kinds) {
        const mine = libs.filter((l) => l.kind === kind);
        const at = new Map(mine.map((l) => [`${l.name} ${l.version}`, l]));
        const advisories = await this.feeds.lookup(LIBRARY_FEED[kind], mine.map((l) => l.name));
        open.set(kind, advisories);
        unknown ||= unjudged(mine.map((l) => l.name), harmful.get(kind) ?? null, advisories);
        for (const f of matchPackages(kind, mine.map((l) => ({ name: l.name, version: l.version, source: l.name, sourceVersion: l.version })), advisories)) {
          const l = at.get(`${f.pkg} ${f.version}`);
          found.push({ ...f, kind, root: l?.root ?? "", tool: l?.tool ?? false });
        }
      }
      sortFindings(found);
      // from all of them, before the list below is cut
      const updates = updatesOf(found, (kind, name, version) => matchPackages(kind, [{ name, version, source: name, sourceVersion: version }], open.get(kind)!));
      await this.prisma.imageScan.updateMany({
        where: { id, libReadAt: row.libReadAt },
        data: {
          libCounts: { ...countFindings(found) },
          libFindings: found.slice(0, MAX_FINDINGS) as unknown as Prisma.InputJsonValue,
          libUpdates: updates.slice(0, MAX_UPDATES) as unknown as Prisma.InputJsonValue,
          // what was found is shown, but the list stays open until the missing record is here
          libMatchedAt: unknown ? null : new Date(Math.min(...kinds.map((k) => cover.get(k)!.at.getTime()))),
        },
      });
    }
  }

  /** Download what is due, for the releases the stored lists use. True when any feed changed. */
  private async refreshFeeds(): Promise<boolean> {
    const rows = await this.prisma.imageScan.findMany({ where: { status: { in: ["ok", "uncovered"] } }, select: { distro: true, release: true }, distinct: ["distro", "release"] });
    let changed = false;
    for (const feed of OS_FEEDS) {
      const wanted = rows.map((r) => ecosystemOf({ ...r, kind: kindOf(r.distro) })).filter((e) => e?.feed === feed).map((e) => e!.ecosystem);
      if (await this.feeds.alone(feed, () => this.feeds.refresh(feed, wanted))) changed = true;
    }
    return changed;
  }

  /** Match stored package lists with the kept advisories. A list whose advisories are not here yet stays unmatched. */
  private async match(where: Prisma.ImageScanWhereInput): Promise<void> {
    const ids = await this.prisma.imageScan.findMany({ where: { ...where, status: { in: ["ok", "uncovered"] } }, select: { id: true } });
    for (const { id } of ids) {
      const row = await this.prisma.imageScan.findUnique({ where: { id } });
      if (!row) continue;
      const kind = kindOf(row.distro);
      const eco = ecosystemOf({ distro: row.distro, release: row.release, kind });
      if (!eco || kind === "none") continue;
      const cover = await this.feeds.coverage(eco.feed, eco.ecosystem);
      if (!cover) continue;
      if (!cover.known) {
        // a release the file does not know (too new, or dropped): no advisory is not the same as no problem
        await this.prisma.imageScan.updateMany({ where: { id, readAt: row.readAt }, data: { status: "uncovered", matchedAt: cover.at, findings: [], ...countFindings([]) } });
        continue;
      }
      const packages = row.packages as unknown as OsPackage[];
      const found = matchPackages(kind, packages, await this.feeds.lookup(eco.ecosystem, packages.map((p) => p.source)));
      // only on the list that was matched: a newer read of the container keeps its own turn
      await this.prisma.imageScan.updateMany({
        where: { id, readAt: row.readAt },
        data: { status: "ok", ...countFindings(found), findings: found.slice(0, MAX_FINDINGS) as unknown as Prisma.InputJsonValue, matchedAt: cover.at },
      });
    }
  }
}

function kindOf(distro: string): "dpkg" | "apk" | "none" {
  return distro === "debian" ? "dpkg" : distro === "alpine" ? "apk" : "none";
}

function statusOf(r: Pick<ImageScan, "status" | "matchedAt">): ScanStatus {
  return r.status === "ok" && !r.matchedAt ? "pending" : (r.status as ScanStatus);
}

const COUNTED = ["critical", "high", "medium", "low", "unknown", "fixable"] as const;

type LibState = Pick<ImageScan, "containerId" | "libContainerId" | "libStatus" | "libMatchedAt" | "libCounts">;

/** What is stored may be of the container before this one: until its own libraries are read, nothing is known about them. */
function libStatusOf(r: Omit<LibState, "libCounts">): "ok" | "pending" | "empty" | "failed" | "too_many" {
  if (!r.libStatus || r.libContainerId !== r.containerId || (r.libStatus === "ok" && !r.libMatchedAt)) return "pending";
  return r.libStatus as "ok" | "empty" | "failed" | "too_many";
}

/** Is what is stored of this container? While its list is open, that is what was found so far. */
const ownLibraries = (r: Pick<LibState, "containerId" | "libContainerId">): boolean => r.libContainerId === r.containerId;

function listStale(r: Omit<LibState, "libCounts"> & Pick<ImageScan, "status" | "matchedAt">, now: Date): boolean {
  const old = (at: Date | null) => at !== null && now.getTime() - at.getTime() > STALE_LIST_MS;
  return (statusOf(r) === "ok" && old(r.matchedAt)) || (libStatusOf(r) === "ok" && old(r.libMatchedAt));
}

function libCountsOf(r: LibState): SeverityCounts {
  return ownLibraries(r) ? { ...NO_COUNTS, ...(r.libCounts as unknown as Partial<SeverityCounts>) } : { ...NO_COUNTS };
}

function librariesView(r: ImageScan): AppImageScanView["images"][number]["libraries"] {
  const status = libStatusOf(r);
  const findings = ownLibraries(r) ? (r.libFindings as unknown as LibraryFinding[]) : [];
  return { status, count: status === "pending" ? 0 : r.libCount, ...libCountsOf(r), matchedAt: status === "ok" ? (r.libMatchedAt?.toISOString() ?? null) : null, findings, updates: ownLibraries(r) ? (r.libUpdates as unknown as LibraryUpdate[]) : [] };
}

function newerOf(r: Pick<ImageScan, "distro" | "release">): string | null {
  const eco = ecosystemOf({ distro: r.distro, release: r.release, kind: kindOf(r.distro) });
  return eco ? newerRelease(eco.ecosystem) : null;
}

function endOf(r: Pick<ImageScan, "distro" | "release">, now: Date): string | null {
  const eco = ecosystemOf({ distro: r.distro, release: r.release, kind: kindOf(r.distro) });
  return eco ? supportEnded(eco.ecosystem, now) : null;
}
