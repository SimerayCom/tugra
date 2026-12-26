import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { Prisma, ServerStatus, type UpdateRun } from "@prisma/client";
import { appVersion, isNewer } from "@tugra/shared";
import { TemplateCatalogService } from "../catalog/template-catalog.service";
import { CryptoService } from "../crypto/crypto.service";
import type { InFlightItem } from "../in-flight/in-flight.dto";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { NextDeployReportSchema, nextDeployReport, type NextDeployReport } from "./next-deploy";
import { hostPath } from "./release-check-script";
import { UPDATE_STEPS, type UpdateRunBrief, type UpdateRunView, type UpdateStep } from "./dto";
import { namedApps } from "./named-apps";
import { UPDATE_STATUS_KEY, mapStatus } from "./update-status";

/** The id of the last update that ended well. */
const WENT_WELL_KEY = "instance:update:went-well";
const WENT_WELL_S = 400 * 24 * 3600;
const WATCH_MS = 3_000;
/** The update helper keeps its last status for an hour: a run that says nothing for longer than that has no answer to wait for. */
const NO_ANSWER_MS = 75 * 60_000;

export interface RunFacts {
  steps: { step: UpdateStep; at: string }[];
  snapshot: string | null;
  files: string | null;
  rolledBack: boolean;
  recovery: { version: string; hubDigest: string; webDigest: string; pins: boolean; filesDir: string } | null;
}

const TEXT = /^[^\u0000-\u001f\u007f]{1,1000}$/;
const text = (v: unknown): string | null => (typeof v === "string" && TEXT.test(v) ? v : null);

/** What the update helper says beyond the phase. An older helper says none of it; then everything is empty. */
export function parseRunFacts(raw: string | null): RunFacts {
  let p: Record<string, unknown> = {};
  try {
    p = (JSON.parse(raw ?? "{}") ?? {}) as Record<string, unknown>;
  } catch {
    /* nothing readable */
  }
  const steps = (Array.isArray(p.steps) ? p.steps : []).flatMap((s: { step?: unknown; at?: unknown } | null) =>
    s && (UPDATE_STEPS as readonly unknown[]).includes(s.step) && typeof s.at === "string" && Number.isFinite(Date.parse(s.at)) ? [{ step: s.step as UpdateStep, at: s.at }] : [],
  );
  const r = p.recovery as Record<string, unknown> | null | undefined;
  const hex = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{64}$/.test(v) ? v : "");
  const version = text(r?.version);
  return {
    steps: steps.slice(0, UPDATE_STEPS.length),
    snapshot: text(p.snapshot),
    files: text(p.files),
    // the helper of an older release says it in words only
    rolledBack: p.result === "rolled_back" || (p.phase === "failed" && typeof p.error === "string" && /(^recreate failed; restored |health check; restored .* and verified healthy)/.test(p.error)),
    recovery: r && version && /^[0-9A-Za-z.+-]+$/.test(version) ? { version, hubDigest: hex(r.hubDigest), webDigest: hex(r.webDigest), pins: r.pins === true, filesDir: text(r.filesDir) ?? "" } : null,
  };
}

/**
 * The record of each update. The update helper reports into Redis and the hub is replaced in the middle, so the hub that comes back (the new
 * release, or the old one again) reads the last status and closes the row.
 */
