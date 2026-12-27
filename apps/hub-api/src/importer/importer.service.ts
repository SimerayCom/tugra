import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma, Role } from "@prisma/client";
import { agentSessionBaseUrl, type AgentPlanAdditions } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { MigratorService } from "../migrator/migrator.service";
import { LocalDockerSource } from "./sources/local-docker.source";
import type { AgentReadMode } from "./sources/agent-read-reuse";
import { ImportSourceFactory } from "./sources/import-source.factory";
import { assertAllowedUrl } from "./sources/ssrf-guard";
import { ns, planImport } from "./import-planner";
import { planChanged, sessionEnded } from "./import-errors";
import { SESSION_TTL_MS, renewImportSession, renewImportSessionsById } from "./session-renewal";
import { parseTeamMap, type TeamMap } from "./team-map-guard";
import { buildPreflight } from "./preflight";
import { buildCoverage } from "./coverage";
import type { ForeignFleet, ImportPlan, PreflightHost } from "./foreign-fleet";
import type { ImportSource } from "./import-source";
import { isRemoteSourceKind, type ImportConnectAgentInput, type ImportHostLinkInput, type ImportTeamMapInput, type ImportConnectInput, type ImportTestInput, type ImportMappingPutInput, type ImportMappingResolveInput, type ImportPlanRequestInput, type ImportServicesPreviewInput, type RemoteSourceKind } from "./dto";
import { mapLimit } from "./sources/map-limit";
import { validateServiceChoices } from "./service-choices";
import { buildServicePreview, serviceNameClashes, type ServicePreview } from "./service-preview";
import { markPorts, portsInUse } from "./target-ports";
import { ImportMappingService, type MappingSession } from "./import-mapping.service";
import type { ResolvedMapping } from "./import-mapping";
import { baseUrlHost, matchTugraServer, type MatchCandidate, type TugraMatch } from "./server-match";
import { classifyConnectFailure, suggestScopeLabel, type ConnectFailureCode } from "./connect-check";
import { HostMatchService, preflightMatchOf } from "../coolify-takeover/host-match.service";
import type { CoolifyHostInput } from "../coolify-takeover/host-match";
import type { CoolifySecretClass, HostEvidence } from "@tugra/shared";

/** The plan as returned to a client: the (planHash-covered) plan plus the additive, hash-excluded mapping block. */
export type ImportPlanResponse = ImportPlan & { mapping?: { features: string[]; stored: unknown; storedVersion: number | null; scopeKey: string } };

/** The connection test's answer: a refusal (`ok: false`) carries a stable `code`; a success carries the one-line facts (null = the source cannot tell). */
export type ImportTestResult =
  | { ok: false; code: ConnectFailureCode; message: string }
  | { ok: true; team?: string; suggestedLabel?: string; apps: number | null; databases: number | null; services: number | null; sensitive: boolean | null };

/** The source-server ref of an item that lives on no named server (a Dokploy panel box); see `ns` in the planner. */
const UNKNOWN_HOST_REF = "_";

/** The owner's own answers about which Coolify server is which Tugra server, by Coolify server uuid (`null` = "not the same server"). */
export type HostLinks = Record<string, { serverId: string | null }>;
const MAX_HOST_LINKS = 300;
const IDENTITY_KINDS: ReadonlySet<HostEvidence["kind"]> = new Set(["ssh_host_key", "machine_id", "docker_engine_id"]);

function parseHostLinks(raw: unknown): HostLinks {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: HostLinks = {};
  for (const [uuid, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(uuid) || !v || typeof v !== "object") continue;
    const id = (v as { serverId?: unknown }).serverId;
    if (id === null || (typeof id === "string" && id.length > 0 && id.length <= 60)) out[uuid] = { serverId: id };
  }
  return out;
}

export type { TeamMap };

/** The source ref (the service's uuid) of a `service:<server>:<ref>` item ref; a bare ref stands for itself. */
const stackRefOf = (itemRef: string): string => (itemRef.startsWith("service:") ? itemRef.split(":").slice(2).join(":") : itemRef);


/**
 * Importer orchestration — the DRY-RUN side: connect to a remote source (encrypted session) and preview an
 * import plan. Authorization is team-scoped (`apps:config`); the local-docker source additionally reuses the
 * migrator's per-server check. The remote API token is encrypted at rest and never returned.
 */
@Injectable()
export class ImporterService {
  private readonly logger = new Logger(ImporterService.name);

  constructor(
    private readonly migrator: MigratorService,
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly sources: ImportSourceFactory,
    // Trailing + optional so the mapping-free construction (and every pre-existing spec) is unchanged.
    private readonly mappings?: ImportMappingService,
    // Trailing + optional for the same reason: the agent transport's host matching (Coolify hub takeover, lane D).
    private readonly hostMatch?: HostMatchService,
  ) {}

  /** Verify a remote source is reachable with the given token, then store an encrypted, expiring session. */
  async connect(userId: string, input: ImportConnectInput): Promise<{ sessionId: string; expiresAt: Date }> {
    await this.access.requirePermission(userId, input.teamId, "apps:config");
    try {
      assertAllowedUrl(input.baseUrl); // scheme / credentials / blocked-IP-literal — a 400, not a 500
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : "invalid base URL");
    }
    // Opportunistic GC: expired sessions are dead weight (encrypted + unusable); purge them on connect.
    await this.purgeExpiredSessions();

