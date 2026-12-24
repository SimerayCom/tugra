/**
 * A fake server for the in-place takeover specs: it answers the hub's scripts the way a real box would (by recognising which script it was
 * given) and keeps the state they change: Coolify's proxy and containers, Tugra's proxy and apps, volumes, images, certificates. Specs
 * assert on what the box ended up looking like, not on script text. It is also an {@link InPlaceWorld}.
 */
import { createHash } from "node:crypto";
import { buildProxyStopScript } from "../deploy/deploy-script";
import { dbContainerName } from "../databases/database-script";
import { CensusReplies } from "./inplace-guard.testing";
import type { ComposeNetworkRow } from "../deploy/deploy-script";
import type { DbRunSpec } from "../databases/db-run-spec";
import { ControlError, type CoolifySchedule } from "../importer/sources/coolify-control";
import { CARRY_ENV_NAMES } from "../deploy/run-carry";
import type { AlignResult, CarryResult, CoolifySettingsPort, DeployState, InPlaceWorld, PinExactTarget, OpApp, OpDatabase, OpService, WorldApp, WorldDatabase, WorldLogin, WorldServer, WorldService } from "./inplace-world";

export const H = (c: string): string => c.repeat(64);
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
export const PROXY_ID = H("1");

export interface BoxApp {
  appId: string;
  itemRef: string;
  name: string;
  host: string;
  ctrId: string;
  ctrName: string;
  image: string;
  /** Coolify's container mounts: a rw volume makes the app exclusive. */
  mounts?: Array<{ type: "volume" | "bind"; source: string; dest: string; rw: boolean }>;
  volumes?: Array<{ name: string; path: string }>;
  /** The Tugra app's host folders (none = the import declared none). */
  hostMounts?: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  ctrRunning?: boolean;
  restart?: string;
  /** What the host reports for the image the container runs: registry digests and the image's version label (none = an older host / a local image). */
  repoDigests?: string[];
  version?: string;
  /** The id of the image Coolify's container runs (default: one id for every image). */
  imageId?: string;
  /** What the Tugra record of the app is made from (default: unspecified, read as an image app). */
  source?: string;
  /** How Coolify's container runs beyond its image (default: PORT and Coolify's container name in env, docker's HostConfig defaults, its name as alias). */
  run?: { env?: string[]; host?: Record<string, unknown>; aliases?: string[] };
}

export interface BoxDb {
  dbId: string;
  itemRef: string;
  name: string;
  engine: string;
  ctrId: string;
  ctrName: string;
  /** The image Coolify's container runs. */
  image: string;
  /** The image Tugra's row is set to (defaults to the same). */
  tugraImage?: string;
  mounts?: NonNullable<BoxApp["mounts"]>;
  /** Extra volumes the Tugra row declares. */
  volumes?: Array<{ name: string; path: string }>;
  dataMount?: string;
  rows?: number;
  restart?: string;
  repoDigests?: string[];
  version?: string;
  /** The id of the image Coolify's container runs (default: one id for every image). */
  imageId?: string;
  /** The command and the env Coolify's container runs with beyond its image's (default: a Redis with --appendonly, a Postgres with a -c setting). */
  coolifyCmd?: string[];
  coolifyEnv?: string[];
  /** The HostConfig Coolify's container runs with (default: docker's defaults). */
  coolifyHost?: Record<string, unknown>;
  /** A public database: Coolify publishes this host port through its `<uuid>-proxy` nginx, and Tugra's record carries it as its host port. */
  publicPort?: number;
}

/** Any other container on the box (a Coolify resource outside the move, a preview, a deploy helper, something that holds a volume). */
export interface BoxStranger {
  name: string;
  running?: boolean;
  managed?: boolean;
  routed?: boolean;
  preview?: boolean;
  image?: string;
  mounts?: Array<{ type: "volume" | "bind"; source: string; rw: boolean }>;
  ports?: number[];
}

/** One container of a Coolify service on the box. */
export interface BoxSvcMember {
  service: string;
  ctrId: string;
  ctrName: string;
  /** The image reference Coolify's container runs. */
  image: string;
  /** The image id behind it (default: the same for every image). */
  imageId?: string;
  mounts?: NonNullable<BoxApp["mounts"]>;
  networks?: Array<{ name: string; aliases: string[] }>;
  /** Host ports the container publishes. */
  published?: number;
  restart?: string;
  /** The compose service label is missing from Coolify's container. */
  noLabel?: boolean;
  /** How Coolify's container runs beyond its compose file (variables, HostConfig); Tugra's runs the same unless `tugraSvcDrift` says otherwise. */
  run?: { env?: string[]; host?: Record<string, unknown> };
  repoDigests?: string[];
  version?: string;
  /** Coolify's proxy labels on the container: `rule` per router, `service` per router, port per Traefik service. */
  routeLabels?: { routers: Record<string, { rule?: string; service?: string }>; ports: Record<string, string>; nonHttp?: boolean };
}

export interface BoxService {
  appId: string;
  itemRef: string;
  name: string;
  hosts: string[];
  /** The compose project Tugra runs it under. */
  project: string;
  /** The compose service names with their image and `depends_on`, as the Tugra app's stored compose has them. */
  compose: Array<{ service: string; image: string | null; dependsOn?: string[]; named?: Array<{ source: string; target: string }>; binds?: Array<{ source: string; target: string }>; anonymous?: string[] }>;
  composeVolumes?: Array<{ key: string; dockerName: string; external: boolean }>;
  /** The network attachments the Tugra app has before the takeover. */
  networks?: ComposeNetworkRow[];
  /** The environment the Tugra compose app's record holds (name -> value); none by default. */
  env?: Record<string, string>;
  /** The per-service domains the Tugra compose app's record has. */
  serviceDomains?: Array<{ service: string; hostname: string; port: number }>;
  members: BoxSvcMember[];
  usable?: boolean;
}

interface Ctr {
  name: string;
  image: string;
  running: boolean;
  /** It keeps crashing and docker starts it again: `State.Running` stays true then, `State.Status` says `restarting`. */
  restarting?: boolean;
  /** `docker pause`: `State.Running` stays true, `State.Status` says `paused`. */
  paused?: boolean;
  restart: string;
  mounts: NonNullable<BoxApp["mounts"]>;
  /** What Coolify runs it as (the census's `coolify.type`), whether its proxy serves a domain from it, the host ports it publishes. */
  ctype?: string;
  routed?: boolean;
  ports?: number[];
  /** `false`: no `coolify.managed` label (a database's public port proxy: Coolify starts it from a compose file with no labels). */
  managed?: boolean;
  repoDigests?: string[];
  version?: string;
  imageId?: string;
  /** Carries a TCP or UDP router label (a custom Coolify label). */
  nonHttp?: boolean;
  svc?: { itemRef: string; service: string; imageId: string; networks: Array<{ name: string; aliases: string[] }>; published: number; appId: string; noLabel: boolean; routeLabels?: BoxSvcMember["routeLabels"] };
}

export class Box implements InPlaceWorld {
  scripts: string[] = [];
  teamId = "team1";
  serverId = "srv1";
  serverName = "edge-box";
  status = "ONLINE";
  capabilities = ["deploy"];
  bind = "public";
  controlPlane = "";
  apps: BoxApp[] = [];
  dbs: BoxDb[] = [];
  services: BoxService[] = [];
  /** Tugra's compose apps that run (by app id), with the network attachments they were started with. */
  tugraSvcRunning = new Map<string, ComposeNetworkRow[]>();
  /** The network attachments the Tugra compose apps have now (by app id). */
  netRows = new Map<string, ComposeNetworkRow[]>();
  svcDomains = new Map<string, Array<{ service: string; hostname: string; port: number }>>();
  /** compose services of Tugra's stack that do not come up (container exits), that keep restarting, or whose health says unhealthy */
  svcExits = new Set<string>();
  svcUnhealthy = new Set<string>();
  svcCrashLoop = new Set<string>();
  /** image reference -> id the host has for it (default: one id for every image); `missing` refs are absent */
  imageIds = new Map<string, string>();
  missingImages = new Set<string>();
  /** volume aliases made for services: volume -> {kind, from, labels} */
  svcAliases = new Map<string, { kind: string; from: string; project: string; key: string }>();
  hostDirs = new Set<string>();
  failComposeNetworks = false;
  failServiceDomains = false;
  readyRestarts = new Map<string, number>();
  tugraDbRunning = new Set<string>();
  /** databases whose Tugra container will not start, and whose rows differ once Tugra runs them */
  failDbStart = new Set<string>();
  /** databases whose rows cannot be read from Coolify's container (a login that fails) */
  dbReadFails = new Set<string>();
  dbDiffers = new Set<string>();
  dbfpWaits: number[] = [];
  /** The login Coolify's container of a database has (default: one per database). The Tugra record starts equal unless `dbRecord` says otherwise. */
  dbLoginOf = (d: BoxDb): WorldLogin => ({ username: "app", password: `pw-${d.dbId}`, database: "appdb" });
  dbRecord = new Map<string, WorldLogin>();
  /** databases whose Coolify container login cannot be read, whose alignment fails, whose Tugra copy refuses its login / is not ready, and apps of the op still holding the old password */
  dbLoginUnreadable = new Set<string>();
  failAlign = new Set<string>();
  dbLoginRefused = new Set<string>();
  dbNotReady = new Set<string>();
  staleApps = new Map<string, number>();
  alignCalls: Array<{ opId: string; databaseId: string }> = [];
  /** The run spec each Tugra database record carries (recorded at the takeover), databases whose Coolify command cannot be read / cannot be recorded, names the record would still run differently, and databases that lose keys */
  runSpecs = new Map<string, DbRunSpec>();
  specUnreadable = new Set<string>();
  specRefused = new Set<string>();
  specDiffers = new Map<string, string[]>();
  /** Tugra databases whose RUNNING container comes up with another HostConfig than its record says (a daemon that ignores a flag, say). */
  tugraHostDrift = new Map<string, Record<string, unknown>>();
  redisLoses = new Set<string>();
  specCalls: string[] = [];
  /** The run carry each Tugra app record got (recorded at the takeover), apps whose carry is refused, apps whose RUNNING copy comes up otherwise than Coolify's (env, HostConfig or aliases), and apps whose read fails. */
  appCarry = new Map<string, unknown>();
  failAppCarry = new Set<string>();
  tugraAppDrift = new Map<string, { env?: string[]; host?: Record<string, unknown>; aliases?: string[] }>();
  appRunUnreadable = new Set<string>();
  /** The environment record of each Tugra app (name -> value) once it was written or set by a test; an app with none has what its import carried: Coolify's own variables except the ones the carry brings. */
  appEnv = new Map<string, Record<string, string>>();
  /** Apps whose environment cannot be written, and the names asked for in each read of Coolify's variable values. */
  failAppEnv = new Set<string>();
  /** apps whose environment cannot be read from the record (the compose app of a service among them) */
  appEnvUnreadable = new Set<string>();
  envValueReads: string[][] = [];
  /** How Tugra's container of a service member runs differently from Coolify's (`appId:service`). */
  tugraSvcDrift = new Map<string, { env?: string[]; host?: Record<string, unknown>; imageId?: string }>();
  /** Tugra's RUNNING container of an app or a database (by id) that runs another image than Coolify's container does (the record's tag moved, say). */
  tugraImageDrift = new Map<string, string>();
  /** Local tags the box holds (tag -> image id), tags that cannot be made, and tags that cannot be removed. */
  localTags = new Map<string, string>();
  failLocalTags = new Set<string>();
  keepLocalTags = new Set<string>();
  /** apps whose environment mentions a database, and apps whose environment cannot be read */
  mentions = new Set<string>();
  /** The values of an app's environment, searched for the needles a caller asks about (an app that is not here answers by `mentions`). */
  mentionsOf = new Map<string, string[]>();
  /** The extra networks each Tugra app's record has, the apps that cannot take any (compose, swarm, a raw --network), and the ones whose write is refused. */
  appNets = new Map<string, string[]>();
  appNetsUnsettable = new Set<string>();
  appNetsRefused = new Set<string>();
  /** Apps whose record is NOT on the database network (the default is on: the env remap links an app that reaches a database by name). */
  appDbNetOff = new Set<string>();
  appDbNetRefused = new Set<string>();
  /** Whether each Tugra app's container was made on the database network. */
  appStartedDbNet = new Map<string, boolean>();
  /** The networks an app's record had at the moment Tugra's container for it was created. */
  appStartedNets = new Map<string, string[]>();
  /** Coolify containers (by name) that report `starting` for the next N readiness polls once started, and ones that stay unhealthy. */
  coolifyBoot = new Map<string, number>();
  mentionsUnreadable = new Set<string>();
  ctrs = new Map<string, Ctr>();
  coolifyProxy = { running: true, restart: "unless-stopped" };
  /** Coolify's proxy container does not exist any more (Coolify was removed from the box): the recorded id reads `absent`, and nothing named `coolify-proxy` runs. */
  coolifyProxyGone = false;
  /** The id the container named `coolify-proxy` has now (a recreated proxy has another one). */
  proxyId = PROXY_ID;
  tugraProxy: { state: "absent" | "running" | "exited"; published: boolean } = { state: "absent", published: false };
  tugraRunning = new Set<string>();
  images = new Set<string>();
  tags = new Set<string>();
  volumes = new Set<string>();
  aliases = new Map<string, string>();
  acme = new Set<string>();
  fallback = new Map<string, string>();
  leIssued = new Set<string>();
  leWorks = true;
  /** What the read of Coolify's proxy files prints (default: an empty dynamic directory), and whether Tugra's copy of the catch-all is in place. */
  proxyCfg = "TUGRA_IP_PXCFG_END";
  catchall = false;
  /** Coolify's unknown-host page served by Tugra; `errorPageFails` makes its server not start. */
  errorPage = false;
  errorPageFails = false;
  /** When Coolify's certificate of a host ends, in openssl's notation (`Mar  1 12:00:00 2027 GMT`); absent = the box prints no end date (an older hub's line). */
  certEnds = new Map<string, string>();
  /** hosts whose page differs through Tugra, and hosts whose page changes on every request */
  differs = new Set<string>();
  dynamic = new Set<string>();
  /** apps (by id) that report `starting` for the next N readiness polls, and apps whose container exits */
  booting = new Map<string, number>();
  appExits = new Set<string>();
  /** hosts whose app answers 502 through Tugra for the next N probes even though its container is up (a server that listens late) */
  warm = new Map<string, number>();
  /** the same through the proxy that owns the box's ports (the check right after the switch): 502 for the next N probes */
  warmFinal = new Map<string, number>();
  /** a page Tugra's copy serves instead of the usual one, by host */
  tugraPage = new Map<string, string>();
  /** a page Coolify serves instead of the usual one (the live site changed meanwhile), by host */
  coolifyPage = new Map<string, string>();
  /** per host: for each next probe of Coolify's proxy, true = it answers 502 (an outage of the live site), "second" = the first fetch is fine and the second fails (502), false = as usual; consumed one per probe */
  coolifyOutage = new Map<string, Array<boolean | "second">>();
  /** hosts that answer different content through the proxy that owns the ports for the next N probes (a page that is still rendering), then the real one */
  differsFinal = new Map<string, number>();
  /** hosts that answer a redirect through Tugra */
  redirects = new Map<string, string>();
  /** hosts whose live Coolify answers a redirect (302) to this place */
  coolifyRedirects = new Map<string, string>();
  noCurl = false;
  noOpenssl = false;
  failProxyStop = false;
  failAdopted = new Set<string>();
  failStopCtr = new Set<string>();
  /** containers whose restart policy cannot be changed to "no" (the change reports failed) */
  failPolicyNo = new Set<string>();
  deployStates = new Map<string, DeployState>();
  proxyBinds: string[] = [];
  busy = false;
  deploymentSeq = 0;
  adopted = new Map<string, string>();
  /** What each image adoption tagged from (a name, or an image id). */
  adoptSources: string[] = [];
  dropped: string[] = [];
  stoppedApps: string[] = [];
  sleeps = 0;
  events: string[] = [];
  clock = new Date("2026-11-26T10:00:00Z");
  certSeq = 0;
  private pendingLe = new Set<string>();

