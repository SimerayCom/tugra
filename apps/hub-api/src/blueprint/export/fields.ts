import type { Prisma } from "@prisma/client";

/**
 * What becomes of every column in the exported file. The maps are complete on purpose: a new column does not compile, and fails a test, until
 * somebody has decided here whether it is part of the format, a secret that is only named, or none of the file's business.
 *
 * The paths are the format (`version: 1`). A path that was released is never renamed or given another meaning; new ones may be added.
 */
export type Rule =
  /** Written at this path. `written`: text or JSON somebody wrote, in which everything that looks like a secret is hidden. `address`: a URL, without its login. */
  | { to: string; as?: "written" | "address"; /** An empty list is a setting of its own here, not "nothing set". */ emptyIsSet?: true }
  /** The name of what the id stands for, written at this path. */
  | { to: string; ref: RefKind }
  /** Written by code of its own in blueprint.ts. */
  | { by: string }
  /** Never written; when it is set, its name stands under `secrets`. */
  | { secret: string }
  /** Not written; when it is set, its name stands under `notIncluded`. */
  | { missing: string }
  /** Not part of the file, and why. */
  | { skip: string };

export type RefKind = "server" | "cluster" | "gitSource" | "registry" | "destination" | "secretStore";

const to = (path: string): Rule => ({ to: path });
const written = (path: string): Rule => ({ to: path, as: "written" });
const ref = (path: string, kind: RefKind): Rule => ({ to: path, ref: kind });
const by = (path: string): Rule => ({ by: path });
const secret = (name: string): Rule => ({ secret: name });
const missing = (name: string): Rule => ({ missing: name });
const skip = (why: string): Rule => ({ skip: why });

const ID = skip("an id of this installation");
const PARENT = skip("said by where it stands in the file");
const STATE = skip("a state, not a setting");
const TIME = skip("when it was made or changed");
const PREVIEW = skip("previews are not exported");
const SERVER_BOUND = skip("follows from the server it runs on, and is worked out again there");

export const PROJECT_FIELDS = {
  id: ID,
  teamId: ID,
  name: to("name"),
  description: written("description"),
  tags: to("tags"),
  color: to("color"),
  isDefault: skip("each team has one default project already"),
  iconUpdatedAt: skip("the picture is not part of the file"),
  createdAt: TIME,
} satisfies Record<Prisma.ProjectScalarFieldEnum, Rule>;

export const ENVIRONMENT_FIELDS = {
  id: ID,
  projectId: PARENT,
  name: to("name"),
  isDefault: to("default"),
  createdAt: TIME,
} satisfies Record<Prisma.EnvironmentScalarFieldEnum, Rule>;

const VARIABLE = {
  id: ID,
  key: to("name"),
  valueEnc: skip("a value is never exported; the name stands under `variables`"),
  writeOnly: by("writeOnly"),
  createdAt: TIME,
  valueChangedAt: TIME,
  lastReadAt: TIME,
} as const;
export const PROJECT_VARIABLE_FIELDS = { ...VARIABLE, projectId: PARENT } satisfies Record<Prisma.ProjectVariableScalarFieldEnum, Rule>;
export const ENVIRONMENT_VARIABLE_FIELDS = { ...VARIABLE, environmentId: PARENT } satisfies Record<Prisma.EnvironmentVariableScalarFieldEnum, Rule>;

