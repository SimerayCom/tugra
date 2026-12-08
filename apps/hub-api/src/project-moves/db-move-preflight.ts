import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { localImageRefsIn } from "../image-carry/image-carry.service";
import { MOVE_TIMEOUTS, buildMoveProbeScript, parseMoveProbe } from "../app-moves/app-move-scripts";
import { collectReservedPorts } from "../app-moves/move-preflight";
import { judgePorts, type DbPortChoice, type DbPortInfo } from "./db-move-ports";
import type { Plan, PlanBlocker } from "./project-move-plan";
import { judgeExtensions, parseSourceExtensions, parseTargetImage, sourceExtensionLines, targetImageLines, wantedNames } from "./pg-extensions-script";

/** What the preflight needs of a moving database (its row's own columns). */
export interface PreflightDb {
  id: string;
  name: string;
  engine: string;
  status: string;
  image: string | null;
  /** The host port the database publishes on the source server (null = internal only). */
  hostPort?: number | null;
}

export interface DbPreflightResult {
  blockers: PlanBlocker[];
  warnings: Plan["warnings"];
  /** One entry per database that publishes a host port: its conflict, a free port to suggest, what was chosen, what the copy will publish. */
  dbPorts: DbPortInfo[];
}

const SOURCE_TIMEOUT_MS = 60_000;
/** The target may have to pull the image (a database needs it there anyway): the first look can take a while. */
const TARGET_TIMEOUT_MS = 15 * 60_000;

/**
 * The checks a project move makes about its databases that are not about apps (a few lines of project-moves.service.ts call it): each
 * running Postgres database's extensions must exist in the image the copy will run, so a database that cannot be restored is found before
 * anything is stopped, not at the restore. Read-only apart from pulling the image the copy needs anyway.
 */
@Injectable()
export class DbMovePreflightService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly runner: BackupRunnerService,
  ) {}

  async check(i: { dbs: PreflightDb[]; sourceServerId: string; targetServerId: string; appIds?: string[]; choices?: Record<string, DbPortChoice | undefined> }): Promise<DbPreflightResult> {
    const out: DbPreflightResult = { blockers: [], warnings: [], dbPorts: [] };
    for (const d of i.dbs) {
      if (d.engine !== "POSTGRES" || d.status !== "RUNNING") continue;
      await this.extensions(d, i.sourceServerId, i.targetServerId, out);
    }
    await this.ports(i, out);
    return out;
  }

  /**
   * A database that publishes a host port keeps it on the target unless that port is taken there (by a database, an app, a project app that
   * moves along, or anything listening: asked of the target itself, read-only). A conflict stops the move until the owner chooses another
   * port or internal-only; the choice is the owner's, never made silently.
   */
  private async ports(i: { dbs: PreflightDb[]; targetServerId: string; appIds?: string[]; choices?: Record<string, DbPortChoice | undefined> }, out: DbPreflightResult): Promise<void> {
    const published = i.dbs.filter((d) => typeof d.hostPort === "number");
    if (published.length === 0) return;
    const [targetApps, targetDbs, moving] = await Promise.all([
      this.prisma.application.findMany({ where: { serverId: i.targetServerId }, select: { id: true, hostPort: true, portMappings: true, extraPorts: true } }),
      this.prisma.database.findMany({ where: { serverId: i.targetServerId }, select: { hostPort: true } }),
      i.appIds?.length ? this.prisma.application.findMany({ where: { id: { in: i.appIds } }, select: { id: true, hostPort: true, portMappings: true, extraPorts: true } }) : Promise.resolve([]),
    ]);
    const taken = collectReservedPorts(targetApps, targetDbs, "");
    // what actually listens on the target: ports nothing in Tugra knows about (best effort; an unreadable list adds nothing and is said)
    try {
      const r = await this.agentWs.sendCommand(i.targetServerId, buildMoveProbeScript({ dockerVolumes: [] }), "backup", MOVE_TIMEOUTS.probe);
      const probe = r.exitCode === 0 ? parseMoveProbe(r.output, { dockerVolumes: [] }) : null;
      if (probe) for (const p of probe.ports) taken.add(p);
      else out.warnings.push({ code: "db_ports_unverified" });
    } catch (e) {
      if (!(e instanceof AgentOfflineException)) out.warnings.push({ code: "db_ports_unverified" });
    }
    const appPorts = collectReservedPorts(moving, [], "");
    const range = { min: Number(process.env.TUGRA_HOSTPORT_MIN ?? 20000), max: Number(process.env.TUGRA_HOSTPORT_MAX ?? 45000) };
    const v = judgePorts({ dbs: published.map((d) => ({ id: d.id, name: d.name, hostPort: d.hostPort ?? null })), taken, appPorts, choices: i.choices ?? {}, range });
    out.blockers.push(...v.blockers);
    out.warnings.push(...v.warnings);
    out.dbPorts.push(...v.infos);
  }

  private async extensions(d: PreflightDb, sourceServerId: string, targetServerId: string, out: DbPreflightResult): Promise<void> {
    // a local image travels with the move: the copy runs exactly the source's image
    if (localImageRefsIn(d.image).length > 0) return;
    const unverified = () => void out.warnings.push({ code: "db_extensions_unverified", ref: d.name });
    try {
      const row = await this.prisma.database.findUnique({ where: { id: d.id } });
      if (!row) return;
      const spec = this.runner.toSpec(row);
      const s = await this.agentWs.sendCommand(sourceServerId, sourceExtensionLines(spec).join("\n"), "database", SOURCE_TIMEOUT_MS);
      if (s.exitCode !== 0) return unverified();
      const src = parseSourceExtensions(s.output);
      if (wantedNames(src).length === 0) return; // plpgsql only: every image has it
      if (!row.image) return unverified();
      const t = await this.agentWs.sendCommand(targetServerId, targetImageLines(row.image).join("\n"), "database", TARGET_TIMEOUT_MS);
      if (t.exitCode !== 0) return unverified();
      const verdict = judgeExtensions(src, parseTargetImage(t.output));
      if (!verdict.ok) out.blockers.push({ code: "db_extension_unavailable", ref: d.name, codes: verdict.missing });
    } catch (e) {
      if (!(e instanceof AgentOfflineException)) unverified(); // an offline agent is already a blocker of its own
    }
  }
}