  add(a: BoxApp): this {
    this.apps.push(a);
    this.ctrs.set(a.ctrId, { name: a.ctrName, image: a.image, running: a.ctrRunning ?? true, restart: a.restart ?? "unless-stopped", mounts: a.mounts ?? [], repoDigests: a.repoDigests, version: a.version, ctype: "application", routed: !!a.host, imageId: a.imageId });
    this.images.add(a.image);
    for (const m of a.mounts ?? []) if (m.type === "volume") this.volumes.add(m.source);
    this.acme.add(a.host);
    return this;
  }

  addDb(d: BoxDb): this {
    this.dbs.push(d);
    const mounts = d.mounts ?? [{ type: "volume" as const, source: `${d.ctrName}-data`, dest: d.dataMount ?? "/var/lib/postgresql/data", rw: true }];
    this.ctrs.set(d.ctrId, { name: d.ctrName, image: d.image, running: true, restart: d.restart ?? "unless-stopped", mounts, repoDigests: d.repoDigests, version: d.version, ctype: "database", imageId: d.imageId });
    if (d.publicPort) this.ctrs.set(this.proxyIdOf(d), { name: `${d.itemRef.split(":")[2]}-proxy`, image: "nginx:stable-alpine", running: true, restart: "unless-stopped", mounts: [], ctype: "", ports: [d.publicPort], managed: false });
    this.images.add(d.image);
    for (const m of mounts) if (m.type === "volume") this.volumes.add(m.source);
    return this;
  }

  addService(v: BoxService): this {
    this.services.push(v);
    for (const m of v.members) {
      const mounts = m.mounts ?? [];
      this.ctrs.set(m.ctrId, {
        name: m.ctrName,
        image: m.image,
        running: true,
        restart: m.restart ?? "unless-stopped",
        mounts,
        repoDigests: m.repoDigests,
        version: m.version,
        svc: { itemRef: v.itemRef, service: m.service, imageId: m.imageId ?? `sha256:${H("e")}`, networks: m.networks ?? [], published: m.published ?? 0, appId: v.appId, noLabel: !!m.noLabel, ...(m.routeLabels ? { routeLabels: m.routeLabels } : {}) },
        ctype: "service",
        routed: v.hosts.length > 0,
      });
      this.images.add(m.image);
      for (const x of mounts) {
        if (x.type === "volume") this.volumes.add(x.source);
        else this.hostDirs.add(x.source);
      }
    }
    for (const h of v.hosts) this.acme.add(h);
    this.netRows.set(v.appId, v.networks ?? []);
    return this;
  }

  // ───────────── the whole box: census, live clients, the guard, the pins ─────────────

  /** Other containers on the box. */
  strangers: BoxStranger[] = [];
  /** The client addresses each Coolify database container sees (by container id). */
  dbClients = new Map<string, string[]>();
  /** Database containers whose client list cannot be read (a login the probe cannot use). */
  dbClientsFail = new Set<string>();
  censusFails = false;
  /** Something that happens on the box right before it runs a script (Coolify deploying in the middle of the switch). */
  onScript?: (script: string) => void;
  /** The census exchange (a snapshot, then pages when it is larger than one command may return). */
  census = new CensusReplies();
  /** The guard on the box: the uuids it keeps stopped, the names it stopped (with when), and whether it runs. */
  guard: { uuids: string[]; running: boolean } | null = null;
  guardHits: Array<{ at: string; name: string }> = [];
  guardFails = false;
  /** Coolify volumes kept in use by a Tugra pin, and pins that cannot be made. */
  pins = new Set<string>();
  failPins = false;
  /** Local images (by id) kept in use by a Tugra image pin, pins that cannot be made, and image ids the host no longer has. */
  imagePins = new Set<string>();
  failImagePins = false;
  absentImageIds = new Set<string>();
  /** Things the box did that the takeover's own event list does not need to carry (the guard, the pins). */
  hostEvents: string[] = [];
  /** Tugra containers that do not stop when asked (a hung `docker stop`): the app ids. */
  stuckTugra = new Set<string>();
  /** Databases Tugra backs up on a schedule, the env key NAMES of apps, the notifications raised. */
  backupOn = new Set<string>();
  envKeys = new Map<string, string[] | null>();
  /** The box's memory as the in-place memory check reads it (bytes); null: the box answers nothing (the check cannot tell). Use per container id. */
  memory: { avail: number; total: number; use: Map<string, number> } | null = null;
  notifications: Array<{ teamId: string; event: string; ctx: Record<string, unknown> }> = [];
  /** Coolify's API as the takeover sees it (null: no token). */
  api: FakeCoolifyApi | null = null;
  private ips = new Map<string, string>();

  proxyIdOf(d: BoxDb): string {
    return sha(`proxy:${d.ctrId}`);
  }
  private ipOf(id: string): string {
    if (!this.ips.has(id)) this.ips.set(id, `10.0.1.${this.ips.size + 2}`);
    return this.ips.get(id) as string;
  }
  /** The address a container has on Coolify's network (what a database sees as its client's address). */
  ipOfCtr(id: string): string {
    return this.ipOf(id);
  }
  /** The address of the n-th other container. */
  ipOfStranger(n: number): string {
    return this.ipOf(sha(`stranger:${n}:${this.strangers[n].name}`));
  }

  /** Coolify deploys the app again (a git push, a Redeploy): a new container `<uuid>-<ts>` on the same data starts, and the old one is removed. The guard stops the new one at once when it keeps the app. */
  coolifyRedeploy(a: BoxApp, newId: string, ts = "20261127T101010"): void {
    const old = this.ctrs.get(a.ctrId)!;
    const uuid = a.itemRef.split(":")[2];
    const name = `${uuid}-${ts}`;
    this.ctrs.set(newId, { ...old, name, running: true, restart: "unless-stopped" });
    this.ctrs.delete(a.ctrId);
    this.guardSees(newId);
  }

  /** Coolify starts a container again (a Start in Coolify): the guard stops it at once when it keeps that resource. */
  coolifyStarts(id: string): void {
    const c = this.ctrs.get(id)!;
    c.running = true;
    this.guardSees(id);
  }

  private guardSees(id: string): void {
    const c = this.ctrs.get(id);
    if (!c || !this.guard?.running) return;
    if (this.guard.uuids.some((u) => c.name === u || c.name.startsWith(`${u}-`) || c.name.endsWith(`-${u}`))) {
      c.running = false;
      c.restart = "no";
      this.guardHits.push({ at: "2026-11-27T10:10:10Z", name: c.name });
      this.hostEvents.push(`guard:stopped:${c.name}`);
    }
  }

