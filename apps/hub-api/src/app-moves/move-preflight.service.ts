import { NOT_AT_GATE } from "../deploy-gates/claim";
import { namesTakenOn } from "../applications/foreign-names";
import { Injectable, NotFoundException, Optional } from "@nestjs/common";
import { isOffServerType } from "../backups/destination";
import { ConfigService } from "@nestjs/config";
import type { Application, Server } from "@prisma/client";
import { createHash } from "node:crypto";
import { AGENT_FEATURE_HUB_ORIGIN_ENV, hasCloudflareLock } from "@tugra/shared";
import { PrismaService } from "../prisma/prisma.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { APP_MOVE_TERMINAL } from "../common/app-move-guard";
import {
  DOCKER_ROOT,
  LINK_PROBE_BYTES,
  MOVE_STAGING_ROOT,
  MOVE_TIMEOUTS,
  buildMoveCleanupScript,
  buildMoveLinkProbeFileScript,
  buildMoveProbeScript,
  newLinkProbeId,
  parseMovePart,
  parseMoveProbe,
  scrubMoveOutput,
  type MoveProbe,
} from "./app-move-scripts";
import { PartTransferService } from "./part-transfer.service";
import {
  assemblePreflight,
  collectReservedPorts,
  declaredVolumes,
  hostMountPaths,
  parseExtraPorts,
  partBytesFromEnv,
  type MoveAppFacts,
  type MoveDbFacts,
  type MoveServerFacts,
  type PreflightFacts,
} from "./move-preflight";
import { adoptedCompose } from "../deploy/compose-script";
import { GitSourcesService } from "../git-sources/git-sources.service";
import { MAX_IMAGE_BYTES, localImageRefsIn } from "../image-carry/image-carry.service";
import { isDockerfileApp } from "../applications/dockerfile-app";
import { isGitSourced, movePrebuildEligible, stagedPrebuildVersion } from "../applications/move-build";
import { ApplicationsService } from "../applications/applications.service";
import { MOVE_EXTRA_TOOLS, decideImageStrategy, evaluateFit, hostArch, pickGitToken, registryHostOf, tolerantDecrypt, type FitApp, type FitFacts, type FitServer, type GitFit } from "./move-preflight-fit";
import { FIT_REF_RE, buildDiskProbeScript, buildFitProbeScript, buildGitCheckScript, parseDiskProbe, parseFitProbe, parseGitCheck, type DiskProbe, type FitProbe, type FitProbeInput } from "./move-preflight-probe";
import { runTag } from "../deploy/deploy-script";
import { asArray } from "./move-types";
import type { MoveAckInput, MoveAppPreflightResult } from "./dto";

/**
 * Gathers everything the pure preflight assembly needs (DB facts + the two agents' read-only probes + the optional
 * link test) and assembles the verdict. Shared by the preflight endpoint, the start (which re-runs it server-side) and
 * the runner's PRECHECK (which re-runs it and compares it with the frozen plan).
 */
