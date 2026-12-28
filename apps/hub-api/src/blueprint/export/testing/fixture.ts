import { Prisma, type Database } from "@prisma/client";
import type { ExportApp, ExportEnvironment, ExportInput, ExportNames, ExportProject } from "../blueprint";

export type Row = Record<string, unknown>;
type Model = (typeof Prisma.dmmf.datamodel.models)[number];
export type Field = Model["fields"][number];

export const AT = new Date("2026-01-01T00:00:00Z");
export const model = (name: string): Model => Prisma.dmmf.datamodel.models.find((m) => m.name === name)!;
export const columns = (name: string): Field[] => model(name).fields.filter((f) => f.kind !== "object");
const enumValues = (type: string): string[] => Prisma.dmmf.datamodel.enums.find((e) => e.name === type)!.values.map((v) => v.name);

/** A row of the model with nothing set: what may be empty is, the rest has the plainest value there is. */
export function emptyRow(name: string): Row {
  return Object.fromEntries(
    columns(name).map((f) => {
      if (f.isList) return [f.name, []];
      if (!f.isRequired) return [f.name, null];
      if (f.kind === "enum") return [f.name, enumValues(f.type)[0]];
      if (f.type === "DateTime") return [f.name, AT];
      if (f.type === "Boolean") return [f.name, false];
      if (f.type === "Json") return [f.name, {}];
      return [f.name, f.type === "String" ? f.name : 1];
    }),
  );
}

/** Another value than emptyRow has, so that the column shows wherever it is written. */
export function otherValue(f: Field): unknown {
  if (f.isList) return [`changed-${f.name}`];
  if (f.kind === "enum") return enumValues(f.type).at(-1);
  if (f.type === "DateTime") return new Date("2026-06-06T00:00:00Z");
  if (f.type === "Boolean") return true;
  if (f.type === "Json") return { changed: f.name };
  return f.type === "String" ? (f.name.endsWith("Enc") ? sealed(`changed-${f.name}`) : `changed-${f.name}`) : 4711;
}

/** The stand-in for encryption: `sealed:` before the text. */
export const sealed = (v: unknown): string => `sealed:${typeof v === "string" ? v : JSON.stringify(v)}`;
export const open = (stored: string): string => {
  if (!stored.startsWith("sealed:")) throw new Error("not sealed");
  return stored.slice(7);
};

export const app = (over: Row = {}): ExportApp =>
  ({ ...emptyRow("Application"), id: "a1", name: "web", scheduledTasks: [], serviceDomains: [], databaseLinks: [], secretRefs: [], volumeBackupPolicies: [], observe: null, _count: { objectBackupPolicies: 0, logDrains: 0 }, ...over }) as unknown as ExportApp;
export const database = (over: Row = {}): Database => ({ ...emptyRow("Database"), id: "d1", name: "main", credentials: LOGIN, ...over }) as unknown as Database;
export const environment = (over: Row = {}): ExportEnvironment => ({ ...emptyRow("Environment"), id: "e1", name: "production", variables: [], applications: [], databases: [], ...over }) as unknown as ExportEnvironment;
export const project = (over: Row = {}): ExportProject => ({ ...emptyRow("Project"), id: "p1", name: "shop", variables: [], environments: [], ...over }) as unknown as ExportProject;

/** Every id has a name. */
const named = { get: (id: string) => `name of ${id}` } as unknown as ReadonlyMap<string, string>;
export const NAMES: ExportNames = { server: named, cluster: named, gitSource: named, registry: named, destination: named, secretStore: named, testProfile: named };
export const input = (p: ExportProject, names: ExportNames = NAMES, over: Partial<ExportInput> = {}): ExportInput => ({ project: p, names, teamVariables: [], teamSecrets: [], testProfiles: 0, open, ...over });
/** The login of a database, sealed as it is stored. */
export const LOGIN = sealed({ username: "shop", password: "pw-of-the-database", database: "shop" });
