import type { Prisma } from "@prisma/client";

export interface Customer {
  id: string;
  token: string;
  teamId: string;
}
export type World = Record<string, string>;

type Delegate = { upsert(a: object): Promise<unknown> };

/**
 * One of everything a customer can own, with ids known beforehand. Safe to run again: what a request changed or deleted is put back,
 * so one attack never spoils the next. Every name carries `mark`, so a reply that shows any of it is recognised.
 * `seal` is the hub's own encryption: the secrets carry the mark too, so one that is shown in the clear is recognised as well.
 */
export async function seedWorld(prisma: Prisma.TransactionClient, u: Customer, mark: string, run: string, seal: (plain: string) => string): Promise<World> {
  const teamId = u.teamId;
  const id = (kind: string) => `c${`${mark}${kind}${run}`.toLowerCase().replace(/[^a-z0-9]/g, "")}`.padEnd(25, "0").slice(0, 48);
  const n = (kind: string) => `${mark}-${kind}`;
  const secret = (kind: string) => seal(n(`${kind}-secret`));
  const ids: World = { team: teamId, user: u.id };
  const put = async (kind: string, model: string, data: object) => {
    ids[kind] = id(kind);
    await (prisma as unknown as Record<string, Delegate>)[model].upsert({ where: { id: ids[kind] }, create: { id: ids[kind], ...data }, update: data });
  };
  const soon = new Date(Date.now() + 86_400_000);
  const s3 = { srcEndpoint: "https://a.example.com", srcAccessKeyEnc: secret("src-id"), srcSecretKeyEnc: secret("src"), dstEndpoint: "https://b.example.com", dstAccessKeyEnc: secret("dst-id"), dstSecretKeyEnc: secret("dst") };

  await put("server", "server", { name: n("server"), teamId, enrollToken: `${mark}${run}`, status: "ONLINE" });
  await put("project", "project", { name: n("project"), teamId });
  await put("environment", "environment", { name: n("env"), projectId: ids.project });
  await put("app", "application", { name: n("app"), teamId, environmentId: ids.environment, serverId: ids.server, env: {} });
  // An app on its way to another server refuses nearly every change, whoever asks: the one that moves is not the one the attacks use.
  await put("movedApp", "application", { name: n("moved"), teamId, environmentId: ids.environment, serverId: ids.server, env: {} });
  await put("database", "database", { name: n("db"), teamId, environmentId: ids.environment, serverId: ids.server, engine: "POSTGRES", version: "16", image: "postgres:16", port: 5432, credentials: seal(JSON.stringify({ username: "tugra", password: n("db-secret"), database: "tugra" })) });
  await put("deployment", "deployment", { appId: ids.app, status: "SUCCESS" });
  await put("domain", "domain", { applicationId: ids.app, hostname: `${mark}${run}.example.com`, provider: "custom" });
  await put("task", "scheduledTask", { appId: ids.app, name: n("task"), schedule: "0 0 1 1 *", command: n("command") });
  await put("monitor", "monitor", { name: n("monitor"), teamId, type: "HTTP", target: "http://example.com" });
  await put("channel", "notificationChannel", { name: n("channel"), teamId, type: "webhook", configEnc: seal(JSON.stringify({ url: `https://hooks.invalid/${n("hook-secret")}` })) });
  await put("destination", "backupDestination", { name: n("dest"), teamId });
  await put("gitSource", "gitSource", { name: n("git"), teamId });
  ids.invitationToken = `${mark}-inv-${run}`;
  const installation = `${mark.length}${run}`.slice(0, 20);
  await put("installation", "gitSourceInstallation", { sourceId: ids.gitSource, installationId: installation });
  ids.installation = installation; // routes name it by GitHub's number, not by the row
  await put("dns", "dnsCredential", { name: n("dns"), teamId, provider: "cloudflare", apiTokenEnc: secret("dns") });
  await put("registry", "registry", { name: n("reg"), teamId, username: "u", passwordEnc: secret("registry") });
  await put("cloud", "cloudCredential", { name: n("cloud"), teamId, provider: "hetzner", apiTokenEnc: secret("cloud") });
  await put("cluster", "cluster", { name: n("cluster"), teamId });
  await put("secretProvider", "secretProvider", { name: n("vault"), teamId, kind: "vault", address: "https://vault.example.com", tokenEnc: secret("vault") });
  await put("secretRef", "secretRef", { appId: ids.app, providerId: ids.secretProvider, envVar: "REF", remoteKey: n("key") });
  await put("variable", "sharedVariable", { key: mark.toUpperCase(), teamId, valueEnc: secret("variable") });
  await put("role", "teamRole", { name: n("role"), teamId });
  await put("invitation", "teamInvitation", { teamId, email: `${mark}@tugra.test`, token: ids.invitationToken, invitedBy: u.id, expiresAt: soon });
  await put("migrationRun", "migrationRun", { teamId, actorId: u.id, targetServerId: ids.server, sourceKind: "coolify", planHash: "x", applyInput: {}, options: {}, inputs: {} });
  await put("campaign", "migrationCampaign", { teamId, actorId: u.id, label: n("campaign") });
  await put("appMove", "appMove", { appId: ids.movedApp, appName: n("moved"), teamId, requestedBy: u.id, sourceServerId: ids.server, targetServerId: ids.server, prevStatus: "RUNNING", plan: {} });
  await put("projectMove", "projectMove", { teamId, actorId: u.id, projectId: ids.project, sourceServerId: ids.server, targetServerId: ids.server });
  await put("rollout", "rollout", { teamId, createdBy: u.id, config: {}, waveCount: 1 });
  await put("objectMigration", "objectMigration", { teamId, createdById: u.id, name: n("objects"), targetServerId: ids.server, ...s3 });
  await put("objectBackup", "objectBackupPolicy", { teamId, createdById: u.id, name: n("bucket"), serverId: ids.server, destinationId: ids.destination, targetBucket: "b", targetPrefix: "p" });
  await put("objectRun", "objectBackupRun", { policyId: ids.objectBackup, status: "SUCCESS", error: n("object-run") });
  await put("takeover", "coolifyTakeover", { teamId, serverId: ids.server, actorId: u.id });
  await put("cleanup", "coolifyCleanup", { teamId, serverId: ids.server, actorId: u.id });
  await put("retire", "coolifyRetire", { teamId, serverId: ids.server, coolifyHostId: ids.server, coolifyServerUuid: "x", actorId: u.id, destinationId: ids.destination });
  await put("inventory", "coolifyInventory", { teamId, serverId: ids.server, enabledById: u.id });
  await put("hostGrant", "coolifyHostGrant", { teamId, serverId: ids.server, kind: "secrets", grantedById: u.id, expiresAt: soon });
  await put("logDrain", "logDrain", { serverId: ids.server, name: n("drain"), endpoint: "https://logs.example.com" });
  await put("appDrain", "logDrain", { serverId: ids.server, appId: ids.app, name: n("app-drain"), endpoint: "https://logs.example.com" });
  await put("traffic", "trafficPath", { serverId: ids.server, domain: `${mark}.example.com`, bucket: new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000), path: `/${n("path")}`, requests: 7, bytes: 7n });
  await put("importOp", "bulkOperation", { actorId: u.id, command: "", kind: "import", meta: { sourceKind: "coolify", serverId: ids.server } });
  await put("importTask", "bulkTask", { opId: ids.importOp, serverId: ids.server, kind: "app", itemRef: "x", status: "DONE", resourceType: "application", resourceId: ids.app });
  await put("bulk", "bulkOperation", { actorId: u.id, command: n("bulk") });
  await put("bulkTask", "bulkTask", { opId: ids.bulk, serverId: ids.server });
  await put("importSession", "importSession", { teamId, actorId: u.id, sourceKind: "coolify", baseUrl: `https://${mark}.example.com`, tokenEnc: secret("import"), expiresAt: soon });
  await put("databaseLink", "appDatabaseLink", { appId: ids.app, databaseId: ids.database, envVar: "DATABASE_URL" });
  await put("volumeBackup", "volumeBackup", { appId: ids.app, volumeName: "data", filename: n("volume.tgz"), path: "x", createdBy: u.id });
  await put("restoreTest", "restore", { databaseId: ids.database, kind: "VERIFY", status: "SUCCESS", createdBy: u.id });
  await put("baseBackup", "baseBackup", { databaseId: ids.database, filename: n("base.tgz"), path: "x", createdBy: u.id });
  await put("backup", "backup", { databaseId: ids.database, filename: n("dump.gz"), path: "x", createdBy: u.id, status: "SUCCESS" });
  await put("statusPage", "statusPage", { teamId, slug: `${mark}${run}`.toLowerCase(), title: "status" });
  await put("maintenance", "statusMaintenance", { pageId: ids.statusPage, title: n("window"), startsAt: new Date(), endsAt: soon });
  await put("maintenanceWindow", "maintenanceWindow", { teamId, title: n("maintenance"), monitorIds: [ids.monitor], startsAt: new Date(), endsAt: soon, createdBy: u.id });
  await put("costBaseline", "costBaseline", { teamId, label: n("cost"), monthlyCents: 1, createdBy: u.id });
  await put("archived", "archivedDeployment", { appId: ids.app, source: "coolify", sourceRef: "x", status: "finished", startedAt: new Date(), log: n("build-log") });
  await put("policyException", "policyException", { appId: ids.app, reason: n("reason"), grantedBy: u.id, expiresAt: soon });
  await put("savedView", "savedView", { userId: u.id, name: n("view") });
  await put("errorSource", "observeSource", { kind: "crashlytics", teamId, name: n("crashes"), externalApp: `1:1:android:${mark}${run}`, keyEnc: secret("error-key"), personKeyEnc: secret("person-key") });
  await put("errorGroup", "errorGroup", { sourceId: ids.errorSource, fingerprint: "x:1", kind: "crash", title: n("crash"), firstAt: new Date(), lastAt: new Date() });
  const alert = { reason: "new", announcedAt: new Date(), ackedBy: u.id };
  await prisma.errorAlert.upsert({ where: { groupId: ids.errorGroup }, create: { groupId: ids.errorGroup, ...alert }, update: { ...alert, ackedAt: null, closing: null } });
  const further = { sourceId: ids.errorSource, channelId: ids.channel };
  await prisma.errorEscalation.upsert({ where: { sourceId_channelId: further }, create: { ...further, afterMin: 15 }, update: { afterMin: 15 } });
  await put("apiToken", "apiToken", { userId: u.id, name: n("token"), tokenHash: id("hash"), prefix: "x" });
  await put("pushDevice", "pushSubscription", { userId: u.id, endpoint: `https://push.example.com/${mark}${run}`, p256dh: "x", authEnc: secret("push") });
  await put("passkey", "passkey", { userId: u.id, name: n("passkey"), origin: `https://${mark}.example.com`, credentialId: `${mark}${run}`, publicKey: "x" });
  await put("testProfile", "testProfile", { teamId, projectId: ids.project, name: n("tests"), image: `ghcr.io/${n("image")}`, command: [n("test-command")], cpuMilli: 1000, memMb: 512, scratchMb: 64, pids: 64, timeoutSec: 60 });
  await put("testRun", "testRun", {
    teamId, projectId: ids.project, profileId: ids.testProfile, profileName: n("tests"), image: `ghcr.io/${n("image")}@sha256:${"0".repeat(64)}`, commitSha: "0".repeat(40), command: [n("test-command")],
    cpuMilli: 1000, memMb: 512, scratchMb: 64, pids: 64, timeoutSec: 60, priority: 1, idempotencyKey: n("test-key"), inputDigest: "x", requestedBy: u.id, state: "QUEUED", result: null, cancelRequestedAt: null, output: n("test-output"),
  });
  // Beside apps: a server for tests only refuses every new app and database, before it is asked whose the other ids are.
  const worker = { teamId, enabled: true, besideApps: true, cpuMilli: 1000, memMb: 512 };
  await prisma.testWorker.upsert({ where: { serverId: ids.server }, create: { serverId: ids.server, ...worker }, update: worker });
  return ids;
}

