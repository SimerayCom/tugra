import { z } from "zod";
import * as dto from "../../applications/dto";
import { storedExtraPorts } from "../../applications/extra-ports";
import { normalizeTags } from "../../common/tags";
import { cleanGitUrl } from "../../deploy/git-url";
import { normalizeAopCa } from "../../deploy/origin-lock-labels";
import { validateHostMounts } from "../../deploy/docker-options-safety";
import { ScanRuleSchema } from "../../deploy-gates/scan/rule";
import { GateSettingsSchema, NO_GATE, TEST_WAIT_MIN } from "../../deploy-gates/settings";
import { SetGitReportSchema } from "../../git-sources/commit-status/commit-status.service";
import { ComposeDumpsSchema } from "../../volume-backups/compose-dumps";
import { VolumeBackupConfigSchema } from "../../volume-backups/dto";
import { ordered, unset, type Obj } from "../export/blueprint";
import { PlanProblem, step, type Kind, type Next, type PlanContext, type PlanNote, type Step } from "./settle";
import { APP_LEAVES, isObj } from "./values";

const GIT = ["GIT"];
const COMPOSE = ["COMPOSE"];
const NOT_COMPOSE = ["IMAGE", "GIT"];

/** What was taken away reads as an empty list. */
const list = (v: unknown): unknown => v ?? [];
/** `undefined` = keep, `null` = take away. */
const only = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const named = (next: Next, path: string, id: (name: string) => string): string | null | undefined => {
  const v = next.changed(path);
  return v === undefined || v === null ? v : id(String(v));
};

const TagsSchema = z.array(z.string().max(40)).max(50);
const FilesSchema = z.array(z.object({ serviceName: z.string().min(1).max(200), target: z.string().min(1).max(4096), content: z.string().max(256 * 1024), mode: z.string().max(5).optional() }));

/** A setting of one build type goes in when that type is chosen, and when the file changes it: then the check says why it does not fit. */
const ofType = (next: Next, type: string, path: string): unknown => (next("build.type") === type ? next(path) : (next.changed(path) ?? undefined));

