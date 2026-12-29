import { randomBytes } from "node:crypto";
import { Injectable, Logger } from "@nestjs/common";
import { AgentDisconnectedException, AgentOfflineException } from "../agent-gateway/agent-offline.exception";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { PrismaService } from "../prisma/prisma.service";
import { sendTemplated } from "../server-ops/template-ops";
import { VulnFeedService, unjudged } from "./feed.service";
import { buildHoldScript, buildReleaseScript } from "./hold";
import { ImageScanService, LIBRARIES_TIMEOUT_MS, LIBRARY_KINDS, LIST_TIMEOUT_MS, STALE_LIST_MS } from "./image-scan.service";
import { TOO_MANY_LIBRARIES, buildLibraryListScript, parseLibraryList, type Library, type LibraryKind } from "./libraries";
import { LIBRARY_FEED, ecosystemOf, matchPackages, sortFindings, type Finding } from "./osv";
import { buildPackageListScript, parsePackageList, type PackageList } from "./packages";

const HOLD_TIMEOUT_MS = 120_000;

/** Why an image, or a part of it, could not be judged. None of them means that it is clean. */
export type CheckGap = "off" | "unsupported" | "unreadable" | "uncovered" | "no_list" | "too_many" | "no_packages";
export type CheckedFinding = Pick<Finding, "id" | "severity" | "pkg" | "version" | "fixed">;

export interface ImageCheck {
  /** Worst first. */
  findings: CheckedFinding[];
  gaps: CheckGap[];
}
const gap = (g: CheckGap): ImageCheck => ({ findings: [], gaps: [g] });

/**
 * Known vulnerabilities in an image that has not started yet: the same lists and the same rules as for the images that run
 * (image-scan.service.ts), asked for once and not stored. Nothing of the image is executed.
 */
@Injectable()
export class ImageCheckService {
  private readonly logger = new Logger(ImageCheckService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly feeds: VulnFeedService,
    private readonly scans: ImageScanService,
  ) {}

  /**
   * Read and judge an image of this server. What could not be learned is a gap; only a server that is away is thrown. `started` gets every
   * command that can be cancelled, and `cancelled` is asked between the steps.
   */
  async check(serverId: string, imageId: string, cancelled: () => boolean = () => false, started?: (reqId: string) => void): Promise<ImageCheck> {
    if (!(await this.scans.enabled())) return gap("off");
    const read = await this.read(serverId, imageId, cancelled, started).catch((e: unknown) => {
      if (isAway(e)) throw e;
      this.logger.warn(`image not read on server ${serverId}: ${e instanceof Error ? e.constructor.name : "error"}`);
      return null;
    });
    if (!read || cancelled()) return gap("unreadable");
    try {
      const parts = [await this.system(read.list), await this.libraries(read.libs)];
      const findings = sortFindings(parts.flatMap((p) => p.findings)).map(({ id, severity, pkg, version, fixed }) => ({ id, severity, pkg, version, fixed }));
      const gaps = [...new Set(parts.flatMap((p) => p.gaps))];
      if (!gaps.length && read.list.kind === "none" && Array.isArray(read.libs) && !read.libs.length) gaps.push("no_packages");
      return { findings, gaps };
    } catch (e) {
      this.logger.warn(`image not judged: ${e instanceof Error ? e.constructor.name : "error"}`);
      return gap("no_list");
    }
  }