  /** Every container of the box as the census prints it: Coolify's (from what it runs), Tugra's (from what the takeover started) and the others. */
  private censusOut(): string {
    const out: string[] = [];
    const line = (id: string, name: string, running: boolean, image: string, restart: string, managed: boolean, ctype: string, pr: string, routed: boolean, mounts: Array<{ type: string; name: string; source: string; rw: boolean }>, ports: number[]) => {
      out.push(`TUGRA_IP_BOX|${id}|/${name}|${running}|${image}|${restart}|${managed ? "true" : ""}|${ctype}|${pr}|${routed ? "true" : ""}|`);
      for (const m of mounts) out.push(`TUGRA_IP_BOXM|${id}|${m.type}|${m.name}|${m.source}|${m.rw}`);
      for (const p of ports) out.push(`TUGRA_IP_BOXP|${id}|${p}`);
      out.push(`TUGRA_IP_BOXN|${id}|coolify|${this.ipOf(id)}|${name},`);
    };
    const vol = (v: string) => `/var/lib/docker/volumes/${v}/_data`;
    for (const [id, c] of this.ctrs) line(id, c.name, c.running, c.image, c.restart, c.managed !== false, c.ctype ?? "", "", !!c.routed, c.mounts.map((m) => ({ type: m.type, name: m.type === "volume" ? m.source : "", source: m.type === "volume" ? vol(m.source) : m.source, rw: m.rw })), c.ports ?? []);
    const aliasMounts = (prefix: string) => [...this.aliases.keys()].filter((t) => t.startsWith(prefix)).map((t) => ({ type: "volume", name: t, source: vol(t), rw: true }));
    for (const appId of this.tugraRunning) line(sha(`tugra:${appId}`), `tugra_${appId}`, true, `tugra_${appId}:x`, "unless-stopped", false, "", "", false, aliasMounts(`tugra_appv_${appId}_`), []);
    for (const id of this.tugraDbRunning) {
      const d = this.dbs.find((x) => x.dbId === id);
      line(sha(`tugra-db:${id}`), dbContainerName({ id }), true, d?.image ?? "postgres:16", "unless-stopped", false, "", "", false, aliasMounts(`tugra_dbv_${id}`), d?.publicPort ? [d.publicPort] : []);
    }
    for (const appId of this.tugraSvcRunning.keys()) {
      const v = this.services.find((x) => x.appId === appId);
      if (!v) continue;
      for (const m of v.members) {
        const mounts = [...this.svcAliases.entries()].filter(([, a]) => a.project === v.project).map(([to, a]) => (a.kind === "bind" ? { type: "bind", name: "", source: a.from, rw: true } : { type: "volume", name: to, source: vol(to), rw: true }));
        line(sha(`tugra-svc:${appId}:${m.service}`), this.tugraSvcName(v, m.service), true, m.image, "unless-stopped", false, "", "", false, mounts, []);
      }
    }
    this.strangers.forEach((x, n) => line(sha(`stranger:${n}:${x.name}`), x.name, x.running ?? true, x.image ?? "stranger:1", "unless-stopped", x.managed ?? true, "application", x.preview ? "1" : "", !!x.routed, (x.mounts ?? []).map((m) => ({ type: m.type, name: m.type === "volume" ? m.source : "", source: m.type === "volume" ? vol(m.source) : m.source, rw: m.rw })), x.ports ?? []));
    for (const v of this.volumes) out.push(`TUGRA_IP_BOXV|${v}|${vol(v)}|`);
    for (const [to, from] of this.aliases) out.push(`TUGRA_IP_BOXV|${to}|${vol(to)}|${vol(from)}`);
    for (const [to, a] of this.svcAliases) if (a.kind === "volume") out.push(`TUGRA_IP_BOXV|${to}|${vol(to)}|${vol(a.from)}`);
    out.push("TUGRA_IP_BOX_END");
    return out.join("\n");
  }