/** The writes of an app, in the order in which one may need another: where it comes from, how it is built, how it runs, where it is reached. */
const STEPS: Step[] = [
  step(["description"], dto.SetDescriptionSchema, (n) => ({ description: n.changed("description") }), (s, u, id, i) => s.apps.setDescription(u, id, i.description)),
  step(["tags"], TagsSchema, (n) => list(n("tags")), (s, u, id, i) => s.apps.setTags(u, id, i)),
  step(["icon"], dto.SetIconKeySchema, (n) => ({ iconKey: n.changed("icon") }), (s, u, id, i) => s.apps.setIconKey(u, id, i.iconKey)),

  step(
    ["source.image", "source.repository", "source.branch", "source.commit", "source.gitSource", "compose.path"],
    dto.SetSourceSchema,
    (n, ctx) => only({ image: n.changed("source.image"), gitUrl: n.changed("source.repository"), gitBranch: n.changed("source.branch"), gitCommit: n.changed("source.commit"), gitSourceId: named(n, "source.gitSource", (x) => ctx.idOf("gitSource", x)), composePath: n.changed("compose.path") }),
    (s, u, id, i) => s.apps.setSource(u, id, i),
  ),
  step(["source.submodules"], dto.SetSourceSchema, (n) => ({ gitSubmodules: n.changed("source.submodules") }), (s, u, id, i) => s.apps.setSource(u, id, i), { only: COMPOSE }),
  step(["source.checkForImageUpdates"], dto.SetImageUpdateCheckSchema, (n) => ({ enabled: n("source.checkForImageUpdates") }), (s, u, id, i) => s.apps.setImageUpdateCheck(u, id, i.enabled), { only: ["IMAGE"] }),
  step(
    [
      "build.type", "build.dockerfilePath", "build.dockerfile", "build.target", "build.directory", "build.command", "build.outputDirectory", "build.nixpacksInstallCommand", "build.nixpacksBuildCommand",
      "build.nixpacksStartCommand", "build.withoutCache", "build.variablesAsArguments", "build.sourceCommit", "source.submodules", "source.lfs", "source.shallowClone",
    ],
    dto.SetBuildSchema,
    // every write replaces the settings of the build type, so what the file does not name goes along as it is stored
    (n) => {
      // leaving the Dockerfile drops what only it uses; no file could bring the secrets back
      if (n.changed("build.type") !== undefined && n("build.type") !== "DOCKERFILE" && (n("build.secrets") !== undefined || n("build.dockerfile") !== undefined)) throw new PlanProblem("by_hand");
      return only({
        buildType: n("build.type"),
        baseDirectory: n("build.directory"),
        dockerfilePath: ofType(n, "DOCKERFILE", "build.dockerfilePath"),
        inlineDockerfile: ofType(n, "DOCKERFILE", "build.dockerfile"),
        dockerBuildTarget: ofType(n, "DOCKERFILE", "build.target"),
        buildCommand: ofType(n, "STATIC", "build.command"),
        outputDir: ofType(n, "STATIC", "build.outputDirectory"),
        nixpacksInstallCmd: ofType(n, "NIXPACKS", "build.nixpacksInstallCommand"),
        nixpacksBuildCmd: ofType(n, "NIXPACKS", "build.nixpacksBuildCommand"),
        nixpacksStartCmd: ofType(n, "NIXPACKS", "build.nixpacksStartCommand"),
        disableBuildCache: n.changed("build.withoutCache"),
        injectEnvAsBuildArgs: n.changed("build.variablesAsArguments"),
        sourceCommitMode: n.changed("build.sourceCommit"),
        gitSubmodules: n.changed("source.submodules"),
        gitLfs: n.changed("source.lfs"),
        gitShallowClone: n.changed("source.shallowClone"),
      });
    },
    (s, u, id, i) => s.apps.setBuild(u, id, i),
    { only: GIT },
  ),
  step(
    ["build.registry", "build.pushToRegistry", "build.pushAs", "build.pushTag", "buildServer"],
    dto.SetBuildConfigSchema,
    (n, ctx) => only({ registryId: named(n, "build.registry", (x) => ctx.idOf("registry", x)), pushToRegistry: n.changed("build.pushToRegistry"), pushImageName: n.changed("build.pushAs"), pushImageTag: n.changed("build.pushTag"), buildServerId: named(n, "buildServer", (x) => ctx.idOf("server", x)) }),
    (s, u, id, i) => s.apps.setBuildConfig(u, id, i),
  ),
  step(["source.watchPaths"], dto.SetWatchPathsSchema, (n) => ({ watchPaths: list(n("source.watchPaths")) }), (s, u, id, i) => s.apps.setWatchPaths(u, id, i.watchPaths)),
  step(["source.deployOnPush"], dto.SetAutoDeploySchema, (n) => ({ enabled: n("source.deployOnPush") }), (s, u, id, i) => s.apps.setAutoDeploy(u, id, i.enabled)),
  step(["source.skipUnchangedPush"], dto.SetAutoDeploySchema, (n) => ({ enabled: n("source.skipUnchangedPush") }), (s, u, id, i) => s.apps.setSkipUnchangedPush(u, id, i.enabled)),
  step(["source.waitForChecks"], dto.SetAutoDeploySchema, (n) => ({ enabled: n("source.waitForChecks") }), (s, u, id, i) => s.checks.set(u, id, i.enabled)),
  step(["source.reportDeployments", "source.serverKind"], SetGitReportSchema, (n) => only({ enabled: n("source.reportDeployments") ?? false, provider: n.changed("source.serverKind") }), (s, u, id, i) => s.reports.set(u, id, i)),

  step(["compose.file"], dto.SetComposeFileSchema, (n) => ({ composeFile: n("compose.file") }), (s, u, id, i) => s.apps.setComposeFile(u, id, i.composeFile), { only: COMPOSE }),
  step(["compose.dumps"], ComposeDumpsSchema, (n) => list(n("compose.dumps")), (s, u, id, i) => s.volumeBackups.setComposeDumps(u, id, i), { only: COMPOSE }),
  step(["compose.networks"], dto.SetComposeNetworksSchema, (n) => ({ networks: list(n("compose.networks")) }), (s, u, id, i) => s.apps.setComposeNetworks(u, id, i.networks), { only: COMPOSE }),
  {
    paths: ["run.files"],
    only: COMPOSE,
    prepare: (n) => {
      const files = FilesSchema.parse(list(n("run.files")));
      return async (s, u, id) => {
        const has = new Map((await s.apps.listConfigMounts(u, id)).map((f) => [`${f.serviceName}:${f.target}`, f]));
        if (!has.size) return s.apps.setConfigMountsForImport(u, id, files);
        const edited = files.filter((f) => has.get(`${f.serviceName}:${f.target}`)?.content !== f.content);
        // an app that has files keeps their list: only what is in them can be written, and a file is found by its path alone
        const paths = [...has.values()].map((f) => f.target);
        if (edited.some((f) => !has.has(`${f.serviceName}:${f.target}`) || paths.filter((t) => t === f.target).length > 1)) throw new PlanProblem("by_hand", "run.files");
        for (const f of edited) await s.apps.setConfigMountContent(u, id, f.target, dto.SetConfigMountContentSchema.parse({ target: f.target, content: f.content }).content);
      };
    },
  },

  step(["network.port"], dto.SetContainerPortSchema, (n) => ({ containerPort: n("network.port") }), (s, u, id, i) => s.apps.setContainerPort(u, id, i.containerPort), { only: NOT_COMPOSE }),
  step(["network.hostPortLoopback"], dto.SetHostPortBindSchema, (n) => ({ bind: n("network.hostPortLoopback") === true ? "loopback" : "public" }), (s, u, id, i) => s.apps.setHostPortBind(u, id, i.bind), { only: NOT_COMPOSE }),
  step(["run.entrypoint", "run.command"], dto.SetContainerCommandSchema, (n) => ({ containerEntrypoint: n("run.entrypoint") ?? null, containerCommand: n("run.command") ?? null }), (s, u, id, i) => s.apps.setContainerCommand(u, id, i)),
  step(["run.dockerOptions"], dto.SetDockerOptionsSchema, (n) => ({ dockerOptions: n.changed("run.dockerOptions") }), (s, u, id, i) => s.apps.setDockerOptions(u, id, i.dockerOptions)),
  step(["run.labels"], dto.SetCustomLabelsSchema, (n) => ({ labels: n("run.labels") ?? {} }), (s, u, id, i) => s.apps.setCustomLabels(u, id, i), { only: NOT_COMPOSE }),
  step(["run.restart", "run.restartMaxRetries"], dto.SetRestartPolicySchema, (n) => only({ restartPolicy: n("run.restart") ?? null, maxRetries: n.changed("run.restartMaxRetries") }), (s, u, id, i) => s.apps.setRestartPolicy(u, id, i.restartPolicy, i.maxRetries)),
  step(["run.readOnlyFilesystem", "run.writablePaths"], dto.SetReadOnlyRootfsSchema, (n) => ({ enabled: n("run.readOnlyFilesystem") ?? false, writablePaths: list(n("run.writablePaths")) }), (s, u, id, i) => s.apps.setReadOnlyRootfs(u, id, i.enabled, i.writablePaths)),
  step(["run.proxyAddressVariable"], dto.SetAutoDeploySchema, (n) => ({ enabled: n("run.proxyAddressVariable") }), (s, u, id, i) => s.apps.setProxyCidrEnv(u, id, i.enabled)),
  step(["run.volumes"], dto.SetVolumesSchema, (n) => ({ volumes: list(n("run.volumes")) }), (s, u, id, i) => s.apps.setVolumes(u, id, i.volumes)),
  step(["run.serverFolders"], dto.SetHostMountsSchema, (n) => ({ hostMounts: list(n("run.serverFolders")) }), (s, u, id, i) => s.apps.setHostMounts(u, id, i.hostMounts)),
  step(
    ["limits.memoryMb", "limits.cpus", "limits.reserveMemoryMb", "limits.reserveCpus", "limits.memorySwapMb", "limits.pids", "limits.shmSizeMb", "limits.cpuShares", "limits.cpuSet", "limits.gpus", "deploy.timeoutSeconds"],
    dto.SetLimitsSchema,
    (n) =>
      only({
        memoryMb: n.changed("limits.memoryMb"), cpus: n.changed("limits.cpus"), reserveMemoryMb: n.changed("limits.reserveMemoryMb"), reserveCpus: n.changed("limits.reserveCpus"), memorySwapMb: n.changed("limits.memorySwapMb"),
        pidsLimit: n.changed("limits.pids"), shmSizeMb: n.changed("limits.shmSizeMb"), cpuShares: n.changed("limits.cpuShares"), cpusetCpus: n.changed("limits.cpuSet"), gpus: n.changed("limits.gpus"), deployTimeoutSec: n.changed("deploy.timeoutSeconds"),
      }),
    (s, u, id, i) => s.apps.setLimits(u, id, i),
  ),
  step(
    ["health.type", "health.command", "health.path", "health.port", "health.method", "health.scheme", "health.responseText", "health.expectedStatus", "health.intervalSeconds", "health.timeoutSeconds", "health.retries", "health.startPeriodSeconds"],
    dto.SetHealthCheckSchema,
    (n) => {
      const type = n("health.type");
      const command = n.changed("health.command");
      if (typeof command === "string" && !takesCommand(type)) throw new PlanProblem("not_for_this", "health.command");
      return only({
        // a command is written together with the type it belongs to, and "automatic" is what takes it away
        ...(type === "CMD" || typeof command === "string" ? { type: type ?? "CMD", command: n("health.command") } : { type: command === null && takesCommand(type) ? null : n.changed("health.type") }),
        path: n.changed("health.path"), port: n.changed("health.port"), method: n.changed("health.method"), scheme: n.changed("health.scheme"), responseText: n.changed("health.responseText"), expectedStatus: n.changed("health.expectedStatus"),
        interval: n.changed("health.intervalSeconds"), timeout: n.changed("health.timeoutSeconds"), retries: n.changed("health.retries"), startPeriod: n.changed("health.startPeriodSeconds"),
      });
    },
    (s, u, id, i) => s.apps.setHealthCheck(u, id, i),
  ),
  step(
    ["deploy.strategy", "deploy.rollbackOnFailure", "deploy.imagesToKeep", "deploy.watchSeconds", "deploy.drainSeconds", "run.stopGraceSeconds"],
    dto.SetDeploySettingsSchema,
    (n) =>
      only({
        deployStrategy: n.changed("deploy.strategy"), rollbackOnFailure: n.changed("deploy.rollbackOnFailure"), imagesToKeep: n.changed("deploy.imagesToKeep"), postCutoverSoakSec: n.changed("deploy.watchSeconds"), drainSec: n.changed("deploy.drainSeconds"),
        stopGracePeriodSec: n.changed("run.stopGraceSeconds"),
      }),
    (s, u, id, i) => s.apps.setDeploySettings(u, id, i),
  ),
  step(
    ["deploy.before", "deploy.after", "compose.hookService"],
    dto.SetDeployHooksSchema,
    (n) => {
      if (typeof n.changed("compose.hookService") === "string" && n("deploy.before") === undefined && n("deploy.after") === undefined) throw new PlanProblem("not_for_this", "compose.hookService");
      return only({ preDeployCommand: n("deploy.before") ?? null, postDeployCommand: n("deploy.after") ?? null, composeHookService: n("compose.hookService") });
    },
    (s, u, id, i) => s.apps.setDeployHooks(u, id, i.preDeployCommand, i.postDeployCommand, i.composeHookService),
  ),
  step(
    ["deploy.gate"],
    GateSettingsSchema,
    (n, ctx) => {
      const g = n("deploy.gate");
      if (g === undefined) return NO_GATE;
      if (!isObj(g)) return g;
      // a name it does not know would be dropped without a word, and show as a difference for ever
      if (hasOther(g, GATE_NAMES) || (isObj(g.scan) && hasOther(g.scan, SCAN_NAMES))) throw new PlanProblem("unknown", "deploy.gate");
      return only({ approval: g.approval, testProfileId: g.tests === undefined ? null : ctx.idOf("testProfile", String(g.tests)), testWaitMin: g.testWaitMinutes, whenUnknown: g.withoutResult, freezes: g.freezes, scan: isObj(g.scan) ? scanInput(g.scan) : g.scan });
    },
    (s, u, id, i) => s.gates.set(u, id, i),
  ),

  step(["network.extraPorts"], dto.SetExtraPortsSchema, (n) => ({ ports: list(n("network.extraPorts")) }), (s, u, id, i) => s.apps.setExtraPorts(u, id, i.ports), { only: NOT_COMPOSE }),
  step(["network.networks", "network.name"], dto.SetNetworksSchema, (n) => only({ networks: n.changed("network.networks") === undefined ? undefined : list(n.changed("network.networks")), containerAlias: n.changed("network.name") }), (s, u, id, i) => s.apps.setNetworks(u, id, i)),
  step(["network.aliases"], dto.SetNetworkAliasesSchema, (n) => ({ aliases: list(n("network.aliases")) }), (s, u, id, i) => s.apps.setNetworkAliases(u, id, i.aliases)),
  step(["network.databaseNetwork"], dto.SetAutoDeploySchema, (n) => ({ enabled: n("network.databaseNetwork") }), (s, u, id, i) => s.apps.setDbNetwork(u, id, i.enabled)),
  step(["cluster", "replicas"], dto.SetClusterConfigSchema, (n, ctx) => only({ clusterId: named(n, "cluster", (x) => ctx.idOf("cluster", x)), replicas: n.changed("replicas") }), (s, u, id, i) => s.apps.setClusterConfig(u, id, i), { whileNew: true }),
  step(["placement"], dto.SetPlacementSchema, (n) => n("placement") ?? { constraints: [], spreadLabelKey: null }, (s, u, id, i) => s.apps.setPlacement(u, id, i)),

  step(
    ["domains.expose", "domains.host"],
    dto.ExposeSchema,
    (n) => {
      // every write of the address drops an uploaded certificate with its key
      if (n("domains.certificate") === "custom") throw new PlanProblem("by_hand");
      const domain = n("domains.host");
      const mode = n("domains.expose");
      if (domain !== undefined && n.changed("domains.host") === undefined && mode !== "custom") throw new z.ZodError([{ code: "custom", path: [], message: "the app has an address of its own; `host: null` takes it away", input: undefined }]);
      return domain !== undefined ? { mode: "custom", domain } : { mode: mode === "custom" ? "none" : mode };
    },
    (s, u, id, i) => s.apps.expose(u, id, i),
  ),
  step(["domains.more"], dto.SetExtraDomainsSchema, (n) => ({ domains: list(n("domains.more")) }), (s, u, id, i) => s.apps.setExtraDomains(u, id, i.domains)),
  step(
    ["domains.services"],
    dto.SetServiceDomainsSchema,
    (n) => ({ domains: (list(n("domains.services")) as unknown[]).map((d) => (isObj(d) ? { service: d.service, hostname: d.host, port: d.port } : d)) }),
    (s, u, id, i) => s.apps.setServiceDomains(u, id, i.domains),
    { only: COMPOSE },
  ),
  step(
    ["domains.dnsChallenge", "domains.redirect", "domains.pathPrefix", "domains.stripPrefix", "domains.securityHeaders", "domains.compress", "domains.rateLimit", "domains.allowedAddresses", "domains.forwardAuth", "domains.originPull", "domains.originPullCa"],
    dto.SetDomainOptionsSchema,
    (n) =>
      only({
        dnsChallenge: n.changed("domains.dnsChallenge"), domainRedirect: n.changed("domains.redirect"), pathPrefix: n.changed("domains.pathPrefix"), stripPrefix: n.changed("domains.stripPrefix"), securityHeaders: n.changed("domains.securityHeaders"),
        gzip: n.changed("domains.compress"), rateLimit: n.changed("domains.rateLimit"), ipAllowlist: n.changed("domains.allowedAddresses") === undefined ? undefined : list(n.changed("domains.allowedAddresses")), forwardAuth: n.changed("domains.forwardAuth"),
        cloudflareAop: n.changed("domains.originPull"), cloudflareAopCa: n.changed("domains.originPullCa"),
      }),
    (s, u, id, i) => s.apps.setDomainOptions(u, id, i),
  ),
  step(["domains.redirects"], dto.SetRedirectsSchema, (n) => ({ redirects: list(n("domains.redirects")) }), (s, u, id, i) => s.apps.setRedirects(u, id, i.redirects)),

  step(
    ["previews.enabled", "previews.limit", "previews.hours", "previews.labels", "previews.withoutVariables"],
    dto.PreviewConfigSchema,
    (n) => {
      const names = n.changed("previews.withoutVariables");
      const labels = n.changed("previews.labels");
      return only({ enabled: n("previews.enabled") ?? false, limit: n.changed("previews.limit"), ttlHours: n.changed("previews.hours"), labels: labels === undefined ? undefined : list(labels), excludeEnvKeys: names === undefined ? undefined : list(names) });
    },
    (s, u, id, i) => s.apps.setPreviewEnabled(u, id, i.enabled, i.excludeEnvKeys, i.limit, { ttlHours: i.ttlHours, labels: i.labels }),
  ),
  step(
    ["volumeBackups.enabled", "volumeBackups.everyHours", "volumeBackups.schedule", "volumeBackups.keep", "volumeBackups.keepDays", "volumeBackups.maxSizeGb", "volumeBackups.destination", "volumeBackups.during"],
    VolumeBackupConfigSchema,
    (n, ctx) =>
      only({
        enabled: n("volumeBackups.enabled") ?? false,
        intervalHours: n("volumeBackups.everyHours"), // left out it would be cleared
        cron: n.changed("volumeBackups.schedule"), retention: n.changed("volumeBackups.keep"), retentionDays: n.changed("volumeBackups.keepDays"), maxSizeGb: n.changed("volumeBackups.maxSizeGb"),
        destinationId: named(n, "volumeBackups.destination", (x) => ctx.idOf("destination", x)), quiesce: n.changed("volumeBackups.during"),
      }),
    (s, u, id, i) => s.volumeBackups.setSchedule(u, id, i),
  ),
];

