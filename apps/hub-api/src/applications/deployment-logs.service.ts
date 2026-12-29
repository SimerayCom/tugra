import { BadRequestException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Application } from "@prisma/client";
import { AgentCommandTimeoutException, AgentDisconnectedException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { CryptoService } from "../crypto/crypto.service";
import { PrismaService } from "../prisma/prisma.service";
import { allVariableRows, loadVariableLayers } from "../shared-variables/variable-layers";
import { AppDatabaseLinksService } from "./app-database-links.service";
import { AppSecretRefsService } from "./app-secret-refs.service";
import { ApplicationsService } from "./applications.service";
import type { AnalysisPreview } from "./deployment-analysis";
import { explainFailure, lineNumbers, visible, type DeploymentFailure } from "./deployment-failure";
import { maskDeploymentRow, maskDeploymentText } from "./deployment-log-mask";
import { isLogTime, normaliseLogHistory, type LogHistoryAnswer, type LogHistoryQuery } from "./log-history";
import { knownSecrets, maskableValues, urlPasswords } from "./log-mask";
import { buildContext, keptFrom, logSections, searchBuilds, searchedDeployments, type LogContext, type LogSearch, type LogSource } from "./log-search";
import { deploymentEnd, logSegments } from "./log-segments";
import { readRunSecrets } from "./run-secrets";

/** How much of a log {@link DeploymentLogsService.tail} returns at most. */
export const DEPLOYMENT_TAIL_MAX_CHARS = 64 * 1024;

/** Builds one search reads at most, the newest ones. */
const MAX_BUILDS = 50;
const NOTHING: LogHistoryAnswer = { output: "", stored: true, more: false, containers: [], oldestDay: null, at: null };
const CUT_LINE = "\n…(truncated)";

/** Colour codes and progress frames out, before any masking: a value with one inside it would not be recognised, and is whole again after. */
const readable = (log: string): string => log.split("\n").map(visible).join("\n");

/**
 * The deployment logs of an app for a token with `read:logs` but not `read:secrets`: what ApplicationsService returns (with its own
 * permission check, the same one the container logs have), with the app's secret values hidden.
 */
@Injectable()
export class DeploymentLogsService {
  constructor(
    private readonly apps: ApplicationsService,
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly dbLinks: AppDatabaseLinksService,
    private readonly secretRefs: AppSecretRefsService,
  ) {}

  async deployments(userId: string, id: string, opts: { slim?: boolean } = {}) {
    const rows = await this.apps.deployments(userId, id, opts);
    const values = await this.secretValues(id);
    return rows.map((r) => maskDeploymentRow(r, values));
  }

  async deploymentDetail(userId: string, id: string, depId: string) {
    const row = await this.apps.deploymentDetail(userId, id, depId);
    return maskDeploymentRow(row, await this.secretValues(id));
  }

  /**
   * Why a deployment failed, for the panel's failure box. Its log lines are masked whatever the caller may read: the box is what people put
   * in a screenshot. Values that cannot be loaded leave the lines out, never the cause.
   */
  async failure(userId: string, id: string, depId: string): Promise<DeploymentFailure> {
    const { row, serving, rollback, noRollback } = await this.apps.deploymentFailureFacts(userId, id, depId);
    const values = await this.secretValues(id).catch(() => null);
    // colour codes first: a value or a KEY=value with one inside it would not be recognised, and is whole again once they are taken out
    const raw = readable(row.logs ?? "");
    const log = values ? maskDeploymentText(raw, values) : "";
    return { ...explainFailure(row, log, lineNumbers(raw, log)), serving, rollback, noRollback };
  }

  /** What an AI analysis of this deployment would send, to be read before it is sent. */
  async analysisPreview(userId: string, id: string, depId: string): Promise<AnalysisPreview> {
    return this.apps.analysisPreview(userId, id, depId, (log) => this.maskedForAnalysis(id, log));
  }

  /** The AI diagnosis of a deployment, for the preview `digest` stands for. */
  async analyze(userId: string, id: string, depId: string, digest: string | undefined): Promise<{ analysis: string }> {
    return this.apps.analyzeDeployment(userId, id, depId, digest, (log) => this.maskedForAnalysis(id, log));
  }

  /**
   * Whatever the caller may read, the service outside gets the masked log: all of it is masked here, before the analysis takes its end, so a
   * cut never separates a value from the name it is recognised by. Values that cannot be loaded: nothing is shown and nothing is sent.
   */
  private async maskedForAnalysis(id: string, log: string): Promise<string> {
    const values = await this.secretValues(id).catch(() => null);
    if (!values) throw new ServiceUnavailableException("could not load the values to hide in this log, so it was not sent for analysis; try again");
    return maskDeploymentText(readable(log), values);
  }

  /**
   * The deployment row a deploy, rollback or cancel answers with. The action is done by then, so values that cannot be loaded do not make it
   * an error: the free text is left out instead.
   */
  async actionRow<T extends { logs?: string | null; commitMessage?: string | null }>(id: string, row: T | null): Promise<T | null> {
    if (!row) return null;
    const values = await this.secretValues(id).catch(() => null);
    return values ? maskDeploymentRow(row, values) : { ...row, logs: null, commitMessage: null };
  }

  async archivedDeploymentLog(userId: string, id: string, depId: string): Promise<{ log: string; logCut: boolean }> {
    const { log, logCut } = await this.apps.archivedDeploymentLog(userId, id, depId);
    const values = await this.secretValues(id);
    // a kept log that was cut lost its beginning: the first line may be the end of a secret, which cannot be recognised
    const whole = logCut ? log.slice(log.indexOf("\n") >= 0 ? log.indexOf("\n") + 1 : log.length) : log;
    return { log: maskDeploymentText(whole, values), logCut };
  }

  /** The newest lines of one deployment's log (the MCP tool). Masked unless the caller may read secrets; the cut is made after masking. */
  async tail(userId: string, id: string, depId: string, lines: number, opts: { mask: boolean }) {
    const row = opts.mask ? await this.deploymentDetail(userId, id, depId) : await this.apps.deploymentDetail(userId, id, depId);
    const all = (row.logs ?? "").replace(/\n$/, "");
    const kept = all ? all.split("\n").slice(-lines) : [];
    let size = kept.reduce((n, l) => n + l.length + 1, 0);
    while (size > DEPLOYMENT_TAIL_MAX_CHARS && kept.length > 1) size -= kept.shift()!.length + 1;
    // lines, not one string: an MCP result cuts a long string from its end, which is where a failure shows
    return { deploymentId: row.id, status: row.status, exitCode: row.exitCode, lines: kept };
  }

  /**
   * Search what the app's containers wrote and what its builds wrote (`sources`), every line under the deployment it belongs to. With
   * `deployment`, only that one's lines. `mask` hides secret values, and the text is then looked for in what the caller sees.
   */
  async search(userId: string, id: string, query: LogHistoryQuery & { sources: readonly LogSource[]; deployment?: string }, opts: { mask: boolean }): Promise<LogSearch> {
    const now = new Date();
    const { rows, builds } = await this.apps.logSearchFacts(userId, id);
    const segments = logSegments(rows, builds, now);
    const one = query.deployment ? rows.find((d) => d.id === query.deployment) : undefined;
    if (query.deployment && !one) throw new NotFoundException("deployment not found");
    const ranges = one ? segments.filter((s) => s.deploymentId === one.id) : null;
    // one deployment without a window: all of its own time
    const wanted = normaliseLogHistory({ ...query, since: query.since ?? ranges?.[0]?.from, until: query.until ?? ranges?.at(-1)?.to }, now);
    const window = { ...query, since: wanted.since, until: wanted.until };

    let offline = false;
    let run = NOTHING;
    if (query.sources.includes("run") && (!ranges || ranges.length)) {
      try {
        run = await this.apps.storedLogs(userId, id, { ...window, ranges }, opts);
      } catch (e) {
        // offline, gone in the middle of it, or too busy to answer: the build logs are here either way
        if (!(e instanceof AgentOfflineException || e instanceof AgentDisconnectedException || e instanceof AgentCommandTimeoutException)) throw e;
        if (!query.sources.includes("build")) throw new ServiceUnavailableException({ statusCode: 503, message: "The logs are on the app's server, which is offline.", code: "agent_offline" });
        offline = true;
      }
    }
    // the agent cut its answer: the half line before its mark goes with the mark
    const cut = run.output.lastIndexOf(CUT_LINE);
    const output = cut < 0 ? run.output : run.output.slice(0, run.output.lastIndexOf("\n", cut - 1) + 1);
    const lines = output ? output.replace(/\n$/, "").split("\n") : [];

    const values = opts.mask ? await this.secretValues(id) : null;
    const text = (t: string) => (values ? maskDeploymentText(t, values) : t);
    let build: ReturnType<typeof searchBuilds> = { found: new Map(), more: false };
    if (query.sources.includes("build")) {
      const [since, until] = [Date.parse(wanted.since), Date.parse(wanted.until)];
      const inWindow = one ? [one] : rows.filter((d) => (d.startedAt ?? d.createdAt).getTime() <= until && deploymentEnd(d, now) >= since);
      const logs = await this.apps.deploymentLogTexts(userId, id, inWindow.slice(0, MAX_BUILDS).map((d) => d.id));
      build = searchBuilds(inWindow.slice(0, MAX_BUILDS).map((d) => ({ id: d.id, log: text(readable(logs.get(d.id) ?? "")) })), wanted.text, wanted.limit);
      if (inWindow.length > MAX_BUILDS) build.more = true;
    }

    const sections = logSections(lines, build.found, rows, segments, now);
    return {
      output,
      stored: run.stored,
      more: run.more || cut >= 0 || build.more,
      offline,
      containers: run.containers,
      keptFrom: query.sources.includes("run") && !offline && run.stored && (!ranges || ranges.length) ? keptFrom(wanted.since, run.oldestDay, rows, now) : null,
      sections,
      deployments: searchedDeployments(sections, rows, now).map((d) => ({ ...d, commitMessage: d.commitMessage && text(d.commitMessage) })),
    };
  }

  /** The lines around one a search found: a stored line by its time, or a build line by its deployment and place. */
  async context(userId: string, id: string, q: { at?: string; container?: string; deployment?: string; line?: number }, opts: { mask: boolean }): Promise<LogContext> {
    if (q.at !== undefined) {
      if (!isLogTime(q.at)) throw new BadRequestException("bad time");
      return this.apps.storedLogContext(userId, id, q.at, q.container, opts);
    }
    if (!q.deployment || !q.line) throw new BadRequestException("name a time, or a deployment and a line");
    const stored = (await this.apps.deploymentLogTexts(userId, id, [q.deployment])).get(q.deployment);
    if (stored === undefined) throw new NotFoundException("deployment not found");
    const log = readable(stored);
    return buildContext(opts.mask ? maskDeploymentText(log, await this.secretValues(id)) : log, q.line);
  }

  /**
   * The values to hide, the same set as the container logs have (ApplicationsService.logSecretValues), plus the deploy key, the webhook
   * secret, the certificate key and the password inside any URL value. Fails closed: when one of them cannot be read, the caller gets an
   * error and no log text.
   */
  private async secretValues(appId: string): Promise<string[]> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("application not found");
    try {
      const values: string[] = [];
      const known: string[] = []; // secrets for certain: hidden also when short or all digits
      for (const v of allVariableRows(await loadVariableLayers(this.prisma, app))) values.push(this.crypto.decrypt(v.valueEnc));
      const env = this.appEnv(app);
      values.push(...Object.values(env));
      for (const from of [await this.dbLinks.resolveLinkedEnv(app, new Set(Object.keys(env))), await this.secretRefs.resolveSecretEnv(app)]) {
        values.push(...Object.values(from));
        known.push(...knownSecrets(from));
      }
      for (const enc of [app.buildArgsEnc, app.buildSecretsEnc]) if (enc) values.push(...Object.values(JSON.parse(this.crypto.decrypt(enc)) as Record<string, string>));
      for (const enc of [app.gitTokenEnc, app.gitSshKeyEnc, app.webhookSecret, app.certKeyEnc]) if (enc) values.push(this.crypto.decrypt(enc));
      if (app.registryAuthEnc) {
        const { token } = JSON.parse(this.crypto.decrypt(app.registryAuthEnc)) as { token?: string };
        if (token) values.push(token);
      }
      for (const s of await readRunSecrets(this.prisma, this.crypto, app.id)) known.push(s.value); // only what was worth hiding is kept there
      return maskableValues(values, [...known, ...urlPasswords([...values, ...known])]);
    } catch {
      throw new ServiceUnavailableException("could not load the values to hide in this app's deployment logs; try again, or read them with a token that has read:secrets");
    }
  }

  private appEnv(app: Application): Record<string, string> {
    return app.envEnc ? (JSON.parse(this.crypto.decrypt(app.envEnc)) as Record<string, string>) : ((app.env as Record<string, string>) ?? {});
  }
}
