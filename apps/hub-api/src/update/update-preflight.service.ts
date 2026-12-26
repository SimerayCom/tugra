import { randomBytes } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import { ServerStatus } from "@prisma/client";
import { appVersion, isNewer, parseVersion } from "@tugra/shared";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { hubComposeProject } from "../common/compose-members";
import { CryptoService } from "../crypto/crypto.service";
import { InFlightService } from "../in-flight/in-flight.service";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { isOffServerType } from "../backups/destination";
import type { UncheckedReason, UpdatePreflightView } from "./dto";
import { namedApps } from "./named-apps";
import { nextDeployReport, type NextDeployReport } from "./next-deploy";
import { CHECK_EXIT, HUB_IMAGE_REPO, buildReleaseCheckScript, buildUpdateFactsScript, parseReleaseCheck, parseUpdateFacts, type UpdateFacts } from "./release-check-script";
import type { ChannelEntry } from "./update-manifest";
import { UpdateService, type LatestEntryResult } from "./update.service";

export const PREFLIGHT_KEY = "instance:update:preflight";
/** An answer about other people's settings goes stale: after this long the page asks again. */
const KEEP_S = 6 * 3600;
const ENTRY_MS = 60_000;
const FACTS_TIMEOUT_MS = 90_000;
/** Downloading the release's hub image, then reading every app. */
const CHECK_TIMEOUT_MS = 15 * 60_000;
/** Room the check leaves on top of what the update itself needs, since the release's hub image is downloaded for it. */
const CHECK_ROOM_BYTES = 2 * 1024 ** 3;

interface Stored {
  version: string;
  digest: string | null;
  checkedAt: string;
  facts: UpdateFacts | null;
  apps: NextDeployReport | null;
  reason: UncheckedReason | null;
}

const NO_FACTS: UpdateFacts = { checkout: null, snapshotOn: null, snapshotDir: null, lastSnapshot: null, disk: null };

/**
 * What the "Review update" page says before anything changes. The heart of it asks the NEW release, not this one: rules are added by a release,
 * so only its own code knows which stored apps it refuses. Its hub image is pulled by the signed digest and run once, read-only, through the
 * local agent. When any part of that fails the answer is "not checked" with the reason, never "no app is affected".
 */
