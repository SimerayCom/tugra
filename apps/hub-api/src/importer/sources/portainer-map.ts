import { VOLUME_NAME_RE } from "../migration-volume";
import type { ForeignDomain, ForeignFleet, ForeignServer, ForeignService, ForeignServiceMember, NotMoved } from "../foreign-fleet";
import { why, type Unmapped } from "../reason";
import { transformServiceCompose } from "../import-service-map";
import { ANONYMOUS_VOLUME_RE, prepareStackCompose, type SourceMember, type PathStat, type SourceMount, type StackCompose } from "./portainer-compose";

/**
 * Pure: what one read of a Portainer instance becomes. A compose stack is ONE {@link ForeignService} (its databases stay inside it and
 * move with their volumes); everything else Portainer shows is listed in `notMoved` with a fixed reason, so nothing is left out silently.
 * The fleet carries names, images and compose text, never a variable's value.
 */

export interface PortainerPair {
  name?: string;
  value?: string;
}
export interface PortainerEndpoint {
  Id: number;
  Name?: string;
  /** 1 Docker, 2 agent, 3 Azure ACI, 4 edge agent, 5 Kubernetes, 6 agent on Kubernetes, 7 edge agent on Kubernetes. */
  Type?: number;
  URL?: string;
  PublicURL?: string;
}
export interface PortainerStack {
  Id: number;
  Name?: string;
  /** 1 Swarm, 2 compose, 3 Kubernetes. */
  Type?: number;
  EndpointId?: number;
  /** 1 active, 2 stopped. */
  Status?: number;
  Env?: PortainerPair[] | null;
  AdditionalFiles?: string[] | null;
  GitConfig?: { URL?: string } | null;
}
export interface PortainerContainer {
  Id: string;
  Names?: string[] | null;
  Image?: string;
  Labels?: Record<string, string> | null;
  Mounts?: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string; /** Added by the adapter, not by Docker. */ Stat?: PathStat }> | null;
}
export interface PortainerVolume {
  Name?: string;
}
export interface PortainerImage {
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
}

/** What was read of one environment. `null` = it did not answer. */
export interface PortainerEnvironmentRead {
  endpoint: PortainerEndpoint;
  docker: null | {
    /** The Docker daemon's own id: two servers can both run a project called `shop`, and only this tells their volumes apart. */
    daemonId?: string;
    containers: PortainerContainer[];
    volumes: PortainerVolume[];
    images: PortainerImage[];
    /** Volume name -> bytes, when the daemon answered in time. */
    volumeBytes: Record<string, number>;
  };
}

export interface PortainerRead {
  environments: PortainerEnvironmentRead[];
  /** `file` null = the stack's file could not be read. */
  stacks: Array<{ stack: PortainerStack; file: string | null }>;
  registries: Array<{ Name?: string }>;
  /** false = the token's user is not an administrator, so Portainer lists only what this user may open. */
  admin?: boolean;
}

export const PROJECT_LABEL = "com.docker.compose.project";
export const SERVICE_LABEL = "com.docker.compose.service";
const DOCKER_TYPES = new Set([1, 2, 4]);
const PORTAINER_IMAGE_RE = /(^|\/)portainer\/(portainer|agent)/;

export const environmentRef = (id: number): string => `env-${id}`;
export const stackRef = (id: number): string => `stack-${id}`;
export const stackIdOf = (ref: string): number | undefined => {
  const m = /^stack-(\d{1,9})$/.exec(ref);
  return m ? Number(m[1]) : undefined;
};

const containerName = (c: PortainerContainer): string => (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, "");

/** Compose names a project in lower case; Portainer uses the stack's name for it. */
export const projectOf = (stack: PortainerStack): string => (stack.Name ?? "").toLowerCase();

export const stackEnv = (stack: PortainerStack): Map<string, string> =>
  new Map((stack.Env ?? []).filter((p): p is { name: string; value?: string } => typeof p?.name === "string" && p.name !== "").map((p) => [p.name, typeof p.value === "string" ? p.value : ""]));

