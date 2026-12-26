import { Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { Application } from "@prisma/client";
import { CryptoService } from "../crypto/crypto.service";
import { PrismaService } from "../prisma/prisma.service";
import { allVariableRows, loadVariableLayers } from "../shared-variables/variable-layers";
import { AppDatabaseLinksService } from "./app-database-links.service";
import { AppSecretRefsService } from "./app-secret-refs.service";
import { ApplicationsService } from "./applications.service";
import { explainFailure, lineNumbers, visible, type DeploymentFailure } from "./deployment-failure";
import { maskDeploymentRow, maskDeploymentText } from "./deployment-log-mask";
import { maskableValues } from "./log-mask";
import { readRunSecrets } from "./run-secrets";

/** How much of a log {@link DeploymentLogsService.tail} returns at most. */
export const DEPLOYMENT_TAIL_MAX_CHARS = 64 * 1024;

const URL_PASSWORD = /^[a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@]*:([^\s@/]+)@/i;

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
   * The values to hide, the same set as the container logs have (ApplicationsService.logSecretValues), plus the deploy key, the webhook
   * secret, the certificate key and the password inside any URL value. Fails closed: when one of them cannot be read, the caller gets an
   * error and no log text.
   */
  private async secretValues(appId: string): Promise<string[]> {
    const app = await this.prisma.application.findUnique({ where: { id: appId } });
    if (!app) throw new NotFoundException("application not found");
    try {
      const values: string[] = [];
      for (const v of allVariableRows(await loadVariableLayers(this.prisma, app))) values.push(this.crypto.decrypt(v.valueEnc));
      const env = this.appEnv(app);
      values.push(...Object.values(env));
      values.push(...Object.values(await this.dbLinks.resolveLinkedEnv(app, new Set(Object.keys(env)))));
      values.push(...Object.values(await this.secretRefs.resolveSecretEnv(app)));
      for (const enc of [app.buildArgsEnc, app.buildSecretsEnc]) if (enc) values.push(...Object.values(JSON.parse(this.crypto.decrypt(enc)) as Record<string, string>));
      for (const enc of [app.gitTokenEnc, app.gitSshKeyEnc, app.webhookSecret, app.certKeyEnc]) if (enc) values.push(this.crypto.decrypt(enc));
      if (app.registryAuthEnc) {
        const { token } = JSON.parse(this.crypto.decrypt(app.registryAuthEnc)) as { token?: string };
        if (token) values.push(token);
      }
      for (const s of await readRunSecrets(this.prisma, this.crypto, app.id)) values.push(s.value);
      for (const v of [...values]) {
        const password = typeof v === "string" ? URL_PASSWORD.exec(v)?.[1] : undefined;
        if (password) values.push(password, safeDecode(password));
      }
      return maskableValues(values);
    } catch {
      throw new ServiceUnavailableException("could not load the values to hide in this app's deployment logs; try again, or read them with a token that has read:secrets");
    }
  }

  private appEnv(app: Application): Record<string, string> {
    return app.envEnc ? (JSON.parse(this.crypto.decrypt(app.envEnc)) as Record<string, string>) : ((app.env as Record<string, string>) ?? {});
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
