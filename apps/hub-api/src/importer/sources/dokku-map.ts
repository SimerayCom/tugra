import type { ForeignApp, ForeignBuildPack, ForeignDomain, ForeignEnv, ForeignVolume } from "../foreign-fleet";

/**
 * Pure: Dokku's CLI output (`dokku apps:list`, `dokku <plugin>:report <app>`, `config:keys`, `storage:list`, `ps:scale`) mapped onto the
 * neutral fleet. Dokku has no API: an adapter runs these commands on the Dokku host and hands their text here. The formats were taken from
 * Dokku 0.38.34 itself (see __fixtures__/dokku, captured from the official dokku/dokku image with synthetic values).
 * SECRET-FREE: only variable NAMES (`config:keys`), never `config:export`.
 */

/** `=====> <app> <plugin> information` followed by `       Key name:   value` lines → { "key name": "value" } (keys lower-cased). No pattern
 *  here: the text can come from a person's file, and one that looks for spaces twice takes very long on a line of nothing but spaces. */
export function parseReport(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0 || !/^\s\s/.test(line)) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (key) out[key] = line.slice(colon + 1).trim();
  }
  return out;
}

/** The app names under `=====> My Apps`. */
export function parseAppsList(text: string): string[] {
  const names: string[] = [];
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^=+>\s*My Apps/.test(line)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const name = line.trim();
    if (/^[a-z0-9][a-z0-9.-]*$/.test(name)) names.push(name);
  }
  return names;
}

/** `config:keys <app>`: one variable name per line. */
export function parseConfigKeys(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(l));
}

/** `storage:list <app>`: `host:container` bind mounts. */
export function parseStorageList(text: string): Array<{ hostPath: string; mountPath: string }> {
  const out: Array<{ hostPath: string; mountPath: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s+(\/[^:\s]+):(\/[^:\s]*)(?::(?:ro|rw))?\s*$/.exec(line);
    if (m) out.push({ hostPath: m[1], mountPath: m[2] });
  }
  return out;
}

/** `ps:scale <app>`: `proctype: qty` rows below the dashed header. */
export function parseScale(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-z][a-z0-9_-]*):\s+(\d+)\s*$/.exec(line.trim());
    if (m && m[1] !== "proctype") out[m[1]] = Number(m[2]);
  }
  return out;
}

const BUILDERS: Record<string, ForeignBuildPack> = { dockerfile: "dockerfile", herokuish: "herokuish", pack: "paketo", nixpacks: "nixpacks", railpack: "railpack" };

/** `512m` / `1g` / `256` (MB) → MB; null when not a size. */
function sizeMb(v: string | undefined): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec((v ?? "").trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const mb = m[2].toLowerCase() === "g" ? n * 1024 : m[2].toLowerCase() === "k" ? n / 1024 : n;
  return mb > 0 ? Math.round(mb) : undefined;
}

export interface DokkuAppReports {
  apps?: string; // apps:report <app>
  builder?: string;
  domains?: string;
  ports?: string;
  ps?: string;
  resource?: string;
  dockerOptions?: string;
  configKeys?: string;
  storage?: string;
  scale?: string;
}

/**
 * One Dokku app → a neutral ForeignApp. Its image is Dokku's own build on that host, so it moves as a local image. The name follows Dokku's
 * image naming (`dokku/<app>:latest`); the captures above are of apps that were never built, so this is checked against a built app's
 * `docker images` in the adapter's next slice. TLS is not read: the letsencrypt plugin was not installed where the formats were captured.
 */
export function mapDokkuApp(name: string, r: DokkuAppReports, serverRef?: string): ForeignApp {
  const builder = parseReport(r.builder ?? "");
  const domainsRep = parseReport(r.domains ?? "");
  const portsRep = parseReport(r.ports ?? "");
  const ps = parseReport(r.ps ?? "");
  const resource = parseReport(r.resource ?? "");
  const dockerOpts = parseReport(r.dockerOptions ?? "");
  const scale = parseScale(r.scale ?? "");
  const selected = (builder["builder computed selected"] || builder["builder selected"] || builder["builder detected"] || "").trim();

  // Dokku adds `<app>.<global vhost>` (and `<app>.localhost`) by itself: those are not the app's own names. An app with domains turned off has none.
  const generated = new Set([`${name}.localhost`, ...(domainsRep["domains global vhosts"] ?? "").split(/\s+/).filter(Boolean).map((g) => `${name}.${g}`)]);
  const enabled = (domainsRep["domains app enabled"] ?? "true").trim() !== "false";
  const hosts = enabled ? (domainsRep["domains app vhosts"] ?? "").split(/\s+/).filter((h) => h && !generated.has(h)) : [];
  const domains: ForeignDomain[] = hosts.map((host, i) => ({ host, ...(i === 0 ? { primary: true } : {}) }));

  // `ports:report` → the container ports the proxy forwards to (`scheme:host:container`)
  const ports = [...new Set((portsRep["ports map"] || portsRep["ports map detected"] || "").split(/\s+/).map((p) => Number(p.split(":")[2])).filter((n) => Number.isInteger(n) && n > 0 && n < 65536))];

  const env: ForeignEnv[] = parseConfigKeys(r.configKeys ?? "").map((key) => ({ key }));
  const volumes: ForeignVolume[] = parseStorageList(r.storage ?? "").map((v) => ({ hostPath: v.hostPath, mountPath: v.mountPath, type: "bind", ownerRef: name }));

  const memoryMb = sizeMb(resource["resource _default_ limit memory"]);
  const cpus = Number(resource["resource _default_ limit cpu"]);
  const notCarried: NonNullable<ForeignApp["notCarried"]> = [];
  const extraProcs = Object.entries(scale).filter(([p, n]) => p !== "web" && n > 0);
  if (extraProcs.length > 0) notCarried.push({ field: "processes", reason: `process types other than web (${extraProcs.map(([p]) => p).join(", ")}) are not carried`, level: "warn" });
  if (scale.web === 0) notCarried.push({ field: "replicas", reason: "the web process is scaled to 0 on the source", level: "warn" });
  for (const phase of ["build", "deploy", "run"]) {
    if ((dockerOpts[`docker options ${phase}`] ?? "").trim()) notCarried.push({ field: `dockerOptions.${phase}`, reason: "Dokku docker options are not carried; review them and set the ones Tugra allows", level: "warn" });
  }

  return {
    sourceRef: name,
    name,
    kind: "image",
    buildPack: BUILDERS[selected] ?? "unknown",
    image: `dokku/${name}:latest`,
    imageOrigin: "local",
    ...(serverRef ? { serverRef } : {}),
    ...(ports.length ? { ports } : {}),
    ...(domains.length ? { domains } : {}),
    ...(env.length ? { env } : {}),
    ...(volumes.length ? { volumes } : {}),
    replicas: scale.web && scale.web > 0 ? scale.web : 1,
    ...(memoryMb || (Number.isFinite(cpus) && cpus > 0) ? { limits: { ...(memoryMb ? { memoryMb } : {}), ...(Number.isFinite(cpus) && cpus > 0 ? { cpus } : {}) } } : {}),
    ...((ps["ps computed restart policy"] ?? "").trim() ? { restart: ps["ps computed restart policy"].trim() } : {}),
    ...(notCarried.length ? { notCarried } : {}),
  };
}
