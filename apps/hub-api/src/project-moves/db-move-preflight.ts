import { Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { BackupRunnerService } from "../backups/backup-runner.service";
import { localImageRefsIn } from "../image-carry/image-carry.service";
import type { Plan, PlanBlocker } from "./project-move-plan";
import { judgeExtensions, parseSourceExtensions, parseTargetImage, sourceExtensionLines, targetImageLines, wantedNames } from "./pg-extensions-script";

/** What the preflight needs of a moving database (its row's own columns). */
export interface PreflightDb {
  id: string;
  name: string;
  engine: string;
  status: string;
  image: string | null;
}

export interface DbPreflightResult {
  blockers: PlanBlocker[];
  warnings: Plan["warnings"];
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

  async check(i: { dbs: PreflightDb[]; sourceServerId: string; targetServerId: string }): Promise<DbPreflightResult> {
    const out: DbPreflightResult = { blockers: [], warnings: [] };
    for (const d of i.dbs) {
      if (d.engine !== "POSTGRES" || d.status !== "RUNNING") continue;
      await this.extensions(d, i.sourceServerId, i.targetServerId, out);
    }
    return out;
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
