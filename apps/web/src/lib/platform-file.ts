/** Import from the project file of another platform: what the hub answers, and what the screen makes of it. */
export type PlatformMissing = { key: string; reason: string };

export interface PlatformFileApp {
  ref: string;
  name: string;
  role: "web" | "private" | "worker" | "static";
  image: string | null;
  repository: string | null;
  branch: string | null;
  buildType: string | null;
  port: number | null;
  variables: string[];
  generated: string[];
  missing: PlatformMissing[];
  databases: { key: string; ref: string }[];
  volumes: string[];
  tasks: { name: string; schedule: string }[];
  domains: string[];
  exists: boolean;
  needsRepository: boolean;
  usable: boolean;
}
export interface PlatformFileDatabase {
  ref: string;
  name: string;
  engine: string;
  version: string | null;
  exists: boolean;
}
export interface PlatformFilePreview {
  format: string;
  apps: PlatformFileApp[];
  databases: PlatformFileDatabase[];
  notes: { field: string; code: string; level: "warn" | "info" }[];
}
export interface PlatformFileInput {
  serverId: string;
  environmentId: string;
  files: { name: string; text: string }[];
  repository?: string;
  branch?: string;
  gitSourceId?: string;
}
interface Item {
  ref: string;
  name: string;
  status: "created" | "exists" | "failed";
  id?: string;
  error?: string;
}
export interface PlatformFileResult {
  apps: (Item & { missing: PlatformMissing[]; problems: { field: string; error: string }[] })[];
  databases: Item[];
}

export const MAX_FILE_CHARS = 512 * 1024;
/** All files of one import: the hub takes 2 MB, the pasted variables and the quoting of the request included. */
export const MAX_ALL_CHARS = 1024 * 1024;

/** What is chosen at first: everything that can be made and is not there yet. */
export function firstChoice(p: PlatformFilePreview): Set<string> {
  return new Set([...p.apps.filter((a) => a.usable && !a.exists).map((a) => a.ref), ...p.databases.filter((d) => !d.exists).map((d) => d.ref)]);
}

/** The body of the apply call. A database that exists already is sent along when a chosen app uses it: the app is linked to it. */
export function chosenRefs(p: PlatformFilePreview, picked: ReadonlySet<string>): { apps: string[]; databases: string[] } {
  const apps = p.apps.filter((a) => picked.has(a.ref));
  const used = new Set(apps.flatMap((a) => a.databases.map((d) => d.ref)));
  return { apps: apps.map((a) => a.ref), databases: p.databases.filter((d) => (d.exists ? used.has(d.ref) : picked.has(d.ref))).map((d) => d.ref) };
}

/** Missing variables in the order of their reasons, so that one reason is said once. */
export function byReason(missing: PlatformMissing[]): [string, string[]][] {
  const out = new Map<string, string[]>();
  for (const m of missing) out.set(m.reason, [...(out.get(m.reason) ?? []), m.key]);
  return [...out];
}