/** A leftover of `docker compose run`: it carries the service's labels and is not the service. */
const isOneOff = (c: PortainerContainer): boolean => c.Labels?.["com.docker.compose.oneoff"]?.toLowerCase() === "true";

/** The container that stands for each service of a compose project, by service name: the first one of a scaled service. */
export function serviceContainers(project: string, containers: readonly PortainerContainer[]): Map<string, PortainerContainer> {
  const number = (c: PortainerContainer): number => Number(c.Labels?.["com.docker.compose.container-number"]) || 1;
  const own = containers.filter((c) => c.Labels?.[PROJECT_LABEL] === project && c.Labels[SERVICE_LABEL] && !isOneOff(c)).sort((a, b) => number(a) - number(b));
  const out = new Map<string, PortainerContainer>();
  for (const c of own) if (!out.has(c.Labels![SERVICE_LABEL])) out.set(c.Labels![SERVICE_LABEL], c);
  return out;
}

/** Why a container of a stack that moves is not carried itself, or undefined when nothing of it stays behind. */
function leftBehind(c: PortainerContainer, services: ReadonlySet<string>, firsts: ReadonlySet<string>): "portainer_container_left" | "portainer_run_container" | "portainer_replica_volume" | undefined {
  if (!services.has(c.Labels?.[SERVICE_LABEL] ?? "")) return "portainer_container_left";
  if (isOneOff(c)) return "portainer_run_container";
  // the other containers of a scaled service share its named volumes; a volume without a name is each one's own
  return !firsts.has(c.Id) && c.Mounts?.some((m) => m.Type === "volume" && ANONYMOUS_VOLUME_RE.test(m.Name ?? "")) ? "portainer_replica_volume" : undefined;
}

/** The running (or stopped) containers of one stack, by compose service. */
export function membersOf(stack: PortainerStack, containers: readonly PortainerContainer[]): Map<string, SourceMember> {
  const out = new Map<string, SourceMember>();
  for (const [service, c] of serviceContainers(projectOf(stack), containers)) {
    const mounts: SourceMount[] = (c.Mounts ?? []).flatMap((m) => (typeof m.Destination === "string" ? [{ type: m.Type ?? "", name: m.Name, source: m.Source, destination: m.Destination, ...(m.Stat ? { stat: m.Stat } : {}) }] : []));
    out.set(service, { containerId: c.Id, mounts });
  }
  return out;
}

export function stackCompose(stack: PortainerStack, file: string, containers: readonly PortainerContainer[]) {
  const env = stackEnv(stack);
  return prepareStackCompose(file, { envNames: new Set(env.keys()), envValue: (n) => env.get(n), members: membersOf(stack, containers) });
}

/** The public names a container's own Traefik labels give it. Only plain `Host(...)` rules: a rule with more conditions is not a whole site. */
export function traefikDomains(labels: Record<string, string> | null | undefined, service: string): ForeignDomain[] {
  const ports = new Set<number>();
  const hosts = new Set<string>();
  for (const [k, v] of Object.entries(labels ?? {})) {
    if (/^traefik\.http\.services\.[^.]+\.loadbalancer\.server\.port$/i.test(k) && /^\d{1,5}$/.test(v)) ports.add(Number(v));
    if (!/^traefik\.http\.routers\.[^.]+\.rule$/i.test(k)) continue;
    const rest = v.replace(/Host\(([^)]*)\)/g, (_m, list: string) => {
      for (const h of list.split(",")) {
        const host = h.trim().replace(/^[`"']|[`"']$/g, "").toLowerCase();
        if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) hosts.add(host);
      }
      return "";
    });
    if (/[^\s|()]/.test(rest)) return [];
  }
  const port = ports.size === 1 ? [...ports][0] : undefined;
  return [...hosts].sort().map((host) => ({ host, https: true, ...(port ? { port } : {}), serviceRef: service }));
}

