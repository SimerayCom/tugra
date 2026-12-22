/**
 * Hub-built scripts for the `agent` source controller on a Dokploy host. Dokploy runs an app or a database as a Docker Swarm SERVICE named
 * by its appName (the last part of the item ref), a compose project as containers of the compose project with that name, and a `stack`
 * project as the services of the stack with that name. A `docker stop` of a Swarm task is undone by Swarm at once, so a service is stopped
 * by scaling it to zero and started again with the count it had. Compose containers go through the recorded-container scripts.
 *
 * Same rules as `source-scripts.ts`: only RECORDED services (id + name, checked again before every write), never a remove, every value
 * validated and quoted, and an answer that is not understood is never read as "stopped".
 */
import { coolifyRefOf } from "../../../../importer/sources/coolify-control";
import type { RecordedService } from "../data-contract";
import { isHex64, isIdentImage, isIdentName, isPortsText, shq, type DiscoveredContainer } from "./source-scripts";

const SERVICE_ID_RE = /^[a-z0-9]{10,64}$/;
const MAX_REPLICAS = 100_000;

export const DOKPLOY_MARK = { nodes: "TUGRA_NODES", service: "TUGRA_SVC", container: "TUGRA_DCTR", stop: "TUGRA_SVC_STOP", start: "TUGRA_SVC_START", state: "TUGRA_SVC_STATE" } as const;

function appNameOf(itemRef: string): string {
  const ref = coolifyRefOf(itemRef); // the same `<kind>:<server>:<name>` shape and charset
  if (!ref) throw new Error("not a source item ref");
  return ref.uuid;
}

/** Read-only discovery. Exits non-zero when this host cannot read the Swarm services (not a manager, no docker). */
export function buildDokployInspectScript(itemRefs: readonly string[]): string {
  const cases = (fn: string): string[] => itemRefs.map((r) => `    ${shq(appNameOf(r))}) ${fn} ${shq(r)} ;;`);
  return [
    "set -u",
    "nodes=\"$(docker node ls -q 2>/dev/null)\" || exit 3",
    'ids="$(docker service ls -q 2>/dev/null)" || exit 3',
    `printf '${DOKPLOY_MARK.nodes}\\t%s\\n' "$(printf '%s\\n' "$nodes" | grep -c .)"`,
    `svc() { printf '${DOKPLOY_MARK.service}\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$1" "$id" "$name" "$image" "$count"; }`,
    "for i in $ids; do",
    `  line="$(docker service inspect -f '{{.ID}}|{{.Spec.Name}}|{{if .Spec.TaskTemplate.ContainerSpec}}{{.Spec.TaskTemplate.ContainerSpec.Image}}{{end}}|{{if .Spec.Mode.Replicated}}{{.Spec.Mode.Replicated.Replicas}}{{else}}other{{end}}|{{index .Spec.Labels "com.docker.stack.namespace"}}' "$i" 2>/dev/null)" || exit 3`,
    "  IFS='|' read -r id name image count stack <<TUGRA_EOF",
    "$line",
    "TUGRA_EOF",
    '  case "$name" in',
    ...cases("svc"),
    "  esac",
    '  [ -n "$stack" ] && [ "$stack" != "$name" ] && case "$stack" in',
    ...cases("svc"),
    "  esac",
    "done",
    `ctr() { case "$image" in sha256:*) own="$(docker inspect -f '{{.Config.Image}}' "$id" 2>/dev/null)"; [ -n "$own" ] && image="$own";; esac; printf '${DOKPLOY_MARK.container}\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$1" "$id" "$name" "$image" "$ports" "$state"; }`,
    `list="$(docker ps -a --no-trunc --filter label=com.docker.compose.project --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Ports}}|{{.State}}|{{.Label "com.docker.compose.project"}}' 2>/dev/null)" || exit 3`,
    "printf '%s\\n' \"$list\" | while IFS='|' read -r id name image ports state project; do",
    '  case "$project" in',
    ...cases("ctr"),
    "  esac",
    "done",
    "",
  ].join("\n");
}

export interface DokployInspect {
  /** Swarm nodes of the cluster; null = not reported (the answer is then not usable). */
  nodes: number | null;
  services: RecordedService[];
  containers: DiscoveredContainer[];
  /** Items with a service that has no replica count to set to zero (a global or a job service). */
  unsupported: string[];
}