    // CapRover: the password becomes a login token here; only the token is stored below.
    const secret = await this.exchangeCredential(input.sourceKind, input.baseUrl, input.token);
    const source = this.sources.create(input.sourceKind, input.baseUrl, secret);
    let ok: { ok: boolean; detail?: string };
    try {
      ok = await source.verify();
    } finally {
      await source.close();
    }
    if (!ok.ok) {
      throw new BadRequestException({
        statusCode: 400,
        message: `could not reach ${this.sources.label(input.sourceKind)}: ${ok.detail ?? "verification failed"}`,
        code: classifyConnectFailure(ok.detail),
      });
    }

    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const session = await this.prisma.importSession.create({
      data: {
        teamId: input.teamId,
        actorId: userId,
        sourceKind: input.sourceKind,
        baseUrl: input.baseUrl,
        tokenEnc: this.crypto.encrypt(secret), // never stored or returned in the clear
        ...(input.scopeLabel ? { scopeKey: input.scopeLabel } : {}),
        status: "active",
        expiresAt,
      },
    });
    await this.audit.log({ actor: userId, action: "import.connect", target: session.id, meta: { sourceKind: input.sourceKind, teamId: input.teamId, baseUrl: input.baseUrl } });
    return { sessionId: session.id, expiresAt };
  }

  /**
   * Delete the sessions that ran out. An agent session's consent for secret values goes with it (the grant is capped at the session's end and
   * the sweep ends it too; this closes it at the moment the row disappears, so no grant is ever left pointing at a session that is gone).
   */
  private async purgeExpiredSessions(): Promise<void> {
    const where = { expiresAt: { lt: new Date() } };
    let agentRuns: Array<{ id: string; agentServerId: string | null }> = [];
    try {
      agentRuns = (await this.prisma.importSession.findMany({ where: { ...where, transport: "agent" }, select: { id: true, agentServerId: true }, take: 200 })) ?? [];
    } catch {
      agentRuns = []; // the purge below still runs; the sweep ends any grant this misses
    }
    await this.prisma.importSession.deleteMany({ where });
    for (const r of agentRuns) if (r.agentServerId) await Promise.resolve(this.sources.finishAgentRun(r.agentServerId, r.id)).catch(() => undefined);
  }

  /** The credential to store for what the user typed (see {@link ImportSourceFactory.credential}); a login failure is a 400 with the same stable `code` as any refused connection. */
  private async exchangeCredential(kind: RemoteSourceKind, baseUrl: string, typed: string): Promise<string> {
    try {
      return await this.sources.credential(kind, baseUrl, typed);
    } catch (e) {
      const detail = e instanceof Error ? e.message : "verification failed";
      throw new BadRequestException({ statusCode: 400, message: `could not reach ${this.sources.label(kind)}: ${detail}`, code: classifyConnectFailure(detail) });
    }
  }

  /**
   * Connect Coolify through the agent on the Coolify host (no token, no URL). Needs: an owner/admin of the server's team, a server of
   * that team, and the server's own "Read this Coolify" opt-in (the consent for reading that host's Coolify database). The agent is
   * asked for one full read right now, so a bad host (agent offline, no Coolify, a session that is not read-only) fails here and not at
   * the first plan. The session stores no secret: its token column stays empty, and it holds only a short encrypted summary of the read.
   */
  async connectAgent(userId: string, input: ImportConnectAgentInput): Promise<{ sessionId: string; expiresAt: Date; read: NonNullable<AgentPlanAdditions["agentRead"]>; teams: NonNullable<AgentPlanAdditions["teams"]> }> {
    await this.access.requirePermission(userId, input.teamId, "apps:config");
    await this.access.requireRole(userId, input.teamId, [Role.OWNER, Role.ADMIN]);
    const server = await this.prisma.server.findUnique({ where: { id: input.serverId }, select: { id: true, teamId: true } });
    if (!server || server.teamId !== input.teamId) throw new NotFoundException("server not found");
    await this.requireAgentConsent(input.serverId, input.teamId);
    await this.purgeExpiredSessions();

    const source = this.sources.createAgent(input.serverId, { teamRef: input.sourceTeamRef });
    let read: AgentPlanAdditions;
    try {
      const ok = await source.verify();
      if (!ok.ok) {
        throw new BadRequestException({ statusCode: 400, message: `could not read Coolify through the agent: ${ok.detail ?? "verification failed"}`, code: ok.code ?? "agent_read_failed" });
      }
      read = (await source.agentPlan?.()) ?? {};
    } finally {
      await source.close();
    }
    if (!read.agentRead) throw new BadRequestException({ statusCode: 400, message: "the agent read returned nothing", code: "agent_read_failed" });
    if (input.sourceTeamRef && !(read.teams ?? []).some((t) => t.ref === input.sourceTeamRef)) {
      throw new BadRequestException({ statusCode: 400, message: "that Coolify team has no projects", code: "unknown_team" });
    }

    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const session = await this.prisma.importSession.create({
      data: {
        teamId: input.teamId,
        actorId: userId,
        sourceKind: "coolify",
        baseUrl: agentSessionBaseUrl(input.serverId),
        tokenEnc: "", // no token on this path (the rotation skips an empty value)
        transport: "agent",
        agentServerId: input.serverId,
        snapshotEnc: this.crypto.encrypt(JSON.stringify(read.agentRead)), // counts and versions only: no row, no value
        ...(input.sourceTeamRef ? { sourceTeamRef: input.sourceTeamRef } : {}),
        ...(input.scopeLabel ? { scopeKey: input.scopeLabel } : {}),
        status: "active",
        expiresAt,
      },
    });
    await this.audit.log({ actor: userId, action: "import.connect", target: session.id, meta: { sourceKind: "coolify", transport: "agent", teamId: input.teamId, serverId: input.serverId } });
    return { sessionId: session.id, expiresAt, read: read.agentRead, teams: read.teams ?? [] };
  }

  /** The server's own opt-in must still stand: withdrawing it ends the agent session's reads at once. */
  private async requireAgentConsent(serverId: string, teamId: string): Promise<void> {
    const optIn = await this.prisma.coolifyInventory.findFirst({ where: { serverId, teamId, server: { teamId } }, select: { id: true } });
    if (!optIn) throw new ForbiddenException({ code: "not_enabled", message: "This server has not been opted in" });
  }

  /**
   * Check a token the moment it is pasted: reachable, which team it belongs to, how many apps/databases it sees and whether it
   * can read sensitive fields. Nothing is stored and no session is created. A refusal is a normal answer (`ok: false` with a
   * stable `code`), not an error, so the wizard can show only the note that fits the cause. Needs the same team permission as connect.
   */
  async test(userId: string, input: ImportTestInput): Promise<ImportTestResult> {
    await this.access.requirePermission(userId, input.teamId, "apps:config");
    try {
      assertAllowedUrl(input.baseUrl);
    } catch (e) {
      throw new BadRequestException(e instanceof Error ? e.message : "invalid base URL");
    }
    const label = this.sources.label(input.sourceKind);
    let secret: string;
    try {
      secret = await this.sources.credential(input.sourceKind, input.baseUrl, input.token);
    } catch (e) {
      const detail = e instanceof Error ? e.message : "verification failed";
      return { ok: false, code: classifyConnectFailure(detail), message: `could not reach ${label}: ${detail}` };
    }
    const source = this.sources.create(input.sourceKind, input.baseUrl, secret);
    try {
      const ok = await source.verify();
      if (!ok.ok) return { ok: false, code: classifyConnectFailure(ok.detail), message: `could not reach ${label}: ${ok.detail ?? "verification failed"}` };
      if (!source.probe) return { ok: true, apps: null, databases: null, services: null, sensitive: null };
      try {
        const p = await source.probe();
        return { ok: true, ...(p.team ? { team: p.team, suggestedLabel: suggestScopeLabel(p.team) } : {}), apps: p.apps, databases: p.databases, services: p.services, sensitive: p.sensitive };
      } catch (e) {
        const detail = e instanceof Error ? e.message : "verification failed";
        return { ok: false, code: classifyConnectFailure(detail), message: `could not reach ${label}: ${detail}` };
      }
    } finally {
      await source.close();
    }
  }

  async plan(userId: string, input: ImportPlanRequestInput): Promise<ImportPlanResponse> {
    if (input.sourceKind === "local-docker") {
      const source = new LocalDockerSource(this.migrator, userId, input.serverId);
      try {
        const fleet = await source.discover();
        const opts = { sourceKind: "local-docker", targetServerId: input.serverId };
        const coverage = buildCoverage(fleet, opts); // undefined for local-docker (adopts in place); kept for symmetry
        return { ...planImport(fleet, opts), preflight: { ...buildPreflight(fleet, opts), ...(coverage ? { coverage } : {}) } };
      } finally {
        await source.close();
      }
    }

    // remote source: resolve the owned, unexpired session → discover over the SSRF-safe client.
    const { source, session } = await this.openSession(userId, input.sessionId, input.sourceKind, { readMode: "keep" });
    try {
      const t0 = Date.now();
      const fleet = await source.discover();
      this.logger.log(
        `${input.sourceKind} discover: ${fleet.servers.length} servers, ${fleet.apps.length} apps, ${fleet.databases.length} dbs, ${fleet.services.length} services in ${Date.now() - t0}ms`,
      );
      await this.prisma.importSession.update({ where: { id: session.id }, data: { lastUsedAt: new Date() } });
      const opts = { sourceKind: input.sourceKind, ...(input.dbDataModes && Object.keys(input.dbDataModes).length ? { dbDataModes: input.dbDataModes } : {}) };
      const coverage = buildCoverage(fleet, opts);
      // The mapping block is additive and OUTSIDE planHash (computed from the plan alone, above).
      const mapping = this.mappings ? await this.mappings.planBlock(session) : undefined;
      const built = planImport(fleet, opts);
      const preflight = { ...buildPreflight(fleet, opts), ...(coverage ? { coverage } : {}) };
      const agentAdd = await source.agentPlan?.();
      const placement = await this.placementFacts(userId, session.baseUrl, fleet, preflight.hosts, built.items, source, session.agentServerId, session.hostLinks);
      return { ...built, preflight: { ...preflight, ...(agentAdd ?? {}), ...(placement.hosts ? { hosts: placement.hosts } : {}), ...(placement.panel ? { panel: placement.panel } : {}), ...(placement.sourceTeam ? { sourceTeam: placement.sourceTeam } : {}), ...(session.sourceTeamRef ? { sourceTeamRef: session.sourceTeamRef } : {}), ...(session.teamMap ? { teamMap: session.teamMap } : {}) }, ...(mapping ? { mapping } : {}) };
    } finally {
      await source.close();
    }
  }

  /**
   * For each source server, the registered Tugra server that is the same machine (by address, then host name), among the servers
   * the caller can write to. A verdict only: no source address leaves the hub. The Coolify control-plane box (its own address reads
   * `host.docker.internal`) and a Dokploy box with no server of its own are matched through the session's base URL host. The source
   * team's name rides along so the first step can default the target team. Best effort: a failure leaves the plan without matches.
   */
  private async placementFacts(
    userId: string,
    baseUrl: string,
    fleet: ForeignFleet,
    existing: readonly PreflightHost[] | undefined,
    items: ImportPlan["items"],
    source: ImportSource,
    agentServerId?: string | null,
    hostLinks: HostLinks = {},
  ): Promise<{ hosts?: PreflightHost[]; panel?: { tugra: TugraMatch }; sourceTeam?: string }> {
    try {
      const perms = await this.access.permissionsByTeam(userId);
      const teamIds = [...perms.entries()].filter(([, p]) => p.has("apps:config")).map(([id]) => id);
      const rows = teamIds.length
        ? await this.prisma.server.findMany({ where: { teamId: { in: teamIds } }, select: { id: true, name: true, teamId: true, status: true, publicIp: true, publicIpv6: true, hostname: true, reportedIps: true } })
        : [];
      const registered: MatchCandidate[] = rows;
      const panelHost = baseUrlHost(baseUrl);
      const addressOf = new Map(fleet.servers.map((s) => [s.ref, s.ip] as const));
      // Agent transport: the evidence ladder (identity confirms, an address is only probable). The token path keeps the address match.
      const ladder = agentServerId && this.hostMatch ? await this.ladderHosts(userId, fleet, agentServerId) : null;
      // An owner answer "same machine" is re-checked against the machines' own identity now (a probe or a report may have changed since it was given).
      const ownerIdentity = new Map<string, HostEvidence[]>();
      if (agentServerId && this.hostMatch) {
        for (const h of existing ?? []) {
          const l = h.controlPlane ? undefined : hostLinks[h.ref];
          if (l?.serverId) ownerIdentity.set(h.ref, await this.hostMatch.identityBetween(agentServerId, h.ref, l.serverId));
        }
      }
      const hosts = (existing ?? []).map((h) => {
        const address = h.controlPlane ? panelHost : addressOf.get(h.ref);
        const m = registered.length ? matchTugraServer(address, registered) : null;
        // A move needs an agent on both ends: a source server is "covered" only when it matches a registered server whose agent is online.
        const online = (id: string | undefined): boolean => (id ? rows.find((r) => r.id === id)?.status === "ONLINE" : false);
        const v = ladder?.get(h.ref);
        // "Not the same server" does not outlive identity that now proves the machine (a freshly installed agent): the ladder decides again.
        const said = agentServerId && !h.controlPlane ? hostLinks[h.ref] : undefined;
        const link = said && said.serverId === null && v?.status === "certain" ? undefined : said;
        if (link) return ownerAnswer(h, link, rows, v, online, ownerIdentity.get(h.ref) ?? []);
        if (!v) return m ? { ...h, tugra: m, agentOnline: online(m.serverId) } : { ...h, agentOnline: false };
        // the ladder looks at every team of the caller; only a server they may import to is named here
        const best = v.candidates.find((c) => c.serverId === v.tugraServerId && teamIds.includes(c.teamId));
        const tugra = best && (v.status === "certain" || v.status === "probable")
          ? { serverId: best.serverId, name: best.name, teamId: best.teamId, via: m && m.serverId === best.serverId ? m.via : ("reported-ip" as const), confidence: v.status }
          : undefined;
        // a match with a server that is not named is none, or the host would read as matched with no server beside it
        const match = tugra || !v.tugraServerId ? preflightMatchOf(v) : { status: "none" as const, linkedBy: null, evidence: [] };
        return { ...h, ...(tugra ? { tugra } : {}), match, agentOnline: online(tugra?.serverId) };
      });
      // items that live on no named server (a Dokploy panel box) are matched through the panel's own address
      const unnamed = items.some((i) => i.itemRef.split(":")[1] === UNKNOWN_HOST_REF);
      const panelMatch = unnamed && registered.length ? (matchTugraServer(panelHost, registered) ?? (await this.panelByDns(panelHost, registered))) : null;
      let sourceTeam: string | undefined;
      try {
        sourceTeam = await source.currentTeam?.();
      } catch {
        sourceTeam = undefined;
      }
      return { ...(hosts.length ? { hosts } : {}), ...(panelMatch ? { panel: { tugra: panelMatch } } : {}), ...(sourceTeam ? { sourceTeam } : {}) };
    } catch (e) {
      this.logger.warn(`placement match skipped: ${e instanceof Error ? e.message : "unknown"}`);
      return {};
    }
  }

  /** A panel opened by its domain: the server its DNS records point at. Several servers, or a proxy address that is none of them, is no match. */
  private async panelByDns(host: string | null, registered: readonly MatchCandidate[]): Promise<TugraMatch | null> {
    if (!host || isIP(host) || !host.includes(".")) return null;
    const found = (await this.resolveHost(host)).map((ip) => matchTugraServer(ip, registered)).filter((m): m is TugraMatch => !!m);
    return new Set(found.map((m) => m.serverId)).size === 1 ? { ...found[0], confidence: "probable" } : null;
  }

  /** The public addresses of a name (best effort, a few seconds at most). A method so a test does not ask a real DNS server. */
  protected async resolveHost(host: string): Promise<string[]> {
    const dns = new Resolver({ timeout: 2000, tries: 1 });
    const all = await Promise.all([dns.resolve4(host).catch(() => []), dns.resolve6(host).catch(() => [])]);
    return all.flat();
  }

  /** The ladder's verdict for every source server (by its Coolify uuid). The Coolify host itself is the machine the reading agent runs on. */
  private async ladderHosts(userId: string, fleet: ForeignFleet, agentServerId: string) {
    const inputs: CoolifyHostInput[] = fleet.servers.map((x) => ({ uuid: x.ref, address: x.ip ?? null, isLocal: x.controlPlane === true }));
    const verdicts = await this.hostMatch!.verdicts(userId, inputs, { localServerId: agentServerId });
    return new Map(verdicts.map((v) => [v.coolifyServerUuid, v] as const));
  }

  /**
   * The owner's own answer for one Coolify server of an agent session: "this is the same machine as that Tugra server", or "this is not
   * the same server". It never overrides the machine's own identity: a candidate whose SSH host key, machine id or Docker engine id
   * DIFFERS from the Coolify server's is refused (409). The Coolify host itself is always "this server" (400). The Tugra server must be
   * one the caller manages. Stored as ids on the session; the next plan carries it.
   */
  async setHostLink(userId: string, sessionId: string, input: ImportHostLinkInput): Promise<{ hostLinks: HostLinks }> {
    const row = await this.prisma.importSession.findUnique({ where: { id: sessionId } });
    if (!row || row.transport !== "agent" || !row.agentServerId || row.sourceKind !== "coolify") throw new NotFoundException("import session not found");
    if (row.actorId !== userId) throw new ForbiddenException("not your import session");
    if (row.status !== "active" || row.expiresAt.getTime() < Date.now()) throw sessionEnded();
    await this.access.requireRole(userId, row.teamId, [Role.OWNER, Role.ADMIN]);
    await this.requireAgentConsent(row.agentServerId, row.teamId);
    await renewImportSession(this.prisma, row);

    const links = parseHostLinks(row.hostLinks);
    const source = this.sources.createAgent(row.agentServerId);
    try {
      const listed = (await source.sourceServers?.()) ?? [];
      const target = listed.find((x) => x.ref === input.coolifyServerUuid);
      if (!target) throw new NotFoundException("that Coolify server is not in the read");
      if (target.controlPlane) throw new BadRequestException({ statusCode: 400, code: "local_row", message: "the Coolify host itself is always this server" });
      if (input.reset) {
        delete links[input.coolifyServerUuid];
      } else if (input.serverId === null) {
        // The machine's own identity wins over "not the same" as well: where it proves the same machine, that answer is refused (the
        // owner would otherwise be offered the Coolify server's own machine as "another server" to copy onto).
        const proof = (await this.hostMatch?.verdicts(userId, listed.map((x) => ({ uuid: x.ref, address: x.address, isLocal: x.controlPlane })), { localServerId: row.agentServerId }))?.find((v) => v.coolifyServerUuid === input.coolifyServerUuid);
        if (proof?.status === "certain") throw new ConflictException({ statusCode: 409, code: "identity_match", message: "the machine identity of the two servers is the same" });
        links[input.coolifyServerUuid] = { serverId: null };
      } else {
        const server = await this.prisma.server.findUnique({ where: { id: input.serverId }, select: { id: true, teamId: true } });
        const perms = await this.access.permissionsByTeam(userId);
        if (!server || !perms.has(server.teamId)) throw new NotFoundException("server not found");
        if (!perms.get(server.teamId)?.has("servers:manage")) throw new ForbiddenException("you cannot manage that server");
        // The machine's own identity is compared directly (the ladder lists only servers that share an equal fact, so a server whose
        // machine id or host key differs and shares nothing else is never a candidate and would slip through a candidate-only check).
        const identity = (await this.hostMatch?.identityBetween(row.agentServerId, input.coolifyServerUuid, input.serverId)) ?? [];
        if (identity.some((e) => IDENTITY_KINDS.has(e.kind) && !e.equal)) throw new ConflictException({ statusCode: 409, code: "identity_conflict", message: "the machine identity of the two servers differs" });
        if (Object.keys(links).length >= MAX_HOST_LINKS && !(input.coolifyServerUuid in links)) throw new BadRequestException("too many answers");
        links[input.coolifyServerUuid] = { serverId: input.serverId };
      }
    } finally {
      await source.close();
    }
    await this.prisma.importSession.update({ where: { id: row.id }, data: { hostLinks: links as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actor: userId, action: "import.host_link", target: row.id, meta: { coolifyServerUuid: input.coolifyServerUuid, serverId: input.reset ? "reset" : input.serverId } });
    return { hostLinks: links };
  }

  /**
   * The owner's mapping of Coolify teams to Tugra teams for an agent session. A Tugra team named here must be one the caller OWNS (a
   * campaign needs the owner of every team it lands in), so a team the move could not run in is refused now, not at the campaign. `null`
   * leaves a Coolify team out. Replaces the whole map; the next plan carries it. Ids only.
   */
  async setTeamMap(userId: string, sessionId: string, input: ImportTeamMapInput): Promise<{ teamMap: TeamMap }> {
    const row = await this.prisma.importSession.findUnique({ where: { id: sessionId } });
    if (!row || row.transport !== "agent" || row.sourceKind !== "coolify") throw new NotFoundException("import session not found");
    if (row.actorId !== userId) throw new ForbiddenException("not your import session");
    if (row.status !== "active" || row.expiresAt.getTime() < Date.now()) throw sessionEnded();
    await renewImportSession(this.prisma, row);
    const refs = new Set(input.teams.map((t) => t.sourceTeamRef));
    if (refs.size !== input.teams.length) throw new BadRequestException({ statusCode: 400, code: "duplicate_team", message: "a Coolify team is listed twice" });
    for (const id of new Set(input.teams.flatMap((t) => (t.teamId ? [t.teamId] : [])))) await this.access.requireRole(userId, id, [Role.OWNER]);
    const teamMap: TeamMap = {};
    for (const t of input.teams) teamMap[t.sourceTeamRef] = t.teamId;
    await this.prisma.importSession.update({ where: { id: row.id }, data: { teamMap: teamMap as unknown as Prisma.InputJsonValue } });
    await this.audit.log({ actor: userId, action: "import.team_map", target: row.id, meta: { teams: input.teams.length, left: input.teams.filter((t) => t.teamId === null).length } });
    return { teamMap };
  }

  /** Authoritative mapping preview: re-discover + re-plan (no fleet caching — it may hold secrets), refuse a stale
   *  planHash, then resolve the document against the target server's team. Read-only. */
  async resolveMapping(userId: string, input: ImportMappingResolveInput): Promise<ResolvedMapping> {
    if (!this.mappings) throw new Error("mapping service unavailable");
    const { source, session } = await this.openSession(userId, input.sessionId, input.sourceKind, { readMode: "keep" });
    try {
      const fleet = await source.discover();
      const plan = planImport(fleet, { sourceKind: input.sourceKind, ...(input.dbDataModes && Object.keys(input.dbDataModes).length ? { dbDataModes: input.dbDataModes } : {}) });
      if (plan.planHash !== input.planHash) {
        throw planChanged();
      }
      const server = await this.prisma.server.findUnique({ where: { id: input.targetServerId }, select: { id: true, teamId: true } });
      if (!server) throw new NotFoundException("target server not found");
      return await this.mappings.resolve(userId, session, fleet, plan, server, input);
    } finally {
      await source.close();
    }
  }

  /**
   * Keep the sessions that open runs are bound to alive (sliding expiry, capped by the session's hard end). The run keeper calls this
   * every tick, so a later wave of a campaign finds a live session when its turn comes and no browser has to stay open.
   */
  async renewSessions(sessionIds: readonly string[]): Promise<void> {
    await renewImportSessionsById(this.prisma, sessionIds);
  }

  /** End a session now ("Start over"): the stored token stops being usable instead of waiting for its expiry. Owner only; idempotent. */
  async revokeSession(userId: string, sessionId: string): Promise<{ ok: true }> {
    const session = await this.prisma.importSession.findUnique({ where: { id: sessionId } });
    if (!session || !isRemoteSourceKind(session.sourceKind)) throw new NotFoundException("import session not found");
    if (session.actorId !== userId) throw new ForbiddenException("not your import session");
    if (session.status === "active") {
      await this.prisma.importSession.update({ where: { id: session.id }, data: { status: "revoked" } });
      // The consent the owner gave for this import's secrets ends with it.
      if (session.transport === "agent" && session.agentServerId) await this.sources.finishAgentRun(session.agentServerId, session.id).catch(() => undefined);
      await this.audit.log({ actor: userId, action: "import.session.revoke", target: session.id, meta: { sourceKind: session.sourceKind } });
    }
    return { ok: true };
  }

  /**
   * Does the owner's consent for secret values stand for this session? `applies` is false for every session that has no such consent (a token
   * session, a session that is not the caller's, one that ended). Classes only: never a value or a key. Read-only.
   */
  async consentState(userId: string, sessionId: string): Promise<{ applies: boolean; standing: boolean; classes: CoolifySecretClass[]; agentServerId: string | null }> {
    const none = { applies: false, standing: false, classes: [] as CoolifySecretClass[], agentServerId: null };
    const session = await this.prisma.importSession.findUnique({ where: { id: sessionId } });
    if (!session || session.actorId !== userId || session.transport !== "agent" || !session.agentServerId) return none;
    if (session.status !== "active" || session.expiresAt.getTime() <= Date.now()) return none;
    const classes = await Promise.resolve(this.sources.agentConsentedClasses(session.agentServerId, session.id, userId)).catch(() => [] as CoolifySecretClass[]);
    return { applies: true, standing: classes.length > 0, classes, agentServerId: session.agentServerId };
  }

  /** The runs that used this session are over: end its consent for secret values now (the session itself stays until it expires). Idempotent. */
  async endSessionConsent(sessionId: string): Promise<void> {
    const session = await this.prisma.importSession.findUnique({ where: { id: sessionId }, select: { transport: true, agentServerId: true } });
    if (session?.transport === "agent" && session.agentServerId) await Promise.resolve(this.sources.finishAgentRun(session.agentServerId, sessionId)).catch(() => undefined);
  }

  /** The saved mapping profile for a session's source scope (`doc` is null when none is saved). */
  async getMapping(userId: string, sessionId: string) {
    if (!this.mappings) throw new Error("mapping service unavailable");
    const p = await this.mappings.getProfile(await this.requireSession(userId, sessionId));
    return { doc: p?.doc ?? null, version: p?.version ?? null, label: p?.label ?? null, lastAppliedAt: p?.lastAppliedAt ?? null };
  }

  async putMapping(userId: string, sessionId: string, input: ImportMappingPutInput) {
    if (!this.mappings) throw new Error("mapping service unavailable");
    return this.mappings.putProfile(userId, await this.requireSession(userId, sessionId), input);
  }

  async deleteMapping(userId: string, sessionId: string) {
    if (!this.mappings) throw new Error("mapping service unavailable");
    return this.mappings.deleteProfile(userId, await this.requireSession(userId, sessionId));
  }

  /** The owned, active, unexpired session (ownership + team authz + kind pin) WITHOUT building a source client —
   *  for the profile CRUD routes, which never talk to the source. */
  async requireSession(userId: string, sessionId: string, expectedKind?: RemoteSourceKind): Promise<MappingSession> {
    const session = await this.prisma.importSession.findUnique({ where: { id: sessionId } });
    const kind = session?.sourceKind;
    if (!session || !isRemoteSourceKind(kind) || (expectedKind && kind !== expectedKind)) {
      throw new NotFoundException("import session not found");
    }
    if (session.actorId !== userId) throw new ForbiddenException("not your import session");
    if (session.status !== "active" || session.expiresAt.getTime() < Date.now()) {
      throw sessionEnded();
    }
    await this.access.requirePermission(userId, session.teamId, "apps:config");
    await renewImportSession(this.prisma, session);
    return { id: session.id, teamId: session.teamId, sourceKind: kind, baseUrl: session.baseUrl, scopeKey: session.scopeKey ?? "" };
  }

  /** The teams the caller may import into (the permission the apply asks of the target team). A review speaks of these teams' apps only. */
  async importTeamIdsOf(userId: string): Promise<string[]> {
    return [...(await this.access.permissionsByTeam(userId))].filter(([, held]) => held.has("apps:config")).map(([teamId]) => teamId);
  }

  /**
   * Preview the SERVICE import: per discovered service, what the pure transform would do given the operator's choices and
   * (when the token can read them) the live variables and config files. Read-only; nothing is created. The response carries
   * variable NAMES, compose keys, volume keys, hostnames and fixed reasons only, never a value or a file's content. A choice
   * that names something the plan does not have is a 400 (the same validation the apply runs).
   */
  async previewServices(userId: string, input: ImportServicesPreviewInput): Promise<{ services: ServicePreview[] }> {
    // Asked again on every choice: an agent session answers from the read the plan made instead of reading the whole Coolify each time.
    const { source, session } = await this.openSession(userId, input.sessionId, input.sourceKind, { readMode: "reuse" });
    try {
      // Only the stacks asked for (and the ones the operator made a choice for) are looked at: a source that reads sealed text reads their compose text and nothing else.
      const only = input.itemRefs ? new Set(input.itemRefs) : null;
      const stacks = only ? new Set([...only, ...Object.keys(input.choices ?? {})].map(stackRefOf)) : undefined;
      const fleet = await source.discover(stacks ? { stacks } : undefined);
      const plan = planImport(fleet, { sourceKind: session.sourceKind });
      const choices = validateServiceChoices(fleet, plan.items, input.choices);
      const services = fleet.services.filter((s) => !only || only.has(ns("service", s.serverRef, s.sourceRef))).sort((a, b) => (ns("service", a.serverRef, a.sourceRef) < ns("service", b.serverRef, b.sourceRef) ? -1 : 1));
      const importTeamIds = await this.importTeamIdsOf(userId);
      const clashes = await serviceNameClashes(this.prisma, { sessionTeamId: session.teamId, importTeamIds, services, choices, importAppNames: fleet.apps.map((a) => a.name) });
      const cards = await mapLimit(services, 4, async (svc) => {
        let bundle;
        try {
          // The card shows names, never a value: a source that can tell the names without a secret read does (the agent source), so the
          // preview makes no sealed request for variables or files; the values are read when the import is applied.
          bundle = await (source.fetchServiceBundleNames ?? source.fetchServiceBundle)?.call(source, svc.sourceRef);
        } catch {
          bundle = undefined; // a FIXED degrade: the card shows secretsAvailable:false, never the error text
        }
        return buildServicePreview(svc, choices[ns("service", svc.serverRef, svc.sourceRef)], bundle, clashes.get(ns("service", svc.serverRef, svc.sourceRef)));
      });
      await this.prisma.importSession.update({ where: { id: session.id }, data: { lastUsedAt: new Date() } });
      const targetOf = (c: ServicePreview): string | undefined => choices[c.itemRef]?.targetServerId;
      const withPorts = cards.filter((c) => c.ports.length > 0 && targetOf(c));
      const used = await portsInUse(this.prisma, [...new Set(withPorts.map((c) => targetOf(c)!))], importTeamIds);
      for (const c of withPorts) {
        const others = withPorts.filter((o) => o !== c && targetOf(o) === targetOf(c)).flatMap((o) => o.ports.map((p) => ({ ...p, name: o.name })));
        c.ports = markPorts(c.ports, [...(used.get(targetOf(c)!) ?? []), ...others]);
      }
      return { services: cards };
    } finally {
      await source.close();
    }
  }

  /**
   * Resolve an owned, active, unexpired remote session into a live {@link ImportSource} (SSRF-safe client,
   * token decrypted in memory). Enforces session ownership + the session team's apps:config. Shared by the
   * plan path and the apply executor so session authz lives in exactly one place. The caller must close() it.
   *
   * `expectedKind` pins the session to the source the request is for, so a session minted for one source can
   * never be replayed through another source's plan/apply path. The returned `sourceKind` is the SESSION's —
   * callers key their op/plan on it rather than trusting the request body.
   */
  async openSession(
    userId: string,
    sessionId: string,
    expectedKind?: RemoteSourceKind,
    opts: { renew?: boolean; readMode?: AgentReadMode } = {},
  ): Promise<{ source: ImportSource; session: MappingSession & { sourceKind: RemoteSourceKind; agentServerId: string | null; hostLinks: HostLinks; /** The Coolify team the agent session was made for (the one the owner picked), when it was. */ sourceTeamRef?: string | null; /** The owner's Coolify team to Tugra team mapping, when saved. */ teamMap?: TeamMap } }> {
    const session = await this.prisma.importSession.findUnique({ where: { id: sessionId } });
    const kind = session?.sourceKind;
    if (!session || !isRemoteSourceKind(kind) || (expectedKind && kind !== expectedKind)) {
      throw new NotFoundException("import session not found");
    }
    if (session.actorId !== userId) throw new ForbiddenException("not your import session");
    if (session.status !== "active" || session.expiresAt.getTime() < Date.now()) {
      throw sessionEnded();
    }
    await this.access.requirePermission(userId, session.teamId, "apps:config");
    // Every use of the session moves its end (a run's own reads pass `renew: false`: the run keeper renews for them, and a dry run stays read-only).
    if (opts.renew !== false) await renewImportSession(this.prisma, session);
    const info = { id: session.id, teamId: session.teamId, sourceKind: kind, baseUrl: session.baseUrl, scopeKey: session.scopeKey ?? "", agentServerId: null as string | null, hostLinks: {} as HostLinks };
    if (session.transport === "agent") {
      // Agent transport: no token. Still owner/admin of the team, and the server's opt-in must still stand (fail closed).
      if (kind !== "coolify" || !session.agentServerId) throw new NotFoundException("import session not found");
      await this.access.requireRole(userId, session.teamId, [Role.OWNER, Role.ADMIN]);
      await this.requireAgentConsent(session.agentServerId, session.teamId);
      // The session is the run the owner's consent for secrets belongs to: its values come from that consent and from no other.
      const source = this.sources.createAgent(session.agentServerId, { run: { sessionId: session.id, userId }, teamRef: session.sourceTeamRef, ...(opts.readMode ? { readMode: opts.readMode } : {}) });
      return { source, session: { ...info, agentServerId: session.agentServerId, hostLinks: parseHostLinks(session.hostLinks), sourceTeamRef: session.sourceTeamRef, teamMap: parseTeamMap(session.teamMap) } };
    }
    const token = this.crypto.decrypt(session.tokenEnc);
    return { source: this.sources.create(kind, session.baseUrl, token), session: info };
  }
}