const lower = (v: unknown): unknown => (typeof v === "string" ? v.trim().replace(/\.+$/, "").toLowerCase() : v);
const each = (f: (v: unknown) => unknown) => (v: unknown): unknown => (Array.isArray(v) ? v.map(f) : v);
const trimmed = (v: unknown): unknown => (typeof v === "string" ? v.trim() || null : v);
const onlyTrue = (v: unknown): unknown => (v === false ? null : v);

const GATE_NAMES = ["approval", "tests", "testWaitMinutes", "withoutResult", "freezes", "scan"];
const SCAN_NAMES = ["from", "onlyFixable", "withoutResult", "ignore"];
const hasOther = (o: Obj, names: readonly string[]): boolean => Object.keys(o).some((k) => !names.includes(k));

/** The gate with its defaults written out, as the export writes it. */
function gate(v: unknown): unknown {
  if (!isObj(v)) return v;
  const { approval, tests, testWaitMinutes, withoutResult, freezes, scan, ...others } = v;
  const out = {
    approval: approval ?? false,
    ...(unset(tests) ? {} : { tests, testWaitMinutes: testWaitMinutes ?? TEST_WAIT_MIN.default, withoutResult: withoutResult ?? "stop" }),
    ...(unset(freezes) ? {} : { freezes: ordered(freezes) }),
    ...(unset(scan) ? {} : { scan: isObj(scan) ? scanOf(scan) : scan }),
    ...others,
  };
  return out.approval === false && Object.keys(out).length === 1 ? null : out;
}
function scanOf({ from, onlyFixable, withoutResult, ignore, ...others }: Record<string, unknown>): unknown {
  return ordered({ from: from ?? "critical", onlyFixable: onlyFixable ?? false, withoutResult: withoutResult ?? "stop", ...(unset(ignore) ? {} : { ignore }), ...others });
}
/** The rule for the image as the setting of the gate has it. */
const scanInput = (scan: Obj): Obj => only({ from: scan.from, onlyFixable: scan.onlyFixable, whenUnknown: scan.withoutResult, ignore: scan.ignore });