@Injectable()
export class UpdateRunsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(UpdateRunsService.name);
  private timer: NodeJS.Timeout | null = null;
  private settling: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly crypto: CryptoService,
    private readonly catalog: TemplateCatalogService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.NODE_ENV === "test") return;
    await this.settle();
    if (await this.prisma.updateRun.count({ where: { status: "running" } }).catch(() => 0)) this.watch();
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A new row for an update that is about to be queued. Bookkeeping: when it cannot be written the update goes on without it. */
  async open(o: { from: string; to: string; actor: string; auto: boolean; interrupted: InFlightItem[]; notes?: string; changelogUrl?: string; checked: boolean; checkout: string | null }): Promise<string | null> {
    try {
      // one update runs at a time (the lease): anything still open lost its answer
      await this.prisma.updateRun.updateMany({ where: { status: "running" }, data: { status: "failed", code: "no_answer", finishedAt: new Date() } });
      const row = await this.prisma.updateRun.create({
        data: {
          fromVersion: o.from, toVersion: o.to, actor: o.actor, auto: o.auto, notes: o.notes?.slice(0, 4_000) ?? null, changelogUrl: o.changelogUrl ?? null,
          checkedBefore: o.checked, checkout: o.checkout,
          interrupted: o.interrupted.length ? o.interrupted.slice(0, 20).map(({ kind, id, label, since }) => ({ kind, id, label, since })) : undefined,
        },
      });
      if (process.env.NODE_ENV !== "test") this.watch();
      return row.id;
    } catch (e) {
      this.logger.warn(`could not record the update: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  private watch(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.settle(), WATCH_MS);
    this.timer.unref();
  }

  /** Close the open run when the helper has given its last word. Never throws. */
  settle(): Promise<void> {
    this.settling ??= this.settleNow()
      .catch((e) => this.logger.warn(`could not read how the update went: ${e instanceof Error ? e.message : e}`))
      .finally(() => (this.settling = null));
    return this.settling;
  }

  private async settleNow(): Promise<void> {
    const run = await this.prisma.updateRun.findFirst({ where: { status: "running" }, orderBy: { startedAt: "desc" } });
    if (!run) return this.onModuleDestroy();
    const raw = await this.redis.get(UPDATE_STATUS_KEY);
    const p = mapStatus(raw);
    const facts = parseRunFacts(raw);
    const mine = p.targetVersion === run.toVersion;
    const wentWell = (await this.redis.get(WENT_WELL_KEY).catch(() => null)) === run.id;
    let status: UpdateRunView["status"] | null = null;
    let code = p.code;
    if (mine && p.phase === "done" && !isNewer(run.toVersion, appVersion())) status = "succeeded";
    else if ((mine && p.phase === "done") || (wentWell && isNewer(run.toVersion, appVersion()))) {
      // the update worked, and then the old version was put back by hand: this row came back with the old database, still open
      status = "rolled_back";
      code = "went_back";
    } else if (mine && p.phase === "recovery_required") status = "recovery";
    else if (mine && p.phase === "failed") status = facts.rolledBack ? "rolled_back" : "failed";
    else if ((!mine || p.phase === "idle") && Date.now() - run.startedAt.getTime() > NO_ANSWER_MS) {
      const arrived = !isNewer(run.toVersion, appVersion());
      status = arrived ? "succeeded" : "failed";
      code = "no_answer";
    }
    // the last word is the whole story: a snapshot it no longer names was removed again
    const whole = !!status && facts.steps.length > 0;
    const told: Prisma.UpdateRunUpdateManyMutationInput = mine
      ? {
          ...(facts.steps.length ? { steps: facts.steps } : {}),
          ...(whole || facts.snapshot ? { snapshotPath: facts.snapshot } : {}),
          ...(whole || facts.files ? { filesPath: facts.files } : {}),
        }
      : {};
    if (!status) {
      if (Object.keys(told).length) await this.prisma.updateRun.updateMany({ where: { id: run.id, status: "running" }, data: told });
      return;
    }
    // kept outside the database: a snapshot that is restored later brings this row back open, long after the helper's own word is gone
    if (status === "succeeded") await this.redis.set(WENT_WELL_KEY, run.id, WENT_WELL_S).catch(() => undefined);
    const apps = status === "succeeded" ? await this.affected() : null;
    const { count } = await this.prisma.updateRun.updateMany({
      where: { id: run.id, status: "running" },
      data: {
        ...told,
        status, code, error: mine ? p.error : null, finishedAt: new Date(),
        needBytes: p.needBytes == null ? null : BigInt(Math.round(p.needBytes)), haveBytes: p.haveBytes == null ? null : BigInt(Math.round(p.haveBytes)),
        ...(facts.recovery && status === "recovery" ? { recovery: facts.recovery } : {}),
        ...(apps ? { apps: apps as unknown as Prisma.InputJsonValue } : {}),
      },
    });
    if (count) this.logger.log(`update ${run.fromVersion} → ${run.toVersion}: ${status}`);
  }

  /** Which apps the release that runs NOW refuses at their next deploy; null when that could not be told. */
  private async affected(): Promise<NextDeployReport | null> {
    try {
      return await nextDeployReport({ prisma: this.prisma, crypto: this.crypto, catalog: this.catalog });
    } catch (e) {
      this.logger.warn(`could not tell which apps the new release affects: ${e instanceof Error ? e.name : "error"}`);
      return null;
    }
  }

  async latest(): Promise<UpdateRunBrief | null> {
    await this.settle();
    const r = await this.prisma.updateRun.findFirst({ orderBy: { startedAt: "desc" } });
    return r && { id: r.id, from: r.fromVersion, to: r.toVersion, status: r.status as UpdateRunBrief["status"], startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null };
  }

  /** The last update when it did not end well and nothing has put that right since. Going back by hand is a choice, not a failure. */
  async unresolved(): Promise<UpdateRunBrief | null> {
    const run = await this.latest();
    if (!run || run.status === "running" || run.status === "succeeded") return null;
    const { code } = await this.prisma.updateRun.findUniqueOrThrow({ where: { id: run.id }, select: { code: true } });
    // the release was brought in another way meanwhile (from the server's command line)
    const arrived = run.status !== "recovery" && !isNewer(run.to, appVersion());
    return code === "went_back" || arrived ? null : run;
  }

  async view(id: string): Promise<UpdateRunView | null> {
    await this.settle();
    const r = await this.prisma.updateRun.findUnique({ where: { id } });
    if (!r) return null;
    const running = r.status === "running";
    const p = running ? mapStatus(await this.redis.get(UPDATE_STATUS_KEY)) : null;
    const apps = NextDeployReportSchema.safeParse(r.apps);
    const last = await this.prisma.updateRun.findFirst({ orderBy: { startedAt: "desc" }, select: { id: true } });
    return {
      id: r.id, from: r.fromVersion, to: r.toVersion, current: appVersion(), auto: r.auto,
      status: r.status as UpdateRunView["status"],
      phase: p && p.targetVersion === r.toVersion && (p.phase === "pulling" || p.phase === "recreating") ? p.phase : running ? "queued" : null,
      startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null,
      steps: this.steps(r),
      code: r.code, error: r.error, needBytes: r.needBytes == null ? null : Number(r.needBytes), haveBytes: r.haveBytes == null ? null : Number(r.haveBytes),
      checkout: r.checkout, snapshot: hostPath(r.snapshotPath, r.checkout), files: hostPath(r.filesPath, r.checkout),
      recovery: this.recovery(r),
      checkedBefore: r.checkedBefore,
      apps: apps.success ? await namedApps(this.prisma, apps.data) : null,
      interrupted: Array.isArray(r.interrupted) ? (r.interrupted as { label?: unknown }[]).flatMap((i) => (typeof i?.label === "string" ? [i.label] : [])) : [],
      notes: r.notes, changelogUrl: r.changelogUrl,
      agentsBehind: r.status === "succeeded" && last?.id === r.id ? await this.agentsBehind() : null,
    };
  }

  private steps(r: UpdateRun): UpdateRunView["steps"] {
    const s = (Array.isArray(r.steps) ? r.steps : []) as { step: UpdateStep; at: string }[];
    return s.map(({ step, at }, i) => {
      const end = s[i + 1] ? Date.parse(s[i + 1].at) : r.finishedAt?.getTime();
      return { step, at, durationMs: end == null ? null : Math.max(0, end - Date.parse(at)) };
    });
  }

  private recovery(r: UpdateRun): UpdateRunView["recovery"] {
    const rec = parseRunFacts(JSON.stringify({ recovery: r.recovery })).recovery;
    return rec && { ...rec, filesDir: hostPath(rec.filesDir, r.checkout) };
  }

  private agentsBehind(): Promise<number> {
    return this.prisma.server.count({ where: { isLocal: false, status: { not: ServerStatus.PENDING }, agentVersion: { not: appVersion() } } });
  }
}
