import type { z } from "zod";
import { isValidUserEnvKey } from "../../../common/env-key";
import { stripHttpsUserinfo } from "../../../deploy/git-url";
import {
  CreateAppSchema,
  SetBuildSchema,
  SetContainerCommandSchema,
  SetDeployHooksSchema,
  SetDeploySettingsSchema,
  SetHealthCheckSchema,
  SetLimitsSchema,
  SetRestartPolicySchema,
  SetSourceSchema,
  SetVolumesSchema,
  SetWatchPathsSchema,
  type CreateAppInput,
  type SetBuildInput,
  type SetContainerCommandInput,
  type SetDeployHooksInput,
  type SetDeploySettingsInput,
  type SetHealthCheckInput,
  type SetLimitsInput,
  type SetRestartPolicyInput,
} from "../../../applications/dto";
import { CreateTaskSchema, type CreateTaskInput } from "../../../scheduled-tasks/dto";
import { argvOf, type Notes } from "./fields";
import type { AppRole, FileApp, FileVariable, MissingReason } from "./model";

/** An app of the file whose every setting has passed the same checks as a request that sets it. */
export interface SettledApp {
  ref: string;
  name: string;
  role: AppRole;
  /** Everything a create needs except the server, the environment and, when the file does not name it, the repository. */
  create: Omit<CreateAppInput, "serverId">;
  /** The repository without any login in it; null for an image, or when the file does not say. */
  repository: string | null;
  needsRepository: boolean;
  /** False when the image it runs cannot be used: there is nothing to create. */
  usable: boolean;
  variables: Map<string, FileVariable>;
  missing: Map<string, MissingReason>;
  databases: Array<{ key: string; ref: string }>;
  build?: SetBuildInput;
  command?: SetContainerCommandInput;
  hooks?: SetDeployHooksInput;
  health?: SetHealthCheckInput;
  limits?: SetLimitsInput;
  deploy?: SetDeploySettingsInput;
  restart?: SetRestartPolicyInput;
  volumes: Array<{ name: string; path: string }>;
  watchPaths: string[];
  tasks: CreateTaskInput[];
  autoDeployOff: boolean;
  domains: string[];
}

const PLACE = "https://example.com/owner/repository"; // stands in for a repository the file does not name, while the rest is checked

/** Drop what the schema refuses, one field at a time, and say which. Undefined when nothing usable is left. */
function fit<T>(schema: z.ZodType<T>, value: Record<string, unknown>, where: string, notes: Notes): T | undefined {
  const rest = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
  for (;;) {
    if (!Object.keys(rest).length) return undefined;
    const r = schema.safeParse(rest);
    if (r.success) return r.data;
    const bad = [...new Set(r.error.issues.map((i) => String(i.path[0] ?? "")))].filter((k) => Object.hasOwn(rest, k));
    notes.add(bad.length ? `${where}.${bad[0]}` : where, "invalid_value");
    if (!bad.length) return undefined;
    delete rest[bad[0]];
  }
}

/** A volume name Tugra takes: `My_Data 1` → `my_data-1`. */
function volumeName(name: string, taken: Set<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 36) || "data";
  let out = base;
  for (let n = 2; taken.has(out); n++) out = `${base}-${n}`;
  taken.add(out);
  return out;
}