  /** What the box answers to the scripts of the guard file (census, live clients, the guard, the pins), or null for any other script. */
  private guardRoute(s: string): string | null {
    if (s.includes("TUGRA_MEMUSE")) {
      if (!this.memory) return "";
      const mem = this.memory;
      const call = /docker stats --no-stream --format '\{\{\.ID\}\} \{\{\.MemUsage\}\}' ([^|]+)\|/.exec(s)?.[1] ?? "";
      const ids = [...call.matchAll(/'([^']+)'/g)].map((m) => m[1]);
      return [`TUGRA_MEM ${mem.avail} ${mem.total}`, ...ids.filter((id) => mem.use.has(id)).map((id) => `TUGRA_MEMUSE ${id.slice(0, 12)} ${mem.use.get(id)}B`)].join("\n");
    }
    if (s.includes("TUGRA_IP_BOX_END") && this.censusFails) return "TUGRA_IP_BOX|FAIL";
    const census = this.census.reply(s, () => this.censusOut());
    if (census !== null) return census;
    if (s.includes("TUGRA_IP_DBCL_END")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^clients '([0-9a-f]{64})'/gm)) {
        for (const ip of this.dbClients.get(m[1]) ?? []) out.push(`TUGRA_IP_DBCL|${m[1]}|${ip}`);
        out.push(`TUGRA_IP_DBCL_END|${m[1]}|${this.ctrs.has(m[1]) && !this.dbClientsFail.has(m[1]) ? "ok" : "failed"}`);
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_GHIT")) return [`TUGRA_IP_GUARD|${this.guard ? String(this.guard.running) : "absent"}`, ...(this.guard?.running ? this.guardHits.map((h) => `TUGRA_IP_GHIT|${h.at}|${h.name}`) : [])].join("\n");
    if (s.includes("TUGRA_IP_GUARD") && s.includes("docker run -d --name tugra-coolify-guard")) {
      if (this.guardFails) return "TUGRA_IP_GUARD|failed";
      const loop = Buffer.from(/TUGRA_GUARD_B64='([A-Za-z0-9+/=]+)'/.exec(s)?.[1] ?? "", "base64").toString("utf8");
      const pats = /^ {4}(.+)\) return 0 ;;$/m.exec(loop)?.[1] ?? "";
      const uuids = [...new Set([...pats.matchAll(/'([A-Za-z0-9_-]+)'/g)].map((m) => m[1]))];
      this.guard = { uuids, running: true };
      this.hostEvents.push(`guard:on:${uuids.join(",")}`);
      return "TUGRA_IP_GUARD|on";
    }
    if (s.includes("TUGRA_IP_GUARD") && s.includes("docker rm -f tugra-coolify-guard")) {
      this.guard = null;
      this.hostEvents.push("guard:off");
      return "TUGRA_IP_GUARD|off";
    }
    if (s.includes("TUGRA_IP_LTAG")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^(mk|chk|rm1) '(sha256:[0-9a-f]{64})' '([^']+)'$/gm)) {
        const [, verb, id, tag] = m;
        const at = this.localTags.get(tag);
        if (this.absentImageIds.has(id) && verb !== "rm1") out.push(`TUGRA_IP_LTAG|${tag}|absent`);
        else if (verb === "mk") {
          if (at !== undefined) out.push(`TUGRA_IP_LTAG|${tag}|${at === id ? "ok" : "foreign"}`);
          else if (this.failLocalTags.has(tag)) out.push(`TUGRA_IP_LTAG|${tag}|failed`);
          else {
            this.localTags.set(tag, id);
            this.hostEvents.push(`ltag:${tag}`);
            out.push(`TUGRA_IP_LTAG|${tag}|ok`);
          }
        } else if (verb === "chk") out.push(`TUGRA_IP_LTAG|${tag}|${at === id ? "ok" : "failed"}`);
        else if (at !== id) out.push(`TUGRA_IP_LTAG|${tag}|ok`);
        else if (this.keepLocalTags.has(tag)) out.push(`TUGRA_IP_LTAG|${tag}|failed`);
        else {
          this.localTags.delete(tag);
          this.hostEvents.push(`luntag:${tag}`);
          out.push(`TUGRA_IP_LTAG|${tag}|ok`);
        }
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_IPIN")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^(pin|check|unpin) '(sha256:[0-9a-f]{64})' '[^']+'$/gm)) {
        const [, verb, id] = m;
        if (this.absentImageIds.has(id)) out.push(`TUGRA_IP_IPIN|${id}|absent`);
        else if (verb === "pin") {
          if (this.failImagePins) out.push(`TUGRA_IP_IPIN|${id}|failed`);
          else {
            if (!this.imagePins.has(id)) this.hostEvents.push(`imagepin:${id}`);
            this.imagePins.add(id);
            out.push(`TUGRA_IP_IPIN|${id}|ok`);
          }
        } else if (verb === "check") out.push(`TUGRA_IP_IPIN|${id}|${this.imagePins.has(id) ? "ok" : "missing"}`);
        else {
          this.imagePins.delete(id);
          this.hostEvents.push(`imageunpin:${id}`);
          out.push(`TUGRA_IP_IPIN|${id}|ok`);
        }
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_PIN")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^(pin|check|unpin) '([^']+)' '[^']+'$/gm)) {
        const [, verb, v] = m;
        if (!this.volumes.has(v)) out.push(`TUGRA_IP_PIN|${v}|absent`);
        else if (verb === "pin") {
          if (this.failPins) out.push(`TUGRA_IP_PIN|${v}|failed`);
          else {
            if (!this.pins.has(v)) this.hostEvents.push(`pin:${v}`);
            this.pins.add(v);
            out.push(`TUGRA_IP_PIN|${v}|ok`);
          }
        } else if (verb === "check") out.push(`TUGRA_IP_PIN|${v}|${this.pins.has(v) ? "ok" : "missing"}`);
        else {
          this.pins.delete(v);
          this.hostEvents.push(`unpin:${v}`);
          out.push(`TUGRA_IP_PIN|${v}|ok`);
        }
      }
      return out.join("\n");
    }
    return null;
  }

  /** The Tugra container name docker compose gives a service of a project. */
  tugraSvcName(v: BoxService, service: string): string {
    return `${v.project}-${service}-1`;
  }

  // ───────────── who owns :443 and what they answer ─────────────

  private tugraOwnsPorts(): boolean {
    return this.tugraProxy.state === "running" && this.tugraProxy.published;
  }
  private page(host: string, via: "coolify" | "tugra"): { status: number; content: string } {
    const svc = this.services.find((v) => v.hosts.includes(host));
    if (svc) {
      if (via === "coolify") return svc.members.some((m) => this.ctrs.get(m.ctrId)?.running) ? { status: 200, content: `page ${host}` } : { status: 502, content: "bad gateway" };
      if (!this.tugraSvcRunning.has(svc.appId)) return { status: 404, content: "404 page not found" };
      return { status: 200, content: this.differs.has(host) ? `other ${host}` : `page ${host}` };
    }
    const app = this.apps.find((a) => a.host === host);
    if (!app) return { status: 404, content: "404 page not found" };
    if (via === "coolify") return app.ctrId && this.ctrs.get(app.ctrId)?.running ? { status: 200, content: this.coolifyPage.get(host) ?? `page ${host}` } : { status: 502, content: "bad gateway" };
    if (!this.tugraRunning.has(app.appId)) return { status: 404, content: "404 page not found" };
    // a container that is still coming up answers nothing yet: the proxy says bad gateway
    if ((this.booting.get(app.appId) ?? 0) > 0) return { status: 502, content: "bad gateway" };
    return { status: 200, content: this.differs.has(host) ? `other ${host}` : (this.tugraPage.get(host) ?? `page ${host}`) };
  }
  private answer(host: string, who: "coolify" | "tugra", n: number): { status: number; hash: string } {
    const p = this.page(host, who);
    const dyn = this.dynamic.has(host) && who === "coolify" ? `#${n}` : "";
    return { status: p.status, hash: sha(p.content + dyn) };
  }

  // ───────────── the agent shell ─────────────

  /** The host context each script was sent with (the agent's own shell is a container: see common/host-exec). */
  execOpts: Array<{ script: string; hostNetwork: boolean; hostNamespaces: boolean }> = [];

  async exec(_serverId: string, script: string, _timeoutMs?: number, opts?: { hostNetwork?: boolean; hostNamespaces?: boolean }): Promise<{ exitCode: number; output: string }> {
    this.scripts.push(script);
    this.onScript?.(script);
    const hostNamespaces = !!opts?.hostNamespaces;
    const hostNetwork = !!opts?.hostNetwork || hostNamespaces;
    this.execOpts.push({ script, hostNetwork, hostNamespaces });
    // Like the agent's container: 127.0.0.1 is the agent and the proxy's bridge is isolated (a probe never connects), the host's /data/coolify is not there (no store to read).
    if (!hostNetwork) {
      if (script.includes("TUGRA_IP_PROBE") && !script.includes("TUGRA_IP_PROBE|NOCURL")) {
        const hosts = /for H in ([^;]+); do/.exec(script)?.[1].match(/'([^']+)'/g)?.map((x) => x.slice(1, -1)) ?? [];
        return { exitCode: 0, output: [...hosts.map((h) => `TUGRA_IP_PROBE|${h}|000|none|none`), "TUGRA_IP_PROBE_END"].join("\n") };
      }
      if (script.includes("TUGRA_IP_CERT")) return { exitCode: 0, output: `TUGRA_IP_CERT|${/^H='([^']+)'/m.exec(script)?.[1] ?? ""}|none|-|-` };
    }
    if (!hostNamespaces && script.includes("TUGRA_IP_FALLBACK") && !script.includes("TUGRA_IP_FALLBACK_REMOVED")) {
      const hosts = [...script.matchAll(/^one '([^']+)' '[^']+'/gm)].map((m) => m[1]);
      return { exitCode: 0, output: hosts.map((h) => `TUGRA_IP_FALLBACK|${h}|noacme|-`).join("\n") };
    }
    return { exitCode: 0, output: this.route(script) };
  }

  private hostsIn(script: string, re: RegExp): string[] {
    return [...script.matchAll(re)].map((m) => m[1]);
  }

  private route(s: string): string {
    const g = this.guardRoute(s);
    if (g !== null) return g;
    if (s.includes("TUGRA_IP_APP_END")) return this.appReadyOut(s);
    if (s.includes("TUGRA_SWAP_END")) {
      if (this.coolifyProxyGone) return "TUGRA_SWAP_ABSENT";
      return ["TUGRA_SWAP_ID=" + this.proxyId, "TUGRA_SWAP_NAME=/coolify-proxy", "TUGRA_SWAP_IMAGE=traefik:v3.1", `TUGRA_SWAP_RESTART=${this.coolifyProxy.restart}`, `TUGRA_SWAP_RUNNING=${this.coolifyProxy.running}`, "TUGRA_SWAP_PORTS=80>80/tcp,443>443/tcp,", `TUGRA_SWAP_CONTROL_PLANE=${this.controlPlane}`, "TUGRA_SWAP_END"].join("\n");
    }
    if (s.includes('docker update --restart=no "$ID"') && s.includes('docker stop "$ID"')) {
      if (this.failProxyStop) return "TUGRA_SWAP_UPDATE_FAILED";
      this.events.push("coolify-proxy:stop");
      this.coolifyProxy = { running: false, restart: "no" };
      return "TUGRA_SWAP_SOURCE_RUNNING=false";
    }
    if (s.includes("docker stop tugra-proxy") && s.includes('docker start "$ID"')) {
      this.events.push("proxy:reverse");
      this.tugraProxy = { state: this.tugraProxy.state === "absent" ? "absent" : "exited", published: false };
      // the recorded id is not the proxy any more (it was recreated): nothing of it can be started
      if (/^ID='([^']+)'/m.exec(s)?.[1] !== this.proxyId) return [`TUGRA_SWAP_SOURCE_RUNNING=absent`, `TUGRA_SWAP_TARGET=${this.tugraProxy.state}`].join("\n");
      const pol = /docker update --restart=([a-z-]+) "\$ID"/.exec(s)?.[1] ?? "no";
      this.coolifyProxy = { running: true, restart: pol };
      return [`TUGRA_SWAP_SOURCE_RUNNING=true`, `TUGRA_SWAP_TARGET=${this.tugraProxy.state}`].join("\n");
    }
    if (s.includes("TUGRA_SWAP_STATUS_END")) {
      return [`TUGRA_SWAP_SOURCE_RUNNING=${this.coolifyProxyGone ? "absent" : this.coolifyProxy.running}`, `TUGRA_SWAP_TARGET=${this.tugraProxy.state}`, `TUGRA_SWAP_TARGET_PORTS=${this.tugraProxy.published ? "80>80/tcp,443>443/tcp," : ""}`, "TUGRA_SWAP_STATUS_END"].join("\n");
    }
    if (s === buildProxyStopScript()) {
      this.events.push("proxy:stop");
      this.tugraProxy = { state: this.tugraProxy.state === "absent" ? "absent" : "exited", published: false };
      return "";
    }
    if (s.includes("TUGRA_CTR")) {
      return [...this.apps.map((a) => ({ ref: a.itemRef, id: a.ctrId, name: a.ctrName, image: a.image })), ...this.dbs.map((d) => ({ ref: d.itemRef, id: d.ctrId, name: d.ctrName, image: d.image })), ...this.services.flatMap((v) => v.members.map((m) => ({ ref: v.itemRef, id: m.ctrId, name: m.ctrName, image: m.image })))].map((a) => ["TUGRA_CTR", a.ref, a.id, a.name, a.image, "", this.ctrs.get(a.id)?.restarting ? "restarting" : this.ctrs.get(a.id)?.paused ? "paused" : this.ctrs.get(a.id)?.running ? "running" : "exited"].join("\t")).join("\n");
    }
    if (s.includes("TUGRA_IP_SVCCTR")) {
      const out: string[] = [];
      for (const id of this.hostsIn(s, /^detail '([0-9a-f]{64})'/gm)) {
        const c = this.ctrs.get(id);
        if (!c?.svc) continue;
        out.push(`TUGRA_IP_RESTART|${id}|${c.restart}`, `TUGRA_IP_IMAGE|${id}|${c.svc.imageId}`, ...this.exactLines(id, c));
        for (const m of c.mounts) out.push(`TUGRA_IP_MOUNT|${id}|${m.type}|${m.type === "volume" ? m.source : ""}|${m.type === "volume" ? `/var/lib/docker/volumes/${m.source}/_data` : m.source}|${m.dest}|${m.rw}`);
        out.push(`TUGRA_IP_SVCCTR|${id}|${c.svc.noLabel ? "" : c.svc.service}|${c.svc.published}`);
        for (const n of c.svc.networks) out.push(`TUGRA_IP_NET|${id}|${n.name}|${n.aliases.map((a) => `${a},`).join("")}`);
        for (const [r, v] of Object.entries(c.svc.routeLabels?.routers ?? {})) {
          if (v.rule !== undefined) out.push(`TUGRA_IP_ROUTE|${id}|r|traefik.http.routers.${r}.rule|${v.rule}`);
          if (v.service !== undefined) out.push(`TUGRA_IP_ROUTE|${id}|r|traefik.http.routers.${r}.service|${v.service}`);
        }
        for (const [k, port] of Object.entries(c.svc.routeLabels?.ports ?? {})) out.push(`TUGRA_IP_ROUTE|${id}|s|traefik.http.services.${k}.loadbalancer.server.port|${port}`);
        if (c.svc.routeLabels?.nonHttp) out.push(`TUGRA_IP_ROUTE|${id}|t|traefik.tcp.routers.pg.rule|-`);
      }
      out.push("TUGRA_IP_DETAIL_END");
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_IMGID_END")) {
      const out = this.hostsIn(s, /^one '([^']+)'/gm).map((ref) => `TUGRA_IP_IMGID|${ref}|${this.missingImages.has(ref) || !this.images.has(ref) ? "missing" : (this.imageIds.get(ref) ?? `sha256:${H("e")}`)}`);
      out.push("TUGRA_IP_IMGID_END");
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_SVC_END")) return this.readyOut(s);
    if (s.includes("TUGRA_IP_ALIAS") && s.includes("com.docker.compose.volume")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^alias_one '([a-z]+)' '([^']+)' '([^']+)' '([^']+)' '([^']+)'/gm)) {
        const [, kind, from, to, project, key] = m;
        const exists = kind === "bind" ? this.hostDirs.has(from) : this.volumes.has(from);
        if (!exists) out.push(`TUGRA_IP_ALIAS|${to}|nosource`);
        else if (this.svcAliases.has(to)) out.push(`TUGRA_IP_ALIAS|${to}|${this.svcAliases.get(to)!.from === from ? "present" : "foreign"}`);
        else if (this.volumes.has(to)) out.push(`TUGRA_IP_ALIAS|${to}|foreign`);
        else {
          this.svcAliases.set(to, { kind, from, project, key });
          this.events.push(`svc-alias:${to}`);
          out.push(`TUGRA_IP_ALIAS|${to}|created`);
        }
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_DETAIL_END")) {
      const out: string[] = [];
      for (const id of this.hostsIn(s, /^detail '([0-9a-f]{64})'/gm)) {
        const c = this.ctrs.get(id);
        if (!c) continue;
        out.push(`TUGRA_IP_RESTART|${id}|${c.restart}`, `TUGRA_IP_IMAGE|${id}|${c.imageId ?? `sha256:${H("e")}`}`, ...this.exactLines(id, c));
        for (const m of c.mounts) out.push(`TUGRA_IP_MOUNT|${id}|${m.type}|${m.type === "volume" ? m.source : ""}|${m.type === "volume" ? `/var/lib/docker/volumes/${m.source}/_data` : m.source}|${m.dest}|${m.rw}`);
        if (c.nonHttp) out.push(`TUGRA_IP_NONHTTP|${id}`);
      }
      out.push("TUGRA_IP_DETAIL_END");
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_ADOPT")) {
      const m = /docker image inspect '([^']+)'.*\n.*docker tag '([^']+)' '([^']+)'/.exec(s);
      // a source named by id is present when a container of the box runs that image and the box still has it
      const idOf = (c: { svc?: { imageId: string }; imageId?: string }): string => c.svc?.imageId ?? c.imageId ?? `sha256:${H("e")}`;
      const runners = m ? [...this.ctrs.values()].filter((c) => idOf(c) === m[1]) : [];
      const byId = !!m && /^sha256:[0-9a-f]{64}$/.test(m[1]) && runners.length > 0 && runners.every((c) => this.images.has(c.image));
      if (!m || !(byId || this.images.has(m[1]))) return "TUGRA_IP_ADOPT|missing";
      this.adoptSources.push(m[1]);
      this.tags.add(m[3]);
      this.events.push(`tag:${m[3]}`);
      return "TUGRA_IP_ADOPT|ok";
    }
    if (s.includes("TUGRA_IP_ALIAS")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^alias_one '([^']+)' '([^']+)'/gm)) {
        const [, from, to] = m;
        if (!this.volumes.has(from)) out.push(`TUGRA_IP_ALIAS|${to}|nosource`);
        else if (this.aliases.has(to)) out.push(`TUGRA_IP_ALIAS|${to}|${this.aliases.get(to) === from ? "present" : "foreign"}`);
        else {
          this.aliases.set(to, from);
          this.events.push(`alias:${to}`);
          out.push(`TUGRA_IP_ALIAS|${to}|created`);
        }
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_POLICY")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^set_policy '([0-9a-f]{64})' '[^']+' '[^']+' '([a-z-]+)'/gm)) {
        const c = this.ctrs.get(m[1]);
        if (!c) out.push(`TUGRA_IP_POLICY|${m[1]}|gone`);
        else if (m[2] === "no" && this.failPolicyNo.has(m[1])) out.push(`TUGRA_IP_POLICY|${m[1]}|failed`);
        else {
          c.restart = m[2];
          this.events.push(`policy:${m[2]}`);
          out.push(`TUGRA_IP_POLICY|${m[1]}|ok`);
        }
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_STATE")) {
      const out: string[] = [];
      for (const id of this.hostsIn(s, /^state_one '([0-9a-f]{64})'/gm)) {
        const c = this.ctrs.get(id);
        out.push(`TUGRA_STATE\t${id}\t${!c ? "gone" : c.running ? "true" : "false"}`);
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_STOP")) {
      const out: string[] = [];
      for (const id of this.hostsIn(s, /^stop_one '([0-9a-f]{64})'/gm)) {
        const c = this.ctrs.get(id);
        if (!c) out.push(`TUGRA_STOP\t${id}\tgone`);
        else if (this.failStopCtr.has(id)) out.push(`TUGRA_STOP\t${id}\tfailed`);
        else {
          c.running = false;
          this.events.push(`coolify-ctr:stop:${c.name}`);
          out.push(`TUGRA_STOP\t${id}\tstopped`);
        }
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_START")) {
      const out: string[] = [];
      for (const id of this.hostsIn(s, /^start_one '([0-9a-f]{64})'/gm)) {
        const c = this.ctrs.get(id);
        if (!c) out.push(`TUGRA_START\t${id}\tgone`);
        else {
          c.running = true;
          this.events.push(`coolify-ctr:start:${c.name}`);
          // a guard still on the box would stop it again at once (the give-back must take it away first)
          this.guardSees(id);
          out.push(`TUGRA_START\t${id}\tstarted`);
        }
      }
      return out.join("\n");
    }
    // a read changes nothing on the box: no event
    if (s.includes("TUGRA_IP_PXCFG")) return this.proxyCfg;
    if (s.includes("TUGRA_IP_ERRPAGE_OK")) {
      if (this.errorPageFails) return "";
      this.events.push("errorpage:install");
      this.errorPage = true;
      return "TUGRA_IP_ERRPAGE_OK";
    }
    if (s.includes("TUGRA_IP_CATCHALL_OK")) {
      this.events.push("catchall:install");
      this.catchall = true;
      return "TUGRA_IP_CATCHALL_OK";
    }
    if (s.includes("TUGRA_IP_CATCHALL_REMOVED")) {
      this.events.push("catchall:remove");
      this.catchall = false;
      this.errorPage = false;
      return "TUGRA_IP_CATCHALL_REMOVED";
    }
    if (s.includes("TUGRA_IP_APPENV")) return this.appEnvOut(s);
    if (s.includes("TUGRA_IP_APPRUN")) return this.appRunOut(s);
    if (s.includes("TUGRA_DBSPEC")) return this.dbSpecOut(s);
    if (s.includes("TUGRA_DBLOGIN")) return this.dbLoginOut(s);
    if (s.includes("TUGRA_IP_DBFP")) return this.dbfpOut(s);
    if (s.includes("TUGRA_IP_PROBE")) return this.probeOut(s);
    if (s.includes("TUGRA_IP_FALLBACK_REMOVED")) {
      for (const m of s.matchAll(/tls-fb-([a-z0-9-]+)\.yml/g)) {
        const host = [...this.apps.map((a) => a.host), ...this.services.flatMap((v) => v.hosts)].find((h) => h.replace(/[^a-z0-9]/g, "-") === m[1]);
        if (host) {
          this.fallback.delete(host);
          if (this.leWorks) this.pendingLe.add(host);
          this.events.push(`fallback:remove:${host}`);
        }
      }
      return "TUGRA_IP_FALLBACK_REMOVED";
    }
    if (s.includes("TUGRA_IP_FALLBACK")) {
      const out: string[] = [];
      for (const m of s.matchAll(/^one '([^']+)' '[^']+'/gm)) {
        const h = m[1];
        if (!this.acme.has(h)) out.push(`TUGRA_IP_FALLBACK|${h}|absent|-`);
        else {
          const ser = `0F${(this.certSeq += 1).toString(16).toUpperCase()}`;
          this.fallback.set(h, ser);
          this.pendingLe.delete(h);
          this.events.push(`fallback:install:${h}`);
          out.push(this.certEnds.has(h) ? `TUGRA_IP_FALLBACK|${h}|installed|${ser}|${this.certEnds.get(h)}` : `TUGRA_IP_FALLBACK|${h}|installed|${ser}`);
        }
      }
      return out.join("\n");
    }
    if (s.includes("TUGRA_IP_CERT")) {
      const h = /^H='([^']+)'/m.exec(s)?.[1] ?? "";
      if (this.noOpenssl) return `TUGRA_IP_CERT|${h}|noopenssl|-|-`;
      if (this.pendingLe.has(h)) {
        this.pendingLe.delete(h);
        this.leIssued.add(h);
      }
      if (this.leIssued.has(h)) return `TUGRA_IP_CERT|${h}|served|AA${h.length}|C=US, O=Let's Encrypt, CN=R11`;
      const fb = this.fallback.get(h);
      return fb ? `TUGRA_IP_CERT|${h}|served|${fb}|CN=Coolify old CA` : `TUGRA_IP_CERT|${h}|none|-|-`;
    }
    return "";
  }

  private svcMemberOf(ctrId: string): { v: BoxService; m: BoxSvcMember } | null {
    for (const v of this.services) {
      const m = v.members.find((x) => x.ctrId === ctrId);
      if (m) return { v, m };
    }
    return null;
  }

  /** Tugra's copy of each named app (`tugra_<appId>`): up when the takeover started it, `starting` for the first `booting` polls, `exited` when a spec made it die. */
  private appReadyOut(s: string): string {
    const names = /^for N in ([^;]+); do/m.exec(s)?.[1].match(/'([^']+)'/g)?.map((x) => x.slice(1, -1)) ?? [];
    const out: string[] = [];
    for (const n of names) {
      // a container of Coolify's by its recorded name (the give-back waits for each stage to be up before it starts the next)
      const theirs = [...this.ctrs.values()].find((c) => c.name === n);
      if (theirs) {
        const left = this.coolifyBoot.get(n) ?? 0;
        if (left > 0) this.coolifyBoot.set(n, left - 1);
        else if (theirs.running && this.coolifyBoot.has(n)) {
          this.coolifyBoot.delete(n);
          this.events.push(`coolify-ctr:up:${n}`);
        }
        out.push(`TUGRA_IP_APP|/${n}|${theirs.running ? "running" : "exited"}|${left > 0 ? "starting" : "healthy"}|0`);
        continue;
      }
      const id = n.replace(/^tugra_/, "");
      if (!this.tugraRunning.has(id)) {
        out.push(`TUGRA_IP_APP|/${n}|absent|none|0`);
        continue;
      }
      if (this.appExits.has(id)) {
        out.push(`TUGRA_IP_APP|/${n}|exited|none|0`);
        continue;
      }
      const left = this.booting.get(id) ?? 0;
      if (left > 0) this.booting.set(id, left - 1);
      out.push(`TUGRA_IP_APP|/${n}|running|${left > 0 ? "starting" : "healthy"}|0`);
    }
    this.events.push("appready");
    return [...out, "TUGRA_IP_APP_END"].join("\n");
  }

  /** Every container of Tugra's compose project as the box shows it: a started service shows its members running unless a spec made one exit, restart or turn unhealthy. */
  private readyOut(s: string): string {
    const project = /^P='([^']+)'/m.exec(s)?.[1] ?? "";
    const v = this.services.find((x) => x.project === project);
    const out: string[] = [];
    if (v && this.tugraSvcRunning.has(v.appId)) {
      for (const m of v.members) {
        const key = `${v.appId}:${m.service}`;
        const state = this.svcExits.has(key) ? "exited" : "running";
        const health = this.svcUnhealthy.has(key) ? "unhealthy" : "none";
        const restarts = this.svcCrashLoop.has(key) ? (this.readyRestarts.set(key, (this.readyRestarts.get(key) ?? 0) + 1), this.readyRestarts.get(key)!) : 0;
        out.push(`TUGRA_IP_SVC|${m.service}|/${this.tugraSvcName(v, m.service)}|${state}|${health}|${restarts}`);
      }
    }
    out.push("TUGRA_IP_SVC_END");
    return out.join("\n");
  }

  /** The variables of Coolify's container that a read asked for by name (`TUGRA_IP_APPENV`), JSON-quoted and base64 like the host script prints them. */
  private appEnvOut(s: string): string {
    const id = /TUGRA_IP_APPENV\|([0-9a-f]{64})\|absent/.exec(s)?.[1] ?? "";
    const names = [...(/\{\{if eq \$k ([^}]*)\}\}/.exec(s)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    this.envValueReads.push(names);
    const a = this.apps.find((x) => x.ctrId === id);
    const sm = this.svcMemberOf(id)?.m;
    if ((!a && !sm) || !this.ctrs.get(id)) return `TUGRA_IP_APPENV|${id}|absent`;
    const env = a ? (a.run?.env ?? ["PORT=3000", `COOLIFY_CONTAINER_NAME=${a.ctrName}`]) : (sm?.run?.env ?? []);
    const out = [`TUGRA_IP_APPENV|${id}|present`];
    for (const e of env) if (names.includes(e.slice(0, e.indexOf("=")))) out.push(`TUGRA_IP_APPENV|${id}|v|${Buffer.from(JSON.stringify(e)).toString("base64")}`);
    out.push(`TUGRA_IP_APPENV|${id}|end`);
    return out.join("\n");
  }

  /** How app containers run (`TUGRA_IP_APPRUN`): Config without env, HostConfig, image Config, salted env hashes and mounts, as the host script prints them. */
  private appRunOut(s: string): string {
    const salt = /^S='([0-9a-f]{32})'$/m.exec(s)?.[1] ?? "";
    const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
    const hash = (e: string): string => sha(`${salt}"${e}"`);
    const imageEnv = ["PATH=/usr/bin"];
    const cfg = { Entrypoint: ["docker-entrypoint.sh"], Cmd: ["node", "server.js"], User: "", WorkingDir: "/app", Healthcheck: null };
    const out: string[] = [];
    const emit = (ref: string, id: string, image: string, env: string[], host: Record<string, unknown>, aliases: string[], mounts: NonNullable<BoxApp["mounts"]>, imageId: string = `sha256:${H("e")}`): void => {
      out.push(`TUGRA_IP_APPRUN|${ref}|present`);
      out.push(`TUGRA_IP_APPRUN|${ref}|iid|${imageId}`);
      out.push(`TUGRA_IP_APPRUN|${ref}|ctr|${b64({ Image: image, ...cfg })}`);
      out.push(`TUGRA_IP_APPRUN|${ref}|host|${b64({ Id: id, Hostname: id.slice(0, 12), Host: { ShmSize: 67108864, LogConfig: { Type: "json-file", Config: {} }, ...host }, Networks: { net: { Aliases: [...aliases, id.slice(0, 12)] } } })}`);
      out.push(`TUGRA_IP_APPRUN|${ref}|img|${b64({ Image: image, ...cfg })}`);
      for (const e of [...imageEnv, ...env]) out.push(`TUGRA_IP_APPRUN|${ref}|env|${e.slice(0, e.indexOf("="))}|${hash(e)}`);
      for (const e of imageEnv) out.push(`TUGRA_IP_APPRUN|${ref}|ienv|${e.slice(0, e.indexOf("="))}|${hash(e)}`);
      for (const m of mounts) out.push(`TUGRA_IP_APPRUN|${ref}|mount|${m.type}|${m.type === "volume" ? m.source : ""}|${m.type === "volume" ? `/var/lib/docker/volumes/${m.source}/_data` : m.source}|${m.dest}|${m.rw}`);
      out.push(`TUGRA_IP_APPRUN|${ref}|end`);
    };
    const coolifyOf = (a: BoxApp) => ({ env: a.run?.env ?? ["PORT=3000", `COOLIFY_CONTAINER_NAME=${a.ctrName}`], host: { NetworkMode: "coolify", ...(a.run?.host ?? {}) }, aliases: a.run?.aliases ?? [a.ctrName] });
    for (const m of s.matchAll(/^read_one '([^']+)' '[^']*' '[^']*'/gm)) {
      // a container of a compose service: Coolify's by id, Tugra's by its compose name once the stack runs
      const svcAliases = (x: BoxSvcMember): string[] => [...new Set((x.networks ?? []).flatMap((n) => n.aliases).filter((a) => !/^[0-9a-f]{12}$/.test(a)))];
      const tv = this.services.find((v) => this.tugraSvcRunning.has(v.appId) && v.members.some((x) => this.tugraSvcName(v, x.service) === m[1]));
      if (tv) {
        const tm = tv.members.find((x) => this.tugraSvcName(tv, x.service) === m[1])!;
        const d = this.tugraSvcDrift.get(`${tv.appId}:${tm.service}`) ?? {};
        const mounts = (this.ctrs.get(tm.ctrId)?.mounts ?? []).map((x) => (x.type === "volume" ? { ...x, source: [...this.aliases].find(([, f]) => f === x.source)?.[0] ?? x.source } : x));
        emit(m[1], "e".repeat(64), tm.image, d.env ?? tm.run?.env ?? [], { ...(d.host ?? tm.run?.host ?? {}), NetworkMode: "tugra" }, svcAliases(tm), mounts, d.imageId ?? tm.imageId);
        continue;
      }
      const cv = this.services.find((v) => v.members.some((x) => x.ctrId === m[1]));
      if (cv) {
        const cm = cv.members.find((x) => x.ctrId === m[1])!;
        emit(m[1], cm.ctrId, cm.image, cm.run?.env ?? [], { NetworkMode: "coolify", ...(cm.run?.host ?? {}) }, svcAliases(cm), this.ctrs.get(cm.ctrId)?.mounts ?? [], cm.imageId);
        continue;
      }
      const own = /^tugra_(.+)$/.exec(m[1]);
      if (own) {
        const a = this.apps.find((x) => x.appId === own[1]);
        if (!a || !this.tugraRunning.has(a.appId)) {
          out.push(`TUGRA_IP_APPRUN|${m[1]}|absent`);
          continue;
        }
        if (this.appRunUnreadable.has(a.appId)) continue;
        // Tugra's container: what its record (with the carry, when one was recorded) makes docker run, unless a drift says otherwise
        const c = coolifyOf(a);
        const carried = this.appCarry.has(a.appId);
        const d = this.tugraAppDrift.get(a.appId) ?? {};
        // the record holds the app's own variables; Coolify's runtime variables come only from the carry, as docker run would add them
        const carryEnv = carried ? ((this.appCarry.get(a.appId) as { env?: string[] } | undefined)?.env ?? []) : [];
        const rec = this.appEnv.get(a.appId);
        // a record that was set (or written by the takeover) is what docker run gets, plus the carry's variables where the record has no such name
        const env = d.env ?? (rec ? [...Object.entries(rec).map(([k, v]) => `${k}=${v}`), ...carryEnv.filter((e) => !(e.slice(0, e.indexOf("=")) in rec))] : [...c.env.filter((e) => !CARRY_ENV_NAMES.includes(e.slice(0, e.indexOf("=")))), ...carryEnv]);
        const host: Record<string, unknown> = { ...(d.host ?? (carried ? c.host : {})), NetworkMode: "tugra-proxy", LogConfig: { Type: "json-file", Config: { "max-size": "10m" } } };
        const mounts = (a.mounts ?? []).map((x) => (x.type === "volume" && x.rw ? { ...x, source: this.aliasOf(a, x.source) } : x));
        emit(m[1], "f".repeat(64), `tugra_${a.appId}:adopted`, env, host, d.aliases ?? c.aliases.filter((x) => x !== a.ctrName), mounts, this.tugraImageDrift.get(a.appId) ?? a.imageId);
        continue;
      }
      const a = this.apps.find((x) => x.ctrId === m[1]);
      const ctr = this.ctrs.get(m[1]);
      if (!a || !ctr) {
        out.push(`TUGRA_IP_APPRUN|${m[1]}|absent`);
        continue;
      }
      if (this.appRunUnreadable.has(a.appId)) continue;
      const c = coolifyOf(a);
      emit(m[1], a.ctrId, a.image, c.env, c.host, c.aliases, ctr.mounts, a.imageId);
    }
    return out.join("\n");
  }
  private aliasOf(a: BoxApp, from: string): string {
    for (const [to, f] of this.aliases) if (f === from && to.includes(a.appId)) return to;
    return from;
  }
  async alignAppRunCarry(_u: string, appId: string, carry: unknown): Promise<"set" | "same" | "refused"> {
    if (this.failAppCarry.has(appId)) return "refused";
    const same = JSON.stringify(this.appCarry.get(appId)) === JSON.stringify(carry);
    this.appCarry.set(appId, carry);
    if (!same) this.events.push(`app-carry:${appId}`);
    return same ? "same" : "set";
  }

  /** The command and settings Coolify's database containers run with (`TUGRA_DBSPEC`): the container's Config and its image's, base64 JSON, as the host script prints them. */
  private dbSpecOut(s: string): string {
    const out: string[] = [];
    const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v), "utf8").toString("base64");
    const hostOf = (id: string, h: Record<string, unknown> | undefined) => b64({ Id: id, Hostname: id.slice(0, 12), Host: { NetworkMode: "coolify", ShmSize: 67108864, LogConfig: { Type: "json-file", Config: {} }, ...(h ?? {}) }, Networks: {} });
    for (const m of s.matchAll(/^read_one '([^']+)' '[^']*' '[^']*'/gm)) {
      // Tugra's own container, read by its name once it runs: what the box would show for the record's spec (the managed login set last)
      const own = /^tugra_db_(.+)$/.exec(m[1]);
      if (own) {
        const d = this.dbs.find((x) => x.dbId === own[1]);
        const spec = this.runSpecs.get(own[1]);
        if (!d || !this.tugraDbRunning.has(own[1])) {
          out.push(`TUGRA_DBSPEC|${m[1]}|absent`);
          continue;
        }
        out.push(`TUGRA_DBSPEC|${m[1]}|present`);
        out.push(`TUGRA_DBSPEC|${m[1]}|iid|${this.tugraImageDrift.get(d.dbId) ?? d.imageId ?? `sha256:${H("e")}`}`);
        const redis = d.engine === "REDIS" || d.engine === "KEYDB" || d.engine === "DRAGONFLY";
        const imageEnv = ["PATH=/usr/bin"];
        const ex = spec?.exec;
        out.push(`TUGRA_DBSPEC|${m[1]}|ctr|${b64({ Image: d.image, Entrypoint: ex ? [ex.entrypoint[0]] : ["docker-entrypoint.sh"], Cmd: ex ? [...ex.entrypoint.slice(1), ...ex.cmd] : [redis ? "redis-server" : "postgres"], Env: [...imageEnv, ...(spec?.env ?? [])], User: "", WorkingDir: "", Healthcheck: null })}`);
        const h = this.tugraHostDrift.get(own[1]) ?? Object.fromEntries(Object.entries({ Ulimits: spec?.host?.ulimits?.map((u) => ({ Name: u.name, Soft: u.soft, Hard: u.hard })), CapAdd: spec?.host?.capAdd, ShmSize: spec?.host?.shmSize }).filter(([, v]) => v !== undefined));
        out.push(`TUGRA_DBSPEC|${m[1]}|host|${hostOf("d".repeat(64), { ...h, NetworkMode: "tugra-db", LogConfig: { Type: "json-file", Config: { "max-size": "10m" } } })}`);
        out.push(`TUGRA_DBSPEC|${m[1]}|img|${b64({ Entrypoint: ["docker-entrypoint.sh"], Cmd: [redis ? "redis-server" : "postgres"], Env: imageEnv, User: "", WorkingDir: "", Healthcheck: null })}`);
        continue;
      }
      const db = this.dbs.find((d) => d.ctrId === m[1]);
      if (!db || !this.ctrs.get(db.ctrId)) {
        out.push(`TUGRA_DBSPEC|${m[1]}|absent`);
        continue;
      }
      out.push(`TUGRA_DBSPEC|${m[1]}|present`);
      out.push(`TUGRA_DBSPEC|${m[1]}|iid|${db.imageId ?? `sha256:${H("e")}`}`);
      if (this.specUnreadable.has(db.dbId)) continue; // present, no Config: the host could not read it
      const l = this.dbLoginOf(db);
      const redis = db.engine === "REDIS" || db.engine === "KEYDB" || db.engine === "DRAGONFLY";
      const imageEnv = ["PATH=/usr/bin"];
      const cmd = db.coolifyCmd ?? (redis ? ["redis-server", "--requirepass", l.password, "--appendonly", "yes"] : ["postgres", "-c", "max_connections=300"]);
      const env = db.coolifyEnv ?? (redis ? ["REDIS_USERNAME=default", `REDIS_PASSWORD=${l.password}`] : [`POSTGRES_USER=${l.username}`, `POSTGRES_PASSWORD=${l.password}`, `POSTGRES_DB=${l.database}`]);
      out.push(`TUGRA_DBSPEC|${m[1]}|ctr|${b64({ Image: db.image, Entrypoint: ["docker-entrypoint.sh"], Cmd: cmd, Env: [...imageEnv, ...env], User: "", WorkingDir: "", Healthcheck: null })}`);
      out.push(`TUGRA_DBSPEC|${m[1]}|host|${hostOf(db.ctrId, db.coolifyHost)}`);
      out.push(`TUGRA_DBSPEC|${m[1]}|img|${b64({ Entrypoint: ["docker-entrypoint.sh"], Cmd: [redis ? "redis-server" : "postgres"], Env: imageEnv, User: "", WorkingDir: "", Healthcheck: null })}`);
    }
    this.events.push("dbspec");
    return out.join("\n");
  }

  /** The login read of Coolify's database containers: the engine's own variables, base64, as the host script prints them (`TUGRA_DBLOGIN`). */
  private dbLoginOut(s: string): string {
    const out: string[] = [];
    const b64 = (v: string): string => Buffer.from(v, "utf8").toString("base64");
    for (const m of s.matchAll(/^read_one '([^']+)' '[^']*' '[^']*' '[^']*'/gm)) {
      const db = this.dbs.find((d) => d.ctrId === m[1]);
      if (!db || !this.ctrs.get(db.ctrId)) {
        out.push(`TUGRA_DBLOGIN|${m[1]}|absent`);
        continue;
      }
      if (this.dbLoginUnreadable.has(db.dbId)) {
        out.push(`TUGRA_DBLOGIN|${m[1]}|present`); // present, no variable: the engine's password is not there
        continue;
      }
      const l = this.dbLoginOf(db);
      out.push(`TUGRA_DBLOGIN|${m[1]}|present`);
      const env: Record<string, string> =
        db.engine === "POSTGRES"
          ? { POSTGRES_USER: l.username, POSTGRES_PASSWORD: l.password, POSTGRES_DB: l.database }
          : db.engine === "MYSQL" || db.engine === "MARIADB"
            ? { MYSQL_USER: l.username, MYSQL_PASSWORD: l.password, MYSQL_DATABASE: l.database, ...(l.rootPassword ? { MYSQL_ROOT_PASSWORD: l.rootPassword } : {}) }
            : db.engine === "MONGO"
              ? { MONGO_INITDB_ROOT_USERNAME: l.username, MONGO_INITDB_ROOT_PASSWORD: l.password }
              : { REDIS_PASSWORD: l.password };
      for (const [k, v] of Object.entries(env)) out.push(`TUGRA_DBLOGIN|${m[1]}|env|${k}|${b64(v)}`);
    }
    this.events.push("dblogin");
    return out.join("\n");
  }

  /** Coolify's container shows `rows`; Tugra's shows the same unless `dbDiffers` says it lost or gained some. Nothing readable from a stopped container. */
  private dbfpOut(s: string): string {
    const out: string[] = [];
    const line = (ref: string, db: BoxDb, running: boolean, extra: number, tugra = false, member = false): void => {
      const level = ["POSTGRES", "MYSQL", "MARIADB"].includes(db.engine) ? "counts" : "alive";
      if (tugra && this.dbLoginRefused.has(db.dbId)) return void out.push(`TUGRA_IP_DBFP|${ref}|${level}|login_failed|-|-|-`);
      if (tugra && this.dbNotReady.has(db.dbId)) return void out.push(`TUGRA_IP_DBFP|${ref}|${level}|not_ready|-|-|-`);
      if (!running) return void out.push(`TUGRA_IP_DBFP|${ref}|${level}|failed|-|-|-`);
      const rows = (db.rows ?? 10) + extra;
      if (level === "alive" && ["REDIS", "KEYDB", "DRAGONFLY"].includes(db.engine)) {
        // keys held, how many never expire, and whether the append-only file is on: Coolify's container has it on, Tugra's only when its record carries the command that turns it on
        const aof = tugra && !member ? (this.runSpecs.get(db.dbId)?.exec?.cmd.includes("--appendonly") ? 1 : 0) : 1;
        const keys = rows - (tugra && this.redisLoses.has(db.dbId) ? 5 : 0);
        return void out.push(`TUGRA_IP_DBFP|${ref}|alive|ok|${keys - 2}|${keys}|${sha(`aof=${aof}`)}`);
      }
      out.push(level === "counts" ? `TUGRA_IP_DBFP|${ref}|counts|ok|1|${rows}|${sha(`t|${rows}`)}` : `TUGRA_IP_DBFP|${ref}|alive|ok|-|-|-`);
    };
    for (const m of s.matchAll(/^one_recorded '([0-9a-f]{64})' '[^']+' '[^']+' '([A-Z]+)'/gm)) {
      const sm = this.svcMemberOf(m[1]);
      if (sm) {
        const as: BoxDb = { dbId: sm.v.appId, itemRef: sm.v.itemRef, name: sm.m.service, engine: m[2], ctrId: m[1], ctrName: sm.m.ctrName, image: sm.m.image };
        line(m[1], as, !!this.ctrs.get(m[1])?.running && !this.dbReadFails.has(m[1]), 0);
        continue;
      }
      const db = this.dbs.find((d) => d.ctrId === m[1]);
      if (!db) out.push(`TUGRA_IP_DBFP|${m[1]}|-|absent|-|-|-`);
      else line(m[1], db, !!this.ctrs.get(db.ctrId)?.running && !this.dbReadFails.has(db.dbId), 0);
    }
    for (const m of s.matchAll(/^one_named '([^']+)' '([A-Z]+)'/gm)) {
      const tv = this.services.find((v) => v.members.some((x) => this.tugraSvcName(v, x.service) === m[1]));
      if (tv) {
        const tm = tv.members.find((x) => this.tugraSvcName(tv, x.service) === m[1])!;
        const as: BoxDb = { dbId: tv.appId, itemRef: tv.itemRef, name: tm.service, engine: m[2], ctrId: tm.ctrId, ctrName: m[1], image: tm.image };
        line(m[1], as, this.tugraSvcRunning.has(tv.appId) && !this.svcExits.has(`${tv.appId}:${tm.service}`), this.dbDiffers.has(`${tv.appId}:${tm.service}`) ? 1 : 0, true, true);
        continue;
      }
      const db = this.dbs.find((d) => dbContainerName({ id: d.dbId }) === m[1]);
      if (!db) out.push(`TUGRA_IP_DBFP|${m[1]}|-|absent|-|-|-`);
      else line(m[1], db, this.tugraDbRunning.has(db.dbId), this.dbDiffers.has(db.dbId) ? 1 : 0, true);
    }
    this.events.push("dbfp");
    // the bounded wait each call asked for (0 = none): the engine of a database that was just started gets time to open
    this.dbfpWaits.push(Number(/-ge (\d+)/.exec(s)?.[1] ?? 0));
    return out.join("\n");
  }

  private probeOut(s: string): string {
    if (this.noCurl) return "TUGRA_IP_PROBE|NOCURL\nTUGRA_IP_PROBE_END";
    const dark = s.includes("{{range .NetworkSettings.Networks}}");
    // a look at the box's :443 proves first (and again last) that Tugra's running proxy holds it, as `docker port` says on a real box
    if (s.includes("docker port tugra-proxy 443/tcp") && !(this.tugraProxy.state === "running" && this.tugraOwnsPorts())) return "TUGRA_IP_PROBE|NOTTUGRA\nTUGRA_IP_PROBE_END";
    if (dark && this.tugraProxy.state !== "running") return "TUGRA_IP_PROBE|NOPROXY\nTUGRA_IP_PROBE_END";
    const twice = !s.includes("c2=$c1");
    const hosts = /for H in ([^;]+); do/.exec(s)?.[1].match(/'([^']+)'/g)?.map((x) => x.slice(1, -1)) ?? [];
    const who: "coolify" | "tugra" = dark || this.tugraOwnsPorts() ? "tugra" : "coolify";
    const out = hosts.map((h) => {
      let a = this.answer(h, who, 1);
      if (dark && (this.warm.get(h) ?? 0) > 0) {
        this.warm.set(h, (this.warm.get(h) as number) - 1);
        a = { status: 502, hash: sha("bad gateway") };
      }
      if (!dark && who === "tugra" && (this.warmFinal.get(h) ?? 0) > 0) {
        this.warmFinal.set(h, (this.warmFinal.get(h) as number) - 1);
        a = { status: 502, hash: sha("bad gateway") };
      } else if (!dark && who === "tugra" && (this.differsFinal.get(h) ?? 0) > 0) {
        this.differsFinal.set(h, (this.differsFinal.get(h) as number) - 1);
        a = { status: a.status, hash: sha("half rendered") };
      }
      let b = twice ? this.answer(h, who, 2) : a;
      const outage = !dark && who === "coolify" ? this.coolifyOutage.get(h) : undefined;
      const hit = outage?.length ? outage.shift() : false;
      if (hit === "second") b = { status: 502, hash: sha("bad gateway") };
      else if (hit) {
        a = { status: 502, hash: sha("bad gateway") };
        b = a;
      }
      const viaCoolify = !dark && who === "coolify" ? this.coolifyRedirects.get(h) : undefined;
      const redirect = dark ? this.redirects.get(h) : viaCoolify;
      const code = viaCoolify ? 302 : 301;
      const status = redirect ? code : a.status;
      const size = status === 502 ? 11 : redirect ? 0 : 1000 + h.length;
      return `TUGRA_IP_PROBE|${h}|${status}|${a.hash}|${b.hash}|${size}|${redirect ?? ""}|${redirect ? code : b.status}`;
    });
    this.events.push(`probe:${dark ? "dark" : who === "tugra" ? "local" : "coolify"}`);
    return [...out, "TUGRA_IP_PROBE_END"].join("\n");
  }

  // ───────────── the world ─────────────

  async server(id: string): Promise<WorldServer | null> {
    return id === this.serverId ? { id, teamId: this.teamId, name: this.serverName, status: this.status, capabilities: this.capabilities, proxyBind: this.bind } : null;
  }
  async opApps(opId: string): Promise<OpApp[] | null> {
    return opId === "op1" ? this.apps.map((a) => ({ appId: a.appId, itemRef: a.itemRef })) : null;
  }
  async opDatabases(opId: string): Promise<OpDatabase[] | null> {
    return opId === "op1" ? this.dbs.map((d) => ({ databaseId: d.dbId, itemRef: d.itemRef })) : null;
  }
  async opServices(opId: string): Promise<OpService[] | null> {
    return opId === "op1" ? this.services.map((v) => ({ appId: v.appId, itemRef: v.itemRef })) : null;
  }
  async service(appId: string): Promise<WorldService | null> {
    const v = this.services.find((x) => x.appId === appId);
    if (!v) return null;
    return {
      id: appId,
      teamId: this.teamId,
      serverId: this.serverId,
      name: v.name,
      hosts: [...new Set([...v.hosts, ...(this.svcDomains.get(appId) ?? v.serviceDomains ?? []).map((d) => d.hostname)])],
      volumes: [],
      hostMounts: [],
      project: v.project,
      composeFile: this.composeText(v),
      composeVolumes: v.composeVolumes ?? [],
      networks: this.netRows.get(appId) ?? [],
      usable: v.usable ?? true,
      serviceDomains: this.svcDomains.get(appId) ?? (v.serviceDomains ?? []),
    };
  }
  /** The stored compose of the Tugra app, as YAML. */
  composeText(v: BoxService): string {
    const lines = ["services:"];
    for (const c of v.compose) {
      lines.push(`  ${c.service}:`);
      if (c.image) lines.push(`    image: ${c.image}`);
      if (c.dependsOn?.length) lines.push("    depends_on:", ...c.dependsOn.map((d) => `      - ${d}`));
      const vols = [...(c.named ?? []).map((n) => `${n.source}:${n.target}`), ...(c.binds ?? []).map((b) => `${b.source}:${b.target}`), ...(c.anonymous ?? [])];
      if (vols.length) lines.push("    volumes:", ...vols.map((x) => `      - ${x}`));
    }
    const keys = [...new Set((v.composeVolumes ?? []).map((x) => x.key))];
    if (keys.length) lines.push("volumes:", ...keys.map((k) => `  ${k}: {}`));
    return lines.join("\n");
  }
  async setServiceDomains(_u: string, appId: string, rows: Array<{ service: string; hostname: string; port: number }>): Promise<void> {
    if (this.failServiceDomains) throw new Error("service domains refused");
    this.svcDomains.set(appId, rows.map((r) => ({ ...r })));
    this.events.push(`service-domains:${appId}:${rows.length}`);
  }
  async setComposeNetworks(_u: string, appId: string, rows: ComposeNetworkRow[]): Promise<void> {
    if (this.failComposeNetworks) throw new Error("compose networks refused");
    this.netRows.set(appId, rows.map((r) => ({ ...r, aliases: [...r.aliases] })));
    this.events.push(`networks:${appId}:${rows.length}`);
  }
  async createAdoptComposeDeployment(appId: string): Promise<string> {
    const id = `cdep${(this.deploymentSeq += 1)}`;
    this.adopted.set(id, appId);
    this.events.push(`compose-adopt:${appId}`);
    return id;
  }
  async database(id: string): Promise<WorldDatabase | null> {
    const d = this.dbs.find((x) => x.dbId === id);
    return d ? { id, teamId: this.teamId, serverId: this.serverId, name: d.name, engine: d.engine, image: d.tugraImage ?? d.image, dataMount: d.dataMount ?? "/var/lib/postgresql/data", volumes: d.volumes ?? [], hostPort: d.publicPort ?? null } : null;
  }
  async databaseLogin(id: string): Promise<WorldLogin | null> {
    const d = this.dbs.find((x) => x.dbId === id);
    return d ? (this.dbRecord.get(id) ?? this.dbLoginOf(d)) : null;
  }
  async alignDatabaseLogin(_u: string, opId: string, id: string, login: WorldLogin): Promise<AlignResult> {
    this.alignCalls.push({ opId, databaseId: id });
    if (this.failAlign.has(id)) return { result: "failed", staleApps: 0 };
    const cur = await this.databaseLogin(id);
    const same = !!cur && cur.username === login.username && cur.password === login.password && cur.database === login.database && (cur.rootPassword ?? null) === (login.rootPassword ?? null);
    this.dbRecord.set(id, { ...login });
    if (!same) this.events.push(`align:${id}`);
    return { result: same ? "same" : "aligned", staleApps: this.staleApps.get(id) ?? 0 };
  }
  /** What the carry of an import made before this release answers; `pending` is how many resources still lack it. */
  carry: { state: CarryResult["state"]; apps?: string[] } = { state: "current" };
  carryPendingCount = 0;
  carryCalls: Array<{ runId: string; opId: string }> = [];
  async alignDatabaseRunSpec(_u: string, id: string, spec: DbRunSpec): Promise<{ result: "same" | "set" | "refused"; differs: string[] }> {
    this.specCalls.push(id);
    if (this.specRefused.has(id)) return { result: "refused", differs: [] };
    const same = JSON.stringify(this.runSpecs.get(id)) === JSON.stringify(spec);
    this.runSpecs.set(id, JSON.parse(JSON.stringify(spec)) as DbRunSpec);
    if (!same) this.events.push(`spec:${id}`);
    return { result: same ? "same" : "set", differs: this.specDiffers.get(id) ?? [] };
  }
  async carryBackfill(_u: string, runId: string, opId: string): Promise<CarryResult> {
    this.carryCalls.push({ runId, opId });
    if (this.carry.state === "carried") this.carryPendingCount = 0;
    return { state: this.carry.state, carried: this.carry.state === "carried" ? 1 : 0, apps: this.carry.apps ?? [] };
  }
  closed: string[] = [];
  async closedApps(): Promise<string[]> {
    return this.closed;
  }
  async carryPending(): Promise<number> {
    return this.carryPendingCount;
  }
  async runDatabase(_u: string, id: string): Promise<{ ok: boolean }> {
    const d = this.dbs.find((x) => x.dbId === id)!;
    if (this.failDbStart.has(id)) return { ok: false };
    // two database containers on one data directory are never allowed to run at once
    if (this.ctrs.get(d.ctrId)!.running) throw new Error("two containers would share writable data");
    // the host port Tugra's container publishes is taken while Coolify's public port proxy runs: `docker run -p` fails
    if (d.publicPort && this.ctrs.get(this.proxyIdOf(d))?.running) return { ok: false };
    this.tugraDbRunning.add(id);
    this.events.push(`tugra-db:start:${id}`);
    return { ok: true };
  }
  async stopDatabase(_u: string, id: string): Promise<void> {
    this.tugraDbRunning.delete(id);
    this.events.push(`tugra-db:stop:${id}`);
  }
  async appEnvMap(appId: string): Promise<Record<string, string> | null> {
    if (this.appEnvUnreadable.has(appId)) return null;
    const rec = this.appEnv.get(appId);
    if (rec) return { ...rec };
    const sv = this.services.find((x) => x.appId === appId);
    if (sv) return { ...(sv.env ?? {}) };
    const a = this.apps.find((x) => x.appId === appId);
    if (!a) return null;
    const env = a.run?.env ?? ["PORT=3000", `COOLIFY_CONTAINER_NAME=${a.ctrName}`];
    return Object.fromEntries(env.filter((e) => !CARRY_ENV_NAMES.includes(e.slice(0, e.indexOf("=")))).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  }
  async carryAppEnv(_u: string, appId: string, vars: Readonly<Record<string, string>>): Promise<"set" | "same" | "refused"> {
    if (this.failAppEnv.has(appId)) return "refused";
    const have = (await this.appEnvMap(appId)) ?? {};
    if (Object.keys(vars).every((k) => have[k] === vars[k])) return "same";
    this.appEnv.set(appId, { ...have, ...vars });
    this.events.push(`app-env:${appId}:${Object.keys(vars).sort().join(",")}`);
    return "set";
  }
  /** The ops the import's env remap was applied again for, and whether it fails. The fake rewrites the Coolify uuid of each database of the box to its Tugra host in every app record (the host-only change the real remap makes). */
  remapCalls: string[] = [];
  failRemap = false;
  /** What the remap's undo puts back per app (the value each rewritten variable had when the remap was applied: the wrong one too), before `between` runs. */
  remapPrior = new Map<string, Record<string, string>>();
  async reapplyEnvRemap(_u: string, opId: string, between?: () => Promise<void>): Promise<"applied" | "nothing" | "failed"> {
    this.remapCalls.push(opId);
    for (const [appId, prior] of this.remapPrior) this.appEnv.set(appId, { ...(this.appEnv.get(appId) ?? {}), ...prior });
    await between?.();
    if (this.failRemap) return "failed";
    let n = 0;
    for (const rec of this.appEnv.values()) {
      for (const k of Object.keys(rec)) {
        for (const d of this.dbs) {
          const uuid = d.itemRef.split(":")[2];
          if (uuid && rec[k].includes(uuid)) {
            rec[k] = rec[k].replaceAll(uuid, dbContainerName({ id: d.dbId }));
            n += 1;
          }
        }
      }
    }
    return n > 0 ? "applied" : "nothing";
  }
  async appMentions(appId: string, needles: readonly string[] = []): Promise<boolean | null> {
    if (this.mentionsUnreadable.has(appId)) return null;
    const values = this.mentionsOf.get(appId);
    if (values) return values.some((v) => needles.some((n) => v.includes(n)));
    return this.mentions.has(appId);
  }
  async appNetworks(appId: string): Promise<{ networks: string[]; settable: boolean } | null> {
    if (!this.apps.some((a) => a.appId === appId)) return null;
    return { networks: [...(this.appNets.get(appId) ?? [])], settable: !this.appNetsUnsettable.has(appId) };
  }
  async setAppNetworks(_u: string, appId: string, networks: string[]): Promise<void> {
    if (this.appNetsRefused.has(appId) || this.appNetsUnsettable.has(appId)) throw new Error("networks refused");
    this.appNets.set(appId, [...networks]);
    this.events.push(`app-networks:${appId}:${networks.join(",")}`);
  }
  async appDbNetwork(appId: string): Promise<{ on: boolean; settable: boolean } | null> {
    if (!this.apps.some((a) => a.appId === appId)) return null;
    return { on: !this.appDbNetOff.has(appId), settable: !this.appNetsUnsettable.has(appId) };
  }
  async setAppDbNetwork(_u: string, appId: string, on: boolean): Promise<void> {
    if (this.appDbNetRefused.has(appId) || this.appNetsUnsettable.has(appId)) throw new Error("db network refused");
    if (on) this.appDbNetOff.delete(appId);
    else this.appDbNetOff.add(appId);
    this.events.push(`app-dbnet:${appId}:${on ? "on" : "off"}`);
  }
  async app(appId: string): Promise<WorldApp | null> {
    const a = this.apps.find((x) => x.appId === appId);
    return a ? { id: a.appId, teamId: this.teamId, serverId: this.serverId, name: a.name, hosts: [a.host], volumes: a.volumes ?? [], hostMounts: a.hostMounts ?? [], ...(a.source ? { source: a.source } : {}) } : null;
  }
  async carryAppHostMounts(appId: string, mounts: Array<{ hostPath: string; containerPath: string; readOnly: boolean }>, dropVolumePaths: string[]): Promise<void> {
    const a = this.apps.find((x) => x.appId === appId);
    if (!a) return;
    a.hostMounts = mounts.map((m) => ({ ...m }));
    a.volumes = (a.volumes ?? []).filter((v) => !dropVolumePaths.includes(v.path));
    this.events.push(`host-mounts:${appId}:${mounts.map((m) => `${m.hostPath}>${m.containerPath}${m.readOnly ? ":ro" : ""}`).join(",")}`);
  }
  async setProxyBind(_s: string, bind: "public" | "loopback" | "none"): Promise<void> {
    this.bind = bind;
    this.proxyBinds.push(bind);
    this.events.push(`bind:${bind}`);
  }
  async startProxy(): Promise<void> {
    const published = this.bind === "public";
    if (published && this.coolifyProxy.running) throw new Error("port is already allocated");
    this.tugraProxy = { state: "running", published };
    this.events.push(`proxy:start:${this.bind}`);
  }
  async proxyStatus(): Promise<"running" | "stopped" | "absent"> {
    return this.tugraProxy.state === "absent" ? "absent" : this.tugraProxy.state === "running" ? "running" : "stopped";
  }
  /** Guided runs that are still going (a takeover they carry is theirs to drive). */
  liveRuns = new Set<string>();
  async runLive(runId: string): Promise<boolean> {
    return this.liveRuns.has(runId);
  }
  /** Apps on the box locked to Cloudflare (the hub reads them from its database). */
  lockedApps: string[] = [];
  async lockedAppNames(): Promise<string[]> {
    return [...this.lockedApps];
  }
  busyExcept: Array<string | undefined> = [];
  async serverBusy(_s?: string, exceptRunId?: string): Promise<boolean> {
    this.busyExcept.push(exceptRunId);
    return this.busy;
  }
  /** The commits the adopted deployments were recorded with. */
  adoptCommits: Array<string | null> = [];
  async createAdoptDeployment(appId: string, commitSha: string | null = null): Promise<string> {
    this.adoptCommits.push(commitSha);
    const id = `dep${(this.deploymentSeq += 1)}`;
    this.adopted.set(id, appId);
    return id;
  }
  async dropAdoptDeployment(id: string): Promise<void> {
    this.dropped.push(id);
    this.adopted.delete(id);
  }
  /** The restart policy the swap gave each Tugra app (what the app row would carry into its container). */
  restartPolicies = new Map<string, string>();
  async setRestartPolicy(_u: string, appId: string, policy: string): Promise<void> {
    this.restartPolicies.set(appId, policy);
  }
  async runAdopted(_u: string, appId: string, deploymentId: string): Promise<{ ok: boolean }> {
    if (this.failAdopted.has(appId)) return { ok: false };
    const sv = this.services.find((x) => x.appId === appId);
    if (sv) {
      if (this.adopted.get(deploymentId) !== appId) return { ok: false };
      // a Tugra container and a Coolify container never run on the same writable data
      for (const m of sv.members) {
        const c = this.ctrs.get(m.ctrId)!;
        if (c.running && c.mounts.some((x) => x.rw)) throw new Error("two containers would share writable data");
      }
      this.tugraSvcRunning.set(appId, (this.netRows.get(appId) ?? []).map((r) => ({ ...r, aliases: [...r.aliases] })));
      this.events.push(`tugra-svc:start:${appId}`);
      return { ok: true };
    }
    const tag = `tugra_${appId}:${deploymentId}`;
    if (!this.tags.has(tag)) return { ok: false };
    // two containers on one data directory are never allowed to run at once
    const app = this.apps.find((a) => a.appId === appId)!;
    const c = this.ctrs.get(app.ctrId)!;
    if (c.running && c.mounts.some((m) => m.rw)) throw new Error("two containers would share writable data");
    this.tugraRunning.add(appId);
    this.appStartedNets.set(appId, [...(this.appNets.get(appId) ?? [])]);
    this.appStartedDbNet.set(appId, !this.appDbNetOff.has(appId));
    this.events.push(`tugra-app:start:${appId}`);
    return { ok: true };
  }
  async rebuild(_u: string, appId: string): Promise<{ deploymentId: string }> {
    const id = `build${(this.deploymentSeq += 1)}`;
    this.deployStates.set(id, "RUNNING");
    this.adopted.set(id, appId);
    return { deploymentId: id };
  }
  async deployState(id: string): Promise<DeployState> {
    return this.deployStates.get(id) ?? "unknown";
  }
  async stopApp(_u: string, appId: string): Promise<void> {
    // a hung stop that still says nothing (the classic `docker stop ... || true`): the container keeps running
    if (this.stuckTugra.has(appId)) {
      this.stoppedApps.push(appId);
      return;
    }
    this.tugraRunning.delete(appId);
    this.tugraSvcRunning.delete(appId);
    this.stoppedApps.push(appId);
    this.events.push(`tugra-app:stop:${appId}`);
  }
  /** The lines the container-detail script prints for the exact image of a container (none when the host reports none). */
  private exactLines(id: string, c: Ctr): string[] {
    return [...(c.repoDigests ?? []).map((d) => `TUGRA_IP_RDIG|${id}|${d}`), ...(c.version ? [`TUGRA_IP_IMGVER|${id}|${c.version}`] : [])];
  }
  /** What the takeover asked the world to keep (the real world turns it into a record write). */
  exactPins: Array<Record<string, unknown>> = [];
  failExactPin = false;
  /** What the world answers to a pin: `refused` models a record that cannot take the image (another repository, a database that was started). */
  exactAnswer: "pinned" | "same" | "unknown" | "refused" = "pinned";
  async pinExact(_u: string, target: PinExactTarget): Promise<"pinned" | "same" | "unknown" | "refused"> {
    if (this.failExactPin) throw new Error("db down");
    this.exactPins.push(target as unknown as Record<string, unknown>);
    this.events.push(`exact:${target.kind}:${target.id}`);
    return this.exactAnswer;
  }
  async coolifySettings(): Promise<CoolifySettingsPort | null> {
    return this.api;
  }
  async databaseBackupOn(id: string): Promise<boolean> {
    return this.backupOn.has(id);
  }
  async appEnvKeys(appId: string): Promise<string[] | null> {
    return this.envKeys.has(appId) ? (this.envKeys.get(appId) ?? null) : [];
  }
  async notify(teamId: string, event: string, ctx: Record<string, unknown>): Promise<void> {
    this.notifications.push({ teamId, event, ctx });
  }
  async sleep(): Promise<void> {
    this.sleeps += 1;
    this.clock = new Date(this.clock.getTime() + 5_000);
  }
  /** The test world's monotonic clock moves with its clock (a sleep or a slow command), so a deadline can be proved on it. */
  mono(): number {
    return this.clock.getTime();
  }
  now(): Date {
    return this.clock;
  }
}

