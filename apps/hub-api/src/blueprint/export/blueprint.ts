import type { Application, AppDatabaseLink, AppServiceDomain, Database, Environment, EnvironmentVariable, Project, ProjectVariable, ScheduledTask, SecretRef, VolumeBackupPolicy } from "@prisma/client";
import { stringify } from "yaml";
import { parseEnvMeta, type EnvMeta } from "../../common/env-flags";
import type { DbCredentials } from "../../databases/database-script";
import type { RegistryAuth } from "../../deploy/deploy-script";
import { cleanGitUrl } from "../../deploy/git-url";
import { readSettings } from "../../deploy-gates/settings";
import type { VariableRow } from "../../shared-variables/variable-layers";
import {
  APP_FIELDS,
  DATABASE_FIELDS,
  DATABASE_LINK_FIELDS,
  ENVIRONMENT_FIELDS,
  ENVIRONMENT_VARIABLE_FIELDS,
  PROJECT_FIELDS,
  PROJECT_VARIABLE_FIELDS,
  SECRET_REF_FIELDS,
  SERVICE_DOMAIN_FIELDS,
  TASK_FIELDS,
  VOLUME_POLICY_FIELDS,
  type RefKind,
  type Rule,
} from "./fields";
import { hideInField, hideInJson, hideInText, secretValues } from "./hide";

/** The version of the format. It changes only when a file of the old one would mean something else. */
export const BLUEPRINT_VERSION = 1;

export type ExportApp = Application & {
  scheduledTasks: ScheduledTask[];
  serviceDomains: AppServiceDomain[];
  databaseLinks: Array<AppDatabaseLink & { database: Pick<Database, "name" | "environmentId" | "credentials"> }>;
  secretRefs: SecretRef[];
  volumeBackupPolicies: VolumeBackupPolicy[];
  observe: { id: string } | null;
  _count: { objectBackupPolicies: number; logDrains: number };
};
export type ExportEnvironment = Environment & { variables: EnvironmentVariable[]; applications: ExportApp[]; databases: Database[] };
export type ExportProject = Project & { variables: ProjectVariable[]; environments: ExportEnvironment[] };

export interface ExportNames extends Record<RefKind, ReadonlyMap<string, string>> {
  testProfile: ReadonlyMap<string, string>;
}

export interface ExportInput {
  project: ExportProject;
  names: ExportNames;
  /** The variables every app of the team gets. They are not in the file, but may stand in a text of the project. */
  teamVariables: readonly VariableRow[];
  /** Stored credentials of the team that the apps use: of registries, git sources, backup destinations and secret stores. */
  teamSecrets: readonly string[];
  /** How many test profiles belong to the project alone. */
  testProfiles: number;
  /** Decrypts a stored secret. It throws when it cannot, and then nothing is exported: without the values nobody knows what to hide. */
  open: (stored: string) => string;
}

export type Obj = Record<string, unknown>;
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byName = <T extends { name: string; createdAt: Date; id: string }>(rows: readonly T[]): T[] => [...rows].sort((a, b) => compare(a.name, b.name) || a.createdAt.getTime() - b.createdAt.getTime() || compare(a.id, b.id));
const sortedBy = <T>(rows: readonly T[], key: (x: T) => string): T[] => [...rows].sort((a, b) => compare(key(a), key(b)));

/** Nothing was set: the field is left out. `false` and `0` are settings. */
export const unset = (v: unknown): boolean => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "object" && !(v instanceof Date) && !Array.isArray(v) && !Object.keys(v as object).length);

/** JSON with its keys in one order, so that the same settings are the same bytes. */
export function ordered(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(ordered);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => compare(a, b)).map(([k, x]) => [k, ordered(x)]));
  return v;
}

function put(out: Obj, path: string, value: unknown): void {
  if (!unset(value)) setAt(out, path, value);
}

function setAt(out: Obj, path: string, value: unknown): void {
  const parts = path.split(".");
  let at = out;
  for (const p of parts.slice(0, -1)) at = (at[p] ??= {}) as Obj;
  at[parts[parts.length - 1]!] = value;
}