/** What a parameter or a body field speaks of, by its own name, or by the path segment before it. */
const BY_NAME: Record<string, string> = {
  teamId: "team", serverId: "server", appId: "app", applicationId: "app", parentAppId: "app", databaseId: "database", projectId: "project", envId: "environment", environmentId: "environment",
  deploymentId: "deployment", rollbackDeploymentId: "deployment", baselineDeploymentId: "deployment", userId: "user", roleId: "role", teamRoleId: "role", invId: "invitation", opId: "importOp", runId: "migrationRun",
  sourceId: "server", targetId: "server", sourceServerId: "server", targetServerId: "server", buildServerId: "server", runServerId: "server", managerServerId: "server", hostServerId: "server", outdatedServerId: "server",
  constraintServerId: "server", localServerId: "server", coolifyHostId: "server", monitorId: "monitor", channelId: "channel", destinationId: "destination", extraDestinationId: "destination", backupDestinationId: "destination",
  volumeBackupDestinationId: "destination", clusterId: "cluster", credentialId: "cloud", cloudCredentialId: "cloud", dnsCredentialId: "dns", dnsFromCredentialId: "dns", registryId: "registry", gitSourceId: "gitSource",
  providerId: "secretProvider", sessionId: "importSession", importSessionId: "importSession", sourceDatabaseId: "database", targetDatabaseId: "database", campaignId: "campaign", moveId: "appMove", backupId: "backup",
  pageId: "statusPage", baseBackupId: "baseBackup", baseId: "baseBackup", taskId: "task", domainId: "domain", drainId: "logDrain", linkId: "databaseLink", refId: "secretRef", grantId: "hostGrant", profileId: "testProfile", depId: "archived", installationId: "installation",
};
const BY_SEGMENT: Record<string, string> = {
  servers: "server", apps: "app", databases: "database", projects: "project", environments: "environment", teams: "team", monitors: "monitor", channels: "channel", "backup-destinations": "destination",
  "git-sources": "gitSource", "dns-credentials": "dns", registries: "registry", "cloud-credentials": "cloud", clusters: "cluster", "secret-providers": "secretProvider", "shared-variables": "variable",
  deployments: "deployment", roles: "role", invitations: "invitation", "migration-runs": "migrationRun", "migration-campaigns": "campaign", "app-moves": "appMove", "project-moves": "projectMove", rollouts: "rollout",
  "object-migrations": "objectMigration", "object-backups": "objectBackup", "coolify-cleanup": "cleanup", "coolify-takeover": "takeover", "coolify-inplace": "takeover", "coolify-retire": "retire", members: "user",
  bulk: "bulk", sessions: "importSession", "volume-backups": "volumeBackup", backups: "backup", "base-backups": "baseBackup", tasks: "task", domains: "domain", "log-drains": "logDrain", baselines: "costBaseline",
  maintenance: "maintenance", "maintenance-windows": "maintenanceWindow", "saved-views": "savedView", "api-tokens": "apiToken", devices: "pushDevice", passkeys: "passkey", exceptions: "policyException", policy: "app",
  sources: "errorSource", groups: "errorGroup", "test-runs": "testRun", "test-profiles": "testProfile", "test-workers": "server",
};

