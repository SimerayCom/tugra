import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { ApiToken } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import type { AuthUser } from "../auth/strategies/jwt.strategy";
import { terminalAccessChanged } from "../agent-gateway/terminal.gateway.access";
import {
  generateApiToken,
  hashProjectToken,
  hashToken,
  isApiToken,
  tokenPrefix,
} from "./api-token.util";
import { canAccessProject, TeamAccessService } from "../common/team-access.service";
import { knownProjectScopes } from "./project-token";
import type { CreateApiTokenInput, RotateApiTokenInput, UpdateApiTokenInput } from "./dto";
import { COALESCE_WINDOW_MS, MAX_USES_PER_TOKEN, type UseInfo } from "./api-token-usage";

const OWNER_SELECT = { select: { id: true, name: true, email: true } } as const;
type TokenRow = ApiToken & { user?: { id: string; name: string | null; email: string } | null };

// zod is the single source of truth for the response shape: it types the service AND generates the OpenAPI
// response schema (via @ApiZodResponse), so the docs can never drift from what the code returns.
export const ApiTokenViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  scopes: z.array(z.string()),
  expiresAt: z.date().nullable(),
  lastUsedAt: z.date().nullable(),
  createdAt: z.date(),
  // Who minted it. Tokens are personal, so this is the owning user.
  createdBy: z.object({ id: z.string(), name: z.string().nullable(), email: z.string() }).nullable(),
  // Set: the token reads this one project and nothing else. `name` is null once the project is gone (the token then opens nothing).
  project: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
});
export type ApiTokenView = z.infer<typeof ApiTokenViewSchema>;

