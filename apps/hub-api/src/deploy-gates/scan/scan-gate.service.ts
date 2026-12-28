import { Injectable } from "@nestjs/common";
import { Prisma, type Application, type Deployment } from "@prisma/client";
import { AgentWsServer } from "../../agent-gateway/agent-ws.server";
import { builtImageIdScript, dropSourceBuildScript, parseBuiltImageId } from "../../app-moves/move-build-carry";
import { isGitSourced } from "../../applications/move-build";
import { BuildFailedError } from "../../deploy/build-failed.error";
import { buildBuildOnlyScript, containerName, parseCommit, type AppSpec } from "../../deploy/deploy-script";
import { ImageCheckService, type ImageCheck } from "../../image-scan/image-check.service";
import { PrismaService } from "../../prisma/prisma.service";
import { FULL_SHA } from "../claim";
import { targetOf } from "../settings";
import { judgeScan, scanLog, storedScan, type ScanJudgement, type ScanRule } from "./rule";

const SHORT_MS = 60_000;

export interface ScanRequest {
  app: Application;
  dep: Deployment;
  /** The very spec that is deployed afterwards; it learns here which image that has to be. */
  spec: AppSpec;
  rule: ScanRule;
  noCache: boolean;
  timeoutMs: number;
  say: (chunk: string) => void;
  /** A command that can be cancelled was sent. */
  started: (serverId: string, reqId: string) => void;
  cancelled: () => boolean;
}

export interface ScanOutcome {
  /** What the build and the look into the image said: the first part of the deployment's log. */
  log: string;
  commit: { sha: string; message: string | null } | null;
  /** Null: it may start. */
  stopped: ScanJudgement | null;
}

/**
 * The part of an app's gate that needs the image: it is built (or pulled) first, read without being started, and judged. What was looked at is
 * exactly what starts afterwards (AppSpec.checked). Whatever runs is not touched, so a stop here costs nothing.
 */
@Injectable()
export class ScanGateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly images: ImageCheckService,
  ) {}

  /** A failed build or a cancelled deployment is thrown, as from any other build. */
  async look(r: ScanRequest): Promise<ScanOutcome> {
    const { app, dep, spec } = r;
    // a stack is many images, and a cluster builds and starts on machines of its own choice
    if (app.source === "COMPOSE" || app.clusterId) return this.judged(r, { findings: [], gaps: ["unsupported"] }, "", null);

    const serverId = app.buildServerId ?? app.serverId;
    const version = `scan-${dep.id}`;
    let keep = false;
    try {
      r.say("TUGRA: the image is made first and looked at before it starts\n");
      // it is not pushed to a registry before it passed
      const built = await this.agentWs.sendCommand(serverId, buildBuildOnlyScript({ ...spec, registryPush: null }, version, r.noCache), "deploy", r.timeoutMs, r.say, (reqId) => r.started(serverId, reqId), { sensitive: true });
      this.stopIfCancelled(r);
      if (built.exitCode !== 0) throw new BuildFailedError(built.exitCode, built.output, "the image could not be made");
      const id = await this.agentWs.sendCommand(serverId, `${dropOlderScript(app, version)}\n${builtImageIdScript(app, version)}`, "deploy", SHORT_MS);
      const imageId = id.exitCode === 0 ? parseBuiltImageId(id.output) : null;
      if (!imageId) throw new Error("the image that was made could not be found");
      r.say("TUGRA: looking for known vulnerabilities in the image; the first time this can take some minutes\n");
      const check = await this.images.check(serverId, imageId, r.cancelled, (reqId) => r.started(serverId, reqId));
      this.stopIfCancelled(r);
      const commit = isGitSourced(app) ? parseCommit(built.output) : null;
      const out = this.judged(r, check, built.output, commit);
      if (!out.stopped) {
        spec.checked = { version, imageId, commit };
        keep = true;
        out.log = clip(out.log);
      }
      return out;
    } finally {
      if (!keep) await this.agentWs.sendCommand(serverId, dropSourceBuildScript(app, version, null), "deploy", SHORT_MS).catch(() => undefined);
    }
  }

  /** A deployment that passed failed before it used its image. */
  async forget(app: Application, dep: Pick<Deployment, "id">): Promise<void> {
    await this.agentWs.sendCommand(app.buildServerId ?? app.serverId, dropSourceBuildScript(app, `scan-${dep.id}`, null), "deploy", SHORT_MS).catch(() => undefined);
  }

  private stopIfCancelled(r: ScanRequest): void {
    if (r.cancelled()) throw new Error("cancelled before it started");
  }

  private judged(r: ScanRequest, check: ImageCheck, output: string, commit: ScanOutcome["commit"]): ScanOutcome {
    const j = judgeScan(r.rule, check, new Date());
    const lines = scanLog(r.rule, j).join("\n");
    r.say(`${lines}\n`);
    return { log: output ? `${output}\n${lines}` : lines, commit, stopped: j.stop ? j : null };
  }

  /** The end of a deployment that was stopped here, as the gate writes it: the panel shows it, and "deploy anyway" builds the same commit. */
  async stop(app: Application, dep: Deployment, out: ScanOutcome, data: Prisma.DeploymentUpdateInput): Promise<void> {
    const sha = out.commit && FULL_SHA.test(out.commit.sha) ? out.commit.sha : null;
    const scan = storedScan(out.stopped!) as unknown as Prisma.InputJsonValue;
    const stopped = out.stopped!.stop!;
    await this.prisma.$transaction([
      this.prisma.deployment.update({ where: { id: dep.id }, data: { ...data, status: "CANCELLED", exitCode: -1, commitSha: out.commit?.sha ?? dep.commitSha, commitMessage: out.commit?.message ?? dep.commitMessage } }),
      this.prisma.deploymentGate.upsert({
        where: { deploymentId: dep.id },
        create: { deploymentId: dep.id, appId: app.id, target: targetOf(app), commitSha: sha, commitState: sha ? "known" : isGitSourced(app) ? "unknown" : "none", stopped, scan },
        update: { stopped, scan, toldAt: null, ...(sha ? { commitSha: sha, commitState: "known" } : {}) },
      }),
    ]);
  }
}

const LOG_HEAD = 8 * 1024;
const LOG_TAIL = 24 * 1024;
/** What starts it comes after this in the log, which keeps its first 64 KB: a long build must not push that out. Its marks stand at the start. */
function clip(log: string): string {
  return log.length <= LOG_HEAD + LOG_TAIL ? log : `${log.slice(0, log.lastIndexOf("\n", LOG_HEAD))}\n[...]\n${log.slice(log.indexOf("\n", log.length - LOG_TAIL) + 1)}`;
}

/** One deployment of an app runs at a time: a tag of another look into its image was left by a hub that went away. Only the tag goes. */
function dropOlderScript(app: { id: string }, version: string): string {
  const repo = containerName(app);
  return `docker image ls --format '{{.Repository}}:{{.Tag}}' --filter 'reference=${repo}:scan-*' 2>/dev/null | grep -vxF '${repo}:${version}' | while IFS= read -r t; do docker rmi "$t" >/dev/null 2>&1 || true; done || true`;
}