/** The values to hide in the texts; null = the texts as they are stored, which only a comparison inside the hub reads (see nodesOf). */
type Hide = readonly string[] | null;

/** Everything the maps in fields.ts decide without code of their own. */
function copy(row: object, fields: Record<string, Rule>, names: ExportNames, hide: Hide, special: Record<string, unknown> = {}): Obj {
  const out: Obj = {};
  const secrets: string[] = [];
  const missing: string[] = [];
  for (const [column, rule] of Object.entries(fields)) {
    if ("skip" in rule) continue;
    if ("by" in rule) {
      put(out, rule.by, special[rule.by]);
      continue;
    }
    const value = (row as Obj)[column];
    if (value === false && ("secret" in rule || "missing" in rule)) continue;
    if ("to" in rule && "emptyIsSet" in rule && rule.emptyIsSet && Array.isArray(value) && !value.length) {
      setAt(out, rule.to, value);
      continue;
    }
    if (unset(value)) continue;
    if ("secret" in rule) secrets.push(rule.secret);
    else if ("missing" in rule) missing.push(rule.missing);
    else if ("ref" in rule) {
      const name = names[rule.ref].get(value as string);
      if (name === undefined) missing.push(rule.to); // what it named is gone
      else put(out, rule.to, name);
    } else if (rule.as === "address") put(out, rule.to, hide ? hideInText(cleanGitUrl(value as string)!, hide) : cleanGitUrl(value as string));
    else if (!hide) put(out, rule.to, ordered(value));
    else put(out, rule.to, ordered(rule.as === "written" ? hideInJson(value, hide) : hideInField(value, hide)));
  }
  put(out, "secrets", secrets.sort(compare));
  put(out, "notIncluded", missing.sort(compare));
  return out;
}

const record = (stored: string | null, open: ExportInput["open"]): Record<string, string> => (stored ? (JSON.parse(open(stored)) as Record<string, string>) : {});

/** Variables by name, with what is set for each; never a value. */
function variables(names: Iterable<string>, meta: EnvMeta = {}, writeOnly: readonly string[] = []): Obj[] {
  const hidden = new Set(writeOnly);
  return [...new Set(names)].sort(compare).map((name) => ({ name, ...(hidden.has(name) ? { writeOnly: true } : {}), ...(meta[name] ?? {}) }));
}

const sharedVariables = (rows: ReadonlyArray<ProjectVariable | EnvironmentVariable>, fields: Record<string, Rule>, names: ExportNames): Obj[] =>
  sortedBy(rows, (r) => r.key).map((r) => copy(r, fields, names, [], { writeOnly: r.writeOnly || null }));

/** The app's own variables, build arguments and build secrets. */
const ownOf = (app: ExportApp, open: ExportInput["open"]) => ({
  own: app.envEnc ? record(app.envEnc, open) : ((app.env as Record<string, string> | null) ?? {}),
  args: record(app.buildArgsEnc, open),
  buildSecrets: record(app.buildSecretsEnc, open),
});