@Injectable()
export class UpdatePreflightService {
  private readonly logger = new Logger(UpdatePreflightService.name);
  private running: { version: string; startedAt: string } | null = null;
  private entry: { at: number; value: Promise<LatestEntryResult> } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly update: UpdateService,
    private readonly agentWs: AgentWsServer,
    private readonly inFlight: InFlightService,
    private readonly crypto: CryptoService,
    private readonly catalog: TemplateCatalogService,
  ) {}

  /** The signed entry; the page polls while a check runs, so it is not fetched each time. */
  private latest(fresh = false): Promise<LatestEntryResult> {
    if (fresh || !this.entry || Date.now() - this.entry.at > ENTRY_MS) this.entry = { at: Date.now(), value: this.update.verifyLatestEntry() };
    return this.entry.value;
  }

  /** Another release was just seen: the next look reads the list again. */
  forgetLatest(): void {
    this.entry = null;
  }

  private async stored(): Promise<Stored | null> {
    try {
      return JSON.parse((await this.redis.get(PREFLIGHT_KEY)) ?? "null") as Stored | null;
    } catch {
      return null;
    }
  }

  /** Was this very release checked, and where is the install? (What an update writes into its record.) */
  async checkedFor(entry: ChannelEntry): Promise<{ checked: boolean; checkout: string | null }> {
    const s = await this.stored();
    const same = !!s && s.version === entry.version && s.digest === (entry.imageDigests?.hub ?? null);
    return { checked: same && !!s.apps, checkout: s?.facts?.checkout ?? null };
  }

  /** Start the check (one at a time) and answer at once; `view` tells how it goes. */
  async start(): Promise<void> {
    if (this.running) return;
    const v = await this.latest(true);
    if (v.status !== "ok" || !isNewer(v.entry.version, appVersion()) || this.running) return;
    this.running = { version: v.entry.version, startedAt: new Date().toISOString() };
    void this.check(v.entry).finally(() => (this.running = null));
  }

  /** Never throws: what went wrong is the answer. */
  async check(entry: ChannelEntry): Promise<void> {
    const out: Stored = { version: entry.version, digest: entry.imageDigests?.hub ?? null, checkedAt: new Date().toISOString(), facts: null, apps: null, reason: null };
    try {
      const local = await this.prisma.server.findFirst({ where: { isLocal: true }, select: { id: true, capabilities: true } });
      if (!local) out.reason = "no_local_agent";
      else if (!this.agentWs.isOnline(local.id)) out.reason = "agent_offline";
      else if (!local.capabilities.includes("deploy")) out.reason = "no_capability";
      else {
        out.facts = await this.facts(local.id);
        const disk = out.facts?.disk;
        if (!out.digest) out.reason = "no_digest";
        else if (disk?.state === "short" || (disk?.state === "ok" && disk.haveBytes != null && disk.needBytes != null && disk.haveBytes < disk.needBytes + CHECK_ROOM_BYTES)) out.reason = "disk";
        else Object.assign(out, await this.ask(local.id, entry.version, out.digest));
      }
    } catch (e) {
      this.logger.warn(`update check failed: ${e instanceof Error ? e.name : "error"}`);
      out.reason = "run_failed";
    }
    if (out.reason) out.apps = null;
    out.checkedAt = new Date().toISOString();
    await this.redis.set(PREFLIGHT_KEY, JSON.stringify(out), KEEP_S).catch((e: unknown) => this.logger.warn(`could not keep the update check: ${e instanceof Error ? e.name : "error"}`));
    this.logger.log(`update check for ${entry.version}: ${out.apps ? `${out.apps.stopping.length} of ${out.apps.total} apps affected` : `not checked (${out.reason})`}`);
  }

  private async facts(serverId: string): Promise<UpdateFacts | null> {
    try {
      const r = await this.agentWs.sendCommand(serverId, buildUpdateFactsScript(hubComposeProject(), appVersion()), "deploy", FACTS_TIMEOUT_MS, undefined, undefined, { sensitive: false });
      return parseUpdateFacts(r.output);
    } catch (e) {
      this.logger.warn(`could not measure the room for the update: ${e instanceof Error ? e.name : "error"}`);
      return null;
    }
  }

  private async ask(serverId: string, version: string, digest: string): Promise<Pick<Stored, "apps" | "reason">> {
    const script = buildReleaseCheckScript({ project: hubComposeProject(), version, digest, id: randomBytes(6).toString("hex"), repo: process.env.HUB_IMAGE_REPO || HUB_IMAGE_REPO });
    const r = await this.agentWs.sendCommand(serverId, script, "deploy", CHECK_TIMEOUT_MS, undefined, undefined, { sensitive: false });
    if (r.exitCode !== 0) return { apps: null, reason: CHECK_EXIT[r.exitCode] ?? "run_failed" };
    const report = parseReleaseCheck(r.output);
    if (!report) return { apps: null, reason: "run_failed" };
    // what the running release refuses as well is not the update's doing; when that cannot be told every app stays listed as new
    const now = await nextDeployReport({ prisma: this.prisma, crypto: this.crypto, catalog: this.catalog }).catch(() => null);
    const already = new Set(now?.stopping.map((a) => a.appId));
    return { apps: { ...report, stopping: report.stopping.map((a) => ({ ...a, already: already.has(a.appId) })) }, reason: null };
  }

  async view(): Promise<UpdatePreflightView> {
    const current = appVersion();
    const v = await this.latest();
    const entry = v.status === "ok" ? v.entry : null;
    const newer = !!entry && isNewer(entry.version, current);
    const s = await this.stored();
    const mine = newer && s && s.version === entry.version && s.digest === (entry.imageDigests?.hub ?? null) ? s : null;
    const facts = mine?.facts ?? NO_FACTS;
    const checking = !!this.running;
    const [agents, offline, inFlight, scheduled] = await Promise.all([
      this.prisma.server.count({ where: { status: { not: ServerStatus.PENDING } } }),
      this.offline(),
      this.inFlight.list().catch(() => null),
      this.scheduled(),
    ]);
    return {
      status: v.status === "unconfigured" ? "unconfigured" : v.status !== "ok" ? "error" : !newer ? "up-to-date" : entry!.minUpgradeFrom && (!parseVersion(entry!.minUpgradeFrom) || isNewer(entry!.minUpgradeFrom, current)) ? "needs-intermediate" : "ready",
      current,
      target: newer ? entry.version : null,
      publishedAt: newer ? (entry.publishedAt ?? null) : null,
      changelogUrl: entry?.changelogUrl ?? null,
      check: {
        state: checking ? "running" : !mine ? "none" : mine.apps ? "checked" : "unchecked",
        startedAt: this.running?.startedAt ?? null,
        checkedAt: mine?.checkedAt ?? null,
        reason: checking || !mine || mine.apps ? null : (mine.reason ?? "run_failed"),
      },
      apps: !checking && mine?.apps ? await namedApps(this.prisma, mine.apps) : null,
      disk: facts.disk ?? { state: "unknown", needBytes: null, haveBytes: null, path: null },
      agents: { total: agents, offline },
      inFlight,
      snapshot: { on: facts.snapshotOn, dir: facts.snapshotDir, last: facts.lastSnapshot, checkout: facts.checkout },
      scheduled,
    };
  }

  private async offline(): Promise<UpdatePreflightView["agents"]["offline"]> {
    const rows = await this.prisma.server.findMany({ where: { status: { not: ServerStatus.PENDING } }, select: { id: true, name: true, lastSeenAt: true }, orderBy: { name: "asc" } });
    return rows.filter((s) => !this.agentWs.isOnline(s.id)).map((s) => ({ id: s.id, name: s.name, lastSeenAt: s.lastSeenAt?.toISOString() ?? null }));
  }

  /** The hub's own scheduled backup: a different copy from the one an update takes, and the only one a restore test looks at. */
  private async scheduled(): Promise<UpdatePreflightView["scheduled"]> {
    const cfg = await this.prisma.hubBackupConfig.findUnique({ where: { id: "singleton" } });
    const ids = [cfg?.destinationId, cfg?.extraDestinationId].filter((x): x is string => !!x);
    const [last, drill, dests] = await Promise.all([
      this.prisma.hubBackup.findFirst({ where: { status: "SUCCESS" }, orderBy: { createdAt: "desc" }, select: { createdAt: true, completedAt: true } }),
      this.prisma.hubBackupDrill.findFirst({ where: { status: "SUCCESS" }, orderBy: { createdAt: "desc" }, select: { createdAt: true, completedAt: true } }),
      ids.length ? this.prisma.backupDestination.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, type: true } }) : [],
    ]);
    const at = (r: { createdAt: Date; completedAt: Date | null } | null) => (r ? (r.completedAt ?? r.createdAt).toISOString() : null);
    const off = dests.filter((d) => isOffServerType(d.type));
    return { enabled: cfg?.enabled ?? false, destination: (off[0] ?? dests.find((d) => d.id === cfg?.destinationId))?.name ?? null, offServer: !!cfg?.enabled && off.length > 0, lastBackupAt: at(last), lastTestAt: at(drill) };
  }
}