  private async read(serverId: string, imageId: string, cancelled: () => boolean, started?: (reqId: string) => void): Promise<{ list: PackageList; libs: Library[] | "unreadable" | "too_many" } | null> {
    const name = `tugra-read-${randomBytes(8).toString("hex")}`;
    try {
      if ((await this.agentWs.sendCommand(serverId, buildHoldScript(name, imageId), "deploy", HOLD_TIMEOUT_MS, undefined, started)).exitCode !== 0) return null;
      const r = await sendTemplated(this.agentWs, serverId, "image.packages", { container: name }, buildPackageListScript(name), LIST_TIMEOUT_MS);
      const list = r.exitCode === 0 ? parsePackageList(r.output) : null;
      if (!list || cancelled()) return null;
      const l = await this.agentWs.sendCommand(serverId, buildLibraryListScript(name), "bulk", LIBRARIES_TIMEOUT_MS, undefined, started).catch((e: unknown) => {
        if (isAway(e)) throw e;
        return { exitCode: -1, output: "" };
      });
      const libs = l.exitCode === 0 ? parseLibraryList(l.output, new Set(list.packages.map((p) => p.name))) : null;
      return { list, libs: libs ?? (l.exitCode === TOO_MANY_LIBRARIES ? "too_many" : "unreadable") };
    } finally {
      await this.agentWs.sendCommand(serverId, buildReleaseScript(name), "deploy", HOLD_TIMEOUT_MS).catch(() => undefined);
    }
  }

  private async system(list: PackageList): Promise<{ findings: Finding[]; gaps: CheckGap[] }> {
    // no distribution at all (an image with one program in it) has no system packages; one whose package database is not known here may have
    if (list.kind === "none") return { findings: [], gaps: list.distro ? ["uncovered"] : [] };
    const { kind } = list;
    const eco = ecosystemOf(list);
    if (!eco) return { findings: [], gaps: ["uncovered"] };
    return this.feeds.alone<{ findings: Finding[]; gaps: CheckGap[] }>(eco.feed, async () => {
      // the list is kept for the releases it is asked for with: those of the images that run stay
      const kept = (await this.prisma.vulnFeed.findUnique({ where: { id: eco.feed }, select: { ecosystems: true } }))?.ecosystems ?? [];
      await this.feeds.refresh(eco.feed, [...kept, eco.ecosystem]);
      const cover = await this.feeds.coverage(eco.feed, eco.ecosystem);
      if (!cover) return { findings: [], gaps: ["no_list"] };
      if (!cover.known) return { findings: [], gaps: ["uncovered"] };
      const findings = matchPackages(kind, list.packages, await this.feeds.lookup(eco.ecosystem, list.packages.map((p) => p.source)));
      return { findings, gaps: isOld(cover.at) ? ["no_list"] : [] };
    });
  }

  private async libraries(libs: Library[] | "unreadable" | "too_many"): Promise<{ findings: Finding[]; gaps: CheckGap[] }> {
    if (!Array.isArray(libs)) return { findings: [], gaps: [libs] };
    const findings: Finding[] = [];
    const gaps: CheckGap[] = [];
    for (const kind of LIBRARY_KINDS) {
      const mine = libs.filter((l) => l.kind === kind);
      if (!mine.length) continue;
      const feed = LIBRARY_FEED[kind];
      const names = mine.map((l) => l.name);
      await this.feeds.alone<void>(feed, async () => {
        await this.feeds.refresh(feed, [feed], new Date(), new Set([...names, ...(await this.inUse(kind))]));
        const cover = await this.feeds.coverage(feed, feed);
        if (!cover?.known) return void gaps.push("no_list");
        const advisories = await this.feeds.lookup(feed, names);
        findings.push(...matchPackages(kind, mine.map((l) => ({ name: l.name, version: l.version, source: l.name, sourceVersion: l.version })), advisories));
        if (isOld(cover.at) || unjudged(names, await this.feeds.harmfulNames(feed), advisories)) gaps.push("no_list");
      });
    }
    return { findings, gaps };
  }

  /** The libraries of the images that run: what is kept for them stays when the list is fetched for one more. */
  private async inUse(kind: LibraryKind): Promise<string[]> {
    const rows = await this.prisma.imageScan.findMany({ where: { libStatus: "ok" }, select: { libPackages: true } });
    return rows.flatMap((r) => (r.libPackages as unknown as Library[]).filter((l) => l.kind === kind).map((l) => l.name));
  }
}

/** The server went away: that says nothing about the image. */
const isAway = (e: unknown): boolean => e instanceof AgentOfflineException || e instanceof AgentDisconnectedException;

const isOld = (at: Date): boolean => Date.now() - at.getTime() > STALE_LIST_MS;