export function settle(app: FileApp, notes: Notes): SettledApp {
  const at = (field: string) => `${app.name}.${field}`;
  const isImage = app.image !== undefined;
  const git = isImage || !app.repository ? null : app.repository.trim();
  const gitOk = git !== null && fit(SetSourceSchema, { gitUrl: git }, app.name, notes) !== undefined;
  const branch = isImage || !app.branch ? undefined : fit(SetSourceSchema, { gitBranch: app.branch }, app.name, notes)?.gitBranch;
  const image = isImage ? fit(SetSourceSchema, { image: app.image }, app.name, notes)?.image : undefined;

  const source = isImage
    ? { source: "IMAGE", image: image ?? "scratch" }
    : {
        source: "GIT",
        gitUrl: gitOk ? git : PLACE,
        gitBranch: branch,
        buildType: app.build,
        baseDirectory: app.baseDirectory,
        ...(app.build === "DOCKERFILE" ? { dockerfilePath: app.dockerfilePath } : {}),
        ...(app.build === "STATIC" ? { buildCommand: oneLine(app.buildCommand), outputDir: app.outputDir } : {}),
      };
  const create = fit(CreateAppSchema, { name: app.name, serverId: "s", ...source, containerPort: app.port, exposeMode: app.role === "web" || app.role === "static" ? "magic" : "none" }, app.name, notes);
  const rest: Partial<CreateAppInput> & { name: string } = { ...(create ?? { source: "GIT" }), name: app.name };
  delete rest.serverId;
  if (!isImage && !gitOk) delete rest.gitUrl;

  const variables = new Map<string, FileVariable>();
  const missing = new Map(app.missing);
  for (const [key, v] of app.variables) {
    if (isValidUserEnvKey(key) && !v.value.includes("\0")) variables.set(key, v);
    else missing.set(key, "invalid_name");
  }

  const out: SettledApp = {
    ref: app.ref,
    name: app.name,
    role: app.role,
    create: rest,
    repository: gitOk && git ? stripHttpsUserinfo(git).url : null,
    needsRepository: !isImage && !gitOk,
    usable: create !== undefined && (!isImage || image !== undefined),
    variables,
    missing,
    databases: app.databases,
    volumes: [],
    watchPaths: [],
    tasks: [],
    autoDeployOff: app.autoDeploy === false && !isImage,
    domains: app.domains.filter((d) => d.length <= 253),
  };

  if (!isImage && app.build === "NIXPACKS" && (app.buildCommand || app.startCommand)) {
    const build = fit(SetBuildSchema, { buildType: "NIXPACKS", baseDirectory: rest.baseDirectory, nixpacksBuildCmd: oneLine(app.buildCommand), nixpacksStartCmd: oneLine(app.startCommand) }, app.name, notes);
    if (build?.nixpacksBuildCmd || build?.nixpacksStartCmd) out.build = build;
  } else if (!isImage && app.build === "DOCKERFILE" && app.dockerTarget) {
    out.build = fit(SetBuildSchema, { buildType: "DOCKERFILE", baseDirectory: rest.baseDirectory, dockerfilePath: rest.dockerfilePath, dockerBuildTarget: app.dockerTarget }, app.name, notes);
  } else if (!isImage && app.build !== "STATIC" && app.build !== "DOCKERFILE" && app.buildCommand) notes.add(at("buildCommand"), "not_carried");

  if (app.process) out.command = fit(SetContainerCommandSchema, { containerEntrypoint: [`/cnb/process/${app.process}`], containerCommand: null }, app.name, notes);
  else if (app.startCommand && app.role !== "static" && (isImage || app.build !== "NIXPACKS")) {
    if (app.build === "HEROKU" && !isImage) notes.add(at("startCommand"), "not_carried"); // a buildpack image starts what its Procfile names
    else {
      const argv = argvOf(app.startCommand);
      if (argv.length) out.command = fit(SetContainerCommandSchema, app.startAs === "entrypoint" ? { containerEntrypoint: argv, containerCommand: null } : { containerEntrypoint: null, containerCommand: argv }, app.name, notes);
    }
  }
  if (app.releaseCommand && app.role !== "static") {
    // the tools of a buildpack image are on the path only for what its launcher starts
    const run = app.build === "HEROKU" && !isImage ? `/cnb/lifecycle/launcher '${app.releaseCommand.replace(/'/g, `'\\''`)}'` : app.releaseCommand;
    const hooks = SetDeployHooksSchema.safeParse({ preDeployCommand: run, postDeployCommand: null });
    if (hooks.success) out.hooks = hooks.data;
    else notes.add(at("releaseCommand"), "invalid_value");
  }
  if (app.releaseCommand && app.role === "static") notes.add(at("releaseCommand"), "not_carried");
  if (app.health && app.role !== "static") {
    const health = fit(SetHealthCheckSchema, { type: "HTTP", ...app.health }, at("healthCheck"), notes);
    if (health?.path) out.health = health;
  }
  out.limits = fit(SetLimitsSchema, { memoryMb: app.memoryMb, cpus: app.cpus }, app.name, notes);
  out.deploy = fit(SetDeploySettingsSchema, { stopGracePeriodSec: app.stopGraceSec, drainSec: app.drainSec }, app.name, notes);
  if (app.restart) out.restart = fit(SetRestartPolicySchema, { restartPolicy: app.restart.policy, maxRetries: app.restart.maxRetries }, at("restart"), notes);

  const taken = new Set<string>();
  for (const v of app.volumes) {
    const one = SetVolumesSchema.safeParse({ volumes: [{ name: volumeName(v.name, taken), path: v.path }] });
    if (one.success && out.volumes.length < 20) out.volumes.push(...one.data.volumes);
    else notes.add(at(`volume ${v.path}`), "invalid_value");
  }
  for (const glob of app.watchPaths) {
    const one = SetWatchPathsSchema.safeParse({ watchPaths: [glob] });
    if (one.success && out.watchPaths.length < 50) out.watchPaths.push(glob);
    else notes.add(at("watchPaths"), "invalid_value");
  }
  // some of the patterns alone would mean something else: without an exclude more pushes deploy, without an include fewer do
  if (out.watchPaths.length < app.watchPaths.length) out.watchPaths = [];
  for (const task of app.tasks) {
    const one = CreateTaskSchema.safeParse(task);
    if (one.success) out.tasks.push(one.data);
    else notes.add(at(`task ${task.name}`), "invalid_value");
  }
  return out;
}

/** `npm ci\nnpm run build` written over several lines means one after the other. */
function oneLine(command: string | undefined): string | undefined {
  const lines = command?.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")) ?? [];
  if (!lines.length) return undefined;
  // a line that goes on in the next, or a block of the shell, cannot be joined this simply: it stays as it is and is refused by the check
  return lines.length > 1 && lines.every((l) => !/(\\|&&|\|\||\||\bthen|\bdo|\belse|\{|;)$/.test(l) && !/^(if|for|while|case|fi|done|esac)\b/.test(l)) ? lines.join(" && ") : lines.length === 1 ? lines[0] : command;
}