/** Coolify's API as a fake: what is on per resource, what a token may change, and every change made. */
export class FakeCoolifyApi implements CoolifySettingsPort {
  auto = new Map<string, boolean>();
  tasks = new Map<string, CoolifySchedule[]>();
  backups = new Map<string, CoolifySchedule[]>();
  /** A token that may read but not change settings (`deploy` only): every write answers 403. */
  readOnly = false;
  calls: string[] = [];
  private refuse(): void {
    if (this.readOnly) throw new ControlError("forbidden");
  }
  async autoDeploy(uuid: string): Promise<boolean | null> {
    return this.auto.get(uuid) ?? null;
  }
  async setAutoDeploy(uuid: string, on: boolean): Promise<void> {
    this.refuse();
    this.calls.push(`auto:${uuid}:${on}`);
    this.auto.set(uuid, on);
  }
  async scheduledTasks(_k: "application" | "service", uuid: string): Promise<CoolifySchedule[]> {
    return (this.tasks.get(uuid) ?? []).map((t) => ({ ...t }));
  }
  async setScheduledTask(_k: "application" | "service", uuid: string, task: string, enabled: boolean): Promise<void> {
    this.refuse();
    this.calls.push(`task:${uuid}:${task}:${enabled}`);
    for (const t of this.tasks.get(uuid) ?? []) if (t.uuid === task) t.enabled = enabled;
  }
  async databaseBackups(uuid: string): Promise<CoolifySchedule[]> {
    return (this.backups.get(uuid) ?? []).map((t) => ({ ...t }));
  }
  async setDatabaseBackup(uuid: string, backup: string, enabled: boolean): Promise<void> {
    this.refuse();
    this.calls.push(`backup:${uuid}:${backup}:${enabled}`);
    for (const t of this.backups.get(uuid) ?? []) if (t.uuid === backup) t.enabled = enabled;
  }
}
