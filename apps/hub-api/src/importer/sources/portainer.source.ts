import { isUtf8 } from "node:buffer";
import { mapLimit } from "./map-limit";
import type { ForeignFleet, ServiceBundle } from "../foreign-fleet";
import type { FetchedSecrets, ImportSource, ImportSourceCapabilities, SourceProbe } from "../import-source";
import { MAX_CONFIG_FILE_BYTES } from "../import-service-map";
import type { PathStat } from "./portainer-compose";
import { buildPortainerFleet, projectOf, serviceContainers, stackCompose, stackEnv, stackIdOf, type PortainerContainer, type PortainerEndpoint, type PortainerEnvironmentRead, type PortainerImage, type PortainerStack, type PortainerVolume } from "./portainer-map";

/** A minimal authenticated GET client for one Portainer instance (see PortainerHttpClient); a fake in unit tests. */
export interface PortainerClient {
  get<T>(path: string): Promise<T>;
  getBytes(path: string): Promise<Buffer>;
  header(path: string, name: string): Promise<string | undefined>;
}

const DOCKER_TYPES = new Set([1, 2, 4]);
const docker = (endpointId: number, path: string): string => `/endpoints/${endpointId}/docker/${path}`;
const archive = (endpointId: number, containerId: string, path: string): string => docker(endpointId, `containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(path)}`);
/** Paths looked at in one stack; the rest is judged by name. Per stack, so that the plan and the import look at the same ones. */
const MAX_BINDS = 100;
const list = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

const DIR_BIT = 0x80000000; // Go's os.ModeDir
/** Docker's own description of a path in a container (`X-Docker-Container-Path-Stat`: base64 JSON); undefined when it is not one. */
export function parsePathStat(header: string | undefined): PathStat | undefined {
  try {
    const v = JSON.parse(Buffer.from(header ?? "", "base64").toString("utf8")) as { size?: unknown; mode?: unknown };
    if (typeof v?.mode !== "number" || typeof v.size !== "number") return undefined;
    return { dir: v.mode >= DIR_BIT, size: v.size };
  } catch {
    return undefined;
  }
}

/** The first regular file of a tar archive (the answer of Docker's archive endpoint for one file); undefined when it is not one. */
export function firstTarFile(tar: Buffer): { body: Buffer; executable: boolean } | undefined {
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) return undefined;
    const size = parseInt(header.subarray(124, 136).toString("latin1").replace(/[\0 ]+$/, ""), 8);
    if (!Number.isFinite(size) || size < 0) return undefined;
    const type = String.fromCharCode(header[156]);
    if (type === "0" || type === "\0") {
      const mode = parseInt(header.subarray(100, 108).toString("latin1").replace(/[\0 ]+$/, ""), 8);
      return at + 512 + size <= tar.length ? { body: tar.subarray(at + 512, at + 512 + size), executable: (mode & 0o100) !== 0 } : undefined;
    }
    if (type !== "x" && type !== "g" && type !== "L") return undefined; // a directory or a link is not a config file
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

/**
 * The `portainer` import source. Read-only: it lists environments, stacks and containers, and the apply reads a stack's variables and
 * config files again, on the hub only. The access token is never written anywhere but the encrypted import session.
 */
export class PortainerSource implements ImportSource {
  readonly kind = "portainer" as const;

  constructor(private readonly client: PortainerClient) {}

  capabilities(): ImportSourceCapabilities {
    return { apiRead: true, sshRead: false, dbDataDump: false, volumeRead: false };
  }

  private async stacks(): Promise<PortainerStack[]> {
    return list<PortainerStack>(await this.client.get<unknown>("/stacks")).filter((s) => typeof s?.Id === "number");
  }

  private async endpoints(): Promise<PortainerEndpoint[]> {
    const v = await this.client.get<unknown>("/endpoints");
    if (!Array.isArray(v)) throw new Error("Portainer did not answer with a list of environments");
    return (v as PortainerEndpoint[]).filter((e) => typeof e?.Id === "number");
  }

