import { shq } from "../deploy/deploy-script";
import { parseHumanSize } from "../coolify-cleanup/remnant-scan";

/**
 * The Docker volumes of a server: a read-only listing, their sizes, and the removal of one volume nothing uses.
 *
 * "Nothing uses it" is more than Docker's own answer. Docker knows a container that mounts the volume by name; it does not know a container
 * that binds the volume's directory, nor another volume that is an alias of it (a local volume with a `device`, which is how a database
 * taken over in place keeps running on its old volume), nor a Swarm service that has no task here right now. Removing such a volume would
 * delete data that is needed, so all of them are read here, and read again by the removal itself right before it removes.
 */

export const VOLUME_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
const MARK = "TUGRA_VOLS";
const END = "TUGRA_VOLS_END";

export interface VolumeRow {
  name: string;
  driver: string;
  createdAt: string | null;
  mountpoint: string;
  /** What a local volume is mounted from (a folder of the host, an NFS export); empty for a plain volume. */
  device: string;
  /** Compose project it was created by. */
  project: string;
  /** Swarm stack it was created by. */
  stack: string;
}
export interface VolumeUser {
  name: string;
  running: boolean;
  /** Compose project it was started by. */
  project: string;
  /** Volumes mounted by name. */
  volumes: string[];
  /** Host paths mounted. */
  paths: string[];
}
export interface VolumeListing {
  volumes: VolumeRow[];
  containers: VolumeUser[];
  /** Volumes the Swarm's services mount, by name. null: this server cannot say (a Swarm worker, or a name made from a template). */
  services: string[] | null;
}

export class VolumeListError extends Error {}

const VOL_FORMAT = `{"n":{{json .Name}},"d":{{json .Driver}},"c":{{json .CreatedAt}},"m":{{json .Mountpoint}},"o":{{json (index .Options "device")}},"p":{{json (index .Labels "com.docker.compose.project")}},"s":{{json (index .Labels "com.docker.stack.namespace")}}}`;
const CTR_FORMAT = `{"u":{{json .Name}},"r":{{json .State.Running}},"p":{{json (index .Config.Labels "com.docker.compose.project")}},"v":[{{range .Mounts}}{{if eq (print .Type) "volume"}}{{json .Name}},{{end}}{{end}}""],"b":[{{range .Mounts}}{{json .Source}},{{end}}""]}`;

/**
 * $S: the volumes the Swarm's services mount, one per line; $W=1 on a worker, which cannot list services. `fail` runs when Docker does not answer.
 * A mount's name is printed only when it is a plain volume name, so it is safe in the JSON line it goes into; one made from a template
 * ("{{.Node.Hostname}}-data") is known on its node only, so it counts as not known.
 */
function swarmServices(fail: string): string[] {
  return [
    `S=; W=0`,
    `I=$(docker info --format '{{.Swarm.LocalNodeState}} {{.Swarm.ControlAvailable}}') || ${fail}`,
    `case "$I" in`,
    `  "active true")`,
    `    T=$(docker service ls -q) || ${fail}`,
    `    if [ -n "$T" ]; then S=$(docker service inspect -f '{{with .Spec.TaskTemplate.ContainerSpec}}{{range .Mounts}}{{if eq (print .Type) "volume"}}{{println .Source}}{{end}}{{end}}{{end}}' $T) || ${fail}; case "$S" in *"{{"*) W=1;; esac; S=$(printf '%s\\n' "$S" | grep -E '^[A-Za-z0-9][A-Za-z0-9_.-]*$'); fi;;`,
    `  "inactive "*) ;;`,
    `  *) W=1;;`,
    `esac`,
  ];
}

/** The listing, one JSON object per line, packed: a finished command's output is cut at 64 KB by the agent. */
export function buildVolumeListScript(): string {
  return [
    // an inspect also fails for a volume or container that went away since it was listed: read again, and never print a part of the list
    `n=0; while :; do`,
    `  n=$((n+1)); [ $n -le 3 ] || exit 1`,
    `  V=$(docker volume ls -q) || exit 1`,
    `  C=$(docker ps -aq --no-trunc) || exit 1`,
    `  L=; [ -z "$V" ] || L=$(docker volume inspect -f ${shq(VOL_FORMAT)} $V 2>/dev/null) || continue`,
    `  K=; [ -z "$C" ] || K=$(docker inspect -f ${shq(CTR_FORMAT)} $C 2>/dev/null) || continue`,
    `  break`,
    `done`,
    ...swarmServices("exit 1"),
    `echo ${MARK}`,
    `{ printf '%s\\n%s\\n' "$L" "$K"; [ "$W" = 1 ] && echo '{"w":1}'; printf '%s\\n' "$S" | while IFS= read -r s; do [ -z "$s" ] || printf '{"sv":"%s"}\\n' "$s"; done; echo ${END}; } | gzip -c | base64`,
  ].join("\n");
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : []);

