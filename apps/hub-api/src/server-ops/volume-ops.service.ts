import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { TeamAccessService } from "../common/team-access.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { composeProject } from "../deploy/compose-script";
import { ReadCoalescer, ckey } from "../common/read-coalescer";
import { DISK_USAGE_TTL_MS } from "./cleanup.service";
import { sendFixed } from "./fixed-ops";
import { sendTemplated } from "./template-ops";
import {
  VOLUME_NAME_RE,
  VolumeListError,
  buildVolumeRemoveScript,
  inVolume,
  packedVolumeList,
  parseVolumeList,
  parseVolumeRemove,
  parseVolumeSizes,
  volumeDir,
  type VolumeListing,
  type VolumeRow,
} from "./volume-script";

const unzip = promisify(gunzip);
const MAX_LIST_BYTES = 32 * 1024 * 1024;

/** app / db: belongs to a resource of this Tugra; system: Tugra's own; leftover: named like a Tugra app's or database's, but none here has that id. */
export type HostVolumeKind = "app" | "db" | "system" | "leftover" | "other";
/** Why a volume cannot be removed here. */
export type VolumeKeep = "used" | "alias" | "app" | "db" | "system" | "stack" | "swarm" | "unsure";

export interface HostVolume {
  name: string;
  driver: string;
  createdAt: string | null;
  kind: HostVolumeKind;
  /** The app or database it belongs to, when the caller's team owns it. */
  label?: string;
  resourceId?: string;
  project?: string;
  /** The host folder or remote export behind a volume that is only a link to it: removing the volume leaves those files. */
  device?: string;
  usedBy: { name: string; running: boolean }[];
  /** null: it can be removed. */
  keep: VolumeKeep | null;
}

type Owner = { kind: HostVolumeKind; label?: string; resourceId?: string };
const RESOURCE_RE = /^tugra_(?:(appv|dbv)_)?([a-z0-9]{20,})(?:_|$)/;