/** The same name means something else after some segments. */
const BY_BOTH: Record<string, string> = {
  "deployments depId": "deployment", "run runId": "takeover", "restore-tests runId": "restoreTest", "restore-to targetId": "database", "invitations token": "invitationToken",
};
/** And under some routes, or in some tools. */
const BY_ROUTE: [RegExp, Record<string, string>][] = [
  [/^\/dns\/|\/domain\/auto-setup$|^setup_app_domain$/, { credentialId: "dns" }],
  [/^(cancel_deployment|get_deployment_log|get_container_metrics|(list|set|delete)_(deployments|containers|files|database_links|env_vars?))$/, { id: "app" }],
  [/^((un)?bind_env_secret|list_env_secret_refs)$/, { id: "app" }],
  [/^(get|cancel)_test_run(_results)?$/, { id: "testRun" }],
  [/^migration_campaign_status$/, { id: "campaign" }],
  [/^project_move_status$/, { moveId: "projectMove" }],
  [/^\/object-backups\//, { runId: "objectRun" }],
  [/^\/errors\//, { sourceId: "errorSource" }],
  [/^\/apps\/.*\/log-drains\//, { drainId: "appDrain" }],
];

/** Ids of the right form that belong to nobody: a reply to Ann's id that is the same as the reply to one of these tells nothing of her. */
export const nobody = (like: World): World => Object.fromEntries(Object.entries(like).map(([k, v]) => [k, /^\d+$/.test(v) ? "9".repeat(v.length) : `cnobody${k.toLowerCase()}`.padEnd(25, "0")]));

export const meant = (route: string, name: string, kind: string): string => BY_ROUTE.find(([at, names]) => at.test(route) && names[name])?.[1][name] ?? kind;

export function kindOf(name: string, segment = ""): string | null {
  const one = name.endsWith("Ids") ? name.slice(0, -1) : name;
  return BY_BOTH[`${segment} ${one}`] ?? BY_NAME[one] ?? BY_SEGMENT[segment] ?? null;
}
