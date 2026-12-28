import { parse } from "yaml";
import { BLUEPRINT_VERSION, type Obj } from "../export/blueprint";
import { isObj } from "./values";

export const MAX_FILE_BYTES = 1024 * 1024;
const MAX_RESOURCES = 500;
const MAX_NODES = 200_000;
const MAX_DEPTH = 40;

export const FILE_ERRORS = ["file_too_large", "file_broken", "file_unknown", "file_version", "name_missing"] as const;
export type FileErrorCode = (typeof FILE_ERRORS)[number];
const MESSAGES: Record<FileErrorCode, string> = {
  file_too_large: "the file is too large",
  file_broken: "the file is not valid YAML",
  file_unknown: "this is not a file of project settings",
  file_version: "the file was made by a version of Tugra this one does not know",
  name_missing: "every environment, app and database in the file needs a name",
};
/** Why a file cannot be used. It never quotes the file: a broken line may hold a secret. */
export class BlueprintFileError extends Error {
  constructor(
    readonly code: FileErrorCode,
    readonly line?: number,
  ) {
    super(MESSAGES[code]);
  }
}

export interface FileResource {
  name: string;
  node: Obj;
}
export interface FileEnvironment extends FileResource {
  apps: FileResource[];
  databases: FileResource[];
}
export interface BlueprintFile {
  project: Obj;
  variables: unknown;
  environments: FileEnvironment[];
  /** Names at the top of the file that mean nothing here. */
  unknown: string[];
}

/** Aliases can make a small file a large one; what is walked later is bounded here. */
function assertSize(value: unknown): void {
  let left = MAX_NODES;
  const walk = (v: unknown, depth: number): void => {
    if (--left < 0 || depth > MAX_DEPTH) throw new BlueprintFileError("file_too_large");
    if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (isObj(v)) for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(value, 0);
}

function resource(v: unknown): FileResource {
  const name = isObj(v) && (typeof v.name === "string" || typeof v.name === "number") ? String(v.name).trim() : ""; // as the names here are stored
  if (!name || name.length > 200) throw new BlueprintFileError("name_missing");
  return { name, node: v as Obj };
}
function resources(v: unknown): FileResource[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new BlueprintFileError("file_unknown");
  return v.map(resource);
}

export function readBlueprint(text: string): BlueprintFile {
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new BlueprintFileError("file_too_large");
  let file: unknown;
  try {
    file = parse(text, { version: "1.2", uniqueKeys: false /* the check compares every key with every other */, maxAliasCount: 50, logLevel: "error" });
  } catch (e) {
    if (e instanceof ReferenceError && e.message.startsWith("Excessive")) throw new BlueprintFileError("file_too_large");
    throw new BlueprintFileError("file_broken", (e as { linePos?: Array<{ line: number }> }).linePos?.[0]?.line);
  }
  assertSize(file);
  if (!isObj(file) || !Object.hasOwn(file, "version") || !Array.isArray(file.environments)) throw new BlueprintFileError("file_unknown");
  if (file.version !== BLUEPRINT_VERSION) throw new BlueprintFileError("file_version");
  const environments = resources(file.environments).map((e): FileEnvironment => ({ ...e, apps: resources(e.node.apps), databases: resources(e.node.databases) }));
  if (environments.reduce((n, e) => n + 1 + e.apps.length + e.databases.length, 0) > MAX_RESOURCES) throw new BlueprintFileError("file_too_large");
  return {
    project: isObj(file.project) ? file.project : {},
    variables: file.variables,
    environments,
    unknown: Object.keys(file).filter((k) => !["version", "project", "variables", "environments"].includes(k)),
  };
}