function hostOfEndpoint(e: PortainerEndpoint): string | undefined {
  for (const raw of [e.PublicURL, e.URL]) {
    const m = /^(?:[a-z]+:\/\/)?([^/:]+)(?::\d+)?/i.exec(raw ?? "");
    if (m && !/^(unix|npipe)/i.test(raw ?? "") && !/^(localhost|127\.|0\.0\.0\.0)/.test(m[1])) return m[1];
  }
  return undefined;
}

export function buildPortainerFleet(read: PortainerRead): ForeignFleet {
  const servers: ForeignServer[] = [];
  const services: ForeignService[] = [];
  const notMoved: NotMoved[] = [];
  const inFile = new Map<string, Set<string>>(); // environment and project of a stack that moves -> the services of its file
  const byId = new Map(read.environments.map((e) => [e.endpoint.Id, e]));
  const stacks = [...read.stacks].sort((a, b) => a.stack.Id - b.stack.Id);

  for (const { stack, file } of stacks) {
    const name = stack.Name ?? stackRef(stack.Id);
    const env = byId.get(stack.EndpointId ?? 0);
    const serverRef = env ? environmentRef(env.endpoint.Id) : undefined;
    const skip = (r: Omit<Unmapped, "field">): void => void notMoved.push({ kind: "stack", name, ...(serverRef ? { serverRef } : {}), ...r });
    if (stack.Type === 1) skip(why("portainer_swarm_stack"));
    else if (stack.Type === 3) skip(why("portainer_kubernetes_stack"));
    else if (!env?.docker) skip(why("portainer_environment_unreachable"));
    else if (stack.AdditionalFiles?.length) skip(why("portainer_extra_files"));
    else if (!file) skip(why("portainer_stack_file"));
    else {
      const prepared = stackCompose(stack, file, env.docker.containers);
      if ("refused" in prepared) {
        const { field: _field, ...reason } = prepared.refused;
        skip(reason);
      } else {
        services.push(toService(stack, name, serverRef!, env, prepared));
        if (prepared.services) inFile.set(`${env.endpoint.Id}:${projectOf(stack)}`, new Set(prepared.services));
      }
    }
  }

  for (const { endpoint, docker } of [...read.environments].sort((a, b) => a.endpoint.Id - b.endpoint.Id)) {
    const ref = environmentRef(endpoint.Id);
    const name = endpoint.Name ?? ref;
    if (!DOCKER_TYPES.has(endpoint.Type ?? 0)) {
      notMoved.push({ kind: "environment", name, ...why("portainer_environment_type") });
      continue;
    }
    servers.push({ ref, name, ...(hostOfEndpoint(endpoint) ? { ip: hostOfEndpoint(endpoint) } : {}) });
    if (!docker) {
      notMoved.push({ kind: "environment", name, ...why("portainer_environment_unreachable") });
      continue;
    }
    const known = new Set(stacks.filter((s) => s.stack.EndpointId === endpoint.Id).map((s) => projectOf(s.stack)));
    const firsts = new Set([...known].flatMap((p) => [...serviceContainers(p, docker.containers).values()].map((c) => c.Id)));
    const projects = new Set<string>();
    const mounted = new Set<string>();
    for (const c of docker.containers) {
      for (const m of c.Mounts ?? []) if (m.Type === "volume" && m.Name) mounted.add(m.Name);
      const project = c.Labels?.[PROJECT_LABEL];
      if (project && known.has(project)) {
        const moved = inFile.get(`${endpoint.Id}:${project}`);
        const code = moved && leftBehind(c, moved, firsts);
        if (code) notMoved.push({ kind: "container", name: containerName(c), serverRef: ref, ...why(code) });
        continue;
      }
      if (c.Labels?.["com.docker.swarm.service.name"]) continue; // a member of a Swarm stack, which is listed itself
      if (PORTAINER_IMAGE_RE.test(c.Image ?? "")) notMoved.push({ kind: "container", name: containerName(c), serverRef: ref, ...why("portainer_itself") });
      else if (project) projects.add(project);
      else notMoved.push({ kind: "container", name: containerName(c), serverRef: ref, ...why("portainer_container") });
    }
    for (const p of [...projects].sort()) notMoved.push({ kind: "stack", name: p, serverRef: ref, ...why("portainer_external_stack") });
    const claimed = new Set(services.filter((s) => s.serverRef === ref).flatMap((s) => Object.values(s.sourceVolumes ?? {})));
    for (const v of docker.volumes) {
      if (v.Name && !mounted.has(v.Name) && !claimed.has(v.Name)) notMoved.push({ kind: "volume", name: v.Name, serverRef: ref, ...why("portainer_unused_volume") });
    }
  }
  for (const r of read.registries) notMoved.push({ kind: "registry", name: r.Name ?? "registry", ...why("portainer_registry") });

  return {
    servers,
    apps: [],
    databases: [],
    services,
    volumes: [],
    sharedEnv: [],
    notMoved,
    warnings: read.admin === false ? [why("portainer_not_admin").reason] : [],
  };
}