  async verify(): Promise<{ ok: boolean; version?: string; detail?: string }> {
    try {
      await this.endpoints();
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : "verification failed" };
    }
  }

  async probe(): Promise<SourceProbe> {
    await this.endpoints();
    return { apps: 0, databases: 0, services: (await this.stacks()).length, sensitive: null };
  }

  /** The containers of an environment. A path the stacks in `projects` mount from the server is marked as a file or a folder: only the container can tell. */
  private async containers(endpointId: number, projects: ReadonlySet<string>): Promise<PortainerContainer[]> {
    const all = list<PortainerContainer>(await this.client.get<unknown>(docker(endpointId, "containers/json?all=1")));
    const binds = [...projects].flatMap((project) =>
      [...serviceContainers(project, all)]
        .flatMap(([service, c]) => (c.Mounts ?? []).filter((m) => m.Type === "bind" && m.Destination && !m.Destination.endsWith(".sock")).map((mount) => ({ id: c.Id, mount, at: `${service} ${mount.Destination}` })))
        .sort((a, b) => (a.at < b.at ? -1 : 1))
        .slice(0, MAX_BINDS),
    );
    await mapLimit(binds, 6, async ({ id, mount }) => {
      // without an answer the path's name decides (see portainer-compose)
      mount.Stat = parsePathStat(await this.client.header(archive(endpointId, id, mount.Destination!), "X-Docker-Container-Path-Stat").catch(() => undefined));
    });
    return all;
  }

  private async readEnvironment(endpoint: PortainerEndpoint, stacks: readonly PortainerStack[]): Promise<PortainerEnvironmentRead> {
    if (!DOCKER_TYPES.has(endpoint.Type ?? 0)) return { endpoint, docker: null };
    const id = endpoint.Id;
    try {
      const containers = await this.containers(id, new Set(stacks.filter((s) => s.EndpointId === id && s.Type === 2).map(projectOf)));
      const [info, volumes, images, df] = await Promise.all([
        this.client.get<{ ID?: string }>(docker(id, "info")),
        this.client.get<{ Volumes?: PortainerVolume[] | null }>(docker(id, "volumes")),
        this.client.get<unknown>(docker(id, "images/json")).catch(() => []),
        // Sizes are a help on the review screen, never a condition: a large server can take longer than the read allows.
        this.client.get<{ Volumes?: Array<{ Name?: string; UsageData?: { Size?: number } | null }> | null }>(docker(id, "system/df?type=volume")).catch(() => null),
      ]);
      const volumeBytes: Record<string, number> = {};
      for (const v of list<{ Name?: string; UsageData?: { Size?: number } | null }>(df?.Volumes)) if (v.Name && typeof v.UsageData?.Size === "number") volumeBytes[v.Name] = v.UsageData.Size;
      return { endpoint, docker: { daemonId: info?.ID, containers, volumes: list(volumes?.Volumes), images: list<PortainerImage>(images), volumeBytes } };
    } catch {
      return { endpoint, docker: null }; // the environment is listed as not reachable, with everything on it
    }
  }

  async discover(): Promise<ForeignFleet> {
    const [endpoints, stacks] = [await this.endpoints(), await this.stacks()];
    const [environments, files, registries, me] = await Promise.all([
      mapLimit(endpoints, 4, (e) => this.readEnvironment(e, stacks)),
      mapLimit(stacks, 4, async (stack) => ({ stack, file: stack.Type === 2 ? await this.stackFile(stack.Id).catch(() => null) : null })),
      this.client.get<unknown>("/registries").then((r) => list<{ Name?: string }>(r)).catch(() => []),
      this.client.get<{ Role?: number }>("/users/me").catch(() => undefined),
    ]);
    return buildPortainerFleet({ environments, stacks: files, registries, ...(typeof me?.Role === "number" ? { admin: me.Role === 1 } : {}) });
  }

  private async stackFile(id: number): Promise<string | null> {
    const r = await this.client.get<{ StackFileContent?: unknown }>(`/stacks/${id}/file`);
    return typeof r?.StackFileContent === "string" && r.StackFileContent.trim() ? r.StackFileContent : null;
  }

  async fetchSecrets(): Promise<FetchedSecrets> {
    return { values: {}, unresolved: [] }; // every resource is a stack: see fetchServiceBundle
  }

  /** A stack's variables and config files (server-side only, at preview and apply). */
  async fetchServiceBundle(ref: string): Promise<ServiceBundle | undefined> {
    const id = stackIdOf(ref);
    if (id === undefined) return undefined;
    const [stack, file] = await Promise.all([this.client.get<PortainerStack>(`/stacks/${id}`), this.stackFile(id)]);
    if (!file || typeof stack?.EndpointId !== "number") return undefined;
    const endpointId = stack.EndpointId;
    const prepared = stackCompose(stack, file, await this.containers(endpointId, new Set([projectOf(stack)])));
    if ("refused" in prepared) return undefined;
    const values: Record<string, string> = Object.create(null);
    for (const name of prepared.emptyVars) values[name] = "";
    const env = stackEnv(stack);
    for (const [k, v] of env) values[k] = v;
    for (const [alias, name] of Object.entries(prepared.aliases)) values[alias] = env.get(name) ?? "";
    const files = await mapLimit(prepared.files, 4, async (f) => {
      if (f.tooLarge) return null;
      try {
        const file = firstTarFile(await this.client.getBytes(archive(endpointId, f.containerId, f.target)));
        if (!file || file.body.length > MAX_CONFIG_FILE_BYTES || !isUtf8(file.body) || file.body.includes(0)) return null;
        return { path: f.path, content: file.body.toString("utf8"), ...(file.executable ? { mode: "0755" } : {}) };
      } catch {
        return null; // reported as a needed file that could not be read
      }
    });
    return { values, unresolved: [], files: files.filter((f) => f !== null) };
  }

  async close(): Promise<void> {}
}