export const APP_FIELDS = {
  id: ID,
  teamId: ID,
  environmentId: PARENT,
  name: to("name"),
  description: written("description"),
  tags: to("tags"),
  templateSlug: to("template"),
  iconKey: to("icon"),
  serverId: ref("server", "server"),
  buildServerId: ref("buildServer", "server"),
  clusterId: ref("cluster", "cluster"),
  replicas: to("replicas"),
  placement: to("placement"),

  source: to("source.type"),
  image: to("source.image"),
  imageUpdateCheck: to("source.checkForImageUpdates"),
  gitUrl: { to: "source.repository", as: "address" },
  gitBranch: to("source.branch"),
  gitCommit: to("source.commit"),
  gitSubmodules: to("source.submodules"),
  gitLfs: to("source.lfs"),
  gitShallowClone: to("source.shallowClone"),
  gitSourceId: ref("source.gitSource", "gitSource"),
  watchPaths: to("source.watchPaths"),
  autoDeploy: to("source.deployOnPush"),
  skipUnchangedPush: to("source.skipUnchangedPush"),
  deployAfterChecks: to("source.waitForChecks"),
  gitReportSince: by("source.reportDeployments"),
  gitReportProvider: to("source.serverKind"),

  buildType: to("build.type"),
  dockerfilePath: to("build.dockerfilePath"),
  inlineDockerfile: written("build.dockerfile"),
  dockerBuildTarget: to("build.target"),
  baseDirectory: to("build.directory"),
  buildCommand: written("build.command"),
  outputDir: to("build.outputDirectory"),
  nixpacksInstallCmd: written("build.nixpacksInstallCommand"),
  nixpacksBuildCmd: written("build.nixpacksBuildCommand"),
  nixpacksStartCmd: written("build.nixpacksStartCommand"),
  disableBuildCache: to("build.withoutCache"),
  injectEnvAsBuildArgs: to("build.variablesAsArguments"),
  sourceCommitMode: to("build.sourceCommit"),
  buildArgsEnc: by("build.arguments"),
  buildSecretsEnc: by("build.secrets"),
  registryId: ref("build.registry", "registry"),
  pushToRegistry: to("build.pushToRegistry"),
  pushImageName: to("build.pushAs"),
  pushImageTag: to("build.pushTag"),

  composeFile: written("compose.file"),
  composePath: to("compose.path"),
  composeHookService: to("compose.hookService"),
  composeDumps: written("compose.dumps"),
  composeNetworks: to("compose.networks"),

  env: by("variables"),
  envEnc: by("variables"),
  envMetaEnc: by("variables"),
  writeOnlyEnv: by("variables"),

  containerEntrypoint: { to: "run.entrypoint", as: "written", emptyIsSet: true }, // [] = without the entrypoint of the image
  containerCommand: written("run.command"),
  dockerOptions: written("run.dockerOptions"),
  customLabels: written("run.labels"),
  restartPolicy: to("run.restart"),
  restartMaxRetries: to("run.restartMaxRetries"),
  stopGracePeriodSec: to("run.stopGraceSeconds"),
  readOnlyRootfs: to("run.readOnlyFilesystem"),
  writablePaths: to("run.writablePaths"),
  proxyCidrEnv: to("run.proxyAddressVariable"),
  volumes: to("run.volumes"),
  hostMounts: to("run.serverFolders"),
  configMounts: written("run.files"),

  memoryMb: to("limits.memoryMb"),
  cpus: to("limits.cpus"),
  reserveMemoryMb: to("limits.reserveMemoryMb"),
  reserveCpus: to("limits.reserveCpus"),
  memorySwapMb: to("limits.memorySwapMb"),
  pidsLimit: to("limits.pids"),
  shmSizeMb: to("limits.shmSizeMb"),
  cpuShares: to("limits.cpuShares"),
  cpusetCpus: to("limits.cpuSet"),
  gpus: to("limits.gpus"),

  healthCheckType: to("health.type"),
  healthCmd: written("health.command"),
  healthCheckPath: written("health.path"),
  healthCheckPort: to("health.port"),
  healthCheckMethod: to("health.method"),
  healthCheckScheme: to("health.scheme"),
  healthCheckResponseText: written("health.responseText"),
  healthExpectedStatus: to("health.expectedStatus"),
  healthInterval: to("health.intervalSeconds"),
  healthTimeout: to("health.timeoutSeconds"),
  healthRetries: to("health.retries"),
  healthStartPeriod: to("health.startPeriodSeconds"),
  healthSilentAllowed: skip("kept for apps from before the check was strict; a new app starts strict"),
  healthSilentAt: STATE,

  deployStrategy: to("deploy.strategy"),
  rollbackOnFailure: to("deploy.rollbackOnFailure"),
  imagesToKeep: to("deploy.imagesToKeep"),
  postCutoverSoakSec: to("deploy.watchSeconds"),
  drainSec: to("deploy.drainSeconds"),
  deployTimeoutSec: to("deploy.timeoutSeconds"),
  preDeployCommand: written("deploy.before"),
  postDeployCommand: written("deploy.after"),
  deployGate: by("deploy.gate"),

  containerPort: to("network.port"),
  hostPort: to("network.hostPort"),
  hostPortLoopback: to("network.hostPortLoopback"),
  extraPorts: to("network.extraPorts"),
  portMappings: to("network.servicePorts"),
  networks: to("network.networks"),
  networkAliases: to("network.aliases"),
  containerAlias: to("network.name"),
  dbNetwork: to("network.databaseNetwork"),

  exposeMode: to("domains.expose"),
  domainKind: by("domains.host"),
  domain: by("domains.host"),
  extraDomains: to("domains.more"),
  https: to("domains.https"),
  certType: to("domains.certificate"),
  dnsChallenge: to("domains.dnsChallenge"),
  domainRedirect: to("domains.redirect"),
  redirects: written("domains.redirects"),
  pathPrefix: to("domains.pathPrefix"),
  stripPrefix: to("domains.stripPrefix"),
  securityHeaders: to("domains.securityHeaders"),
  gzip: to("domains.compress"),
  rateLimit: to("domains.rateLimit"),
  ipAllowlist: to("domains.allowedAddresses"),
  forwardAuth: { to: "domains.forwardAuth", as: "address" },
  basicAuthUsers: by("domains.passwordUsers"),
  tunnelExposed: to("domains.tunnel"),
  cloudflareAop: to("domains.originPull"),
  cloudflareAopCa: written("domains.originPullCa"),

  previewEnabled: to("previews.enabled"),
  previewLimit: to("previews.limit"),
  previewTtlHours: to("previews.hours"),
  previewLabels: to("previews.labels"),
  previewExcludeKeys: to("previews.withoutVariables"),

  volumeBackupEnabled: to("volumeBackups.enabled"),
  volumeBackupIntervalHours: to("volumeBackups.everyHours"),
  volumeBackupCron: to("volumeBackups.schedule"),
  volumeBackupRetention: to("volumeBackups.keep"),
  volumeBackupRetentionDays: to("volumeBackups.keepDays"),
  volumeBackupMaxSizeGb: to("volumeBackups.maxSizeGb"),
  volumeBackupDestinationId: ref("volumeBackups.destination", "destination"),
  volumeBackupQuiesce: to("volumeBackups.during"),

  gitTokenEnc: secret("gitToken"),
  gitSshKeyEnc: secret("gitDeployKey"),
  registryAuthEnc: secret("registryLogin"),
  certKeyEnc: secret("certificate"),
  gitSshPublicKey: skip("belongs to the deploy key, which is made anew"),
  certPem: skip("belongs to the key of the certificate"),
  certDomains: skip("read from the certificate"),
  certNotAfter: skip("read from the certificate"),
  webhookToken: skip("each app gets its own"),
  webhookSecret: skip("each app gets its own"),

  composeAdopt: missing("adoptedStack"),
  allowPrivilegedDockerOptions: missing("privilegedDockerOptionsGrant"),
  allowProxyLabels: missing("proxyLabelsGrant"),

  constraintServerId: SERVER_BOUND,
  originLockRanges: SERVER_BOUND,
  composeKeptVolumes: missing("keptVolumeNames"),
  composeAdoptPrev: STATE,
  composeAdoptConvertingAt: STATE,
  composeCarry: STATE,
  runCarry: STATE,
  policyLegacy: STATE,
  status: STATE,
  checkedCommit: STATE,
  servingDeploymentId: STATE,
  sslWarnedDays: STATE,
  sslWarnedValidTo: STATE,
  imageUpstreamDigest: STATE,
  imageUpstreamCheckedAt: STATE,
  imageUpstreamChangedAt: STATE,
  imageCheckError: STATE,
  imageCheckFailures: STATE,
  imageUpdateNotifiedDigest: STATE,
  installConfig: skip("a note of what was typed when the template was installed; the settings themselves are in the file"),
  templateComposeHashes: skip("worked out from the compose file"),
  iconUpdatedAt: skip("the picture is not part of the file"),
  isPreview: PREVIEW,
  prNumber: PREVIEW,
  prProvider: PREVIEW,
  prHeadSha: PREVIEW,
  parentAppId: PREVIEW,
  createdAt: TIME,
} satisfies Record<Prisma.ApplicationScalarFieldEnum, Rule>;