/** A host the owner answered for: "not the same" removes the match, "this one" sets it as a probable match the owner chose (evidence shown beside it). */
function ownerAnswer(
  h: PreflightHost,
  link: { serverId: string | null },
  rows: ReadonlyArray<{ id: string; name: string; teamId: string }>,
  verdict: { candidates: Array<{ serverId: string; evidence: HostEvidence[] }> } | undefined,
  online: (id: string | undefined) => boolean,
  identity: readonly HostEvidence[],
): PreflightHost {
  const { tugra: _drop, ...rest } = h;
  if (link.serverId === null) return { ...rest, match: { status: "none", linkedBy: "user", evidence: [] }, agentOnline: false };
  const target = rows.find((r) => r.id === link.serverId);
  if (!target) return { ...rest, match: { status: "none", linkedBy: "user", evidence: [] }, agentOnline: false };
  // The machine's own identity wins over the answer: a kind that differs now drops it (the conflict stays visible as evidence), whatever the ladder listed.
  const listed = (verdict?.candidates.find((c) => c.serverId === target.id)?.evidence ?? []).filter((e) => !IDENTITY_KINDS.has(e.kind));
  const evidence = [...identity, ...listed];
  if (identity.some((e) => IDENTITY_KINDS.has(e.kind) && !e.equal)) return { ...rest, match: { status: "none", linkedBy: "user", evidence }, agentOnline: false };
  return { ...rest, tugra: { serverId: target.id, name: target.name, teamId: target.teamId, via: "owner", confidence: "probable" }, match: { status: "probable", linkedBy: "user", evidence }, agentOnline: online(target.id) };
}