/**
 * A rule for the image is taken only where an image can be looked at, and the gate is written in one piece: without this an approval and the
 * freeze hours beside the rule would be refused with it. A rule that is set already may change. One with a mistake stays in, so that the
 * mistake is named. A gate that would have nothing else in it stays as it is: leaving out a rule must not take away an approval.
 */
function gateHere(v: unknown, is: unknown, ctx: PlanContext, app: { source: string; clustered: boolean }): { value: unknown; note: PlanNote } | null {
  if (!isObj(v) || !isObj(v.scan) || (isObj(is) && !unset(is.scan))) return null;
  const kind = app.source === "COMPOSE" || app.clustered;
  if (!kind && ctx.imageScan) return null;
  if (hasOther(v.scan, SCAN_NAMES) || !ScanRuleSchema.safeParse(scanInput(v.scan)).success) return null;
  return { value: gate({ ...v, scan: null }) ?? is, note: { code: kind ? "not_for_this" : "scan_off", path: "deploy.gate.scan" } };
}
function ports(v: unknown): unknown {
  const read = dto.SetExtraPortsSchema.safeParse({ ports: v });
  return read.success ? storedExtraPorts(read.data.ports) : v;
}
function folders(v: unknown): unknown {
  try {
    return validateHostMounts(v);
  } catch {
    return v; // the check of the setting says what is wrong
  }
}
function dumps(v: unknown): unknown {
  const read = ComposeDumpsSchema.safeParse(v);
  return read.success ? read.data : v;
}
function placement(v: unknown): unknown {
  const read = dto.SetPlacementSchema.safeParse(v);
  return read.success ? read.data : v;
}
const byText = (a: unknown, b: unknown): number => (JSON.stringify(ordered(a)) < JSON.stringify(ordered(b)) ? -1 : 1);

