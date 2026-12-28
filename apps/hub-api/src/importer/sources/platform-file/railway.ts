import type { Fields } from "./fields";
import { newApp, type FileFleet } from "./model";
import { plainPath } from "./render";

const RAILWAY_PORT = 8080;

/** Railway's `railway.json` or `railway.toml`: the settings of one service. Its variables, name and repository are not in the file. */
export function readRailway(root: Fields): FileFleet {
  const app = newApp("service", "app", "web");
  const build = root.child("build");
  const builder = build?.text("builder")?.toUpperCase();
  const dockerfile = plainPath(build?.text("dockerfilePath"));
  if (builder === "DOCKERFILE" || (!builder && dockerfile)) {
    app.build = "DOCKERFILE";
    app.dockerfilePath = dockerfile;
  } else if (builder === "RAILPACK") app.build = "RAILPACK";
  else if (builder === "HEROKU" || builder === "PAKETO") app.build = "HEROKU";
  else if (builder && builder !== "NIXPACKS") root.notes.add("build.builder", "invalid_value");
  app.buildCommand = build?.text("buildCommand");
  app.watchPaths = build?.texts("watchPatterns").map((p) => p.replace(/^(!?)\/+/, "$1")) ?? [];
  build?.skip("not_carried", "nixpacksConfigPath", "nixpacksPlan", "buildEnvironment");
  build?.skip("platform_only", "nixpacksVersion", "railpackVersion");
  build?.done();

  const deploy = root.child("deploy");
  if (deploy) {
    app.startCommand = deploy.text("startCommand");
    app.startAs = "entrypoint";
    const before = deploy.texts("preDeployCommand");
    if (before.length) app.releaseCommand = before.join(" && ");
    const path = deploy.text("healthcheckPath");
    const wait = deploy.seconds("healthcheckTimeout");
    if (path) app.health = { path, startPeriod: wait };
    const policy = deploy.text("restartPolicyType")?.toUpperCase();
    const maxRetries = deploy.number("restartPolicyMaxRetries");
    if (policy === "NEVER") app.restart = { policy: "no" };
    else if (policy === "ALWAYS") app.restart = { policy: "always" };
    else if (policy === "ON_FAILURE") app.restart = { policy: "on-failure", maxRetries };
    else if (policy) root.notes.add("deploy.restartPolicyType", "invalid_value");
    app.drainSec = deploy.number("overlapSeconds");
    app.stopGraceSec = deploy.number("drainingSeconds") || undefined;
    if ((deploy.number("numReplicas") ?? 1) > 1) root.notes.add("deploy.numReplicas", "replicas");
    const mount = deploy.text("requiredMountPath");
    if (mount) {
      app.volumes.push({ name: "data", path: mount });
      root.notes.add("deploy.requiredMountPath", "volume_data");
    }
    deploy.skip("cron_alone", "cronSchedule");
    deploy.skip("platform_only", "region", "multiRegionConfig", "sleepApplication", "runtime", "useLegacyStacker", "ipv6EgressEnabled");
    deploy.skip("not_carried", "limitOverride", "registryCredentials");
    deploy.done();
  }
  const isJob = deploy?.has("cronSchedule"); // it runs and ends: as an app of its own it would be started over and over
  app.port = RAILWAY_PORT;
  app.variables.set("PORT", { value: String(RAILWAY_PORT) }); // Railway tells the app its port in PORT
  root.skip("environment_overrides", "environments");
  root.ignore("$schema");
  root.notes.add("variables", "secrets_elsewhere");
  root.done();
  return { apps: isJob ? [] : [app], databases: [] };
}