export const DATABASE_FIELDS = {
  id: ID,
  teamId: ID,
  environmentId: PARENT,
  name: to("name"),
  engine: to("engine"),
  version: to("version"),
  image: to("image"),
  tags: to("tags"),
  iconKey: to("icon"),
  serverId: ref("server", "server"),
  credentials: by("login"),
  envEnc: by("variables"),
  configFileEnc: secret("configFile"),
  runSpecEnc: missing("takenOverContainer"),
  hostPort: to("hostPort"),
  networkAliases: to("aliases"),
  volumes: to("volumes"),
  healthCmd: written("healthCommand"),
  ssl: to("tls"),
  appendOnly: to("appendOnly"),
  memoryMb: to("limits.memoryMb"),
  cpus: to("limits.cpus"),
  backupEnabled: to("backups.enabled"),
  backupIntervalHours: to("backups.everyHours"),
  backupCron: to("backups.schedule"),
  backupRetention: to("backups.keep"),
  backupRetentionDays: to("backups.keepDays"),
  backupMaxSizeGb: to("backups.maxSizeGb"),
  backupDestinationId: ref("backups.destination", "destination"),
  verifyEnabled: to("restoreTests.enabled"),
  verifyIntervalHours: to("restoreTests.everyHours"),
  verifyCron: to("restoreTests.schedule"),
  restoreTestMode: to("restoreTests.mode"),
  pitrEnabled: to("pointInTime.enabled"),
  baseBackupEnabled: to("pointInTime.baseBackups"),
  baseBackupIntervalHours: to("pointInTime.everyHours"),
  baseBackupCron: to("pointInTime.schedule"),
  port: skip("follows from the engine"),
  pgParentMount: skip("follows from the version when it is made"),
  temporary: skip("a database of a restore test is not exported"),
  status: STATE,
  lastVerifiedAt: STATE,
  pitrEnabledAt: STATE,
  iconUpdatedAt: skip("the picture is not part of the file"),
  createdAt: TIME,
} satisfies Record<Prisma.DatabaseScalarFieldEnum, Rule>;