export const APP_KIND: Kind = {
  leaves: APP_LEAVES,
  steps: STEPS,
  madeWith: new Set(["server", "source.type", "template", "network.hostPort"]),
  notWritten: {
    server: "fixed",
    "source.type": "fixed",
    template: "fixed",
    "network.hostPort": "fixed",
    "network.servicePorts": "fixed",
    "domains.https": "follows", // both follow from the address and the server
    "domains.certificate": "follows",
    "domains.tunnel": "by_hand", // writes to the account at Cloudflare
    "domains.passwordUsers": "follows", // a person needs a password: they are listed with what is still to be entered
    variables: "follows",
    "build.arguments": "follows",
    "build.secrets": "follows",
    externalSecrets: "by_hand",
    tasks: "follows", // these three have entries of their own, see lists.ts
    databaseLinks: "follows",
    "volumeBackups.volumes": "follows",
  },
  spelling: {
    description: trimmed,
    tags: (v) => (Array.isArray(v) && v.every((t) => typeof t === "string") ? normalizeTags(v) : v),
    "source.repository": (v) => (typeof v === "string" ? cleanGitUrl(v) : v),
    "source.reportDeployments": onlyTrue,
    "run.writablePaths": each((p) => (typeof p === "string" ? p.replace(/\/+$/, "") : p)),
    "run.serverFolders": folders,
    "compose.dumps": dumps,
    placement,
    "deploy.before": trimmed,
    "deploy.after": trimmed,
    "deploy.gate": gate,
    "network.extraPorts": ports,
    "domains.host": (v) => (typeof v === "string" ? v.trim() : v),
    "domains.more": each(lower),
    "domains.services": (v) => (Array.isArray(v) ? v.map((d) => (isObj(d) ? { ...d, host: lower(d.host) } : d)).sort(byText) : v),
    "domains.originPullCa": (v) => (typeof v === "string" ? (normalizeAopCa(v) ?? v) : v),
  },
  fit: { "deploy.gate": gateHere },
};