/** `unpacked` is the listing after base64 + gzip. Without its end line it was cut, and a cut listing is an error, never a shorter list. */
export function parseVolumeList(unpacked: string): VolumeListing {
  const lines = unpacked.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.pop() !== END) throw new VolumeListError("the volume list of this server could not be read completely");
  const out: VolumeListing = { volumes: [], containers: [], services: [] };
  for (const line of lines) {
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new VolumeListError("the volume list of this server could not be read");
    }
    if (typeof o.n === "string") {
      out.volumes.push({ name: o.n, driver: str(o.d), createdAt: str(o.c) || null, mountpoint: str(o.m), device: str(o.o), project: str(o.p), stack: str(o.s) });
    } else if (typeof o.u === "string") {
      out.containers.push({ name: o.u.replace(/^\//, ""), running: o.r === true, project: str(o.p), volumes: list(o.v), paths: list(o.b) });
    } else if (typeof o.sv === "string") {
      out.services?.push(o.sv);
    } else if (o.w === 1) {
      out.services = null;
    }
  }
  return out;
}

/** The packed part of the command's output, null when it is missing or was cut. */
export function packedVolumeList(output: string): Buffer | null {
  const at = output.indexOf(`${MARK}\n`);
  if (at < 0) return null;
  const body = output.slice(at + MARK.length + 1).replace(/\s+/g, "");
  return body && /^[A-Za-z0-9+/]+={0,2}$/.test(body) ? Buffer.from(body, "base64") : null;
}

/** The directory of a local volume (`…/volumes/<name>`), given its mountpoint (`…/volumes/<name>/_data`). */
export function volumeDir(mountpoint: string): string {
  return mountpoint.startsWith("/") ? mountpoint.replace(/\/_data$/, "") : "";
}

/** Whether a host path is that directory or lies in it. */
export function inVolume(dir: string, path: string): boolean {
  return dir !== "" && (path === dir || path.startsWith(`${dir}/`));
}

/** Docker measures every volume to answer this, so it can take minutes on a server with a lot of data. */
export function buildVolumeSizesScript(): string {
  return `docker system df -v --format '{{range .Volumes}}{{.Name}}{{"\\t"}}{{.Size}}{{"\\n"}}{{end}}'`;
}

export function parseVolumeSizes(output: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of output.split("\n")) {
    const [name, size] = l.trim().split("\t");
    const n = name && size && VOLUME_NAME_RE.test(name) ? parseHumanSize(size) : null;
    if (n !== null) out[name] = n;
  }
  return out;
}

export type VolumeRemoveResult = "removed" | "gone" | "used" | "unsure" | "failed";
const REMOVE = "TUGRA_VOL_RM";

/** The label Docker puts on a volume it made without a name. A name that only looks like one says nothing. */
export const ANONYMOUS_LABEL = "com.docker.volume.anonymous";
/** Docker's own time of a volume, as `docker volume inspect` prints it. */
export const VOLUME_CREATED_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{8,20}(Z|[+-][0-9]{2}:[0-9]{2})$/;
const IDENTITY_FORMAT = `{{.Driver}} {{.CreatedAt}} {{range $k, $v := .Labels}}{{if eq $k "${ANONYMOUS_LABEL}"}}anonymous{{end}}{{end}}`;

/**
 * Remove one volume, unless a container (running or stopped) or another volume holds its directory, or that could not be read. Never forced.
 * With `anonymous`, only the anonymous volume made at that time: another one that has the name by now is "gone" for the caller and stays.
 */
export function buildVolumeRemoveScript(name: string, anonymous?: { createdAt: string }): string {
  if (!VOLUME_NAME_RE.test(name)) throw new Error("invalid volume name");
  if (anonymous && !VOLUME_CREATED_RE.test(anonymous.createdAt)) throw new Error("invalid volume time");
  const say = (r: VolumeRemoveResult) => `{ echo "${REMOVE} ${r}"; exit 0; }`;
  return [
    `V=${shq(name)}`,
    `A=$(docker volume ls -q) || ${say("unsure")}`,
    `printf '%s\\n' "$A" | grep -Fxq -- "$V" || ${say("gone")}`,
    `M=$(docker volume inspect -f '{{.Mountpoint}}' "$V") || ${say("unsure")}`,
    `C=$(docker ps -aq --no-trunc) || ${say("unsure")}`,
    `P=$(docker volume inspect -f '{{index .Options "device"}}' $A) || ${say("unsure")}`,
    `if [ -n "$C" ]; then`,
    `  N=$(docker inspect -f '{{range .Mounts}}{{if eq (print .Type) "volume"}}{{println .Name}}{{end}}{{end}}' $C) || ${say("unsure")}`,
    `  printf '%s\\n' "$N" | grep -Fxq -- "$V" && ${say("used")}`,
    `  B=$(docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' $C) || ${say("unsure")}`,
    `  P=$(printf '%s\\n%s' "$P" "$B")`,
    `fi`,
    ...swarmServices(say("unsure")),
    `[ "$W" = 0 ] || ${say("unsure")}`,
    `printf '%s\\n' "$S" | grep -Fxq -- "$V" && ${say("used")}`,
    `case "$M" in`,
    `  /*)`,
    `    D=\${M%/_data}`,
    `    if printf '%s\\n' "$P" | { while IFS= read -r p; do case "$p" in "$D"|"$D"/*) exit 0;; esac; done; exit 1; }; then echo "${REMOVE} used"; exit 0; fi;;`,
    `esac`,
    // asked last, so that nothing slow lies between the answer and the removal
    ...(anonymous
      ? [`I=$(docker volume inspect -f ${shq(IDENTITY_FORMAT)} "$V") || ${say("unsure")}`, `[ "$I" = ${shq(`local ${anonymous.createdAt} anonymous`)} ] || ${say("gone")}`]
      : []),
    `if docker volume rm "$V" >/dev/null; then echo "${REMOVE} removed"; else echo "${REMOVE} failed"; fi`,
  ].join("\n");
}

export function parseVolumeRemove(output: string): VolumeRemoveResult {
  const m = new RegExp(`^${REMOVE} (removed|gone|used|unsure|failed)\\s*$`, "m").exec(output);
  return (m?.[1] as VolumeRemoveResult | undefined) ?? "failed";
}
