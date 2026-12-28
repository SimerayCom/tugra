import { z } from "zod";
import { CreateAppSchema, type CreateAppInput } from "../../applications/dto";
import { ENGINES } from "../../databases/database-script";
import { CreateDatabaseSchema, type CreateDatabaseInput } from "../../databases/dto";
import { slug } from "../../databases/databases.service";
import { cleanGitUrl } from "../../deploy/git-url";
import { defaultSoakFor } from "../../deploy/deploy-script";
import { unset, type Obj } from "../export/blueprint";
import { NEW_APP } from "./app-steps";
import { isEngine, newDatabase } from "./database-steps";
import { PlanProblem, type PlanContext } from "./settle";
import { hasHidden, isObj, type Flat } from "./values";

/** The environment is known only once it is made; the first deployment is somebody's own decision. */
export type NewApp = Omit<CreateAppInput, "environmentId">;
export type NewDatabase = Omit<CreateDatabaseInput, "environmentId">;

const Name = z.string().trim().min(1).max(100);
const defined = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([, v]) => !unset(v)));

/** A plain setting of the source as the app is made with it. A text that misses its secret makes no app. */
function needed(given: Flat, path: string): unknown {
  const v = given.values.get(path) ?? undefined;
  if (hasHidden(v)) throw new PlanProblem("hidden", path);
  return v;
}

/** What an app of the file is made with, and the settings it then has: everything else is written over them, one setting after another. */
export function newApp(name: string, given: Flat, serverId: string, ctx: PlanContext): { input: NewApp; has: Obj } {
  const source = given.values.get("source.type") ?? "IMAGE";
  const template = needed(given, "template");
  const expose = given.values.get("domains.expose");
  // an address of its own is set afterwards: one that is taken must not keep the app from being made
  const exposeMode = given.values.get("domains.host") == null && (expose === "magic" || expose === "port") ? expose : "none";
  const hostPort = given.values.get("network.hostPort") ?? undefined;
  const base: Obj = { name: Name.parse(name), serverId, source, exposeMode, ...defined({ hostPort, templateSlug: template }) };
  const has = structuredClone(NEW_APP) as Record<string, Obj>;
  Object.assign(has, { template, domains: { ...has.domains, expose: exposeMode }, network: { ...has.network, hostPort } });
  has.source = { ...has.source, type: source };
  has.deploy = { ...has.deploy, watchSeconds: defaultSoakFor(String(source)) };

  const repository = needed(given, "source.repository");
  const composeFile = needed(given, "compose.file");
  if (source === "IMAGE") {
    const image = needed(given, "source.image");
    has.source.image = image;
    return { input: CreateAppSchema.parse(defined({ ...base, image })), has };
  }
  if (source === "GIT" && unset(repository)) {
    const text = needed(given, "build.dockerfile");
    has.source = { ...has.source, branch: null, deployOnPush: false };
    has.build = { ...has.build, type: "DOCKERFILE", dockerfile: text, sourceCommit: "OFF" };
    return { input: CreateAppSchema.parse(defined({ ...base, inlineDockerfile: text })), has };
  }
  if (source === "COMPOSE" && unset(repository)) {
    has.compose = { file: composeFile };
    return { input: CreateAppSchema.parse(defined({ ...base, composeFile })), has };
  }
  const branch = needed(given, "source.branch") ?? "main";
  const gitSource = given.values.get("source.gitSource");
  const path = source === "COMPOSE" ? (needed(given, "compose.path") ?? "docker-compose.yml") : undefined;
  let gitSourceId: string | undefined;
  if (!unset(gitSource)) {
    try {
      gitSourceId = ctx.idOf("gitSource", String(gitSource));
      has.source.gitSource = gitSource;
    } catch (e) {
      if (!(e instanceof PlanProblem)) throw e; // the app is made without it, and the comparison says that the name is not known
    }
  }
  Object.assign(has.source, { repository: cleanGitUrl(String(repository)), branch });
  if (path) has.compose = { path };
  return { input: CreateAppSchema.parse(defined({ ...base, gitUrl: repository, gitBranch: branch, gitSourceId, composePath: path })), has };
}

const IDENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;
/** The same for a database. Its password is made anew. */
export function newDatabaseOf(name: string, given: Flat, serverId: string): { input: NewDatabase; database: string; has: Obj } {
  const engine = given.values.get("engine");
  if (!isEngine(engine)) throw new PlanProblem("invalid", "engine");
  const version = unset(given.values.get("version")) ? ENGINES[engine].defaultVersion : String(given.values.get("version"));
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(version)) throw new PlanProblem("invalid", "version");
  const login = given.values.get("login");
  const database = isObj(login) && typeof login.database === "string" && IDENT.test(login.database) ? login.database : slug(name);
  return { input: CreateDatabaseSchema.parse({ name: Name.parse(name), serverId, engine, version }), database, has: newDatabase(engine, version, database) };
}
