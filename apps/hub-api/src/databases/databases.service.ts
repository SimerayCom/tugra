import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { Observable } from "rxjs";
import { z } from "zod";
import { Database, DbStatus, Prisma, Role } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService, type AuditFilters } from "../audit/audit.service";
import { noteSecretRead } from "../secret-safety/secret-reads";
import { TeamAccessService, canAccessResource, resolvePermissions } from "../common/team-access.service";
import { loadProjectCtx, loadProjectCtxMany, type ResourceProjectCtx } from "../common/resource-project";
import { filterByQuery } from "../common/query-filter";
import { validatePngIcon } from "../common/png-icon";
import { isResourceIconKey } from "@tugra/shared";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { LogStreamService, type LogStreamEvent } from "../agent-gateway/log-stream.service";
import { ContainerMetricsService, type AppContainerMetrics } from "../metrics/container-metrics.service";
import { CryptoService } from "../crypto/crypto.service";
import { TeamDefaultsService } from "../teams/team-defaults.service";
import {
  buildDatabaseRunScript,
  DB_CONFIG_MAX_BYTES,
  supportsConfigFile,
  buildDbRemoveScript,
  buildDbResetScript,
  parseDbReset,
  buildDbStopScript,
  connectionInfo,
  reservedDbEnvKeys,
  publicConnectionUri,
  dbContainerName,
  dbVolumeName,
  dataMountFor,
  pgLayoutUnsettled,
  enginePort,
  ENGINES,
  isDbNetworkAlias,
  pgDataLayout,
  pgWantsParentMount,
  resolveImage,
  supportsBackup,
  type DbCredentials,
  type DbEngine,
  type DbSpec,
  type DbVolume,
} from "./database-script";
import { loadForeignRepos } from "../deploy/private-images";
import { foreignOwnedImage, isLocalImageId } from "../deploy/owned-image";
import { sameImageRef, specDiff, specDigest, validRunSpec, withManagedPassword, type DbRunSpec } from "./db-run-spec";
import { normalizeSince, normalizeSearch, clampTail } from "../common/log-filters";
import { LOG_TAIL_ALL, logFileName } from "../common/log-download";
import { normalizeTags } from "../common/tags";
import type { CreateDatabaseInput, SetDatabaseLimitsInput } from "./dto";
import { SecretProvidersService } from "../secret-providers/secret-providers.service";
import { confinedToProject } from "../common/project-confinement";
import { teamHiddenByConfinement } from "../common/team-confinement";
import { IMPORT_TASK_ACTIVE, ORPHAN_MS, PROJECT_MOVE_ACTIVE, RUN_ACTIVE, VOLUME_TRANSFER_ACTIVE } from "../in-flight/in-flight.service";
import { TERMINAL_RUN_STATUSES } from "../migration-runs/core/run-contract";
import { assertTakesApps } from "../test-runs/test-worker-role";

const PROVISION_TIMEOUT_MS = 300_000; // image pull can be slow

export const DatabaseViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  engine: z.enum(["POSTGRES", "MYSQL", "REDIS", "MONGO", "MARIADB", "KEYDB", "DRAGONFLY", "CLICKHOUSE", "LIBSQL"]),
  version: z.string(),
  environmentId: z.string().nullable(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  environmentName: z.string().nullable(),
  serverId: z.string(),
  teamId: z.string(),
  status: z.nativeEnum(DbStatus),
  port: z.number(),
  hostPort: z.number().nullable(),
  // Connection details are decrypted only for members who can write.
  connectionUri: z.string().nullable(),
  internalHost: z.string().nullable(),
  // Reach-from-outside details: set only when a public host port is mapped AND the server's public
  // address is known. publicUri embeds the password, so it is gated like connectionUri (canWrite).
  publicHost: z.string().nullable(),
  publicUri: z.string().nullable(),
  username: z.string().nullable(),
  password: z.string().nullable(),
  database: z.string().nullable(),
  healthCmd: z.string().nullable(),
  memoryMb: z.number().nullable(),
  cpus: z.number().nullable(),
  backupEnabled: z.boolean(),
  backupIntervalHours: z.number().nullable(),
  backupCron: z.string().nullable(),
  backupRetention: z.number(),
  backupRetentionDays: z.number().nullable(),
  backupMaxSizeGb: z.number().nullable(),
  backupDestinationId: z.string().nullable(),
  backupSupported: z.boolean(),
  verifyEnabled: z.boolean(),
  verifyIntervalHours: z.number().nullable(),
  verifyCron: z.string().nullable(),
  lastVerifiedAt: z.date().nullable(),
  // PITR (Postgres only): whether WAL archiving is on, and when it was switched on.
  pitrEnabled: z.boolean(),
  pitrEnabledAt: z.date().nullable(),
  // Scheduled physical base backups (the PITR anchors).
  baseBackupEnabled: z.boolean(),
  baseBackupIntervalHours: z.number().nullable(),
  baseBackupCron: z.string().nullable(),
  tags: z.array(z.string()),
  volumes: z.array(z.object({ name: z.string(), path: z.string() })),
  // A custom config file is set (presence only; the text is a secret and has its own read:secrets endpoint) / this engine takes one.
  hasConfigFile: z.boolean(),
  configFileSupported: z.boolean(),
  // Set for a PostgreSQL 18+ database provisioned before the data volume was mounted where that major keeps its cluster: its data sits in an
  // anonymous Docker volume. Back it up and restore it into a new database (which persists correctly). Null/absent when the layout is sound.
  dataLayoutWarning: z.enum(["pg_anonymous_volume"]).nullable().optional(),
  role: z.nativeEnum(Role),
  canWrite: z.boolean(),
  iconUpdatedAt: z.date().nullable(), // set when a custom icon was uploaded (list-view cache-bust marker)
  iconKey: z.string().nullable(), // brand icon picked from the shared set; null = automatic
  image: z.string(), // the container image (the panel derives the automatic icon from it)
  createdAt: z.date(),
});
export type DatabaseView = z.infer<typeof DatabaseViewSchema>;

/** Result of a container (re)create: the updated row plus the agent's raw exit code / output tail (or the thrown
 *  error) so a caller can build an actionable message. `error` is set when the agent call itself threw (offline,
 *  timeout, capability) rather than the script failing. */
export interface ProvisionOutcome {
  row: Database;
  exitCode: number | null;
  output: string;
  error?: string;
}

/** Result of reaping a PITR replay target: `cleaned` = the host cleanup was PROVEN and the row deleted; otherwise
 *  the row is kept FAILED and `reason` says why ("agent" = cleanup not confirmed, "links" = apps still linked). */
export interface ReapOutcome {
  cleaned: boolean;
  reason?: "agent" | "links";
}
const REAP_TIMEOUT_MS = 120_000; // rm -rf of a seeded multi-GB volume + up to 64 GiB of staged WAL
const RESET_TIMEOUT_MS = 120_000;

// A clone returns the new database as a flat view (so RedactSecretsInterceptor, which only nulls top-level
// fields, masks its credentials for scope-limited PATs) plus the non-fatal warnings the UI surfaces.
export const CloneDatabaseResponseSchema = DatabaseViewSchema.extend({
  warnings: z.array(z.string()),
});

// "<name> (copy)", keeping the suffix even for a long source name (clamped to the 60-char name cap).
function copyName(name: string): string {
  const suffix = " (copy)";
  const room = 60 - suffix.length;
  return (name.length > room ? name.slice(0, room) : name) + suffix;
}

/** Default label for a point-in-time restore target: "<name> (restored)", clamped to the 60-char name limit. */
function restoredName(name: string): string {
  const suffix = " (restored)";
  const room = 60 - suffix.length;
  return (name.length > room ? name.slice(0, room) : name) + suffix;
}

export function slug(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "tugra";
}