@Injectable()
export class MovePreflightService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly agentWs: AgentWsServer,
    private readonly crypto: CryptoService,
    private readonly config: ConfigService,
    private readonly transfers: PartTransferService,
    @Optional() private readonly gitSources?: GitSourcesService,
    @Optional() private readonly apps?: ApplicationsService,
  ) {}

  /** The instance-owner predicate the owner-override endpoint uses (InstanceOwnerGuard). */
  async isInstanceOwner(userId: string): Promise<boolean> {
    const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { isInstanceOwner: true } });
    return !!u?.isInstanceOwner;
  }

  /** Short-lived memory of what the hosts said, so a tick of an acknowledgement (or a second app of one project) does not ask the agents again. */
  readTtlMs = 60_000;
  /** Pause before a live re-check is tried again after a transient failure (tests set it to 0). */
  retryDelayMs = 3_000;
  /** The most elapsed time all retries of one live re-check may take together (the first look is not counted). */
  retryBudgetMs = 60_000;
  private readonly memory = new Map<string, { at: number; value: Promise<unknown> }>();

  /**
   * Run `read` once per key within the TTL; concurrent callers share the same in-flight read. `fresh` bypasses the memory (the start
   * re-reads everything). A read that came back flagged as failed is forgotten at once: a retry must ask again.
   */
  private memo<T>(key: string, fresh: boolean, read: () => Promise<T>, keep: (v: T) => boolean = () => true): Promise<T> {
    const now = Date.now();
    const hit = this.memory.get(key);
    if (!fresh && hit && now - hit.at < this.readTtlMs) return hit.value as Promise<T>;
    for (const [k, v] of this.memory) if (now - v.at >= this.readTtlMs) this.memory.delete(k);
    const value = read().then((v) => {
      if (!keep(v) && this.memory.get(key)?.value === value) this.memory.delete(key);
      return v;
    });
    value.catch(() => this.memory.get(key)?.value === value && this.memory.delete(key));
    this.memory.set(key, { at: now, value });
    return value;
  }

  /** The whole preflight for (app, target): gather DB facts, probe both agents, assemble. Also what `start` re-runs. */
  async computePreflight(app: Application, target: Server, acks: Partial<MoveAckInput>, userId: string, probeLink: boolean, excludeMoveId?: string, opts: { fresh?: boolean; undo?: boolean } = {}): Promise<MoveAppPreflightResult> {
    const source = await this.prisma.server.findUnique({ where: { id: app.serverId } });
    if (!source) throw new NotFoundException("server not found");
    const live = !!excludeMoveId;
    const cheap = app.status === "NEW";
    let state = live ? await this.moveState(excludeMoveId!) : null;
    let facts = await this.gatherFacts(app, source, target, acks, userId, excludeMoveId, opts.undo);
    const ctx = await this.readContext(app, source, target, facts, { cheap, live, moveId: excludeMoveId, probeLink, fresh: !!opts.fresh || live });
    let reads = await this.hostReads(ctx);
    let result = this.assemble(facts, ctx, reads, state);
    if (!live) return result;

    // A live re-check (the runner's PRECHECK) is the last stop before the source stops, and a project move may already hold its writers
    // frozen while it waits. A transient failure of a hard prerequisite (one failed command, one dropped curl) is therefore looked at again,
    // but only the reads that failed, only inside a short elapsed budget, never past a cancel or the move's deadline, and with the
    // database facts read anew each time (a conflict that appears meanwhile must show).
    const started = Date.now();
    for (let attempt = 1; attempt < LIVE_ATTEMPTS && !result.ok && result.blockers.every(isTransientBlocker); attempt++) {
      const left = this.retryBudgetMs - (Date.now() - started);
      if (left <= this.retryDelayMs) break;
      await new Promise((r) => setTimeout(r, this.retryDelayMs));
      state = await this.moveState(excludeMoveId!);
      if (state && (state.cancelRequested || state.terminal || (state.deadlineAt !== null && state.deadlineAt.getTime() <= Date.now()))) break;
      const remaining = this.retryBudgetMs - (Date.now() - started);
      if (remaining <= 0) break;
      facts = await this.gatherFacts(app, source, target, acks, userId, excludeMoveId, opts.undo);
      reads = await this.hostReads(ctx, reads, remaining);
      result = this.assemble(facts, ctx, reads, state);
    }
    return result;
  }

  /** What the move row says now: the verdict it was accepted with (its frozen plan's image), and whether it may still be worked on. */
  private async moveState(moveId: string): Promise<MoveState | null> {
    const row = await this.prisma.appMove.findUnique({ where: { id: moveId }, select: { plan: true, cancelRequested: true, deadlineAt: true, phase: true } }).catch(() => null);
    if (!row) return null;
    const img = (row.plan as { image?: { mode?: unknown; sizeBytes?: unknown; buildHost?: unknown } | null } | null | undefined)?.image;
    const accepted: FitFacts["acceptedImage"] | undefined =
      img && typeof img.mode === "string" && ["carry", "build", "pull", "none"].includes(img.mode)
        ? { mode: img.mode as "carry" | "build" | "pull" | "none", sizeBytes: typeof img.sizeBytes === "number" ? img.sizeBytes : null, buildHost: img.buildHost === "source" || img.buildHost === "target" ? img.buildHost : null }
        : undefined;
    return { accepted, cancelRequested: !!row.cancelRequested, deadlineAt: row.deadlineAt ?? null, terminal: (APP_MOVE_TERMINAL as readonly string[]).includes(String(row.phase)) };
  }

  private assemble(facts: PreflightFacts, ctx: ReadCtx, reads: HostReads, state: MoveState | null): MoveAppPreflightResult {
    facts.sourceProbe = reads.sourceProbe;
    facts.targetProbe = reads.targetProbe;
    facts.probeFailed = reads.probeFailed;
    facts.link = reads.link;
    facts.fit = this.fitFacts(ctx, reads.fit, state?.accepted);
    return assemblePreflight(facts);
  }

  /** Everything a host read depends on (inputs only; nothing is read here but the commit and the credential revision). */
  private async readContext(app: Application, source: Server, target: Server, facts: PreflightFacts, o: { cheap: boolean; live: boolean; moveId?: string; probeLink: boolean; fresh: boolean }): Promise<ReadCtx> {
    const { vols } = declaredVolumes(facts.app);
    const names = vols.filter((v) => v.state === "move").map((v) => v.dockerName);
    const hostPaths = hostMountPaths(app.hostMounts);
    const fitApp = await this.fitApp(app, o.moveId);
    return { app, source, target, fitApp, names, hostPaths, credRev: await this.credentialRevision(app), ...o };
  }

  /** A fingerprint of the stored Git credentials (never the credentials): a rotated token or key must not be answered from an older read. */
  private async credentialRevision(app: Application): Promise<string> {
    let sourceRev: string | null = null;
    if (app.gitSourceId) {
      try {
        sourceRev = (await this.prisma.gitSource.findUnique({ where: { id: app.gitSourceId }, select: { tokenEnc: true } }))?.tokenEnc ?? null;
      } catch {
        sourceRev = null;
      }
    }
    return createHash("sha256").update(JSON.stringify([app.gitTokenEnc ?? null, app.gitSshKeyEnc ?? null, app.gitSourceId ?? null, sourceRev])).digest("hex");
  }

  /** The agents' answers for one app and one pair of servers: remembered for a short while (never a read that failed or found a host offline), live re-checks always read. */
  private hostReads(c: ReadCtx, prev?: HostReads, timeoutMs?: number): Promise<HostReads> {
    if (c.live || c.cheap || prev) return this.readHosts(c, prev, timeoutMs);
    const key = JSON.stringify(["app", c.app.id, c.source.id, c.target.id, c.probeLink, c.names, c.hostPaths, c.fitApp.pinSha, c.app.gitUrl ?? null, c.app.gitBranch ?? null, c.credRev, c.fitApp.registryRefs, c.fitApp.localRefs, c.app.buildServerId ?? null]);
    return this.memo(key, c.fresh, () => this.readHosts(c), usableReads);
  }

  /** Read the hosts (the move probe, the fit probes, the build source, the optional link test); with `prev`, only what failed there. */
  private async readHosts(c: ReadCtx, prev?: HostReads, timeoutMs?: number): Promise<HostReads> {
    const out: HostReads = prev ? { ...prev, probeFailed: { ...prev.probeFailed } } : { sourceProbe: null, targetProbe: null, probeFailed: { source: false, target: false }, link: null, fit: null };
    if (c.cheap) return out;
    const redo = (failed: boolean): boolean => !prev || failed;
    const [sp, tp] = await Promise.all([
      redo(prev?.probeFailed.source ?? false) ? this.probe(c.source, { dockerVolumes: c.names }, timeoutMs) : null,
      redo(prev?.probeFailed.target ?? false) ? this.probe(c.target, { dockerVolumes: c.names, hostPaths: c.hostPaths }, timeoutMs) : null,
    ]);
    if (sp) {
      out.sourceProbe = sp.probe;
      out.probeFailed.source = sp.failed;
    }
    if (tp) {
      out.targetProbe = tp.probe;
      out.probeFailed.target = tp.failed;
    }
    if (!prev && c.probeLink) out.link = await this.probeLinkBetween(c.source, c.target);
    out.fit = await this.readFit(c, prev?.fit ?? null, timeoutMs);
    return out;
  }

  // ───────────────────────────── the fit checks ─────────────────────────────

  /**
   * The host-only fit checks for a project move that carries databases (or no app at all): agent, engine, tools (`gpg` when a database's
   * backup is encrypted), and whether the target reaches the hub. Findings per server NAME; an offline server is left to its own blocker.
   */
  async hostFindings(source: Server, target: Server, needTools: readonly string[], opts: { fresh?: boolean } = {}): Promise<Array<{ server: string; findings: Array<{ code: string; details?: Record<string, unknown> }> }>> {
    const tools = [...new Set([...MOVE_EXTRA_TOOLS, ...needTools])];
    const [sp, tp] = await Promise.all([this.fitBase(source, tools, false, !!opts.fresh), this.fitBase(target, tools, true, !!opts.fresh)]);
    const fitFacts: FitFacts = {
      server: { source: this.fitServer(source), target: this.fitServer(target) },
      probe: { source: sp.probe, target: tp.probe },
      failed: { source: sp.failed, target: tp.failed },
      git: { state: "skipped" },
      needTools: { source: tools, target: tools },
      maxImageBytes: MAX_IMAGE_BYTES,
      carryRegistryImages: false,
      live: true,
    };
    const res = evaluateFit({ name: "", source: "IMAGE", prebuildEligible: false, pinSha: null, gitBranch: null, hasGitCredentials: false, registryRefs: [], localRefs: [], needsDns01: false }, fitFacts);
    const out: Array<{ server: string; findings: Array<{ code: string; details?: Record<string, unknown> }> }> = [];
    for (const side of ["source", "target"] as const) {
      const srv = side === "source" ? source : target;
      const findings: Array<{ code: string; details?: Record<string, unknown> }> = res.findings.filter((x) => x.kind === "blocker" && x.details?.side === side).map((x) => ({ code: x.code, details: x.details }));
      if (res.missingTools[side].length) findings.push({ code: "no_tool", details: { server: srv.name, side, tools: res.missingTools[side] } });
      if (findings.length) out.push({ server: srv.name, findings });
    }
    return out;
  }

  /**
   * Sizes (bytes) of docker volumes on the source, and what the target has free, for a project's aggregate disk check. It has its OWN
   * probe (move-preflight-probe.ts buildDiskProbeScript): nothing unrelated, such as the listening-port inventory, can invalidate it.
   * A volume that does not exist counts 0; one whose size could not be read is null (the caller says "unknown", never "fits"). Null = a probe failed.
   */
  async measureVolumes(source: Server, target: Server, names: string[], opts: { fresh?: boolean } = {}): Promise<{ sizes: Record<string, number | null>; targetDockerFreeBytes: number | null; targetStagingFreeBytes: number | null; sameDevice: boolean } | null> {
    const [sp, tp] = await Promise.all([this.diskProbe(source, names, !!opts.fresh), this.diskProbe(target, [], !!opts.fresh)]);
    if (!sp || !tp) return null;
    const sizes: Record<string, number | null> = {};
    for (const n of names) {
      const v = sp.vols[n];
      sizes[n] = !v || !v.exists ? 0 : v.kb == null ? null : v.kb * 1024;
    }
    const dock = tp.df[DOCKER_ROOT];
    const stage = tp.df[MOVE_STAGING_ROOT];
    return {
      sizes,
      targetDockerFreeBytes: dock?.availKb != null ? dock.availKb * 1024 : null,
      targetStagingFreeBytes: stage?.availKb != null ? stage.availKb * 1024 : null,
      // an unknown device id is sized as one shared disk (the stricter rule), as in the app preflight
      sameDevice: !stage?.dev || !dock?.dev || stage.dev === dock.dev,
    };
  }

  private diskProbe(srv: Server, names: string[], fresh: boolean): Promise<DiskProbe | null> {
    return this.memo(
      JSON.stringify(["disk", srv.id, names]),
      fresh,
      async () => {
        if (!this.agentWs.isOnline(srv.id) || !srv.capabilities.includes("backup")) return null;
        try {
          const r = await this.agentWs.sendCommand(srv.id, buildDiskProbeScript({ dockerVolumes: names }), "backup", MOVE_TIMEOUTS.probe);
          return r.exitCode === 0 ? parseDiskProbe(r.output, { dockerVolumes: names }) : null;
        } catch {
          return null;
        }
      },
      (v) => v !== null,
    );
  }

  private fitServer(s: Server): FitServer {
    return { id: s.id, name: s.name, online: this.agentWs.isOnline(s.id), agentVersion: s.agentVersion ?? null, arch: s.arch, dns01: !!s.dnsProvider && !!s.dnsCredsEnc, memBytes: s.memTotalBytes == null ? null : Number(s.memTotalBytes) };
  }

  /** The app's side of the fit facts: which images the target pulls, which are Tugra-owned, the commit the build would use. */
  private async fitApp(app: Application, liveMoveId?: string): Promise<FitApp> {
    const local = localImageRefsIn(app.image, app.composeFile);
    const text = app.source === "IMAGE" ? [app.image ?? ""] : app.source === "COMPOSE" ? [...(app.composeFile ?? "").matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)].map((m) => m[1]) : [];
    // a private-registry image needs its login (the deploy does it): not checkable anonymously; a variable cannot be resolved here
    const registryRefs = app.registryAuthEnc ? [] : [...new Set(text.filter((r) => !!r && !r.includes("$") && !r.startsWith("localhost/") && FIT_REF_RE.test(r)))].slice(0, 12);
    // The commit the BUILD uses: the very selection the move's own build makes (ApplicationsService.moveBuildPlan), not a copy of it
    const pin = app.source === "GIT" && this.apps ? (await this.apps.moveBuildPlan(app, liveMoveId ?? "preflight")).pin : null;
    const staged = pin ? stagedPrebuildVersion(pin.sha) : null;
    return {
      name: app.name,
      source: app.source,
      prebuildEligible: movePrebuildEligible(app),
      pinSha: pin?.sha ?? null,
      gitBranch: app.gitBranch,
      hasGitCredentials: !!app.gitTokenEnc || !!app.gitSourceId || !!app.gitSshKeyEnc,
      registryRefs,
      localRefs: local,
      needsDns01: app.certType === "le-dns" || app.dnsChallenge || [app.domain, ...(app.extraDomains ?? [])].some((d) => !!d && d.startsWith("*.")),
      stagedRef: staged ? runTag(app, staged) : null,
    };
  }

  private fitFacts(c: ReadCtx, read: FitRead | null, accepted?: FitFacts["acceptedImage"]): FitFacts & { app: FitApp } {
    // `git` is a build tool: asked about on every host for a Git-sourced app, REQUIRED only where the build happens (move-preflight-fit decides)
    const needGit = isGitSourced(c.app);
    return {
      app: c.fitApp,
      server: { source: this.fitServer(c.source), target: this.fitServer(c.target) },
      probe: read?.probe ?? { source: null, target: null },
      failed: read?.failed ?? { source: false, target: false },
      git: read?.git ?? { state: "skipped" },
      needTools: { source: needGit ? [...MOVE_EXTRA_TOOLS, "git"] : MOVE_EXTRA_TOOLS, target: needGit ? [...MOVE_EXTRA_TOOLS, "git"] : MOVE_EXTRA_TOOLS },
      maxImageBytes: MAX_IMAGE_BYTES,
      carryRegistryImages: false, // the move runner carries only Tugra-owned local images; flip when it also carries a registry image the registry stopped serving
      live: c.live,
      ...(accepted ? { acceptedImage: accepted } : {}),
    };
  }

  /** What the two hosts and the build source say about the move (see move-preflight-fit.ts); with `prev`, only the sides that failed. Never throws: a failed read is a flag the checks turn into a blocker. */
  private async readFit(c: ReadCtx, prev: FitRead | null, timeoutMs?: number): Promise<FitRead> {
    const { app, source, target, fitApp, live } = c;
    const needGit = isGitSourced(app);
    const srcTools = needGit ? [...MOVE_EXTRA_TOOLS, "git"] : [...MOVE_EXTRA_TOOLS];
    const dstTools = needGit ? [...MOVE_EXTRA_TOOLS, "git"] : [...MOVE_EXTRA_TOOLS];
    const hosts = [...new Set(fitApp.registryRefs.map(registryHostOf))];
    const srcExtra: ExtraProbe = live ? {} : { ...(fitApp.source === "GIT" && fitApp.prebuildEligible ? { runningContainer: runTag(app, "x").split(":")[0] } : {}), imageRefs: [...fitApp.localRefs, ...fitApp.registryRefs] };
    // in a live re-check the one thing asked of the target's images is the staged one: an image already there is adopted, nothing is built
    const dstExtra: ExtraProbe = live ? (fitApp.source === "GIT" && fitApp.prebuildEligible && fitApp.stagedRef ? { imageRefs: [fitApp.stagedRef] } : {}) : { registryRefs: fitApp.registryRefs, netHosts: hosts };
    const [sp, tp] = await Promise.all([
      prev && !transientRead(prev.probe.source, prev.failed.source, false) ? { probe: prev.probe.source, failed: false } : this.fitHost(source, srcTools, false, srcExtra, c.fresh, timeoutMs),
      prev && !transientRead(prev.probe.target, prev.failed.target, true) ? { probe: prev.probe.target, failed: false } : this.fitHost(target, dstTools, true, dstExtra, c.fresh, timeoutMs),
    ]);
    const out: FitRead = { probe: { source: sp.probe, target: tp.probe }, failed: { source: sp.failed, target: tp.failed }, git: prev?.git ?? { state: "skipped" } };
    if (!prev && !live && sp.probe && fitApp.source === "GIT" && fitApp.prebuildEligible) {
      // the build source is asked ONLY when the image does not travel, and on the host the strategy builds on (never the source of another CPU)
      const strategy = decideImageStrategy({ source: fitApp.source, prebuildEligible: true, running: sp.probe.running, sourceArch: hostArch(sp.probe, this.fitServer(source)), targetArch: hostArch(tp.probe, this.fitServer(target)), sourceMemBytes: source.memTotalBytes, targetMemBytes: target.memTotalBytes, maxImageBytes: MAX_IMAGE_BYTES });
      if (strategy.mode === "build") out.git = await this.gitCheck(app, strategy.buildHost === "source" ? source : target, fitApp);
    }
    return out;
  }

  /** The shared half of a host's fit read (engine, tools, hub reach): one command per (server, tools), shared by every app of a request. */
  private fitBase(srv: Server, tools: string[], hub: boolean, fresh: boolean, timeoutMs?: number): Promise<{ probe: FitProbe | null; failed: boolean }> {
    return this.memo(JSON.stringify(["fit", srv.id, tools, hub]), fresh, () => this.fitProbe(srv, { tools, ...(hub ? { hub: true } : {}) }, timeoutMs), (v) => v.probe !== null);
  }

  /** A host's whole fit read: the shared base plus what only this app asks (its running container, its images, its registries). */
  private async fitHost(srv: Server, tools: string[], hub: boolean, extra: ExtraProbe, fresh: boolean, timeoutMs?: number): Promise<{ probe: FitProbe | null; failed: boolean }> {
    const base = await this.fitBase(srv, tools, hub, fresh, timeoutMs);
    const asks = extra.runningContainer !== undefined || (extra.imageRefs?.length ?? 0) > 0 || (extra.registryRefs?.length ?? 0) > 0 || (extra.netHosts?.length ?? 0) > 0;
    if (!asks) return base;
    const more = await this.memo(JSON.stringify(["fitx", srv.id, extra]), fresh, () => this.fitProbe(srv, { tools: [], ...extra }, timeoutMs), (v) => v.probe !== null);
    if (!base.probe || !more.probe) return { probe: null, failed: base.failed || more.failed };
    return { probe: { ...base.probe, running: more.probe.running, images: more.probe.images, registry: more.probe.registry, net: { ...base.probe.net, ...more.probe.net } }, failed: false };
  }

  private async fitProbe(srv: Server, input: FitProbeInput, timeoutMs?: number): Promise<{ probe: FitProbe | null; failed: boolean }> {
    if (!this.agentWs.isOnline(srv.id) || !srv.capabilities.includes("backup")) return { probe: null, failed: false }; // reported as agent_offline_* / capability_missing
    try {
      const r = await this.agentWs.sendCommand(srv.id, buildFitProbeScript(input), "backup", timeoutMs ?? MOVE_TIMEOUTS.probe);
      if (r.exitCode !== 0) return { probe: null, failed: true };
      const parsed = parseFitProbe(r.output, input);
      return parsed ? { probe: parsed, failed: false } : { probe: null, failed: true };
    } catch {
      return { probe: null, failed: true };
    }
  }

  /** On the host that would build the app: is the branch still there, does the stored access work, is the commit it runs still in the history? */
  private async gitCheck(app: Application, host: Server, fitApp: FitApp): Promise<GitFit> {
    if (!app.gitUrl || !this.agentWs.isOnline(host.id) || !host.capabilities.includes("deploy")) return { state: "failed" };
    try {
      // the build's own resolution (ApplicationsService.toSpec + moveBuildScript): the app's credentials are read tolerantly (an unreadable blob is
      // "none"), and a linked git source's token then REPLACES the app's own; the app token is not even decrypted when a source supplies one
      const decrypt = (enc: string): string => this.crypto.decrypt(enc);
      const sourceToken = app.gitSourceId && this.gitSources ? await this.gitSources.cloneToken(app.gitSourceId, app.gitUrl) : null;
      const token = pickGitToken({ appToken: app.gitSourceId ? null : tolerantDecrypt(decrypt, app.gitTokenEnc), sourceToken, hasSource: !!app.gitSourceId });
      const sshKey = tolerantDecrypt(decrypt, app.gitSshKeyEnc);
      const script = buildGitCheckScript({ url: app.gitUrl, branch: app.gitBranch || "main", sha: fitApp.pinSha, token, sshKey });
      const r = await this.agentWs.sendCommand(host.id, script, "deploy", MOVE_TIMEOUTS.probe);
      const check = r.exitCode === 0 ? parseGitCheck(r.output) : null;
      return check ? { state: "read", check } : { state: "failed" };
    } catch {
      return { state: "failed" };
    }
  }

  /** Run the read-only probe on one host. `failed` = it was attempted and gave no usable result (fail closed). */
  private async probe(srv: Server, input: { dockerVolumes: string[]; hostPaths?: string[] }, timeoutMs?: number): Promise<{ probe: MoveProbe | null; failed: boolean }> {
    if (!this.agentWs.isOnline(srv.id)) return { probe: null, failed: false }; // reported as agent_offline_*
    if (!srv.capabilities.includes("backup")) return { probe: null, failed: false }; // reported as capability_missing
    try {
      const names = input.dockerVolumes;
      const hostPaths = (input.hostPaths ?? []).filter((h) => !/[\u0000-\u001f]/.test(h));
      const script = buildMoveProbeScript({ dockerVolumes: names, hostPaths });
      const r = await this.agentWs.sendCommand(srv.id, script, "backup", timeoutMs ?? MOVE_TIMEOUTS.probe);
      if (r.exitCode !== 0) return { probe: null, failed: true };
      const parsed = parseMoveProbe(r.output, { dockerVolumes: names, hostPaths });
      return parsed ? { probe: parsed, failed: false } : { probe: null, failed: true };
    } catch {
      return { probe: null, failed: true };
    }
  }

  /**
   * The optional link test: ONE real 16 MiB part through the same relay + send/recv scripts a move uses, measuring
   * throughput. A failure is `link_probe_failed` with a scrubbed hint (hub origin unreachable from an agent, a proxy
   * body limit, ...). It cannot detect a fronting proxy that caps bodies ABOVE 16 MiB — lower MOVE_PART_MIB for that.
   * Both hosts delete the probe file afterwards, success or not. Returns null when a side cannot take part at all
   * (the preflight already reports that as its own blocker).
   */
  async probeLinkBetween(source: Server, target: Server): Promise<{ ok: boolean; mbps: number | null; hint?: string } | null> {
    const usable = (s: Server): boolean => this.agentWs.isOnline(s.id) && this.agentWs.agentSupports(s.id, AGENT_FEATURE_HUB_ORIGIN_ENV) && s.capabilities.includes("backup");
    if (!usable(source) || !usable(target)) return null;
    const probeId = newLinkProbeId();
    const cleanup = (srv: Server): Promise<unknown> => this.agentWs.sendCommand(srv.id, buildMoveCleanupScript(probeId), "backup", MOVE_TIMEOUTS.drop).catch(() => undefined);
    try {
      const made = await this.agentWs.sendCommand(source.id, buildMoveLinkProbeFileScript(probeId), "backup", MOVE_TIMEOUTS.stat);
      const part = made.exitCode === 0 ? parseMovePart(made.output) : null;
      if (!part || part.size !== LINK_PROBE_BYTES) return { ok: false, mbps: null, hint: "could not create the probe file on the source" };
      const started = Date.now();
      let r = await this.transfers.transfer({ moveId: probeId, idx: 0, part: 0, size: part.size, sha256: part.sha256, srcServerId: source.id, dstServerId: target.id, maxTimeSec: 120, timeoutMs: 150_000 });
      for (let i = 0; i < 5 && !r.ok && r.busy; i++) {
        await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
        r = await this.transfers.transfer({ moveId: probeId, idx: 0, part: 0, size: part.size, sha256: part.sha256, srcServerId: source.id, dstServerId: target.id, maxTimeSec: 120, timeoutMs: 150_000 });
      }
      if (!r.ok) return { ok: false, mbps: null, hint: scrubMoveOutput(r.detail).slice(0, 300) };
      const seconds = Math.max((Date.now() - started) / 1000, 0.05);
      return { ok: true, mbps: Math.round(((part.size * 8) / 1e6 / seconds) * 10) / 10 };
    } catch (e) {
      return { ok: false, mbps: null, hint: scrubMoveOutput(e instanceof Error ? e.message : String(e)).slice(0, 300) };
    } finally {
      await Promise.all([cleanup(source), cleanup(target)]);
    }
  }

  private serverFacts(s: Server): MoveServerFacts {
    return {
      id: s.id,
      name: s.name,
      teamId: s.teamId,
      publicIp: s.publicIp,
      publicIpv6: s.publicIpv6,
      reportedIps: s.reportedIps ?? [],
      wildcardDomain: s.wildcardDomain,
      magicSuffix: s.magicSuffix,
      proxyBind: s.proxyBind,
      cpuCores: s.cpuCores,
      gpuInventory: s.gpuInventory,
      gpuCheckedAt: s.gpuCheckedAt,
      swarmRole: s.swarmRole,
      online: this.agentWs.isOnline(s.id),
      supportsOriginEnv: this.agentWs.agentSupports(s.id, AGENT_FEATURE_HUB_ORIGIN_ENV),
      grants: { deploy: s.capabilities.includes("deploy"), backup: s.capabilities.includes("backup") },
    };
  }

  /** Everything the pure assembly needs that comes from the database (and the agents' liveness). */
  async gatherFacts(app: Application, source: Server, target: Server, acks: Partial<MoveAckInput>, userId: string, excludeMoveId?: string, undo = false): Promise<PreflightFacts> {
    const [previews, dbLinkCount, rolloutActive, deployActive, active, activeOnServer, latest, targetApps, targetDbs, archives, backupRows, recentDeploys, domainRows, serviceDomainCount, callerIsOwner, importActive] = await Promise.all([
      this.prisma.application.findMany({ where: { parentAppId: app.id }, select: { prNumber: true } }),
      this.prisma.appDatabaseLink.count({ where: { appId: app.id } }),
      this.prisma.rolloutTarget.count({ where: { kind: "app_deploy", resourceId: app.id, active: true } }),
      // Before the move exists (preflight, start) a QUEUED or RUNNING deploy blocks. The runner's PRECHECK re-run
      // (excludeMoveId set) is inside the live move, where claimNext already holds every queued non-move deploy until the
      // move ends: only one that is RUNNING right now is a conflict, a queued one simply waits (as the CHANGELOG says).
      this.prisma.deployment.count({
        where: { appId: app.id, status: excludeMoveId ? "RUNNING" : { in: ["QUEUED", "RUNNING"] }, AND: [NOT_AT_GATE], OR: [{ idempotencyKey: null }, { NOT: { idempotencyKey: { startsWith: "move:" } } }] },
      }),
      this.prisma.appMove.findFirst({ where: { appId: app.id, phase: { notIn: APP_MOVE_TERMINAL }, ...(excludeMoveId ? { id: { not: excludeMoveId } } : {}) }, select: { id: true } }),
      this.prisma.appMove.findFirst({
        where: {
          appId: { not: app.id },
          phase: { notIn: APP_MOVE_TERMINAL },
          OR: [{ sourceServerId: { in: [source.id, target.id] } }, { targetServerId: { in: [source.id, target.id] } }],
        },
        select: { id: true },
      }),
      this.prisma.appMove.findFirst({ where: { appId: app.id, ...(excludeMoveId ? { id: { not: excludeMoveId } } : {}) }, orderBy: { createdAt: "desc" }, select: { phase: true, sourcePurgedAt: true, targetPurgedAt: true } }),
      this.prisma.application.findMany({
        where: { serverId: target.id },
        select: { id: true, teamId: true, hostPort: true, portMappings: true, extraPorts: true, containerAlias: true, networkAliases: true, networks: true, domain: true },
      }),
      this.prisma.database.findMany({ where: { serverId: target.id }, select: { hostPort: true } }),
      this.prisma.appMove.findMany({ where: { appId: app.id, sourceServerId: target.id, phase: "COMPLETED", sourcePurgedAt: null }, select: { volumes: true } }),
      this.prisma.volumeBackup.findMany({ where: { appId: app.id, status: "SUCCESS" }, select: { destinationId: true } }),
      this.prisma.deployment.findMany({ where: { appId: app.id, status: "SUCCESS" }, orderBy: { createdAt: "desc" }, take: 5, select: { durationMs: true } }),
      this.prisma.domain.count({ where: { applicationId: app.id } }),
      this.prisma.appServiceDomain.count({ where: { applicationId: app.id } }),
      this.isInstanceOwner(userId),
      this.importActiveFor(app.id),
    ]);

    // Other apps on the target: alias / network collisions and reserved ports.
    const others = targetApps.filter((a) => a.id !== app.id);
    const otherContainerAliases = new Set(others.map((a) => a.containerAlias).filter((x): x is string => !!x));
    const otherNetworkAliases = new Set(others.flatMap((a) => a.networkAliases));
    // (serverId, containerAlias) is unique, and an alias must not equal another app's network alias either way.
    const aliasConflict =
      (!!app.containerAlias && (otherContainerAliases.has(app.containerAlias) || otherNetworkAliases.has(app.containerAlias))) ||
      app.networkAliases.some((a) => otherContainerAliases.has(a));
    const networkAliasConflict =
      app.networkAliases.some((a) => otherNetworkAliases.has(a)) ||
      (app.networks.length > 0 && others.some((o) => o.teamId !== app.teamId && o.networks.some((n) => app.networks.includes(n))));
    // an undo brings the app back to where it already ran with these names, and must not be stopped halfway
    const optionNamesTaken =
      !undo && !callerIsOwner && !app.allowPrivilegedDockerOptions && (await namesTakenOn(this.prisma, { serverId: target.id, teamId: app.teamId, environmentId: app.environmentId }, app.dockerOptions));
    const reserved = collectReservedPorts(targetApps, targetDbs, app.id);

    // LOCAL backups: no destination, or one on the server's own disk.
    const destIds = [...new Set(backupRows.map((b) => b.destinationId).filter((x): x is string => !!x))];
    const dests = destIds.length ? await this.prisma.backupDestination.findMany({ where: { id: { in: destIds } }, select: { id: true, type: true } }) : [];
    const offServer = new Set(dests.filter((d) => isOffServerType(d.type)).map((d) => d.id));
    const localBackupCount = backupRows.filter((b) => !b.destinationId || !offServer.has(b.destinationId)).length;

    const priorArchiveDockerNames = archives.flatMap((m) => asArray<{ dockerName?: unknown }>(m.volumes).map((v) => v.dockerName).filter((x): x is string => typeof x === "string"));

    const appFacts: MoveAppFacts = {
      id: app.id,
      name: app.name,
      teamId: app.teamId,
      source: app.source,
      serverId: app.serverId,
      status: app.status,
      clusterId: app.clusterId,
      isPreview: app.isPreview,
      adoptedCompose: adoptedCompose(app) !== null,
      ...(isDockerfileApp(app) ? { dockerfileApp: true } : {}),
      dbNetwork: !!app.dbNetwork,
      hostPort: app.hostPort,
      extraPorts: parseExtraPorts(app.extraPorts),
      extraPortIps: (Array.isArray(app.extraPorts) ? (app.extraPorts as { hostIp?: unknown }[]) : []).map((p) => p?.hostIp).filter((ip): ip is string => typeof ip === "string" && ip.length > 0),
      portMappings: asArray<{ hostPort?: unknown }>(app.portMappings).filter((m) => m && typeof m.hostPort === "number") as { hostPort: number }[],
      containerAlias: app.containerAlias,
      networkAliases: app.networkAliases,
      volumes: asArray<{ name: string; path: string }>(app.volumes).filter((v) => v && typeof v.name === "string"),
      composeFile: app.composeFile,
      configMounts: app.configMounts,
      isTemplate: !!app.templateSlug,
      hostMounts: app.hostMounts,
      gpus: app.gpus,
      cpusetCpus: app.cpusetCpus,
      allowPrivilegedDockerOptions: !!app.allowPrivilegedDockerOptions,
      dockerOptions: app.dockerOptions,
      domain: app.domain,
      domainKind: app.domainKind,
      certType: app.certType,
      tunnelExposed: app.tunnelExposed,
      cloudflareLock: hasCloudflareLock(app.ipAllowlist),
      hasCustomCert: !!app.certPem,
      pushToRegistry: !!app.pushToRegistry,
      buildServerId: app.buildServerId,
      hasCustomDomains: (app.extraDomains ?? []).length > 0 || serviceDomainCount > 0 || domainRows > 0,
      envKeysReferencingOldHost: this.envKeysReferencing(app, source),
      localBackupCount,
      recentDeployMs: recentDeploys.map((d) => d.durationMs).filter((x): x is number => typeof x === "number"),
    };
    return {
      app: appFacts,
      source: this.serverFacts(source),
      target: this.serverFacts(target),
      db: {
        previewPrs: previews.map((p) => p.prNumber).filter((n): n is number => typeof n === "number"),
        dbLinkCount,
        rolloutActive: rolloutActive > 0,
        deployActive: deployActive > 0,
        moveActive: !!active,
        moveActiveOnServer: !!activeOnServer,
        needsAttention: latest?.phase === "FAILED" && !latest.sourcePurgedAt && !latest.targetPurgedAt,
        importActive,
        aliasConflict,
        networkAliasConflict,
        optionNamesTaken,
        targetReservedPorts: [...reserved],
        priorArchiveDockerNames,
        targetHasDomainApps: others.some((o) => !!o.domain),
        buildServerOnline: app.buildServerId && app.buildServerId !== app.serverId ? this.agentWs.isOnline(app.buildServerId) : null,
      } satisfies MoveDbFacts,
      callerIsOwner,
      acks,
      ...((acks as { dbNetworkCarried?: unknown }).dbNetworkCarried === true ? { dbNetworkCarried: true } : {}),
      sourceProbe: null,
      targetProbe: null,
      probeFailed: { source: false, target: false },
      link: null,
      partBytes: partBytesFromEnv(String(this.config.get("MOVE_PART_MIB") ?? "")),
      hostPortRange: { min: Number(this.config.get("TUGRA_HOSTPORT_MIN") ?? 20000), max: Number(this.config.get("TUGRA_HOSTPORT_MAX") ?? 45000) },
      defaultMagicSuffix: String(this.config.get("MAGIC_DOMAIN_SUFFIX") ?? process.env.MAGIC_DOMAIN_SUFFIX ?? "sslip.io"),
    };
  }

  /**
   * Is a migration import (BulkOperation kind "import") still working on this app? The app is one of the op's DONE app
   * tasks, the op was neither cancelled nor rolled back, and the op can still write: a task not yet finished
   * (PENDING / RUNNING / AWAITING_CUTOVER) or a live migration token (an untrusted source host may still stream volume data
   * into the app's destination volumes - data that would vanish, or 409, once the app is on another server).
   */
  private async importActiveFor(appId: string): Promise<boolean> {
    const rows = await this.prisma.bulkTask.findMany({
      where: { kind: "app", resourceType: "application", resourceId: appId, status: "DONE", operation: { kind: "import", cancelRequestedAt: null } },
      select: { operation: { select: { meta: true, migrationTokenHash: true, migrationTokenExpiresAt: true, tasks: { select: { status: true } } } } },
    });
    const now = Date.now();
    return rows.some(({ operation: op }) => {
      const meta = typeof op.meta === "object" && op.meta ? (op.meta as { rolledBackAt?: string }) : {};
      if (meta.rolledBackAt) return false;
      const unfinished = op.tasks.some((t) => t.status === "PENDING" || t.status === "RUNNING" || t.status === "AWAITING_CUTOVER");
      const tokenLive = !!op.migrationTokenHash && !!op.migrationTokenExpiresAt && op.migrationTokenExpiresAt.getTime() > now;
      return unfinished || tokenLive;
    });
  }

  /** Env var NAMES whose value mentions the source server's address or the app's magic domain. Values never leave. */
  private envKeysReferencing(app: Application, source: Server): string[] {
    let env: Record<string, string> = {};
    try {
      env = app.envEnc ? (JSON.parse(this.crypto.decrypt(app.envEnc)) as Record<string, string>) : ((app.env as Record<string, string>) ?? {});
    } catch {
      return [];
    }
    const needles = [source.publicIp, source.publicIpv6, app.domainKind === "magic" ? app.domain : null].filter((x): x is string => !!x);
    if (!needles.length) return [];
    return Object.entries(env)
      .filter(([, v]) => typeof v === "string" && needles.some((n) => v.includes(n)))
      .map(([k]) => k)
      .sort();
  }
}

