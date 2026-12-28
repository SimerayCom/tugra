import { randomUUID } from "node:crypto";
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import { isHostedHub } from "../common/public-ip";
import { utcTimestamp } from "../common/sql-time";
import { PrismaService } from "../prisma/prisma.service";
import { auditContext } from "./audit-context";
import { bucketKey, CountedQueue, setCountedSink, type CountedEntry, type CountedRow } from "./counted-entries";

export interface AuditEntry {
  actor: string;
  action: string;
  target?: string;
  /** The team it happened at. Only needed when the target no longer belongs to it, e.g. right after a move. */
  teamId?: string;
  meta?: Record<string, unknown>;
}

/** Filters shared by the team-scoped list and the per-resource list. */
export interface AuditFilters {
  /** Only what this user did. */
  actor?: string;
  action?: string;
  from?: Date;
  to?: Date;
  cursor?: string;
}

export interface AuditView {
  id: string;
  actor: string; // resolved to email when the actor is a user, else raw (system/webhook…)
  action: string;
  target: string | null;
  meta: unknown;
  createdAt: Date;
  /** How many times it happened: more than 1 on an entry that counts repeats within its hour (then createdAt is the first time). */
  count: number;
  lastAt: Date | null;
}

const ADMIN: Role[] = [Role.OWNER, Role.ADMIN];
const PAGE = 100;

/** Tables whose rows an audit entry can name as its target and that carry the owning team. */
const TEAM_TABLES = [
  "Server", "Application", "Database", "Project", "Monitor", "NotificationChannel", "BackupDestination", "GitSource", "DnsCredential",
  "Registry", "CloudCredential", "StatusPage", "Cluster", "SecretProvider", "SharedVariable", "TeamRole", "TeamInvitation",
  "MigrationRun", "MigrationCampaign", "AppMove", "ProjectMove", "ObjectMigration", "Rollout", "ImportSession", "CoolifyTakeover",
  "CoolifyCleanup", "CoolifyRetire", "TestProfile", "TestRun", "ObserveSource",
];
/** One round trip of primary-key lookups: the team that owns `$1`, whatever kind of thing it is. */
const TEAM_OF_SQL = [
  `SELECT "id" AS "teamId" FROM "Team" WHERE "id" = $1`,
  `SELECT p."teamId" FROM "Environment" e JOIN "Project" p ON p."id" = e."projectId" WHERE e."id" = $1`,
  ...TEAM_TABLES.map((t) => `SELECT "teamId" FROM "${t}" WHERE "id" = $1`),
].join(" UNION ALL ") + " LIMIT 1";
// Export bounds. It is read in keyset batches (never one giant findMany) and stops at the FIRST of: the row
// ceiling, or the serialized byte budget — so a few members' oversized audit `meta` can't OOM the hub.
const EXPORT_MAX = 50_000; // hard row ceiling
const EXPORT_BATCH = 1_000; // rows per DB round-trip (bounds peak rows held at once)
const EXPORT_BYTE_BUDGET = 25_000_000; // ~25 MB of serialized output, whichever comes first
// A single audit row's `meta` is capped at write so one entry (e.g. a padded MCP tools/call `args`) can
// never bloat the table or an export; the auth stamps (via/tokenId) are kept, the bulk is dropped.
const META_MAX_BYTES = 16_384;

// Audit `meta` is free-form JSON written by many call sites; it must never carry a credential, but as
// defense-in-depth (the audit API is reachable by read-scoped PATs) these keys are stripped on read so a
// stray/legacy secret (e.g. a reset-link URL) can't be harvested. Keep it conservative + specific.
const SENSITIVE_META_KEYS = new Set(["token", "secret", "password", "apiToken", "resetUrl", "verifyUrl", "privateKey", "recipientKey", "recipientKeyEnc", "sealed", "envelope"]);
/** Cap one audit row's meta at write so a single entry (e.g. a padded MCP `args`) can't bloat the audit
 *  table or an export. Over the budget, keep only the auth stamps (via/tokenId) + a _truncated marker. */
function capMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return meta;
  if (JSON.stringify(meta).length <= META_MAX_BYTES) return meta;
  const kept: Record<string, unknown> = { _truncated: true };
  if ("via" in meta) kept.via = meta.via;
  if ("tokenId" in meta) kept.tokenId = meta.tokenId;
  return kept;
}