// A shell-SAFE OCI image reference: optional registry host[:port] / repo path / optional :tag / optional
// @sha256 digest. The character set excludes every shell metacharacter, so a caller-supplied image cannot
// inject into the `docker` command even if a script builder forgets to quote it. (createForImport also gates
// a custom image behind apps:config — running one is an app-image-level privilege.)
const DB_IMAGE_RE =
  /^([a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?\/)?[a-z0-9][a-z0-9._/-]{0,200}(:[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127})?(@sha256:[a-f0-9]{64})?$/;
/** Is this a database image reference the hub accepts (shell-safe OCI ref)? */
export function isValidDbImage(image: string): boolean {
  return image.length <= 255 && DB_IMAGE_RE.test(image) && !isLocalImageId(image);
}
function assertValidDbImage(image: string): string {
  if (!isValidDbImage(image)) throw new BadRequestException("invalid database image reference");
  return image;
}

// A safe SQL/identifier for a caller-supplied DB name or username. public create() derives these from slug()
// (always safe); the importer may pass them, so re-assert the invariant the engine scripts rely on (e.g. the
// ClickHouse backup/restore splices the database name into a query). A valid DB version tag is similar.
const DB_IDENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
const DB_MARKER_RE = /^[a-z0-9][a-z0-9-]{6,38}[a-z0-9]$/;
const DB_VERSION_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

@Injectable()
export class DatabasesService {
  private readonly logger = new Logger(DatabasesService.name);
  /** Throwaways this process is using right now ({@link withSystemThrowaway}); any other one was left behind. */
  private readonly throwaways = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
    private readonly logStream: LogStreamService,
    private readonly containerMetricsSvc: ContainerMetricsService,
    private readonly crypto: CryptoService,
    private readonly teamDefaults: TeamDefaultsService,
    private readonly secretStores: SecretProvidersService,
  ) {}

  async create(userId: string, dto: CreateDatabaseInput): Promise<DatabaseView> {
    return this.createCore(userId, dto);
  }

  /**
   * Internal (the importer under an editable mapping): `create()` with the internal database identifier PINNED
   * instead of derived from the (possibly renamed) display name, so renaming never changes the identifier an
   * un-renamed import would have produced. NOT on the public DTO. Same password minting, persistence and audit.
   */
  async createPinned(userId: string, dto: CreateDatabaseInput, opts: { database: string }): Promise<DatabaseView> {
    if (!DB_IDENT_RE.test(opts.database)) throw new BadRequestException("invalid database name");
    return this.createCore(userId, dto, opts);
  }

  /**
   * Internal (the importer, R2 carry): `create()` with an op-scoped MARKER kept as a tag on the new row, written in the same insert, so a retry
   * after a crash between the insert and the caller's own bookkeeping finds the row ({@link findMarked}) instead of creating a second one.
   * The marker is a lower-case `[a-z0-9-]` word of 8 to 40 characters. NOT on the public DTO.
   */
  async createMarked(userId: string, dto: CreateDatabaseInput, marker: string): Promise<DatabaseView> {
    if (!DB_MARKER_RE.test(marker)) throw new BadRequestException("invalid database marker");
    return this.createCore(userId, dto, { tags: [marker] });
  }

  /** The database on `serverId` that {@link createMarked} created with this marker (null when none). */
  async findMarked(serverId: string, marker: string): Promise<{ id: string; name: string } | null> {
    if (!DB_MARKER_RE.test(marker)) return null;
    return this.prisma.database.findFirst({ where: { serverId, tags: { has: marker } }, select: { id: true, name: true }, orderBy: { createdAt: "asc" } });
  }

  /** Take the marker off a database once its creator has recorded it (the tag is bookkeeping, not something the operator should see). */
  async dropMarker(id: string, marker: string): Promise<void> {
    const row = await this.prisma.database.findUnique({ where: { id }, select: { tags: true } });
    if (!row || !row.tags.includes(marker)) return;
    await this.prisma.database.update({ where: { id }, data: { tags: row.tags.filter((t) => t !== marker) } });
  }

  private async createCore(userId: string, dto: CreateDatabaseInput, opts?: { database?: string; tags?: string[] }): Promise<DatabaseView> {
    const server = await this.prisma.server.findUnique({ where: { id: dto.serverId }, include: { testWorker: true } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "databases");
    assertTakesApps(server);
    if (dto.environmentId) await this.assertEnvInTeam(dto.environmentId, server.teamId);
    // Never orphan: fall back to the team's default environment when none is chosen.
    const environmentId =
      dto.environmentId ?? (await this.teamDefaults.resolveDefaultEnvironmentId(server.teamId));

    const engine = dto.engine as DbEngine;
    const version = dto.version ?? defaultVersion(engine);
    if (dto.passwordFrom && engine === "LIBSQL") throw new BadRequestException("this engine has no password");
    // read before anything is created: a store that cannot be read leaves no database behind
    const stored = dto.passwordFrom ? await this.secretStores.readOnce(userId, server.teamId, dto.passwordFrom) : null;
    if (stored && stored.value.length < 8) throw new BadRequestException("the secret is too short for a database password (at least 8 characters)");
    if (stored && stored.value.length > 256) throw new BadRequestException("the secret is too long for a database password (at most 256 characters)");
    const creds: DbCredentials = {
      username: "tugra",
      password: stored?.value ?? randomBytes(24).toString("base64url"),
      database: opts?.database ?? slug(dto.name),
    };
    const view = await this.persistDatabase(userId, server, {
      name: dto.name,
      engine,
      version,
      image: resolveImage(engine, version),
      hostPort: dto.hostPort ?? null,
      environmentId,
      creds,
    }, opts?.tags ? { tags: normalizeTags(opts.tags) } : {});
    // which store, never the location or the value
    await this.audit.log({ actor: userId, action: "database.create", target: view.id, ...(stored ? { meta: { passwordProviderId: stored.provider.id, kind: stored.provider.kind } } : {}) });
    return view;
  }

  /**
   * Internal: create a DB record with CALLER-SUPPLIED credentials and optionally a custom image, for the
   * migrator/importer so a moved app's existing DATABASE_URL keeps working. NOT exposed on the public DTO
   * (the public create() always mints fresh credentials); the image is validated to a shell-safe OCI ref.
   */
  async createForImport(
    userId: string,
    input: {
      name: string;
      serverId: string;
      engine: DbEngine;
      version?: string;
      image?: string;
      username: string;
      password: string;
      database: string;
      /** MySQL / MariaDB only: the superuser password when it differs from `password` (an in-place takeover keeps Coolify's). */
      rootPassword?: string;
      hostPort?: number;
      environmentId?: string;
      /** PostgreSQL only: serve TLS (self-signed) so a client URL saying sslmode=require connects. Ignored for other engines. */
      ssl?: boolean;
      /** Redis / KeyDB only: run with the append-only file on (`--appendonly yes`), as the source did. Ignored for other engines. */
      appendOnly?: boolean;
    },
  ): Promise<DatabaseView> {
    const server = await this.prisma.server.findUnique({ where: { id: input.serverId }, include: { testWorker: true } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "databases");
    assertTakesApps(server);
    // A custom image runs arbitrary code on the host (like an IMAGE-source app), so require the same
    // app-image privilege rather than letting plain `databases` permission reach it.
    if (input.image) await this.access.requirePermission(userId, server.teamId, "apps:config");
    // Re-assert the identifier invariants that public create()'s slug() guarantees — some engine scripts
    // (ClickHouse) splice the database name into a query, so an arbitrary name would be an injection vector.
    if (!DB_IDENT_RE.test(input.username)) throw new BadRequestException("invalid database username");
    if (!DB_IDENT_RE.test(input.database)) throw new BadRequestException("invalid database name");
    if (!input.password || input.password.length > 256) throw new BadRequestException("invalid database password");
    if (input.rootPassword !== undefined && (!input.rootPassword || input.rootPassword.length > 256)) throw new BadRequestException("invalid database root password");
    if (input.environmentId) await this.assertEnvInTeam(input.environmentId, server.teamId);
    const environmentId =
      input.environmentId ?? (await this.teamDefaults.resolveDefaultEnvironmentId(server.teamId));
    const version = input.version ?? defaultVersion(input.engine);
    if (!DB_VERSION_RE.test(version)) throw new BadRequestException("invalid database version");
    // the image Tugra built for an app, or kept for another record, is nobody else's to run
    if (input.image && foreignOwnedImage(input.image, null)) throw new BadRequestException("invalid database image reference");
    const image = input.image ? assertValidDbImage(input.image) : resolveImage(input.engine, version);
    const creds: DbCredentials = {
      username: input.username,
      password: input.password,
      database: input.database,
      ...(input.rootPassword && (input.engine === "MYSQL" || input.engine === "MARIADB") && input.rootPassword !== input.password ? { rootPassword: input.rootPassword } : {}),
    };
    const ssl = input.engine === "POSTGRES" && input.ssl === true;
    const appendOnly = (input.engine === "REDIS" || input.engine === "KEYDB") && input.appendOnly === true;
    const view = await this.persistDatabase(
      userId,
      server,
      {
        name: input.name,
        engine: input.engine,
        version,
        image,
        hostPort: input.hostPort ?? null,
        environmentId,
        creds,
      },
      { ...(ssl ? { ssl: true } : {}), ...(appendOnly ? { appendOnly: true } : {}) },
    );
    await this.audit.log({
      actor: userId,
      action: "database.import_create",
      target: view.id,
      meta: { engine: input.engine, customImage: Boolean(input.image), ...(ssl ? { ssl: true } : {}) },
    });
    return view;
  }

  /** Create the DB record ONLY (no grant, no view) — the shared core for the user path and the ungated
   *  system throwaway path. Callers that act for a user must additionally grant + audit. */
  private async persistDatabaseRow(
    server: { id: string; teamId: string },
    fields: {
      name: string;
      engine: DbEngine;
      version: string;
      image: string;
      hostPort: number | null;
      environmentId: string;
      creds: DbCredentials;
    },
    // Optional carried config (PITR replay target copies the source's). Absent for every existing caller.
    extra: Pick<Prisma.DatabaseUncheckedCreateInput, "status" | "temporary" | "backupDestinationId" | "healthCmd" | "memoryMb" | "cpus" | "tags" | "envEnc" | "configFileEnc" | "volumes" | "ssl" | "appendOnly"> = {},
  ): Promise<Database> {
    return this.prisma.database.create({
      data: {
        name: fields.name,
        engine: fields.engine,
        version: fields.version,
        image: fields.image,
        port: enginePort(fields.engine),
        hostPort: fields.hostPort,
        environmentId: fields.environmentId,
        serverId: server.id,
        teamId: server.teamId,
        credentials: this.crypto.encrypt(JSON.stringify(fields.creds)),
        status: DbStatus.NEW,
        // A new PostgreSQL 18+ database mounts its volume where that major keeps its cluster, so the data survives a recreate.
        ...(fields.engine === "POSTGRES" && pgWantsParentMount(fields.version, fields.image) ? { pgParentMount: true } : {}),
        ...extra,
      },
    });
  }

  /** Shared DB-record creation for a USER: persist + grant-on-create + return the writer view. Callers audit. */
  private async persistDatabase(
    userId: string,
    server: { id: string; teamId: string },
    fields: {
      name: string;
      engine: DbEngine;
      version: string;
      image: string;
      hostPort: number | null;
      environmentId: string;
      creds: DbCredentials;
    },
    extra: Pick<Prisma.DatabaseUncheckedCreateInput, "ssl" | "tags" | "appendOnly"> = {},
  ): Promise<DatabaseView> {
    const db = await this.persistDatabaseRow(server, fields, extra);
    // Grant-on-create: the creator keeps access to what they made even if later restricted.
    await this.access.grantResourceAccess(userId, server.teamId, db.id);
    const role = (await this.access.teamRole(userId, server.teamId))!;
    // Creator just passed the 'databases' permission gate, so they can write.
    return this.view(db, role, true);
  }

  /**
   * Run `fn` against a freshly provisioned, DISPOSABLE database, then ALWAYS reap it (even if `fn` or the
   * provisioning throws). The throwaway is created/provisioned/removed WITHOUT a user and WITHOUT any RBAC
   * check — this is the single ungated seam, for in-process SYSTEM flows (the restore-verify drill). Keep it
   * that way:
   *  - callers must be in-process + trusted — NEVER wire this to a controller;
   *  - the user-facing privilege checks ('databases'/'apps:config') live in the CALLER (e.g.
   *    BackupsService.verifyBackupNow), not here;
   *  - DatabasesService must stay free of any backups-side dependency, or scheduler→runner→databases would
   *    close a DI cycle (BackupRunnerService injects this service).
   * The same identifier/version/image invariants createForImport enforces are re-asserted, because the engine
   * scripts splice these values. Throws 503 WITHOUT running `fn` if the throwaway never reaches RUNNING, so
   * `fn` never sees a dead container.
   */
  async withSystemThrowaway<T>(
    input: {
      name: string;
      serverId: string;
      engine: DbEngine;
      version?: string;
      image?: string;
      username: string;
      password: string;
      database: string;
      environmentId?: string;
    },
    actor: string,
    fn: (ephDb: Database) => Promise<T>,
    /** told once the throwaway is reaped: whether its server confirmed the removal */
    onReaped?: (ok: boolean) => void,
  ): Promise<T> {
    const server = await this.prisma.server.findUnique({ where: { id: input.serverId }, include: { testWorker: true } });
    if (!server) throw new NotFoundException("server not found");
    assertTakesApps(server);
    if (!DB_IDENT_RE.test(input.username)) throw new BadRequestException("invalid database username");
    if (!DB_IDENT_RE.test(input.database)) throw new BadRequestException("invalid database name");
    if (!input.password || input.password.length > 256) throw new BadRequestException("invalid database password");
    const version = input.version ?? defaultVersion(input.engine);
    if (!DB_VERSION_RE.test(version)) throw new BadRequestException("invalid database version");
    const image = input.image ? assertValidDbImage(input.image) : resolveImage(input.engine, version);
    const environmentId =
      input.environmentId ?? (await this.teamDefaults.resolveDefaultEnvironmentId(server.teamId));
    const db = await this.persistDatabaseRow(server, {
      name: input.name,
      engine: input.engine,
      version,
      image,
      hostPort: null, // internal reach only (tugra-net) — a throwaway must never grab a host port
      environmentId,
      creds: { username: input.username, password: input.password, database: input.database },
    }, { temporary: true });
    this.throwaways.add(db.id);
    try {
      const provisioned = await this.provisionRow(db, actor);
      if (provisioned.status !== DbStatus.RUNNING) {
        throw new ServiceUnavailableException("could not provision the verification target — try again");
      }
      // Re-fetch the row so the caller gets decryptable credentials (the create returned the row as-is).
      const live = await this.prisma.database.findUnique({ where: { id: db.id } });
      if (!live) throw new ServiceUnavailableException("verification target vanished");
      return await fn(live);
    } finally {
      // Always reap. Not confirmed by the server: the hidden row stays, and reapThrowaways() tries again.
      const reaped = await this.removeRow(db, { keepVolume: false, proven: true }, actor).catch(() => false);
      this.throwaways.delete(db.id);
      onReaped?.(reaped);
    }
  }

  /**
   * Remove the throwaways that were left behind: the hub stopped mid-run, or the server did not confirm the removal. They are in no list, so
   * nobody else would. A row goes only when its container and volume are shown to be gone: it is the only thing that still names them.
   */
  async reapThrowaways(): Promise<number> {
    const left = await this.prisma.database.findMany({ where: { temporary: true, createdAt: { lt: new Date(Date.now() - 60_000) } } });
    let n = 0;
    for (const db of left) {
      if (this.throwaways.has(db.id) || !this.agentWs.isOnline(db.serverId)) continue;
      const gone = await this.removeRow(db, { keepVolume: false, proven: true }, "system").catch(() => false);
      if (gone) n++;
      else this.logger.warn(`could not remove the leftover test database ${db.id} yet`);
    }
    return n;
  }

  async list(userId: string, q?: string): Promise<DatabaseView[]> {
    const access = await this.access.accessByTeam(userId);
    const perms = await this.access.permissionsByTeam(userId);
    const ids = [...access.keys()];
    if (!ids.length) return [];
    const dbs = await this.prisma.database.findMany({
      where: { teamId: { in: ids }, temporary: false },
      orderBy: { createdAt: "desc" },
    });
    const ctxByEnv = await loadProjectCtxMany(this.prisma, dbs.map((d) => d.environmentId));
    // Per-resource scoping: a restricted member only sees dbs in projects they're granted.
    const views = dbs
      .filter((d) => canAccessResource(access.get(d.teamId), d.id, ctxByEnv.get(d.environmentId)?.projectId ?? null))
      .map((d) =>
        this.view(
          d,
          access.get(d.teamId)!.role,
          perms.get(d.teamId)?.has("databases") ?? false,
          ctxByEnv.get(d.environmentId),
        ),
      );
    // `?q`: in-memory substring filter over NON-SECRET fields only (never connectionUri/username/password).
    return filterByQuery(views, q, (d) => [d.name, d.engine, d.version]);
  }

  async get(userId: string, id: string): Promise<DatabaseView> {
    const db = await this.require(userId, id);
    const role = (await this.access.teamRole(userId, db.teamId))!;
    const canWrite = await this.canWriteDatabases(userId, db.teamId);
    const ctx = await loadProjectCtx(this.prisma, db.environmentId);
    // Only the detail page surfaces connection details, so this is the one place we resolve the
    // server's public address (for the reach-from-outside URI when a host port is mapped).
    const server = db.hostPort
      ? await this.prisma.server.findUnique({ where: { id: db.serverId }, select: { publicIp: true, publicIpv6: true } })
      : null;
    const serverPublicHost = server?.publicIp || server?.publicIpv6 || null;
    return this.view(db, role, canWrite, ctx, serverPublicHost);
  }

  /** This database's audit history (every actor). Reuses require()'s membership + per-resource access check. */
  async listAudit(userId: string, id: string, filters?: AuditFilters) {
    await this.require(userId, id);
    return this.audit.listForTarget(id, filters);
  }

  /** In-process mutual exclusion for operations that recreate/stop/remove a database's container: a user
   *  provision and a PITR enable/disable (which flips the archiving flag and the container in two steps) must
   *  never interleave — a stale-flag recreate landing mid-transition would leave an archiving container behind a
   *  cleared flag. Single-hub assumption (documented), like the PITR inflight guard; a crashed hub drops the
   *  locks, so a row can never get permanently stuck behind one. */
  private readonly maintenance = new Set<string>();

  /** Take the lock for `id` (409 if held); returns the release function — always call it in a `finally`. */
  acquireMaintenance(id: string): () => void {
    if (this.maintenance.has(id)) {
      throw new ConflictException("another provisioning or PITR change is in progress for this database; retry shortly");
    }
    this.maintenance.add(id);
    return () => this.maintenance.delete(id);
  }

  /** Databases whose data is being erased right now. A backup or restore records its row first and looks here second, and {@link reset} the
   *  other way round, so one of the two always sees the other. */
  private readonly erasing = new Set<string>();

  isErasing(id: string): boolean {
    return this.erasing.has(id);
  }

  isUnderMaintenance(id: string): boolean {
    return this.maintenance.has(id);
  }

  async provision(userId: string, id: string): Promise<DatabaseView> {
    const db = await this.requireWrite(userId, id);
    const release = this.acquireMaintenance(id);
    let updated: Database;
    try {
      // Re-read under the lock: the row above was loaded BEFORE it was taken, and a PITR transition that finished in
      // between may have flipped pitrEnabled — the run script must follow the current flag, never a stale snapshot.
      const fresh = (await this.prisma.database.findUnique({ where: { id } })) ?? db;
      updated = await this.provisionRow(fresh, userId);
    } finally {
      release();
    }
    const role = (await this.access.teamRole(userId, db.teamId))!;
    // requireWrite above enforced the 'databases' permission, so the actor can write.
    return this.view(updated, role, true);
  }

  /** Provisioning core (no RBAC): claim PROVISIONING, run the container, persist the outcome, audit.
   *  Returns the updated row (status RUNNING/FAILED). Shared by {@link provision} and {@link withSystemThrowaway}.
   *  Thin wrapper over {@link runProvision} that keeps every existing caller's behaviour byte-identical. */
  private async provisionRow(db: Database, actor: string): Promise<Database> {
    return (await this.runProvision(db, actor)).row;
  }

  /**
   * Recreate this database's container (no RBAC — the caller MUST have authorized). Used by the PITR enable /
   * disable / rollback flow, which needs (a) to force the WAL-archiving flag independently of the row's current
   * value (the row is flipped flag-first for enable and flag-last for disable, so the spec and the row disagree
   * mid-flight by design) and (b) the agent's exit code + output tail to build an actionable error. Same proven
   * recreate path as every other provision — `docker rm -f` + `docker run` over the persistent named volume, so
   * the data survives. Never reachable from a controller or from withSystemThrowaway.
   */
  async reprovision(db: Database, actor: string, opts: { pitr: boolean; recovery?: { targetTime: Date } | null; keepProvisioning?: boolean }): Promise<ProvisionOutcome> {
    return this.runProvision(db, actor, opts);
  }

  /**
   * PITR replay target (no RBAC — the caller MUST have authorized; in-process only, never wired to a controller,
   * same trust class as {@link withSystemThrowaway} / {@link reprovision}). Creates a NEW row for a point-in-time
   * copy of `src` with the SAME credentials: the restored cluster already holds the source's roles/password
   * hashes/database name (the stock entrypoint skips initdb when PG_VERSION exists and ignores POSTGRES_*), so
   * fresh credentials would simply never authenticate. Same server (the base/WAL objects for a LOCAL destination
   * and the staging dir live on that host), no host port, config carried like clone(), backups/PITR/verify OFF.
   * Status NEW — the orchestrator seeds its volume and starts it in recovery.
   */
  async createRecoveryTarget(src: Database, input: { name?: string; environmentId?: string }, actor: string): Promise<Database> {
    let environmentId = src.environmentId;
    if (input.environmentId && input.environmentId !== src.environmentId) {
      await this.assertEnvInTeam(input.environmentId, src.teamId);
      environmentId = input.environmentId;
    }
    const name = (input.name?.trim() || restoredName(src.name)).slice(0, 60);
    const row = await this.persistDatabaseRow(
      { id: src.serverId, teamId: src.teamId },
      { name, engine: src.engine as DbEngine, version: src.version, image: src.image, hostPort: null, environmentId, creds: this.creds(src) },
      {
        // Born PROVISIONING: a NEW row would be movable (moveToServer) / editable while the replay stages + seeds.
        status: DbStatus.PROVISIONING,
        backupDestinationId: src.backupDestinationId,
        healthCmd: src.healthCmd,
        memoryMb: src.memoryMb,
        cpus: src.cpus,
        tags: src.tags,
        envEnc: src.envEnc,
        configFileEnc: src.configFileEnc,
        ...(src.volumes ? { volumes: src.volumes as Prisma.InputJsonValue } : {}),
      },
    );
    // Best-effort: an audit hiccup must not strand a freshly created row with no caller to reap it.
    try {
      await this.audit.log({ actor, action: "database.pitr.restore_target", target: row.id, meta: { from: src.id } });
    } catch {
      /* audited later by the orchestrator's own entries */
    }
    return row;
  }

  /**
   * Tear a failed replay target down: container + data volume + staged-WAL dir, then the row. STRICT about the
   * agent step: when the remove script could not run or failed (agent offline, timeout, non-zero exit), the row is
   * KEPT (status FAILED) and `false` is returned — deleting the only handle to a seeded volume / possibly running
   * recovery container / plaintext WAL dir would leak them untracked; the user's later delete of the FAILED
   * database re-runs the same cleanup. Only ever called on a row this hub created via {@link createRecoveryTarget};
   * a successful replay keeps its row.
   */
  async reapRecoveryTarget(row: Database, actor: string): Promise<ReapOutcome> {
    let outcome: ReapOutcome = { cleaned: false, reason: "agent" };
    try {
      const links = await this.prisma.appDatabaseLink.count({ where: { databaseId: row.id } });
      if (links > 0) {
        // Deleting the row would break the linked apps' injected URIs; keep it for the user to unlink + delete.
        outcome = { cleaned: false, reason: "links" };
      } else {
        // The shared remove script swallows every docker error (`|| true`), so PROVE the cleanup: exit 0 only when
        // neither the container nor the data volume still exists.
        const name = dbContainerName(row);
        const vol = dbVolumeName(row);
        const script = [
          buildDbRemoveScript({ id: row.id, volumes: this.dbVolumes(row) }, { keepVolume: false, walRestore: true }),
          `! docker inspect ${name} >/dev/null 2>&1 && ! docker volume inspect ${vol} >/dev/null 2>&1`,
        ].join("\n");
        const r = await this.agentWs.sendCommand(row.serverId, script, "database", REAP_TIMEOUT_MS);
        outcome = r.exitCode === 0 ? { cleaned: true } : { cleaned: false, reason: "agent" };
      }
    } catch {
      outcome = { cleaned: false, reason: "agent" };
    }
    if (!outcome.cleaned) {
      try {
        await this.prisma.database.update({ where: { id: row.id }, data: { status: DbStatus.FAILED } });
        await this.audit.log({ actor, action: "database.pitr.restore_target_reap_failed", target: row.id, meta: { reason: outcome.reason } });
      } catch {
        /* best-effort bookkeeping: the row stays as the handle either way */
      }
      return outcome;
    }
    try {
      await this.prisma.database.delete({ where: { id: row.id } });
      await this.audit.log({ actor, action: "database.remove", target: row.id, meta: { keepVolume: false, replayTarget: true } });
    } catch {
      /* the host is clean; a lingering row is deletable by the user */
    }
    return outcome;
  }

  private async runProvision(
    dbIn: Database,
    actor: string,
    // keepProvisioning: a started container is not recorded RUNNING (the caller still has data to load into it)
    opts: { pitr?: boolean; recovery?: { targetTime: Date } | null; keepProvisioning?: boolean } = {},
  ): Promise<ProvisionOutcome> {
    let db = dbIn;
    // Claim the row as PROVISIONING before the slow (≤5 min) agent call: while it runs we are creating the
    // container + data volume on db.serverId, so a concurrent moveToServer (NEW-only) must be excluded —
    // otherwise the row's serverId could change under us and strand the volume on the old server.
    // A PostgreSQL 18+ row created before the parent mount existed has no cluster to protect only while it was never provisioned (NEW): give it the
    // persistent layout now. Every other state keeps its layout, FAILED included: a provision that failed after the old container was removed
    // leaves the cluster in a dangling anonymous volume, so a missing container does not mean there is nothing to protect.
    if (db.engine === "POSTGRES" && !db.pgParentMount && pgWantsParentMount(db.version, db.image) && db.status === DbStatus.NEW) {
      db = { ...db, pgParentMount: true };
    }
    await this.prisma.database.update({ where: { id: db.id }, data: { status: DbStatus.PROVISIONING, ...(db.pgParentMount ? { pgParentMount: true } : {}) } });
    let status: DbStatus = DbStatus.FAILED;
    let exitCode: number | null = null;
    let output = "";
    let error: string | undefined;
    try {
      const r = await this.agentWs.sendCommand(
        db.serverId,
        // pitr rides the row's own flag unless the caller overrides it (PITR enable/disable). Throwaway verify
        // DBs are persisted with pitrEnabled=false (never set) and never pass an override, so their run script
        // stays byte-identical. Only an explicitly-enabled real DB provisions with WAL archiving on.
        buildDatabaseRunScript({
          // Docker Hub's official images (no `/`) are never listed
          foreignImageRepos: db.image.includes("/") ? await loadForeignRepos(this.prisma, this.crypto, db) : [],
          ...this.toSpec(db),
          env: this.dbEnv(db),
          volumes: this.dbVolumes(db),
          configFile: this.dbConfigFile(db),
          runSpec: this.dbRunSpec(db),
          pitr: opts.pitr ?? db.pitrEnabled,
          ssl: db.ssl,
          // PITR replay only (never persisted): start in archive recovery toward the target time.
          recovery: opts.recovery ?? null,
        }),
        "database",
        PROVISION_TIMEOUT_MS,
        undefined,
        undefined,
        { sensitive: true }, // the provisioning script carries the database's passwords
      );
      exitCode = r.exitCode;
      output = r.output;
      status = r.exitCode !== 0 ? DbStatus.FAILED : opts.keepProvisioning ? DbStatus.PROVISIONING : DbStatus.RUNNING;
    } catch (e) {
      status = DbStatus.FAILED;
      error = e instanceof Error ? e.message : String(e);
    }
    const row = await this.prisma.database.update({ where: { id: db.id }, data: { status } });
    await this.audit.log({ actor, action: "database.provision", target: db.id });
    return { row, exitCode, output, error };
  }

  /**
   * `graceSec` (opt-in): the container gets that long to shut down (`docker stop -t N`, and the command that long to run) and a command that
   * cannot be delivered or times out is an error, not a stopped database (the caller proves the container is down). Without it: the default
   * grace, and a failed command is swallowed, as before.
   */
  async stop(userId: string, id: string, opts: { graceSec?: number } = {}): Promise<void> {
    const db = await this.requireWrite(userId, id);
    // HOLD the lock (not just test it): a transition taking it right after a bare check would race the stop.
    const release = this.acquireMaintenance(id);
    try {
      if (opts.graceSec) await this.agentWs.sendCommand(db.serverId, buildDbStopScript(db, { graceSec: opts.graceSec }), "database", 30_000 + opts.graceSec * 1000);
      else await this.agentWs.sendCommand(db.serverId, buildDbStopScript(db), "database").catch(() => undefined);
      await this.prisma.database.update({ where: { id }, data: { status: DbStatus.STOPPED } });
    } finally {
      release();
    }
    await this.audit.log({ actor: userId, action: "database.stop", target: id });
  }

  async remove(userId: string, id: string, opts: { keepVolume?: boolean } = {}): Promise<void> {
    const db = await this.requireWrite(userId, id);
    const release = this.acquireMaintenance(id);
    try {
      await this.removeRow(db, opts, userId);
    } finally {
      release();
    }
  }

  /**
   * Erase the data and start the database empty, with the same login, address, settings and links, so nothing that connects to it changes. The
   * backups stay. Refused where an empty volume would not do that: with point-in-time recovery on (the archived WAL belongs to the old
   * cluster), for a database that runs with what it had on the platform it was taken over from, and for a PostgreSQL 18 whose data is not in
   * the managed volume.
   */
  async reset(userId: string, id: string, confirm: string): Promise<DatabaseView> {
    const db = await this.requireWrite(userId, id);
    if (confirm !== db.name) throw new BadRequestException("the name does not match this database");
    const release = this.acquireMaintenance(id);
    let updated: Database;
    try {
      const cur = (await this.prisma.database.findUnique({ where: { id } })) ?? db;
      if (cur.status === DbStatus.NEW) throw new ConflictException("this database was never started: it has no data yet");
      if (cur.pitrEnabled) throw new ConflictException("turn point-in-time recovery off first: its archive belongs to the data that would be erased");
      if (cur.runSpecEnc || pgDataLayout(cur) === "legacy-anon") throw new ConflictException("this database does not keep its data in a volume Tugra created: create a new database instead");
      if (!this.agentWs.isOnline(cur.serverId)) throw new ServiceUnavailableException("agent offline");
      this.erasing.add(id);
      await this.assertNothingUsesData(cur);
      const r = await this.agentWs.sendCommand(cur.serverId, buildDbResetScript(cur), "database", RESET_TIMEOUT_MS).then(
        (x) => parseDbReset(x.output),
        () => "failed" as const,
      );
      if (r === "linked") throw new ConflictException("this database's volume points at data another platform created: create a new database instead");
      if (r === "shared") throw new ConflictException("another container or volume uses this database's volume");
      if (r === "unsure") throw new ConflictException("Docker did not answer on the server; nothing was changed");
      await this.audit.log({ actor: userId, action: "database.reset", target: id, meta: { result: r } });
      if (r === "failed") {
        // the container may be gone while the data is still there, or the command may still be at work: a second reset finishes it
        await this.prisma.database.update({ where: { id }, data: { status: DbStatus.FAILED } });
        throw new ServiceUnavailableException("the server did not confirm that the data is erased: wait a minute, then erase it again. Starting the database keeps what is still there");
      }
      updated = await this.provisionRow(cur, userId);
    } finally {
      this.erasing.delete(id);
      release();
    }
    return this.view(updated, (await this.access.teamRole(userId, db.teamId))!, true);
  }

  /**
   * Refuse while something reads or writes this database's data: a running backup would be cut short, a restore would write the old data into
   * the empty database after it was reported erased, a project move or a migration holds it stopped or fills it.
   */
  private async assertNothingUsesData(db: Database): Promise<void> {
    const since = (ms: number) => ({ status: { in: [...RUN_ACTIVE] }, createdAt: { gt: new Date(Date.now() - ms) } });
    const [backup, base, restore] = await Promise.all([
      this.prisma.backup.count({ where: { databaseId: db.id, ...since(ORPHAN_MS.runner) } }),
      this.prisma.baseBackup.count({ where: { databaseId: db.id, ...since(ORPHAN_MS.runner) } }),
      this.prisma.restore.count({ where: { OR: [{ databaseId: db.id }, { targetDatabaseId: db.id }], ...since(ORPHAN_MS.pitr) } }),
    ]);
    if (backup || base) throw new ConflictException("a backup of this database is running: wait until it is done");
    if (restore) throw new ConflictException("a restore of this database is running: wait until it is done");
    const moves = await this.prisma.projectMove.count({ where: { phase: { in: PROJECT_MOVE_ACTIVE }, OR: [{ sourceServerId: db.serverId }, { targetServerId: db.serverId }] } });
    if (moves) throw new ConflictException("a project is being moved from or to this server: wait until it is done");
    // the import that created this database, and the migration run it belongs to, whatever step it waits at
    const ops = [...new Set((await this.prisma.bulkTask.findMany({ where: { resourceId: db.id }, select: { opId: true } })).map((t) => t.opId))];
    if (ops.length === 0) return;
    const [tasks, transfers, runs] = await Promise.all([
      this.prisma.bulkTask.count({ where: { opId: { in: ops }, status: { in: [...IMPORT_TASK_ACTIVE] }, operation: { createdAt: { gt: new Date(Date.now() - ORPHAN_MS.import) } } } }),
      this.prisma.migrationVolumeTransfer.count({ where: { opId: { in: ops }, state: { in: VOLUME_TRANSFER_ACTIVE } } }),
      this.prisma.migrationRun.count({ where: { dryRun: false, status: { notIn: [...TERMINAL_RUN_STATUSES] }, OR: [{ opId: { in: ops } }, { opHistory: { hasSome: ops } }] } }),
    ]);
    if (tasks || transfers || runs) throw new ConflictException("the import or migration that brought this database is not finished yet: finish or abort it first");
  }

  /** Removal core (no RBAC): refuse while apps link it, tear the container/volumes down, delete the row, audit.
   *  Shared by {@link remove} and {@link withSystemThrowaway}'s reap. True when the server confirmed the teardown.
   *  `proven`: the row is deleted only when Docker lists neither the container nor the data volume any more (the script itself hides errors). */
  private async removeRow(db: Database, { proven = false, ...opts }: { keepVolume?: boolean; walRestore?: boolean; proven?: boolean }, actor: string): Promise<boolean> {
    // Refuse while apps still link this database — deleting it would break their injected connection
    // URIs. Name the apps so the user knows what to unlink first (the DB-level FK is NO ACTION as a
    // backstop, but this gives a friendly 409 instead of a raw constraint error).
    const links = await this.prisma.appDatabaseLink.findMany({ where: { databaseId: db.id }, include: { app: { select: { name: true } } } });
    if (links.length > 0) {
      const names = links.map((l) => l.app?.name ?? l.appId);
      throw new ConflictException(`unlink this database from ${names.join(", ")} before deleting it`);
    }
    // A PITR database also reclaims its host WAL spool (any un-shipped tail is dropped by design — the DB is being
    // destroyed). `walSpool` is false for every non-PITR row, so their remove script stays byte-identical.
    // A Postgres row may be a PITR replay target (FAILED-kept or promoted): also reclaim its staged-WAL dir — an
    // idempotent rm -rf of a dir that only ever exists for such targets. Non-Postgres remove scripts are unchanged.
    const torn = await this.agentWs
      .sendCommand(
        db.serverId,
        [
          buildDbRemoveScript({ id: db.id, volumes: this.dbVolumes(db) }, { ...opts, walSpool: db.pitrEnabled, walRestore: opts.walRestore ?? (db.engine === "POSTGRES" || ((db.engine === "MYSQL" || db.engine === "MARIADB" || db.engine === "MONGO") && db.status === DbStatus.FAILED)), replKey: db.engine === "MONGO" && db.pitrEnabled, ssl: db.ssl, legacyAnon: pgDataLayout(db) === "legacy-anon", configFile: supportsConfigFile(db.engine as DbEngine) }),
          ...(proven ? [`C=$(docker ps -aq --filter 'name=^/?${dbContainerName(db)}$') && V=$(docker volume ls -q --filter 'name=^${dbVolumeName(db)}$') && [ -z "$C$V" ]`] : []),
        ].join("\n"),
        "database",
      )
      .catch(() => undefined);
    if (proven && torn?.exitCode !== 0) return false;
    await this.prisma.database.delete({ where: { id: db.id } });
    await this.audit.log({ actor, action: "database.remove", target: db.id, meta: { keepVolume: !!opts.keepVolume } });
    return torn?.exitCode === 0;
  }

  /**
   * Live `docker logs --follow` stream for this database's container, over the signed "logs"
   * capability. Writer-only (logs can carry credentials, like appLogs). The target is derived
   * server-side (`tugra_db_<id>`) and never taken from the client, so there is nothing to validate
   * or inject. tail/since/search are normalized — they become SIGNED canonicalLogStart fields and
   * reach the shell-less docker/grep argv on the agent, so a malformed value must fold to a safe one.
   */
  async streamLogs(
    userId: string,
    id: string,
    opts: { tail?: number; follow?: boolean; since?: string; search?: string },
  ): Promise<Observable<LogStreamEvent>> {
    const db = await this.requireWrite(userId, id);
    if (!this.agentWs.isOnline(db.serverId)) throw new ServiceUnavailableException("agent offline");
    await this.audit.log({ actor: userId, action: "database.logs.stream", target: id });
    return this.logStream.stream(db.serverId, dbContainerName(db), {
      tail: clampTail(opts.tail),
      follow: opts.follow ?? true,
      since: normalizeSince(opts.since),
      search: normalizeSearch(opts.search),
    });
  }

  /**
   * Pre-flight access check for the log SSE endpoint, run from a guard so the HTTP status is real.
   * `@Sse` commits a 200 + text/event-stream as soon as the handler runs, so a throw from inside can
   * no longer set 403/503 — the guard runs first (canActivate) and its exception becomes the status.
   */
  async assertLogStreamAccess(userId: string, id: string): Promise<void> {
    const db = await this.requireWrite(userId, id);
    if (!this.agentWs.isOnline(db.serverId)) throw new ServiceUnavailableException("agent offline");
  }

  /**
   * One-shot log export for download (writer-only). Not a stream — collects `docker logs` in a single
   * request so the browser can save it. The target is server-derived (no injection surface); `since`
   * is normalized and `tail` is clamped before reaching the fixed docker argv.
   */
  /** The whole database container log as a stream, for a file download (no line cap). */
  async downloadLogs(userId: string, id: string, opts: { since?: string }): Promise<{ stream: Observable<LogStreamEvent>; name: string }> {
    const db = await this.requireWrite(userId, id);
    if (!this.agentWs.isOnline(db.serverId)) throw new ServiceUnavailableException("agent offline");
    await this.audit.log({ actor: userId, action: "database.logs.download", target: id });
    return {
      stream: this.logStream.stream(db.serverId, dbContainerName(db), { tail: LOG_TAIL_ALL, follow: false, since: normalizeSince(opts.since), search: "" }),
      name: logFileName(db.name),
    };
  }

  /**
   * Per-container CPU/RAM/network/disk history for this database's Metrics tab. Read-level (metrics
   * carry no secrets, like the app metrics tab). The agent already samples every container on the
   * host, so the `tugra_db_<id>` rows exist; we just query them by the deterministic name prefix.
   */
  async containerMetrics(userId: string, id: string, range?: string): Promise<AppContainerMetrics> {
    const db = await this.require(userId, id);
    return this.containerMetricsSvc.forApp(db.serverId, dbContainerName(db), range);
  }

  async setEnvironment(userId: string, id: string, environmentId: string): Promise<void> {
    const db = await this.requireWrite(userId, id);
    await this.assertEnvInTeam(environmentId, db.teamId);
    await this.prisma.database.update({ where: { id }, data: { environmentId } });
    await this.audit.log({ actor: userId, action: "database.environment.update", target: id });
  }

  /**
   * Move a database to another server in the same team. SAFE ONLY BEFORE FIRST DEPLOY: a NEW database has no
   * data volume yet, so the move is pure config. A provisioned (or failed) database's data lives in a docker
   * volume on its current server, and Tugra does not transfer volume data across servers — so moving it would
   * silently leave the data behind. For that case the caller must back it up and restore to a NEW database on
   * the target server. The host port is reset (a port taken on the old server may be taken on the new one).
   */
  async moveToServer(userId: string, id: string, serverId: string): Promise<void> {
    const db = await this.requireWrite(userId, id);
    if (serverId === db.serverId) return;
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, include: { testWorker: true } });
    if (!server) throw new NotFoundException("server not found");
    if (server.teamId !== db.teamId) throw new ForbiddenException("target server is in another team");
    assertTakesApps(server);
    if (db.status !== DbStatus.NEW) {
      throw new BadRequestException(
        "only a database that hasn't been deployed yet can be moved between servers — back this one up and restore it to a new database on the target server",
      );
    }
    // Atomic re-check: the move only lands while the row is STILL NEW on its original server. A provision
    // that started after our read has flipped it to PROVISIONING, so count === 0 and we refuse — closing the
    // race where a move mid-deploy would point the row at a new server while its volume is built on the old.
    const { count } = await this.prisma.database.updateMany({
      where: { id, status: DbStatus.NEW, serverId: db.serverId },
      data: { serverId, hostPort: null },
    });
    if (count === 0) {
      throw new BadRequestException("the database started deploying while being moved — refresh and try again");
    }
    await this.audit.log({ actor: userId, action: "database.server.update", target: id, meta: { to: serverId } });
  }

  /**
   * Clone a database's CONFIG into a new, un-provisioned database on the SAME server — never its DATA
   * (mirrors Coolify's "clone config, not data" and Tugra's app clone). The clone mints FRESH credentials
   * and an empty data volume (its own id), resets the host port (a copy would clash on the same server), and
   * starts with backups OFF (a copied schedule would have no registered job). engine/version/image/limits/
   * healthcheck/tags are carried. A cross-server clone and a data copy are separate, later slices.
   */
  /**
   * `sameLogin` + `keepNames` (a project move's copy): the copy starts with the source's own login and answers to the source's container name
   * and its other names on the target's database network, so an app whose connection string holds them (an app imported from Coolify keeps
   * a plain DATABASE_URL, not a link) reaches the copy without a single variable changing.
   */
  async clone(userId: string, id: string, opts: { name?: string; environmentId?: string; sameLogin?: boolean; keepNames?: boolean }): Promise<DatabaseView & { warnings: string[] }> {
    const src = await this.requireWrite(userId, id);
    let environmentId = src.environmentId;
    if (opts.environmentId && opts.environmentId !== src.environmentId) {
      await this.assertEnvInTeam(opts.environmentId, src.teamId);
      environmentId = opts.environmentId;
    }
    const name = (opts.name?.trim() || copyName(src.name)).slice(0, 60);
    const creds: DbCredentials = { username: "tugra", password: randomBytes(24).toString("base64url"), database: slug(name) };
    const clone = await this.prisma.database.create({
      data: {
        name,
        engine: src.engine,
        version: src.version,
        image: src.image,
        port: src.port,
        hostPort: null, // a copied host port would clash on the same server
        environmentId,
        serverId: src.serverId,
        teamId: src.teamId,
        credentials: opts.sameLogin ? src.credentials : this.crypto.encrypt(JSON.stringify(creds)),
        ...(opts.keepNames ? { networkAliases: [...new Set([dbContainerName({ id: src.id }), ...(src.networkAliases ?? [])])] } : {}),
        status: DbStatus.NEW,
        ...(src.engine === "POSTGRES" && pgWantsParentMount(src.version, src.image) ? { pgParentMount: true } : {}), // an empty volume: always the persistent layout
        healthCmd: src.healthCmd,
        memoryMb: src.memoryMb,
        cpus: src.cpus,
        tags: src.tags,
        envEnc: src.envEnc, // user env is config → carried to the clone
        configFileEnc: src.configFileEnc, // so is the custom config file
        // volume DEFINITIONS carry, but the docker volume name derives from the new id → fresh empty
        // volumes, no data shared (structural copy, same as app clone).
        ...(src.volumes ? { volumes: src.volumes as Prisma.InputJsonValue } : {}),
        // backups intentionally NOT copied: an enabled schedule here would have no registered job.
      },
    });
    await this.access.grantResourceAccess(userId, src.teamId, clone.id);
    await this.audit.log({ actor: userId, action: "database.clone", target: clone.id, meta: { from: id } });
    const warnings = ["data_not_copied", ...(src.hostPort ? ["host_port_reset"] : [])];
    const role = (await this.access.teamRole(userId, src.teamId))!;
    // Flat (view + warnings), not { database, warnings }: the secret-redaction interceptor only nulls
    // top-level fields, so nesting the view would leak the clone's credentials to a scope-limited PAT.
    return { ...this.view(clone, role, true), warnings };
  }

  async setTags(userId: string, id: string, tags: string[]): Promise<void> {
    await this.requireWrite(userId, id);
    await this.prisma.database.update({
      where: { id },
      data: { tags: normalizeTags(tags) },
    });
    await this.audit.log({ actor: userId, action: "database.tags.update", target: id });
  }

  async setLimits(userId: string, id: string, limits: SetDatabaseLimitsInput): Promise<void> {
    await this.requireWrite(userId, id);
    await this.prisma.database.update({
      where: { id },
      data: {
        healthCmd: limits.healthCmd ?? null,
        memoryMb: limits.memoryMb ?? null,
        cpus: limits.cpus ?? null,
      },
    });
    await this.audit.log({ actor: userId, action: "db.limits.update", target: id });
  }

  async rename(userId: string, id: string, name: string): Promise<void> {
    await this.requireWrite(userId, id);
    await this.prisma.database.update({ where: { id }, data: { name } });
    await this.audit.log({ actor: userId, action: "database.name.update", target: id });
  }

  /**
   * The extra DNS names the database container answers to on its network. A move from Coolify sets the name Coolify's container answered to,
   * so a connection string that holds it keeps resolving. Applies at the next start of the container. Names are validated here (a reserved
   * `tugra-` prefix or anything that is no DNS name is refused) and the audit row carries the count only.
   */
  async setNetworkAliases(userId: string, id: string, aliases: string[]): Promise<void> {
    await this.requireWrite(userId, id);
    const clean = [...new Set(aliases.map((a) => a.trim().toLowerCase()))];
    if (clean.length > 20 || clean.some((a) => !isDbNetworkAlias(a))) throw new BadRequestException("a network alias must be a DNS name and cannot start with 'tugra-'");
    await this.prisma.database.update({ where: { id }, data: { networkAliases: clean } });
    await this.audit.log({ actor: userId, action: "db.network_aliases.update", target: id, meta: { count: clean.length } });
  }

  async setPort(userId: string, id: string, hostPort: number | null): Promise<void> {
    const db = await this.requireWrite(userId, id);
    // a replica set member sends its clients to the name it was set up with, which only resolves on the database network
    if (hostPort && db.engine === "MONGO" && db.pitrEnabled) {
      throw new ConflictException("turn point-in-time recovery off first: a MongoDB replica set cannot be reached through a public port");
    }
    await this.prisma.database.update({ where: { id }, data: { hostPort } });
    await this.audit.log({ actor: userId, action: "db.port.update", target: id });
  }

  /**
   * Point a database that was never started at an exact image (`repo:tag@sha256:...`). An import uses it to keep the image the source runs,
   * once the host reported the digest; nothing else changes the image of a record behind its owner's back. A started database is edited
   * through its own version path, never here.
   */
  async setImage(userId: string, id: string, image: string): Promise<{ changed: boolean }> {
    const db = await this.requireWrite(userId, id);
    if (db.status !== DbStatus.NEW) throw new ConflictException("the image of a database that has been started is not changed here");
    assertValidDbImage(image);
    if (image === db.image) return { changed: false };
    await this.prisma.database.update({ where: { id }, data: { image } });
    await this.audit.log({ actor: userId, action: "db.image.update", target: id, meta: { exact: true } });
    return { changed: true };
  }

  // ── helpers ──
  private async assertEnvInTeam(environmentId: string, teamId: string): Promise<void> {
    const env = await this.prisma.environment.findUnique({
      where: { id: environmentId },
      include: { project: true },
    });
    if (!env || env.project.teamId !== teamId) {
      throw new BadRequestException("environment not found in this team");
    }
  }

  private creds(db: Database): DbCredentials {
    return JSON.parse(this.crypto.decrypt(db.credentials)) as DbCredentials;
  }

  /**
   * Internal (the in-place takeover): the login the database's container starts with, decrypted, for a comparison in memory. NEVER put the result
   * in a message, an event, an audit row or a check param. `null` when the database is gone.
   */
  async readLogin(databaseId: string): Promise<DbCredentials | null> {
    const db = await this.prisma.database.findUnique({ where: { id: databaseId } });
    return db ? this.creds(db) : null;
  }

  /**
   * Internal (the in-place takeover): set the stored login of a database to the one its DATA already has (Coolify's). Config only: no container
   * is touched and no data is read or written. Refused (`running`) while a container of it may be up, because that container would keep the old
   * login until recreated. Idempotent: the same login answers `same` and writes nothing. The audit row names the database and the fields that
   * changed, never a value.
   */
  async setLogin(userId: string, databaseId: string, login: DbCredentials): Promise<"set" | "same" | "running"> {
    const db = await this.requireWrite(userId, databaseId);
    const cur = this.creds(db);
    // Redis, KeyDB and Dragonfly have a password only: their container never reads a user or a database name, so the login the source gives has
    // none and the record keeps its own (what a connection string of the record names), whatever the caller passed.
    const passwordOnly = db.engine === "REDIS" || db.engine === "KEYDB" || db.engine === "DRAGONFLY";
    const username = passwordOnly ? cur.username : login.username;
    const database = passwordOnly ? cur.database : login.database;
    if (!DB_IDENT_RE.test(username) || !DB_IDENT_RE.test(database)) throw new BadRequestException("invalid database login");
    if (!login.password || login.password.length > 256) throw new BadRequestException("invalid database login");
    if (login.rootPassword !== undefined && (!login.rootPassword || login.rootPassword.length > 256)) throw new BadRequestException("invalid database login");
    const next: DbCredentials = {
      username,
      password: login.password,
      database,
      ...(login.rootPassword && (db.engine === "MYSQL" || db.engine === "MARIADB") && login.rootPassword !== login.password ? { rootPassword: login.rootPassword } : {}),
    };
    const changed = (["username", "password", "database", "rootPassword"] as const).filter((k) => (cur[k] ?? null) !== (next[k] ?? null));
    if (changed.length === 0) return "same";
    if (db.status === DbStatus.RUNNING || db.status === DbStatus.PROVISIONING) return "running";
    await this.prisma.database.update({ where: { id: databaseId }, data: { credentials: this.crypto.encrypt(JSON.stringify(next)) } });
    await this.audit.log({ actor: userId, action: "database.login.align", target: databaseId, meta: { fields: changed } });
    return "set";
  }

  /**
   * The node-local (tugra-net) connection URI for this database — host is the container name, so it only
   * resolves for apps attached to tugra-net on the SAME server. Used to auto-inject into a linked app's
   * env at deploy time. The URI embeds the (decrypted) password, so callers must treat it as a secret.
   */
  internalConnectionUri(db: Database): string {
    return connectionInfo(this.toSpec(db)).uri;
  }

  private toSpec(db: Database): DbSpec {
    return {
      id: db.id,
      engine: db.engine as DbEngine,
      image: db.image,
      port: db.port,
      hostPort: db.hostPort,
      credentials: this.creds(db),
      healthCmd: db.healthCmd,
      memoryMb: db.memoryMb,
      cpus: db.cpus,
      networkAliases: db.networkAliases,
      pgLayout: pgDataLayout(db),
      ...(db.appendOnly ? { appendOnly: true } : {}),
      // env is decrypted lazily at the provision call site only — view()/internalConnectionUri() never need
      // it, and keeping it out of the default spec narrows a corrupt-blob failure to the deploy path.
    };
  }

  /** Decrypt a database's user-set env vars ({} when none). */
  private dbEnv(db: Database): Record<string, string> {
    if (!db.envEnc) return {};
    return JSON.parse(this.crypto.decrypt(db.envEnc)) as Record<string, string>;
  }

  /**
   * The run spec recorded by an in-place takeover (see db-run-spec), when it still applies: the database runs the image it was recorded on. Null when
   * none, when the blob cannot be read or is not a spec, or when the image changed since (another image's command must never run on this one).
   */
  private dbRunSpec(db: Database): DbRunSpec | null {
    if (!db.runSpecEnc) return null;
    try {
      const v = JSON.parse(this.crypto.decrypt(db.runSpecEnc)) as unknown;
      return validRunSpec(v) && sameImageRef(db.image, v.image) ? v : null;
    } catch {
      return null;
    }
  }

  /**
   * Internal (the in-place takeover): make this database's container run exactly what the SOURCE's container ran (the recorded `spec`), whenever Tugra
   * (re)creates it. Config only: no container is touched. `refused` = the database runs another image than the spec was recorded on, or the spec is
   * not valid; `running` = a container of it may be up and would keep the old spec until recreated (the caller stops it first); `same` / `set` =
   * stored. `differs` = names of what the container created from the STORED spec would still run differently (empty = exactly the same).
   * The audit row names the database and the digest, never a value.
   */
  async alignRunSpec(userId: string, databaseId: string, spec: DbRunSpec): Promise<{ result: "same" | "set" | "refused" | "running"; differs: string[] }> {
    const db = await this.requireWrite(userId, databaseId);
    if (!validRunSpec(spec) || !sameImageRef(db.image, spec.image)) return { result: "refused", differs: [] };
    const redisFamily = db.engine === "REDIS" || db.engine === "KEYDB" || db.engine === "DRAGONFLY";
    const applied = (s: DbRunSpec): string[] => specDiff(spec, withManagedPassword(s, redisFamily, this.creds(db).password));
    let stored: DbRunSpec | null = null;
    if (db.runSpecEnc) {
      try {
        const v = JSON.parse(this.crypto.decrypt(db.runSpecEnc)) as unknown;
        stored = validRunSpec(v) ? v : null;
      } catch {
        stored = null;
      }
    }
    if (stored && specDigest(stored) === specDigest(spec)) return { result: "same", differs: applied(stored) };
    if (db.status === DbStatus.RUNNING || db.status === DbStatus.PROVISIONING) return { result: "running", differs: [] };
    await this.prisma.database.update({ where: { id: databaseId }, data: { runSpecEnc: this.crypto.encrypt(JSON.stringify(spec)) } });
    await this.audit.log({ actor: userId, action: "database.runspec.align", target: databaseId, meta: { digest: specDigest(spec).slice(0, 16) } });
    return { result: "set", differs: applied(spec) };
  }

  /** Decrypt a database's custom config file text (null when none). */
  private dbConfigFile(db: Database): string | null {
    return db.configFileEnc ? this.crypto.decrypt(db.configFileEnc) : null;
  }

  /** A database's custom config file text (writer-only; it can hold secrets, so the route needs read:secrets). Null when none is set. */
  async getConfigFile(userId: string, id: string): Promise<{ supported: boolean; content: string | null }> {
    const db = await this.requireWrite(userId, id);
    const content = this.dbConfigFile(db);
    if (content) noteSecretRead({ userId, kind: "database.config_file", target: id, teamId: db.teamId });
    return { supported: supportsConfigFile(db.engine as DbEngine), content };
  }

  /**
   * Set (or clear with null) the custom config file of a database (writer-only): the engine's config file (redis.conf, keydb.conf,
   * postgresql.conf, a MySQL/MariaDB conf.d file or mongod.conf), mounted read-only at the next
   * provision. Stored encrypted, never returned by any read, never written to the audit log. An empty text clears it.
   * Throws BadRequest for an engine without config-file support, a NUL byte or a text over the size cap.
   */
  async setConfigFile(userId: string, id: string, content: string | null): Promise<{ restartRequired: boolean }> {
    const db = await this.requireWrite(userId, id);
    if (!supportsConfigFile(db.engine as DbEngine)) throw new BadRequestException("this engine does not take a custom config file");
    const text = content && content.trim() ? content : null;
    if (text !== null) {
      if (text.includes("\0")) throw new BadRequestException("the config file must not contain a NUL byte");
      if (Buffer.byteLength(text, "utf8") > DB_CONFIG_MAX_BYTES) throw new BadRequestException(`the config file is larger than ${DB_CONFIG_MAX_BYTES / 1024} KiB`);
    }
    await this.prisma.database.update({ where: { id }, data: { configFileEnc: text === null ? null : this.crypto.encrypt(text) } });
    await this.audit.log({ actor: userId, action: "database.configFile.update", target: id, meta: { set: text !== null } });
    return { restartRequired: db.status === DbStatus.RUNNING || db.status === DbStatus.PROVISIONING };
  }

  /** A database's extra persistent volumes ([] when none). */
  private dbVolumes(db: Database): DbVolume[] {
    return (db.volumes as DbVolume[] | null) ?? [];
  }

  /** Set a database's extra persistent volumes (writer-only). Rejects the engine's own data dir so the
   *  managed data volume is never shadowed; name/path charset is validated by the DTO. */
  async setVolumes(userId: string, id: string, volumes: DbVolume[]): Promise<void> {
    const db = await this.requireWrite(userId, id);
    const dataDir = dataMountFor(db.engine as DbEngine, pgDataLayout(db));
    // Reject any path that EQUALS, nests UNDER, or CONTAINS the managed data dir — all three either shadow it,
    // leave the engine's data directory non-empty before first init, or collide as a duplicate docker mount.
    // Paths arrive canonical (DTO), so prefix comparison is exact.
    const overlaps = (p: string) => p === dataDir || p.startsWith(`${dataDir}/`) || dataDir.startsWith(`${p}/`);
    const bad = volumes.filter((v) => overlaps(v.path)).map((v) => v.path);
    if (bad.length) {
      throw new BadRequestException(`volume path overlaps the managed data volume (${dataDir}): ${bad.join(", ")}`);
    }
    await this.prisma.database.update({ where: { id }, data: { volumes: volumes as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actor: userId, action: "database.volumes.update", target: id });
  }

  /** A database's user-set env vars. Sensitive (values may be secrets), so writer-only. */
  async getEnv(userId: string, id: string): Promise<Record<string, string>> {
    const db = await this.requireWrite(userId, id);
    const env = this.dbEnv(db);
    const names = Object.keys(env).length;
    if (names) noteSecretRead({ userId, kind: "database.env", target: id, teamId: db.teamId, names });
    return env;
  }

  async setEnv(userId: string, id: string, env: Record<string, string>): Promise<void> {
    const db = await this.requireWrite(userId, id);
    const reserved = reservedDbEnvKeys(db.engine as DbEngine);
    const clash = Object.keys(env).filter((k) => reserved.has(k));
    if (clash.length) throw new BadRequestException(`reserved environment variable(s): ${clash.join(", ")}`);
    await this.prisma.database.update({
      where: { id },
      data: { envEnc: this.crypto.encrypt(JSON.stringify(env)) },
    });
    await this.audit.log({ actor: userId, action: "database.env.update", target: id });
  }

  /**
   * Turn TLS on or off for a PostgreSQL database (writer-only). The flag is read when the container is (re)created, so on a
   * database that is already running it only takes effect at its next provision: the answer says so (`restartRequired`) and
   * never restarts the database itself. Idempotent.
   */
  async setSsl(userId: string, id: string, on: boolean): Promise<{ changed: boolean; restartRequired: boolean }> {
    const db = await this.requireWrite(userId, id);
    if (db.engine !== "POSTGRES") throw new BadRequestException("TLS is only offered for PostgreSQL databases");
    if (db.ssl === on) return { changed: false, restartRequired: false };
    await this.prisma.database.update({ where: { id }, data: { ssl: on } });
    await this.audit.log({ actor: userId, action: "database.ssl.update", target: id, meta: { ssl: on } });
    return { changed: true, restartRequired: db.status === DbStatus.RUNNING || db.status === DbStatus.PROVISIONING };
  }

  private async require(userId: string, id: string): Promise<Database> {
    const db = await this.prisma.database.findUnique({ where: { id } });
    if (!db) throw new NotFoundException("database not found");
    if (!(await this.access.teamRole(userId, db.teamId))) {
      throw new ForbiddenException("not a member of this team");
    }
    // Per-resource scoping: a restricted member must be granted this db (or its project).
    await this.access.requireResourceAccess(userId, db.teamId, {
      resourceId: db.id,
      resolveProjectId: () => loadProjectCtx(this.prisma, db.environmentId).then((c) => c.projectId),
    });
    return db;
  }

  private async requireWrite(userId: string, id: string): Promise<Database> {
    const db = await this.prisma.database.findUnique({ where: { id } });
    if (!db) throw new NotFoundException("database not found");
    await this.access.requirePermission(userId, db.teamId, "databases");
    return db;
  }

  /** Raw icon bytes for the GET endpoint (read-authorized). 404 when the database has no custom icon. */
  async getIcon(userId: string, id: string): Promise<{ mime: string; data: Buffer; version: string | null }> {
    const db = await this.require(userId, id);
    const icon = await this.prisma.databaseIcon.findUnique({ where: { databaseId: id } });
    if (!icon) throw new NotFoundException("no icon");
    return { mime: icon.mime, data: Buffer.from(icon.data), version: db.iconUpdatedAt?.toISOString() ?? null };
  }

  /** Store (or replace) the database's custom icon from a base64-encoded PNG. Write-authorized + validated. */
  async setIcon(userId: string, id: string, pngBase64: string): Promise<void> {
    const db = await this.requireWrite(userId, id);
    const buf = Buffer.from(pngBase64, "base64"); // tolerant decode; the PNG check below is the real gate
    if (buf.length === 0) throw new BadRequestException("icon is empty");
    validatePngIcon(buf);
    await this.prisma.$transaction([
      this.prisma.databaseIcon.upsert({
        where: { databaseId: id },
        create: { databaseId: id, mime: "image/png", data: buf, sizeBytes: buf.length },
        update: { mime: "image/png", data: buf, sizeBytes: buf.length },
      }),
      this.prisma.database.update({ where: { id }, data: { iconUpdatedAt: new Date(), iconKey: null } }),
    ]);
    await this.audit.log({ actor: userId, action: "database.icon.set", target: db.id, meta: { sizeBytes: buf.length } });
  }

  /** Pick a brand icon from the shared set (or clear the pick with null). A pick replaces an uploaded icon. Write-authorized. */
  async setIconKey(userId: string, id: string, iconKey: string | null): Promise<void> {
    const db = await this.requireWrite(userId, id);
    if (iconKey !== null && !isResourceIconKey(iconKey)) throw new BadRequestException("unknown icon");
    if (iconKey === null) {
      await this.prisma.database.update({ where: { id }, data: { iconKey: null } });
    } else {
      await this.prisma.$transaction([
        this.prisma.databaseIcon.deleteMany({ where: { databaseId: id } }),
        this.prisma.database.update({ where: { id }, data: { iconKey, iconUpdatedAt: null } }),
      ]);
    }
    await this.audit.log({ actor: userId, action: "database.icon.key", target: db.id, meta: { iconKey } });
  }

  /** Remove the database's custom icon (idempotent — a no-op when none is set). Write-authorized. */
  async deleteIcon(userId: string, id: string): Promise<void> {
    const db = await this.requireWrite(userId, id);
    await this.prisma.$transaction([
      this.prisma.databaseIcon.deleteMany({ where: { databaseId: id } }), // deleteMany: removing a missing icon is a no-op
      this.prisma.database.update({ where: { id }, data: { iconUpdatedAt: null } }),
    ]);
    await this.audit.log({ actor: userId, action: "database.icon.delete", target: db.id });
  }

  /** Effective 'databases' write permission for a member in one team (single membership read). */
  private async canWriteDatabases(userId: string, teamId: string): Promise<boolean> {
    if (teamHiddenByConfinement(teamId) || confinedToProject()) return false;
    const m = await this.prisma.membership.findUnique({
      where: { userId_teamId: { userId, teamId } },
      select: { role: true, teamRole: { select: { permissions: true } } },
    });
    return resolvePermissions(m).has("databases");
  }

  private view(db: Database, role: Role, canWrite: boolean, ctx?: ResourceProjectCtx, serverPublicHost?: string | null): DatabaseView {
    const spec = this.toSpec(db);
    const conn = canWrite ? connectionInfo(spec) : null;
    // A public URI only makes sense when a host port is mapped and the server has a known public
    // address; it embeds the password, so it is gated behind canWrite like connectionUri.
    const publicHost = canWrite && db.hostPort && serverPublicHost ? serverPublicHost : null;
    const publicUri = publicHost && db.hostPort ? publicConnectionUri(spec, publicHost, db.hostPort) : null;
    return {
      id: db.id,
      name: db.name,
      engine: db.engine as DbEngine,
      version: db.version,
      environmentId: db.environmentId,
      projectId: ctx?.projectId ?? null,
      projectName: ctx?.projectName ?? null,
      environmentName: ctx?.environmentName ?? null,
      serverId: db.serverId,
      teamId: db.teamId,
      status: db.status,
      port: db.port,
      hostPort: db.hostPort,
      connectionUri: conn?.uri ?? null,
      internalHost: conn?.internalHost ?? null,
      publicHost,
      publicUri,
      username: conn?.username ?? null,
      password: conn?.password ?? null,
      database: conn?.database ?? null,
      healthCmd: db.healthCmd,
      memoryMb: db.memoryMb,
      cpus: db.cpus,
      backupEnabled: db.backupEnabled,
      backupIntervalHours: db.backupIntervalHours,
      backupCron: db.backupCron,
      backupRetention: db.backupRetention,
      backupRetentionDays: db.backupRetentionDays,
      backupMaxSizeGb: db.backupMaxSizeGb,
      backupDestinationId: db.backupDestinationId,
      backupSupported: supportsBackup(db.engine as DbEngine),
      verifyEnabled: db.verifyEnabled,
      verifyIntervalHours: db.verifyIntervalHours,
      verifyCron: db.verifyCron,
      lastVerifiedAt: db.lastVerifiedAt,
      pitrEnabled: db.pitrEnabled,
      pitrEnabledAt: db.pitrEnabledAt,
      baseBackupEnabled: db.baseBackupEnabled,
      baseBackupIntervalHours: db.baseBackupIntervalHours,
      baseBackupCron: db.baseBackupCron,
      tags: db.tags,
      volumes: this.dbVolumes(db),
      hasConfigFile: !!db.configFileEnc,
      configFileSupported: supportsConfigFile(db.engine as DbEngine),
      dataLayoutWarning: pgDataLayout(db) === "legacy-anon" && !pgLayoutUnsettled(db.status) ? "pg_anonymous_volume" : null,
      role,
      canWrite,
      iconUpdatedAt: db.iconUpdatedAt,
      iconKey: db.iconKey,
      image: db.image,
      createdAt: db.createdAt,
    };
  }
}

function defaultVersion(engine: DbEngine): string {
  return ENGINES[engine].defaultVersion;
}