export const ApiTokenUseViewSchema = z.object({
  id: z.string(),
  at: z.date(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  action: z.string().nullable(),
  count: z.number().int(),
});
export type ApiTokenUseView = z.infer<typeof ApiTokenUseViewSchema>;

export const CreateApiTokenResultSchema = z.object({ token: z.string(), view: ApiTokenViewSchema });

@Injectable()
export class ApiTokensService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly access: TeamAccessService,
  ) {}

  async create(
    userId: string,
    dto: CreateApiTokenInput,
  ): Promise<{ token: string; view: ApiTokenView }> {
    const raw = generateApiToken();
    const expiresAt = dto.expiresInDays
      ? new Date(Date.now() + dto.expiresInDays * 86400_000)
      : null;
    const scopes = [...new Set(dto.scopes)];
    const project = dto.projectId ? await this.ownProject(userId, dto.projectId) : null;
    // the token never reads more than its owner: without this permission every log call would be refused
    if (project && scopes.includes("read:logs")) await this.access.requirePermission(userId, project.teamId, "apps:config");
    const t = await this.prisma.apiToken.create({
      data: {
        userId,
        name: dto.name,
        // the grants of a project token are kept apart: a hub of an earlier version reads `scopes` and finds none
        ...(project ? { scopes: [], projectId: project.id, projectScopes: scopes, tokenHash: hashProjectToken(raw) } : { scopes, tokenHash: hashToken(raw) }),
        prefix: tokenPrefix(raw),
        expiresAt,
      },
      include: { user: OWNER_SELECT },
    });
    await this.audit.log({ actor: userId, action: "api_token.create", target: t.id, ...(project ? { meta: { projectId: project.id, scopes } } : {}) });
    return { token: raw, view: this.view(t, project ? new Map([[project.id, project.name]]) : undefined) };
  }

  async list(userId: string): Promise<ApiTokenView[]> {
    const tokens = await this.prisma.apiToken.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      include: { user: OWNER_SELECT },
    });
    const names = await this.projectNames(userId, tokens);
    return tokens.map((t) => this.view(t, names));
  }

  async revoke(userId: string, id: string): Promise<void> {
    const t = await this.prisma.apiToken.findFirst({ where: { id, userId } });
    if (!t) throw new NotFoundException("token not found");
    await this.prisma.apiToken.delete({ where: { id } });
    await this.audit.log({ actor: userId, action: "api_token.revoke", target: id });
    terminalAccessChanged({ tokenId: id });
  }

  /** Rename and/or re-scope one of the caller's own tokens. Re-scoping may only NARROW — every requested scope
   *  must already be granted; widening is refused (mint a new token for more power). The secret is unchanged. */
  async update(userId: string, id: string, dto: UpdateApiTokenInput): Promise<ApiTokenView> {
    const t = await this.prisma.apiToken.findFirst({ where: { id, userId } });
    if (!t) throw new NotFoundException("token not found");
    const scopes = dto.scopes ? [...new Set(dto.scopes)] : undefined;
    if (scopes) {
      const granted = new Set(t.projectId ? knownProjectScopes(t.projectScopes) : t.scopes);
      const widened = scopes.filter((s) => !granted.has(s));
      if (widened.length) {
        throw new BadRequestException(`cannot widen a token's scopes (${widened.join(", ")}) — create a new token instead`);
      }
    }
    const updated = await this.prisma.apiToken.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(scopes ? (t.projectId ? { projectScopes: scopes } : { scopes }) : {}),
      },
      include: { user: OWNER_SELECT },
    });
    await this.audit.log({ actor: userId, action: "api_token.update", target: id, ...(scopes ? { meta: { scopes } } : {}) });
    if (scopes) terminalAccessChanged({ tokenId: id });
    return this.view(updated, await this.projectNames(userId, [updated]));
  }

  /** Issue a fresh secret for an existing token (same id/name/scopes, and the same expiry unless a new one is given). The OLD secret
   *  stops working immediately (its hash is replaced); the new raw value is returned once, like create. */
  async rotate(userId: string, id: string, dto: RotateApiTokenInput = {}): Promise<{ token: string; view: ApiTokenView }> {
    const t = await this.prisma.apiToken.findFirst({ where: { id, userId } });
    if (!t) throw new NotFoundException("token not found");
    const days = dto.expiresInDays;
    if (days === undefined && t.expiresAt && t.expiresAt.getTime() < Date.now()) {
      // A rotated secret would inherit the past expiry and be rejected by validate() — refuse instead of
      // handing back a dead token with a misleading 200.
      throw new BadRequestException("token has expired — give it a new expiry (expiresInDays) or create a new one");
    }
    // a longer life is a new grant: the project must still be one the owner may open
    if (days !== undefined && t.projectId) await this.ownProject(userId, t.projectId);
    const raw = generateApiToken();
    const updated = await this.prisma.apiToken.update({
      where: { id },
      data: { tokenHash: t.projectId ? hashProjectToken(raw) : hashToken(raw), prefix: tokenPrefix(raw), lastUsedAt: null, ...(days === undefined ? {} : { expiresAt: days === null ? null : new Date(Date.now() + days * 86400_000) }) },
      include: { user: OWNER_SELECT },
    });
    // The history belonged to the retired secret; the new one starts clean (matches lastUsedAt: null).
    await this.prisma.apiTokenUse.deleteMany({ where: { tokenId: id } });
    await this.audit.log({ actor: userId, action: "api_token.rotate", target: id, ...(days === undefined ? {} : { meta: { expiresInDays: days } }) });
    terminalAccessChanged({ tokenId: id });
    return { token: raw, view: this.view(updated, await this.projectNames(userId, [updated])) };
  }

  /** The project a new token is limited to: one the caller may open. */
  private async ownProject(userId: string, projectId: string): Promise<{ id: string; name: string; teamId: string }> {
    const project = await this.prisma.project.findUnique({ where: { id: projectId }, select: { id: true, name: true, teamId: true } });
    if (!project) throw new NotFoundException("project not found");
    await this.access.requireProjectAccess(userId, project.teamId, project.id);
    return project;
  }

  /** Names of the tokens' projects the caller may still open; a project that is gone, or no longer theirs, has none. */
  private async projectNames(userId: string, tokens: Pick<ApiToken, "projectId">[]): Promise<Map<string, string>> {
    const ids = [...new Set(tokens.flatMap((t) => (t.projectId ? [t.projectId] : [])))];
    if (!ids.length) return new Map();
    const [rows, access] = await Promise.all([this.prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, teamId: true } }), this.access.accessByTeam(userId)]);
    return new Map(rows.filter((p) => canAccessProject(access.get(p.teamId), p.id)).map((p) => [p.id, p.name]));
  }

  /**
   * Resolve a raw bearer token to its owner, or null. Updates lastUsedAt. A token limited to one project is null too unless the caller says
   * it confines such a token (`projectTokens`): every other entry point stays closed to it.
   */
  async validate(raw: string, opts: { projectTokens?: boolean } = {}): Promise<AuthUser | null> {
    if (!isApiToken(raw)) return null;
    const t =
      (await this.prisma.apiToken.findUnique({ where: { tokenHash: hashToken(raw) } })) ??
      (opts.projectTokens ? await this.prisma.apiToken.findUnique({ where: { tokenHash: hashProjectToken(raw) } }) : null);
    if (!t) return null;
    if (t.projectId && !opts.projectTokens) return null;
    if (t.expiresAt && t.expiresAt.getTime() < Date.now()) return null;
    // the limit is the row's, not the hash's; a project that is gone leaves nothing to open
    const project = t.projectId ? await this.prisma.project.findUnique({ where: { id: t.projectId }, select: { id: true, teamId: true } }) : null;
    if (t.projectId && !project) return null;
    await this.prisma.apiToken
      .update({ where: { id: t.id }, data: { lastUsedAt: new Date() } })
      .catch(() => undefined);
    if (project) {
      const scopes = knownProjectScopes(t.projectScopes);
      return { userId: t.userId, scopes, tokenId: t.id, project: { id: project.id, teamId: project.teamId, logs: scopes.includes("read:logs") } };
    }
    return { userId: t.userId, scopes: t.scopes, tokenId: t.id };
  }

  /** Record one authorised call against a token: the newest rows only (bounded), identical back-to-back calls
   *  coalesced into a counter. Never receives the token — only the address/agent/action the guard derived. */
  async recordUse(tokenId: string, info: UseInfo): Promise<void> {
    const now = new Date();
    // Coalesce against ANY identical row inside the window, so a client alternating two tools does not flood the cap.
    const last = await this.prisma.apiTokenUse.findFirst({
      where: {
        tokenId,
        ip: info.ip,
        userAgent: info.userAgent,
        action: info.action,
        at: { gte: new Date(now.getTime() - COALESCE_WINDOW_MS) },
      },
      orderBy: { at: "desc" },
    });
    if (last) {
      await this.prisma.apiTokenUse.update({ where: { id: last.id }, data: { at: now, count: { increment: 1 } } });
      return;
    }
    await this.prisma.apiTokenUse.create({ data: { tokenId, at: now, ip: info.ip, userAgent: info.userAgent, action: info.action } });
    // Prune only once the table is actually over the cap.
    if ((await this.prisma.apiTokenUse.count({ where: { tokenId } })) <= MAX_USES_PER_TOKEN) return;
    const stale = await this.prisma.apiTokenUse.findMany({
      where: { tokenId },
      orderBy: { at: "desc" },
      skip: MAX_USES_PER_TOKEN,
      select: { id: true },
    });
    if (stale.length) await this.prisma.apiTokenUse.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
  }

  /** Recent use of one of the caller's OWN tokens (404 for anyone else's — never reveals it exists). */
  async listUses(userId: string, id: string): Promise<ApiTokenUseView[]> {
    const t = await this.prisma.apiToken.findFirst({ where: { id, userId }, select: { id: true } });
    if (!t) throw new NotFoundException("token not found");
    const rows = await this.prisma.apiTokenUse.findMany({
      where: { tokenId: id },
      orderBy: { at: "desc" },
      take: MAX_USES_PER_TOKEN,
    });
    return rows.map((r) => ({ id: r.id, at: r.at, ip: r.ip, userAgent: r.userAgent, action: r.action, count: r.count }));
  }

  private view(t: TokenRow, projects: ReadonlyMap<string, string> = new Map()): ApiTokenView {
    return {
      id: t.id,
      name: t.name,
      prefix: t.prefix,
      scopes: t.projectId ? knownProjectScopes(t.projectScopes) : t.scopes,
      expiresAt: t.expiresAt,
      lastUsedAt: t.lastUsedAt,
      createdAt: t.createdAt,
      createdBy: t.user ? { id: t.user.id, name: t.user.name, email: t.user.email } : null,
      project: t.projectId ? { id: t.projectId, name: projects.get(t.projectId) ?? null } : null,
    };
  }
}
