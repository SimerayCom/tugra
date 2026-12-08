import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { purgeMoveSource, releasePriorArchives, retryTargetCleanup } from "./app-move-archive";

const HOURLY_MS = 3600 * 1000;
/** The safety copy is announced this long before it is removed. */
export const ARCHIVE_REMIND_BEFORE_MS = 24 * HOURLY_MS;

/**
 * Hourly: (a) remove the archived source volumes of COMPLETED moves once `archiveUntil` has passed (guarded: never when
 * the app runs on that server again or another live move uses it; an offline source is retried next tick), and (b) retry
 * the target cleanup of ROLLED_BACK moves whose leftovers could not be removed (an agent was offline, a volume was in
 * use). A FAILED move is NEVER touched automatically — it needs a human (purge-source clears it).
 * Before a safety copy is due, its team is told once (`move_archive_expiring`, 24 h ahead): the copy is only ever removed AFTER
 * `archiveUntil`, never earlier; the owner can remove it sooner with "Remove old copy now".
 */
@Injectable()
export class AppMoveArchiveSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AppMoveArchiveSweeper.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === "test") return;
    this.timer = setInterval(() => void this.sweep().catch((e: unknown) => this.logger.warn(`archive sweep failed: ${e instanceof Error ? e.message : String(e)}`)), HOURLY_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** One sweep (the hourly timer, and tests). Returns what it did per move id. */
  async sweep(now = new Date()): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const deps = { prisma: this.prisma as never, agentWs: this.agentWs as never };
    for (const id of await this.remind(now)) out[id] = "reminder";
    const due = await this.prisma.appMove.findMany({ where: { phase: "COMPLETED", sourcePurgedAt: null, archiveUntil: { lt: now } } });
    for (const m of due) {
      // An app move of a PROJECT move does not own its archive: the project's own purge removes it at the project's deadline, and an
      // unfinished, failed or undone project move never loses the safety copy of any of its apps to a timer.
      if (m.parentId && !(await this.parentDeadlinePassed(m.parentId, now))) continue;
      out[m.id] = `archive:${await purgeMoveSource(deps, m, { stampWhenLive: true })}`;
    }
    // the previous generation of an archive a move replaced: released only once THAT archive's own deadline has passed
    const held = await this.prisma.appMove.findMany({ where: { phase: "COMPLETED", warnings: { array_contains: [{ code: "prior_archive_kept" }] } } });
    for (const m of held) {
      const r = await releasePriorArchives(deps, m, { force: false, now });
      if (r !== "none") out[`${m.id}:prior`] = `prior:${r}`;
    }
    const leftovers = await this.prisma.appMove.findMany({ where: { phase: "ROLLED_BACK", targetPurgedAt: null } });
    for (const m of leftovers) out[m.id] = `target:${await retryTargetCleanup(deps, m)}`;
    return out;
  }

  /** The project move that owns an archive is COMPLETED and its own retention is over (anything else: nothing is removed automatically). */
  private async parentDeadlinePassed(parentId: string, now: Date): Promise<boolean> {
    const parent = await this.prisma.projectMove.findUnique({ where: { id: parentId }, select: { phase: true, archiveUntil: true } });
    return !!parent && parent.phase === "COMPLETED" && !!parent.archiveUntil && parent.archiveUntil.getTime() < now.getTime();
  }

  /** Tell the team, once, that a completed move's safety copy is removed within 24 h. Returns the moves it announced. */
  async remind(now = new Date()): Promise<string[]> {
    if (!this.notifications) return [];
    const soon = await this.prisma.appMove.findMany({
      where: { phase: "COMPLETED", sourcePurgedAt: null, archiveReminderAt: null, parentId: null, archiveUntil: { gt: now, lte: new Date(now.getTime() + ARCHIVE_REMIND_BEFORE_MS) } },
    });
    const done: string[] = [];
    for (const m of soon) {
      if (!m.archiveUntil) continue;
      // stamped first: a notification that fails to go out is not retried every hour for a day
      const won = await this.prisma.appMove.updateMany({ where: { id: m.id, archiveReminderAt: null }, data: { archiveReminderAt: now } });
      if (won.count !== 1) continue;
      await this.notifications
        .fireForEvent(m.teamId, "move_archive_expiring", { kind: "app", appId: m.appId, name: m.appName, archiveUntil: m.archiveUntil.toISOString(), hours: Math.max(1, Math.round((m.archiveUntil.getTime() - now.getTime()) / HOURLY_MS)) })
        .catch((e: unknown) => this.logger.warn(`safety copy reminder failed: ${e instanceof Error ? e.message : String(e)}`));
      done.push(m.id);
    }
    return done;
  }
}