/** The Docker volumes of a server: what uses each one, and the removal of one that nothing uses (team owner or admin, the name typed). */
@Injectable()
export class VolumeOpsService {
  // its own instance: the shared one is emptied by every mutating request
  private readonly measured = new ReadCoalescer();

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: TeamAccessService,
    private readonly audit: AuditService,
    private readonly agentWs: AgentWsServer,
  ) {}

  async list(userId: string, serverId: string): Promise<{ canRemove: boolean; volumes: HostVolume[] }> {
    const server = await this.server(userId, serverId);
    const role = await this.access.teamRole(userId, server.teamId);
    const volumes = await this.read(server);
    volumes.sort((a, b) => a.name.localeCompare(b.name));
    return { canRemove: role === "OWNER" || role === "ADMIN", volumes };
  }

  /** Bytes by volume name. Docker walks every volume for it, so the page asks only when told to. */
  async sizes(userId: string, serverId: string): Promise<{ sizes: Record<string, number> }> {
    await this.server(userId, serverId);
    return this.measured.run(
      ckey(serverId),
      async () => {
        const r = await sendFixed(this.agentWs, serverId, "volume.sizes", 90_000);
        if (r.exitCode !== 0) throw new ServiceUnavailableException(`could not measure the volumes (exit ${r.exitCode})`);
        return { sizes: parseVolumeSizes(r.output) };
      },
      DISK_USAGE_TTL_MS,
    );
  }

  async remove(userId: string, serverId: string, name: string, confirmName: string): Promise<void> {
    if (!VOLUME_NAME_RE.test(name)) throw new BadRequestException("invalid volume name");
    const server = await this.server(userId, serverId);
    await this.access.requireRole(userId, server.teamId, ["OWNER", "ADMIN"]);
    if (confirmName !== name) throw new BadRequestException("confirmation name does not match");
    const row = (await this.read(server)).find((v) => v.name === name);
    if (!row) throw new BadRequestException("unknown volume on this server");
    if (row.keep) throw new ConflictException(KEEP_TEXT[row.keep]);
    // The script looks again right before it removes: a container may have started since the list was read.
    const r = await sendTemplated(this.agentWs, serverId, "volume.remove", { name }, buildVolumeRemoveScript(name), 60_000);
    const result = r.exitCode === 0 ? parseVolumeRemove(r.output) : "failed";
    if (result === "used") throw new ConflictException(KEEP_TEXT.used);
    if (result === "unsure") throw new ServiceUnavailableException("Docker did not say what uses this volume, so it was kept; try again");
    if (result === "failed") throw new ServiceUnavailableException("Docker could not remove the volume");
    await this.audit.log({ actor: userId, action: "server.volume.remove", target: serverId, meta: { volume: name, ...(result === "gone" ? { alreadyGone: true } : {}) } });
  }

  private async server(userId: string, serverId: string): Promise<{ id: string; teamId: string }> {
    const server = await this.prisma.server.findUnique({ where: { id: serverId }, select: { id: true, teamId: true } });
    if (!server) throw new NotFoundException("server not found");
    await this.access.requirePermission(userId, server.teamId, "servers:ops");
    if (!this.agentWs.isOnline(serverId)) throw new ServiceUnavailableException("agent offline");
    return server;
  }

  private async read(server: { id: string; teamId: string }): Promise<HostVolume[]> {
    const r = await sendFixed(this.agentWs, server.id, "volume.list", 30_000);
    if (r.exitCode !== 0) throw new ServiceUnavailableException(`could not list volumes (exit ${r.exitCode})`);
    let listing: VolumeListing;
    try {
      const packed = packedVolumeList(r.output);
      if (!packed) throw new VolumeListError("the volume list of this server could not be read completely");
      listing = parseVolumeList((await unzip(packed, { maxOutputLength: MAX_LIST_BYTES })).toString("utf8"));
    } catch (e) {
      throw new ServiceUnavailableException(e instanceof VolumeListError ? e.message : "the volume list of this server could not be read completely");
    }
    const { ownerOf, unsure } = await this.owners(server, listing);
    return listing.volumes.map((v) => {
      const dir = volumeDir(v.mountpoint);
      const usedBy = listing.containers.filter((c) => c.volumes.includes(v.name) || c.paths.some((p) => inVolume(dir, p))).map(({ name, running }) => ({ name, running }));
      const alias = listing.volumes.some((o) => o.name !== v.name && inVolume(dir, o.device));
      const own = ownerOf(v);
      const keep: VolumeKeep | null =
        own.kind === "app" || own.kind === "db" || own.kind === "system"
          ? own.kind
          : usedBy.length
            ? "used"
            : alias
              ? "alias"
              : v.stack
                ? "stack"
                : listing.services === null || listing.services.includes(v.name)
                  ? "swarm"
                  : unsure(v)
                    ? "unsure"
                    : null;
      // a folder of the host or a remote export; a tmpfs has no files behind it
      const link = v.device.startsWith("/") || v.device.includes(":");
      return { name: v.name, driver: v.driver, createdAt: v.createdAt, ...own, ...(v.project && { project: v.project }), ...(link && { device: v.device }), usedBy, keep };
    });
  }

  /**
   * Whose volume it is. An app or database is looked up in the whole hub, not only on this server: the copy a move left here belongs to an
   * app that now runs elsewhere, and is removed by the move. Another team's resource is recognised, never named.
   *
   * `unsure`: a volume of nobody known that could be one Tugra cannot name while its container is away: an adopted stack mounts external
   * volumes named only in its files on the host, and an older PostgreSQL 18 database keeps its data in an unnamed volume.
   */
  private async owners(server: { id: string; teamId: string }, { volumes: rows, containers }: VolumeListing): Promise<{ ownerOf: (v: VolumeRow) => Owner; unsure: (v: VolumeRow) => boolean }> {
    const idOf = (v: VolumeRow) => RESOURCE_RE.exec(v.name) ?? RESOURCE_RE.exec(v.project);
    const ids = [...new Set(rows.flatMap((v) => idOf(v)?.[2] ?? []))];
    const [apps, dbs, moves] = await Promise.all([
      this.prisma.application.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, teamId: true } }),
      this.prisma.database.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, teamId: true } }),
      this.prisma.appMove.findMany({ where: { sourceServerId: server.id }, select: { appId: true }, distinct: ["appId"] }),
    ]);
    // The apps of this server, and the ones a move took away from it, may hold volumes under names of their own: a stack adopted in place
    // keeps its project, an adopted container its volumes in the Docker options, a compose file can name a volume.
    const [local, localDbs] = await Promise.all([
      this.prisma.application.findMany({
        where: { OR: [{ serverId: server.id }, { id: { in: moves.map((m) => m.appId) } }] },
        select: { id: true, name: true, teamId: true, serverId: true, source: true, dockerOptions: true, composeFile: true, composeAdopt: true, composeAdoptPrev: true, composeKeptVolumes: true },
      }),
      this.prisma.database.findMany({ where: { serverId: server.id, status: { not: "NEW" } }, select: { id: true } }),
    ]);
    type Res = { id: string; name: string; teamId: string };
    const shown = (kind: "app" | "db", o: Res): Owner => ({ kind, ...(o.teamId === server.teamId && { label: o.name, resourceId: o.id }) });
    const appById = new Map(apps.map((a) => [a.id, a]));
    const dbById = new Map(dbs.map((d) => [d.id, d]));
    const byProject = new Map<string, Res>();
    const byVolume = new Map<string, Res>();
    for (const s of local) {
      // every word of the options, the file and the registration (it lists the volumes the stack ran with): a name that is there for another reason only keeps a volume that could have gone
      for (const w of [s.dockerOptions, s.composeFile, JSON.stringify([s.composeAdopt, s.composeAdoptPrev])].join(" ").split(/[^A-Za-z0-9_.-]+/)) for (const n of [w, w.replace(/^-v/, "")]) if (n) byVolume.set(n, s);
      for (const n of s.composeKeptVolumes) byVolume.set(n, s);
      if (s.source !== "COMPOSE") continue;
      byProject.set(composeProject(s), s);
      if (s.composeAdoptPrev) byProject.set(composeProject({ id: s.id, composeAdopt: s.composeAdoptPrev }), s);
    }
    const names = new Set(containers.map((c) => c.name));
    const projects = new Set(containers.map((c) => c.project));
    const stackAway = local.some((s) => s.serverId === server.id && s.composeAdopt && !projects.has(composeProject(s)));
    const dbAway = localDbs.some((d) => !names.has(`tugra_db_${d.id}`));
    const unsure = (v: VolumeRow) => (stackAway && !v.project) || (dbAway && /^[0-9a-f]{64}$/.test(v.name));
    const ownerOf = (v: VolumeRow): Owner => {
      const m = idOf(v);
      const app = byVolume.get(v.name) ?? (v.project ? byProject.get(v.project) : undefined) ?? (m && m[1] !== "dbv" ? appById.get(m[2]) : undefined);
      if (app) return shown("app", app);
      const db = m && m[1] !== "appv" ? dbById.get(m[2]) : undefined;
      if (db) return shown("db", db);
      if (m) return { kind: "leftover" };
      return { kind: /^tugra[-_]/i.test(v.name) || /^tugra([-_]|$)/i.test(v.project) ? "system" : "other" };
    };
    return { ownerOf, unsure };
  }
}

const KEEP_TEXT: Record<VolumeKeep, string> = {
  used: "a container uses this volume (a stopped one counts too); remove the container first",
  alias: "another volume is a link to this one and reads its files; it cannot be removed on its own",
  app: "this volume belongs to an app; it goes with the app, or with the move that left it here",
  db: "this volume belongs to a database; it goes with the database, or with the move that left it here",
  system: "Tugra's own volumes can't be managed here",
  stack: "this volume belongs to a Swarm stack, whose services may run on another node; remove it with the stack",
  swarm: "a Swarm service uses this volume, or this server cannot say which volumes the services use",
  unsure: "an app or database of this server has no container right now, and this volume could be its data; start it first",
};
