import { Injectable } from "@nestjs/common";
import type { Application } from "@prisma/client";
import { CryptoService } from "../../crypto/crypto.service";
import { PrismaService } from "../../prisma/prisma.service";
import { GitSourcesService } from "../git-sources.service";
import { ReportError, githubSend, guardedSend, type Send } from "./git-reporter";
import { gitTarget, type GitTarget, type NoTarget } from "./git-target";

export type RepoFields = Pick<Application, "gitUrl" | "gitSourceId" | "gitTokenEnc" | "gitReportProvider">;
export interface OpenRepo {
  target: GitTarget;
  /** Paths are relative to the repository on GitHub, and to the API of the server elsewhere. */
  send: Send;
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const enc = encodeURIComponent;

/** The repository of an app on its host, with the credential the app clones it with. A credential only goes to the host it belongs to. */
@Injectable()
export class RepoApiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly gitSources: GitSourcesService,
  ) {}

  /** `anonymous`: an https repository without a credential counts too, as a public one that can only be read. */
  async targetOf(app: RepoFields, anonymous = false): Promise<GitTarget | NoTarget> {
    const source = app.gitSourceId ? await this.prisma.gitSource.findUnique({ where: { id: app.gitSourceId }, select: { provider: true, apiUrl: true } }) : null;
    return gitTarget({ gitUrl: app.gitUrl, sourceProvider: source?.provider ?? null, sourceApiUrl: source?.apiUrl ?? null, hasToken: anonymous || !!app.gitTokenEnc, chosen: app.gitReportProvider });
  }

  /** Throws only {@link ReportError}. */
  async open(app: RepoFields, anonymous = false): Promise<OpenRepo> {
    const target = await this.targetOf(app, anonymous);
    if (typeof target === "string") throw new ReportError("refused");
    try {
      const own = target.via === "token" && app.gitTokenEnc ? this.crypto.decrypt(app.gitTokenEnc) : null;
      if (target.kind === "github") {
        const { url, token } =
          target.via === "source" ? await this.gitSources.githubRepo(app.gitSourceId!, app.gitUrl!) : { url: `https://api.github.com/repos/${enc(target.owner)}/${enc(target.repo)}`, token: own };
        return { target, send: githubSend(url, token) };
      }
      if (target.kind === "gitlab") return { target, send: guardedSend(target.baseUrl, "/api/v4", own ? { "PRIVATE-TOKEN": own } : {}) };
      const token = target.via === "source" ? await this.gitSources.cloneToken(app.gitSourceId!, app.gitUrl) : own;
      if (!token && !anonymous) throw new ReportError("refused");
      return { target, send: guardedSend(target.baseUrl, `${new URL(target.baseUrl).pathname.replace(/\/+$/, "")}/api/v1`, token ? { Authorization: `token ${token}` } : {}) };
    } catch (e) {
      if (e instanceof ReportError) throw e;
      throw new ReportError("unreachable"); // the token could not be had: the App is gone, or its key cannot be read
    }
  }

  /** The commit an app would build now: what its branch points at, or its pin when that is a short id or a tag. Throws only {@link ReportError}. */
  async commitOf(app: RepoFields & Pick<Application, "gitBranch" | "gitCommit">): Promise<string> {
    const { target, send } = await this.open(app, true);
    const [branch, pin] = [enc(app.gitBranch || "main"), app.gitCommit ? enc(app.gitCommit) : null];
    const base = target.kind === "github" ? "" : target.kind === "gitlab" ? `/projects/${enc(target.project)}/repository` : `/repos/${enc(target.owner)}/${enc(target.repo)}`;
    const path = pin === null ? `${base}/branches/${branch}` : target.kind === "gitea" ? `${base}/git/commits/${pin}` : `${base}/commits/${pin}`;
    const answer = (await send("GET", path)) as { sha?: unknown; id?: unknown; commit?: { sha?: unknown; id?: unknown } } | null;
    const c = pin === null ? answer?.commit : answer;
    const sha = String(c?.sha ?? c?.id ?? "").toLowerCase();
    if (!SHA.test(sha)) throw new ReportError("refused");
    return sha;
  }
}