/** Parse + VALIDATE the discovery: a line that fails a check is dropped, and its item then counts as unresolved. */
export function parseDokployInspect(output: string, itemRefs: readonly string[]): DokployInspect {
  const refs = new Set(itemRefs);
  const out: DokployInspect = { nodes: null, services: [], containers: [], unsupported: [] };
  const seen = new Set<string>();
  for (const line of output.split("\n")) {
    const f = line.replace(/\r$/, "").split("\t");
    if (f[0] === DOKPLOY_MARK.nodes && f.length === 2 && /^[0-9]{1,5}$/.test(f[1])) out.nodes = Number(f[1]);
    if (!refs.has(f[1]) || seen.has(f[2])) continue;
    if (f[0] === DOKPLOY_MARK.service && f.length === 6) {
      const [, itemRef, id, name, image, count] = f;
      if (!SERVICE_ID_RE.test(id) || !isIdentName(name) || !isIdentImage(image)) continue;
      seen.add(id);
      if (/^[0-9]{1,6}$/.test(count) && Number(count) <= MAX_REPLICAS) out.services.push({ id, name, image, replicas: Number(count), itemRef });
      else out.unsupported.push(itemRef);
    } else if (f[0] === DOKPLOY_MARK.container && f.length === 7) {
      const [, itemRef, id, name, image, ports, state] = f;
      if (!isHex64(id) || !isIdentName(name) || !isIdentImage(image) || !isPortsText(ports) || !/^[a-z]{3,12}$/.test(state)) continue;
      seen.add(id);
      out.containers.push({ id, name, image, ports, itemRef, state });
    }
  }
  return out;
}

function assertServices(s: readonly RecordedService[]): void {
  for (const x of s) if (!SERVICE_ID_RE.test(x.id) || !isIdentName(x.name) || !Number.isInteger(x.replicas) || x.replicas < 0 || x.replicas > MAX_REPLICAS) throw new Error("invalid recorded service");
}

/** `check <id> <name>`: 0 the recorded service, 1 another name, 2 gone, 3 docker cannot tell. `count <id>`: `<running>/<wanted>`. `quiet <id> <name>`:
 *  no task is wanted or reported, and no container of the service runs here (a task that is still shutting down can write). */
const SERVICE_FNS = [
  "check() {",
  "  cur=\"$(docker service inspect -f '{{.Spec.Name}}' \"$1\" 2>/dev/null)\" || { docker service ls -q >/dev/null 2>&1 && return 2; return 3; }",
  '  [ "$cur" = "$2" ] || return 1',
  "}",
  "count() { docker service ls --filter \"id=$1\" --format '{{.Replicas}}' 2>/dev/null | cut -d' ' -f1; }",
  `quiet() { [ "$(count "$1")" = 0/0 ] && up="$(docker ps -q --filter "label=com.docker.swarm.service.name=$2" 2>/dev/null)" && [ -z "$up" ]; }`,
];
const outcome = (mark: string): string => `say() { printf '${mark}\\t%s\\t%s\\n' "$1" "$2"; }`;
const guard = 'check "$1" "$2"; case $? in 1) say "$1" mismatch; return;; 2) say "$1" gone; return;; 3) say "$1" failed; return;; esac';

/** Scale every recorded service to zero, then wait until its last task has ended. One `TUGRA_SVC_STOP\t<id>\t<outcome>` per service. */
export function buildServiceStopScript(services: readonly RecordedService[], waitSec = 180): string {
  assertServices(services);
  if (!Number.isInteger(waitSec) || waitSec < 0 || waitSec > 3600) throw new Error("invalid wait");
  return [
    "set -u",
    ...SERVICE_FNS,
    outcome(DOKPLOY_MARK.stop),
    'down() { check "$1" "$2" && docker service scale --detach "$1=0" >/dev/null 2>&1; }',
    "stop_svc() {",
    `  ${guard}`,
    '  while :; do',
    '    quiet "$1" "$2" && { say "$1" stopped; return; }',
    '    [ "$(date +%s)" -ge "$end" ] && { say "$1" failed; return; }',
    "    sleep 1",
    "  done",
    "}",
    ...services.map((s) => `down ${shq(s.id)} ${shq(s.name)}`),
    `end=$(( $(date +%s) + ${waitSec} ))`,
    ...services.map((s) => `stop_svc ${shq(s.id)} ${shq(s.name)}`),
    "",
  ].join("\n");
}

/** Scale the recorded services back to the count they had. One that somebody started meanwhile keeps its count. */
export function buildServiceStartScript(services: readonly RecordedService[]): string {
  assertServices(services);
  return [
    "set -u",
    ...SERVICE_FNS,
    outcome(DOKPLOY_MARK.start),
    "start_svc() {",
    `  ${guard}`,
    '  case "$(count "$1")" in */0) ;; */*) say "$1" started; return;; esac',
    '  if docker service scale --detach "$1=$3" >/dev/null 2>&1; then say "$1" started; else say "$1" failed; fi',
    "}",
    ...services.map((s) => `start_svc ${shq(s.id)} ${shq(s.name)} ${s.replicas}`),
    "",
  ].join("\n");
}

/** Read-only: does each recorded service still want or run a task? `true|false|gone|mismatch`; no line when docker cannot tell. */
export function buildServiceStateScript(services: readonly RecordedService[]): string {
  assertServices(services);
  return [
    "set -u",
    ...SERVICE_FNS,
    outcome(DOKPLOY_MARK.state),
    "state_svc() {",
    `  ${guard}`,
    '  quiet "$1" "$2" && { say "$1" false; return; }',
    '  case "$(count "$1")" in */*) say "$1" true;; esac',
    "}",
    ...services.map((s) => `state_svc ${shq(s.id)} ${shq(s.name)}`),
    "",
  ].join("\n");
}