const takesCommand = (type: unknown): boolean => unset(type) || type === "CMD";

/** The settings as they work: an app that has an address of its own is reached at it, whatever it was made with, and a check of another type has no command. */
export function asUsed(node: Obj): Obj {
  const { domains, health } = node;
  const out = { ...node };
  if (isObj(domains) && !unset(domains.host)) out.domains = { ...domains, expose: "custom" };
  if (isObj(health) && !takesCommand(health.type)) out.health = Object.fromEntries(Object.entries(health).filter(([k]) => k !== "command"));
  return out;
}

/** The settings of an app that was just made. A new app of the file is compared with them, so the preview names only what is not a default. */
export const NEW_APP: Obj = {
  source: { branch: "main", checkForImageUpdates: true, submodules: false, lfs: false, shallowClone: true, deployOnPush: true, skipUnchangedPush: false, waitForChecks: false },
  build: { type: "NIXPACKS", withoutCache: false, variablesAsArguments: false, sourceCommit: "RUNTIME", pushToRegistry: false },
  run: { readOnlyFilesystem: false, proxyAddressVariable: false },
  deploy: { strategy: "ROLLING", rollbackOnFailure: true, watchSeconds: 30 },
  network: { port: 80, hostPortLoopback: false, databaseNetwork: false },
  domains: { expose: "magic", https: true, certificate: "http", dnsChallenge: false, securityHeaders: false, compress: false, stripPrefix: true, originPull: false, tunnel: false },
  previews: { enabled: false },
  volumeBackups: { enabled: false, keep: 7, during: "none" },
};