function toService(stack: PortainerStack, name: string, serverRef: string, env: PortainerEnvironmentRead, prepared: StackCompose): ForeignService {
  const docker = env.docker!;
  const project = projectOf(stack);
  const own = [...serviceContainers(project, docker.containers)].filter(([service]) => !prepared.services || prepared.services.includes(service));
  const members: ForeignServiceMember[] = [];
  const pulled = new Set(docker.images.filter((i) => i.RepoDigests?.length).flatMap((i) => i.RepoTags ?? []));
  const local = new Set(docker.images.filter((i) => !i.RepoDigests?.length).flatMap((i) => i.RepoTags ?? []));
  const notes = [...prepared.notes];
  for (const [service, c] of own) {
    members.push({ name: service, kind: "app", ref: `${stackRef(stack.Id)}-${service}`, image: c.Image, domains: traefikDomains(c.Labels, service) });
    const tag = c.Image && !/:[^/]*$/.test(c.Image) ? `${c.Image}:latest` : c.Image;
    if (tag && local.has(tag) && !pulled.has(tag)) notes.push({ field: `${service}.image`, level: "warn", ...why("portainer_local_image", { image: tag }) });
  }
  if (stack.GitConfig?.URL) notes.push({ field: "git", level: "warn", ...why("portainer_git_stack") });
  if (own.length === 0) notes.push({ field: "containers", level: "warn", ...why("portainer_no_containers") });

  // A key no container mounts is still a volume docker named `<project>_<key>`.
  const sourceVolumes: Record<string, string> = { ...prepared.sourceVolumes };
  const names = new Set(docker.volumes.map((v) => v.Name));
  const svc: ForeignService = {
    sourceRef: stackRef(stack.Id),
    name,
    composeFile: prepared.compose,
    memberApps: [],
    memberDbs: [],
    serverRef,
    serverName: env.endpoint.Name,
    members: members.sort((a, b) => (a.name < b.name ? -1 : 1)),
    keepPorts: true,
    envNames: [...new Set([...stackEnv(stack).keys(), ...prepared.refs])].sort(),
    composeSource: { project, ...(docker.daemonId ? { daemonId: docker.daemonId } : {}) },
    notes,
  };
  const volumeBytes: Record<string, number> = {};
  for (const v of transformServiceCompose({ svc, raw: prepared.compose }).volumes) {
    if (v.origin !== "named" || !VOLUME_NAME_RE.test(v.key)) continue;
    if (!sourceVolumes[v.key] && names.has(`${project}_${v.key}`)) sourceVolumes[v.key] = `${project}_${v.key}`;
    const bytes = sourceVolumes[v.key] ? docker.volumeBytes[sourceVolumes[v.key]] : undefined;
    if (bytes !== undefined && bytes >= 0) volumeBytes[v.key] = bytes;
  }
  return { ...svc, sourceVolumes, ...(Object.keys(volumeBytes).length ? { volumeBytes } : {}) };
}