export const TASK_FIELDS = {
  id: ID,
  appId: PARENT,
  name: to("name"),
  schedule: to("schedule"),
  timezone: to("timezone"),
  command: written("command"),
  container: to("service"),
  enabled: to("enabled"),
  timeoutSec: to("timeoutSeconds"),
  lastRunAt: STATE,
  createdAt: TIME,
} satisfies Record<Prisma.ScheduledTaskScalarFieldEnum, Rule>;

export const SERVICE_DOMAIN_FIELDS = {
  id: ID,
  applicationId: PARENT,
  service: to("service"),
  hostname: to("host"),
  port: to("port"),
  createdAt: TIME,
} satisfies Record<Prisma.AppServiceDomainScalarFieldEnum, Rule>;

export const DATABASE_LINK_FIELDS = {
  id: ID,
  appId: PARENT,
  envVar: to("variable"),
  databaseId: by("database"),
  dbIndex: to("index"),
  createdBy: ID,
  createdAt: TIME,
} satisfies Record<Prisma.AppDatabaseLinkScalarFieldEnum, Rule>;

export const SECRET_REF_FIELDS = {
  id: ID,
  appId: PARENT,
  envVar: by("variable"),
  providerId: ref("store", "secretStore"),
  remoteKey: to("key"),
  pathPrefix: to("prefix"),
  createdBy: ID,
  createdAt: TIME,
} satisfies Record<Prisma.SecretRefScalarFieldEnum, Rule>;

export const VOLUME_POLICY_FIELDS = {
  id: ID,
  appId: PARENT,
  volumeName: to("volume"),
  enabled: to("enabled"),
  intervalHours: to("everyHours"),
  cron: to("schedule"),
  retention: to("keep"),
  retentionDays: to("keepDays"),
  maxSizeGb: to("maxSizeGb"),
  createdAt: TIME,
  updatedAt: TIME,
} satisfies Record<Prisma.VolumeBackupPolicyScalarFieldEnum, Rule>;

/** The same decision for everything that hangs on a project, an environment, an app or a database. */
export const RELATIONS: Record<"Project" | "Environment" | "Application" | "Database", Record<string, Rule>> = {
  Project: {
    team: PARENT,
    icon: skip("the picture is not part of the file"),
    environments: to("environments"),
    variables: to("variables"),
    privateImages: STATE,
  },
  Environment: { project: PARENT, applications: to("apps"), databases: to("databases"), variables: to("variables") },
  Application: {
    team: PARENT,
    environment: PARENT,
    cluster: skip("see clusterId"),
    gitSource: skip("see gitSourceId"),
    registry: skip("see registryId"),
    scheduledTasks: to("tasks"),
    serviceDomains: to("domains.services"),
    databaseLinks: to("databaseLinks"),
    secretRefs: to("externalSecrets"),
    volumeBackupPolicies: to("volumeBackups.volumes"),
    objectBackupPolicies: missing("objectBackups"),
    logDrains: missing("logDrains"),
    observe: missing("observe"),
    parent: PREVIEW,
    previews: PREVIEW,
    icon: skip("the picture is not part of the file"),
    favicon: STATE,
    variableHistory: STATE,
    volumeBackups: STATE,
    deployments: STATE,
    archivedDeployments: STATE,
    domains: skip("the DNS records that were written for it"),
    cutoverDomains: STATE,
    runSecrets: STATE,
    checksWait: STATE,
    previewComments: STATE,
    imageScans: STATE,
    errorSource: skip("hangs on what is named for `observe`"),
  },
  Database: {
    team: PARENT,
    environment: PARENT,
    icon: skip("the picture is not part of the file"),
    backups: STATE,
    baseBackups: STATE,
    restores: STATE,
    restoreSkips: STATE,
    appLinks: skip("stands with the app"),
  },
};