/** Every secret of the project, whoever it belongs to: a task of one app may hold the password of the database next to it. */
function secretsOf(input: ExportInput): string[] {
  const { project, open } = input;
  const variables: Array<readonly [string, string]> = [];
  const certain: Array<string | null | undefined> = input.teamSecrets.map(open);
  const login = (stored: string) => {
    const l = JSON.parse(open(stored)) as DbCredentials;
    certain.push(l.password, l.rootPassword);
  };
  for (const row of [...input.teamVariables, ...project.variables, ...project.environments.flatMap((e) => e.variables)]) {
    const value = open(row.valueEnc);
    if (row.writeOnly) certain.push(value);
    else variables.push([row.key, value]);
  }
  for (const app of project.environments.flatMap((e) => e.applications)) {
    const { own, args, buildSecrets } = ownOf(app, open);
    variables.push(...Object.entries(own), ...Object.entries(args));
    certain.push(...app.writeOnlyEnv.map((k) => own[k]), ...Object.values(buildSecrets), app.webhookToken, app.webhookSecret);
    for (const stored of [app.gitTokenEnc, app.gitSshKeyEnc]) if (stored) certain.push(open(stored));
    if (app.registryAuthEnc) certain.push((JSON.parse(open(app.registryAuthEnc)) as RegistryAuth).token);
    for (const link of app.databaseLinks) login(link.database.credentials);
  }
  for (const db of project.environments.flatMap((e) => e.databases)) {
    login(db.credentials);
    variables.push(...Object.entries(record(db.envEnc, open)));
    if (db.configFileEnc) certain.push(...[...open(db.configFileEnc).matchAll(/^[ \t]*(?:requirepass|masterauth)[ \t]+["']?([^\s"']+)/gim)].map((m) => m[1]));
  }
  return secretValues(variables, certain);
}

function appNode(app: ExportApp, env: ExportEnvironment, input: ExportInput, hide: Hide): Obj {
  const { names, open, project } = input;
  const { own, args, buildSecrets } = ownOf(app, open);
  const gate = readSettings(app.deployGate);
  const testProfile = gate?.testProfileId ? names.testProfile.get(gate.testProfileId) : undefined;
  const out = copy(app, APP_FIELDS, names, hide, {
    variables: variables(Object.keys(own), parseEnvMeta(app.envMetaEnc ? open(app.envMetaEnc) : null), app.writeOnlyEnv),
    "build.arguments": Object.keys(args).sort(compare),
    "build.secrets": Object.keys(buildSecrets).sort(compare),
    "source.reportDeployments": app.gitReportSince ? true : null,
    // a generated address belongs to the server; the app gets one there again
    "domains.host": app.domainKind === "magic" ? null : app.domain,
    "domains.passwordUsers": userNames(app.basicAuthUsers),
    "deploy.gate": gate && {
      approval: gate.approval,
      ...(testProfile !== undefined ? { tests: testProfile, testWaitMinutes: gate.testWaitMin, withoutResult: gate.whenUnknown } : {}),
      ...(gate.freezes.length ? { freezes: gate.freezes.map(ordered) } : {}),
      ...(gate.scan ? { scan: ordered({ from: gate.scan.from, onlyFixable: gate.scan.onlyFixable, withoutResult: gate.scan.whenUnknown, ...(gate.scan.ignore.length ? { ignore: gate.scan.ignore } : {}) }) } : {}),
    },
  });
  put(out, "tasks", byName(app.scheduledTasks).map((x) => copy(x, TASK_FIELDS, names, hide)));
  put(out, "domains.services", [...app.serviceDomains].sort((a, b) => compare(a.service, b.service) || compare(a.hostname, b.hostname)).map((x) => copy(x, SERVICE_DOMAIN_FIELDS, names, hide)));
  put(out, "volumeBackups.volumes", sortedBy(app.volumeBackupPolicies, (x) => x.volumeName).map((x) => copy(x, VOLUME_POLICY_FIELDS, names, hide)));
  put(out, "externalSecrets", sortedBy(app.secretRefs, (x) => x.envVar).map((x) => ({ ...copy(x, SECRET_REF_FIELDS, names, hide, { variable: x.pathPrefix === null ? x.envVar : null }), ...(x.pathPrefix === "" ? { prefix: "" } : {}) })));
  put(
    out,
    "databaseLinks",
    sortedBy(app.databaseLinks, (x) => x.envVar).map((x) => {
      const home = project.environments.find((e) => e.id === x.database.environmentId);
      // the name alone means a database of the same environment
      const database = home?.id === env.id ? x.database.name : home ? { environment: home.name, name: x.database.name } : { anotherProject: true, name: x.database.name };
      return copy(x, DATABASE_LINK_FIELDS, names, hide, { database });
    }),
  );
  const also = [...(app._count.objectBackupPolicies ? ["objectBackups"] : []), ...(app._count.logDrains ? ["logDrains"] : []), ...(app.observe ? ["observe"] : []), ...(gate?.testProfileId && testProfile === undefined ? ["deploy.gate.tests"] : [])];
  if (also.length) out.notIncluded = [...((out.notIncluded as string[] | undefined) ?? []), ...also].sort(compare);
  return last(out);
}

/** What the reader has to add comes at the end of the resource. */
function last(out: Obj): Obj {
  const { secrets, notIncluded, ...rest } = out;
  return { ...rest, ...(secrets ? { secrets } : {}), ...(notIncluded ? { notIncluded } : {}) };
}

/** The names of the people a basic-auth login exists for; their password hashes stay here. */
function userNames(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((u: { user?: unknown } | null) => (typeof u?.user === "string" ? [u.user] : [])).sort(compare);
}

function databaseNode(db: Database, input: ExportInput, hide: Hide): Obj {
  const { names, open } = input;
  const login = JSON.parse(open(db.credentials)) as DbCredentials;
  const own = record(db.envEnc, open);
  const out = copy(db, DATABASE_FIELDS, names, hide, { login: { ...(login.username ? { user: login.username } : {}), ...(login.database ? { database: login.database } : {}) }, variables: variables(Object.keys(own)) });
  out.secrets = [...((out.secrets as string[] | undefined) ?? []), "password"].sort(compare);
  return last(out);
}

/** One app or database as the file has it: `shown` as it is exported, `stored` with its texts unchanged. `stored` is only compared with. */
export interface Nodes {
  shown: Obj;
  stored: Obj;
}

/** What the project has now, by id, to compare a file with, and the values no answer may contain. */
export function nodesOf(input: ExportInput): { hide: readonly string[]; byId: Map<string, Nodes> } {
  const hide = secretsOf(input);
  const byId = new Map<string, Nodes>([[input.project.id, { shown: copy(input.project, PROJECT_FIELDS, input.names, hide), stored: copy(input.project, PROJECT_FIELDS, input.names, null) }]]);
  for (const env of input.project.environments) {
    for (const a of env.applications) if (!a.isPreview) byId.set(a.id, { shown: appNode(a, env, input, hide), stored: appNode(a, env, input, null) });
    for (const d of env.databases) if (!d.temporary) byId.set(d.id, { shown: databaseNode(d, input, hide), stored: databaseNode(d, input, null) });
  }
  return { hide, byId };
}

/** The project as plain data, in the order the file has. */
export function blueprintOf(input: ExportInput): Obj {
  const { project, names } = input;
  const hide = secretsOf(input);
  const environments = byName(project.environments).map((env) => {
    const out = copy(env, ENVIRONMENT_FIELDS, names, []);
    put(out, "variables", sharedVariables(env.variables, ENVIRONMENT_VARIABLE_FIELDS, names));
    put(out, "apps", byName(env.applications.filter((a) => !a.isPreview)).map((a) => appNode(a, env, input, hide)));
    put(out, "databases", byName(env.databases.filter((d) => !d.temporary)).map((d) => databaseNode(d, input, hide)));
    return out;
  });
  const head = copy(project, PROJECT_FIELDS, names, hide);
  if (input.testProfiles) head.notIncluded = ["testProfiles"];
  return { version: BLUEPRINT_VERSION, project: head, ...(project.variables.length ? { variables: sharedVariables(project.variables, PROJECT_VARIABLE_FIELDS, names) } : {}), environments };
}

const HEADER = `# The settings of a project, exported from Tugra.
# Values of variables and other secrets are not in this file, only their names.
# "secrets" lists what else has to be entered again, "notIncluded" what this file does not describe,
# and <hidden> stands where a secret was inside a text.
`;

/** The file. The same settings always make the same bytes: no time, no id, every list and key in a fixed order. */
export function blueprintYaml(input: ExportInput): string {
  return HEADER + stringify(blueprintOf(input), { aliasDuplicateObjects: false, lineWidth: 0, version: "1.2" });
}