/** What only this app asks of a host beyond the shared base read. */
type ExtraProbe = Pick<FitProbeInput, "runningContainer" | "imageRefs" | "registryRefs" | "netHosts">;

interface FitRead {
  probe: { source: FitProbe | null; target: FitProbe | null };
  failed: { source: boolean; target: boolean };
  git: GitFit;
}

/** Everything the agents said for one app and one pair of servers (the part of a preflight that costs round trips). */
interface HostReads {
  sourceProbe: MoveProbe | null;
  targetProbe: MoveProbe | null;
  probeFailed: { source: boolean; target: boolean };
  link: { ok: boolean; mbps: number | null; hint?: string } | null;
  fit: FitRead | null;
}

/** Everything one app's host reads depend on. */
interface ReadCtx {
  app: Application;
  source: Server;
  target: Server;
  fitApp: FitApp;
  names: string[];
  hostPaths: string[];
  credRev: string;
  cheap: boolean;
  live: boolean;
  moveId?: string;
  probeLink: boolean;
  fresh: boolean;
}

/** What a live re-check needs to know about its move row. */
interface MoveState {
  accepted: FitFacts["acceptedImage"] | undefined;
  cancelRequested: boolean;
  deadlineAt: Date | null;
  terminal: boolean;
}

/** Did this side's fit read fail, or answer with something a second look may change (no engine version, a dropped hub curl)? Only these are read again. */
function transientRead(p: FitProbe | null, failed: boolean, target: boolean): boolean {
  return failed || (!!p && (p.docker === null || (target && !!p.net.hub && p.net.hub.curlExit !== 0)));
}

/** Is a read worth remembering? Only a complete one: a failed read, an offline host or an unparsed answer is asked again next time. */
function usableReads(r: HostReads): boolean {
  const fitOk = !!r.fit && !!r.fit.probe.source && !!r.fit.probe.target && r.fit.git.state !== "failed";
  return !!r.sourceProbe && !!r.targetProbe && !r.probeFailed.source && !r.probeFailed.target && fitOk;
}

/** A live re-check reads a hard prerequisite up to this many times before it may end the move. */
const LIVE_ATTEMPTS = 3;

/** Failures that say "the read did not work" rather than "the host is not fit": worth another look in a live re-check. */
function isTransientBlocker(b: { code: string; details?: Record<string, unknown> }): boolean {
  if (b.code === "fit_probe_failed" || b.code === "probe_failed" || b.code === "link_probe_failed") return true;
  if (b.code === "target_unreachable") return b.details?.target === "hub";
  if (b.code === "docker_too_old") return b.details?.version === "unknown";
  return false;
}