function sanitizeMeta(meta: unknown): unknown {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return meta;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta as Record<string, unknown>)) {
    if (SENSITIVE_META_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

export interface AuditPage {
  entries: AuditView[];
  nextCursor: string | null;
}

@Injectable()
export class AuditService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AuditService.name);
  private readonly counted = new CountedQueue((rows) => this.writeCounted(rows));

  constructor(private readonly prisma: PrismaService) {}

  /** Secret reads and refused attempts are noted in places without dependency injection (guards, interceptors): they reach the log here. */
  onModuleInit(): void {
    setCountedSink((entry) => void this.count(entry));
  }

  async onModuleDestroy(): Promise<void> {
    setCountedSink(null);
    await this.counted.close();
  }

  /**
   * Count something that can repeat many times: one row per actor, token, target and hour, with how often and the first and last time. The
   * first one is written at once; what follows within a minute is added together. Best effort: it never fails or slows what it records.
   */
  async count(entry: CountedEntry): Promise<void> {
    const ctx = auditContext.getStore();
    const tokenId = entry.tokenId ?? ctx?.tokenId ?? null;
    const via = tokenId ? "pat" : (entry.via ?? ctx?.via ?? null);
    const now = new Date();
    const meta = capMeta({ ...(entry.meta ?? {}), ...(via ? { via } : {}), ...(tokenId ? { tokenId } : {}) }) as Record<string, unknown>;
    try {
      await this.counted.add({ ...entry, meta, bucket: bucketKey({ ...entry, tokenId }, now), count: 1, firstAt: now, lastAt: now });
    } catch (e) {
      this.logger.warn(`an audit count (${entry.action}) was not written: ${(e as Error).message}`);
    }
  }

  private async writeCounted(rows: CountedRow[]): Promise<void> {
    for (const r of rows) {
      // one row that cannot be written must not take the others with it
      await this.writeOne(r).catch((e: unknown) => this.logger.warn(`an audit count (${r.action}) was not written: ${e instanceof Error ? e.name : "error"}`));
    }
  }

  private async writeOne(r: CountedRow): Promise<void> {
    const teamId = r.teamId ?? (await this.teamOf(r.target ?? undefined));
    const named = r.tokenId || r.meta.tokenId ? await this.tokenName(String(r.tokenId ?? r.meta.tokenId)) : null;
    const meta = { ...r.meta, ...(named ?? {}) };
    // the tally (which tools were tried, how often) is added key by key; its keys come from the hub's own lists, never from the request
    const tally = Object.entries(r.tally?.counts ?? {});
    const first = JSON.stringify(r.tally ? { ...meta, [r.tally.name]: r.tally.counts } : meta);
    const added = tally.reduce(
      (sql, [k, n]) => Prisma.sql`jsonb_set(${sql}, ARRAY[${r.tally!.name}, ${k}]::text[], to_jsonb(COALESCE((a."meta" #>> ARRAY[${r.tally!.name}, ${k}]::text[])::int, 0) + ${n}::int), true)`,
      Prisma.sql`COALESCE(a."meta", '{}'::jsonb)`,
    );
    await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO "AuditLog" AS a ("id", "actor", "action", "target", "teamId", "meta", "createdAt", "bucket", "count", "lastAt")
      VALUES (${randomUUID()}, ${r.actor}, ${r.action}, ${r.target ?? null}, ${teamId}, ${first}::jsonb, ${utcTimestamp(r.firstAt)}::timestamp, ${r.bucket}, ${r.count}::int, ${utcTimestamp(r.lastAt)}::timestamp)
      ON CONFLICT ("bucket") WHERE "bucket" IS NOT NULL
      DO UPDATE SET "count" = a."count" + EXCLUDED."count", "lastAt" = GREATEST(a."lastAt", EXCLUDED."lastAt"), "meta" = ${added}`);
  }

  /** What a reader needs to recognise the token: its name and the start it is listed with. Never the token. */
  private async tokenName(id: string): Promise<{ tokenName: string; tokenPrefix: string } | null> {
    try {
      const t = await this.prisma.apiToken.findUnique({ where: { id }, select: { name: true, prefix: true } });
      return t ? { tokenName: t.name, tokenPrefix: t.prefix } : null;
    } catch {
      return null;
    }
  }

  async log(entry: AuditEntry): Promise<void> {
    // Stamp HOW the action was authorized (PAT + token id, or session) from the per-request context, so a reader
    // can tell a token's actions apart from a browser session's. `via`/`tokenId` survive the read-side sanitizer
    // (they are not secrets). A fire-and-forget log outside the request context simply records no `via`.
    const ctx = auditContext.getStore();
    const merged = ctx ? { ...(entry.meta ?? {}), via: ctx.via, ...(ctx.tokenId ? { tokenId: ctx.tokenId } : {}) } : entry.meta;
    const meta = capMeta(merged);
    const teamId = entry.teamId ?? (await this.teamOf(entry.target)) ?? (ctx?.teams?.size === 1 ? [...ctx.teams][0] : null);
    await this.prisma.auditLog.create({
      data: {
        actor: entry.actor,
        action: entry.action,
        target: entry.target,
        ...(teamId ? { teamId } : {}),
        ...(meta ? { meta: meta as Prisma.InputJsonValue } : {}),
      },
    });
  }

  /** The team that owns a target now, or null. A failed lookup never costs the entry itself. */
  private async teamOf(target?: string): Promise<string | null> {
    if (!target) return null;
    try {
      const rows = await this.prisma.$queryRawUnsafe<{ teamId: string | null }[]>(TEAM_OF_SQL, target);
      return rows[0]?.teamId ?? null;
    } catch (e) {
      this.logger.warn(`could not work out the team of an audit entry: ${(e as Error).message}`);
      return null;
    }
  }

  /**
   * Audit entries the user may see. Team OWNER/ADMINs see actions by every
   * member of the selected team (actor-based scope); everyone else sees only
   * their own actions. No write-side teamId needed. Optional action/date filters.
   */
  async list(userId: string, teamId?: string, cursor?: string, filters?: Omit<AuditFilters, "cursor">): Promise<AuditPage> {
    return this.query({ AND: [await this.scopeWhere(userId, teamId), this.filterWhere(filters)] }, cursor);
  }

  /**
   * Which rows the caller may see: always their own; for a team they OWN/ADMIN, also the other members' rows whose target is that team or
   * one of its resources. A member of several teams does things in all of them, and the admin of one team must never read what that
   * member did in another (target ids, names, commands in meta). On a hosted hub the teams are different customers, so there the team
   * recorded with the entry decides: what happened to a server before it changed hands stays with the customer it happened at.
   */
  private async scopeWhere(userId: string, teamId?: string): Promise<Prisma.AuditLogWhereInput> {
    if (teamId && isHostedHub()) {
      const own = await this.prisma.membership.findUnique({ where: { userId_teamId: { userId, teamId } }, select: { role: true } });
      return own && ADMIN.includes(own.role) ? { OR: [{ actor: userId }, { teamId }] } : { actor: userId };
    }
    const actors = (await this.actorsFor(userId, teamId)).filter((a) => a !== userId);
    if (!teamId || actors.length === 0) return { actor: userId };
    const targets = await this.teamTargetIds(teamId);
    return { OR: [{ actor: userId }, { actor: { in: actors }, target: { in: targets } }] };
  }

  /** The team and everything that belongs to it: the ids its audit rows name as their target. */
  private async teamTargetIds(teamId: string): Promise<string[]> {
    const where = { where: { teamId }, select: { id: true } } as const;
    const p = this.prisma;
    const lists = await Promise.all([
      p.server.findMany(where),
      p.application.findMany(where),
      p.database.findMany(where),
      p.project.findMany(where),
      p.monitor.findMany(where),
      p.notificationChannel.findMany(where),
      p.backupDestination.findMany(where),
      p.gitSource.findMany(where),
      p.dnsCredential.findMany(where),
      p.registry.findMany(where),
      p.cloudCredential.findMany(where),
      p.statusPage.findMany(where),
      p.cluster.findMany(where),
      p.testProfile.findMany(where),
      p.testRun.findMany(where),
      p.observeSource.findMany(where),
    ]);
    const envs = await p.environment.findMany({ where: { project: { teamId } }, select: { id: true } });
    return [teamId, ...lists.flat().map((r) => r.id), ...envs.map((e) => e.id)];
  }

  /**
   * Export ALL audit entries the user may see (same actor-based team scope as `list`), as a single
   * unpaginated set for download/SIEM. Bounded by EXPORT_MAX: when more rows match, the NEWEST EXPORT_MAX
   * are returned and `truncated` is true (narrow the date range to get the rest). Pro-gated at the route.
   */
  async exportEntries(
    userId: string,
    teamId?: string,
    filters?: Omit<AuditFilters, "cursor">,
  ): Promise<{ entries: AuditView[]; truncated: boolean }> {
    const where: Prisma.AuditLogWhereInput = { AND: [await this.scopeWhere(userId, teamId), this.filterWhere(filters)] };
    const entries: AuditView[] = [];
    let bytes = 0;
    let cursor: string | undefined;
    let truncated = false;
    // Keyset-paginate: never hold more than EXPORT_BATCH raw rows at once, and stop at the first of the row
    // ceiling or the byte budget — so the peak memory is bounded regardless of how large any row's meta is.
    for (;;) {
      const rows = await this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: EXPORT_BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) break;
      for (const v of await this.toViews(rows)) {
        if (entries.length >= EXPORT_MAX) { truncated = true; break; }
        const size = JSON.stringify(v).length + 2;
        if (entries.length > 0 && bytes + size > EXPORT_BYTE_BUDGET) { truncated = true; break; }
        entries.push(v);
        bytes += size;
      }
      if (truncated || rows.length < EXPORT_BATCH) break; // capped, or the table is exhausted
      cursor = rows[rows.length - 1].id;
    }
    return { entries, truncated };
  }

  /** The actors whose entries `userId` may see for an optional team: a team OWNER/ADMIN sees every member
   *  of that team; everyone else sees only their own. */
  private async actorsFor(userId: string, teamId?: string): Promise<string[]> {
    const memberships = await this.prisma.membership.findMany({ where: { userId } });
    const adminTeams = new Set(memberships.filter((m) => ADMIN.includes(m.role)).map((m) => m.teamId));
    if (teamId && adminTeams.has(teamId)) {
      const members = await this.prisma.membership.findMany({ where: { teamId } });
      return members.map((m) => m.userId);
    }
    return [userId];
  }

  /**
   * Audit entries for ONE resource (by target id), regardless of actor. Authorization is the caller's — the
   * resource controller must verify the user may see this resource before calling this. Optional action/date filters.
   * The history travels with the resource when it moves to another team, except on a hosted hub (another team = another customer).
   */
  async listForTarget(targetId: string, filters?: AuditFilters): Promise<AuditPage> {
    const where: Prisma.AuditLogWhereInput = { target: targetId, ...this.filterWhere(filters) };
    if (isHostedHub()) {
      const teamId = await this.teamOf(targetId);
      if (!teamId) return { entries: [], nextCursor: null };
      where.teamId = teamId;
    }
    return this.query(where, filters?.cursor);
  }

  private filterWhere(filters?: Omit<AuditFilters, "cursor">): Prisma.AuditLogWhereInput {
    const where: Prisma.AuditLogWhereInput = {};
    if (filters?.actor) where.actor = filters.actor;
    if (filters?.action) where.action = filters.action;
    if (filters?.from || filters?.to) {
      where.createdAt = { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lte: filters.to } : {}) };
    }
    return where;
  }

  private async query(where: Prisma.AuditLogWhereInput, cursor?: string): Promise<AuditPage> {
    const rows = await this.prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const entries = await this.toViews(rows);
    // A full page implies there may be older rows; the last id is the next cursor.
    const nextCursor = rows.length === PAGE ? rows[rows.length - 1].id : null;
    return { entries, nextCursor };
  }

  /** Resolve actor ids to emails and strip sensitive meta keys — the single read-side shaping for both the
   *  paginated list and the export, so they can never diverge on what a reader is allowed to see. */
  private async toViews(rows: { id: string; actor: string; action: string; target: string | null; meta: unknown; createdAt: Date; count?: number; lastAt?: Date | null }[]): Promise<AuditView[]> {
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.actor))] } },
      select: { id: true, email: true },
    });
    const emailById = new Map(users.map((u) => [u.id, u.email]));
    return rows.map((r) => ({
      id: r.id,
      actor: emailById.get(r.actor) ?? r.actor,
      action: r.action,
      target: r.target,
      meta: sanitizeMeta(r.meta),
      createdAt: r.createdAt,
      count: r.count ?? 1,
      lastAt: r.lastAt ?? null,
    }));
  }
}
