/**
 * Scripts that keep a swarm app and the data on a server's disk together (run by the agent like every other script):
 * where a service's tasks are, and the hand-over of a volume between the app's own container and its service.
 */
import { shq } from "./deploy-script";
import { buildServiceRemoveScript } from "./service-script";

const TASK_NODE = "TUGRA_TASK_NODE";
const NO_SERVICE = "TUGRA_NO_SERVICE";
const STOOD_DOWN = "TUGRA_STOOD_DOWN";

/** Which nodes have (or had) a task of the service. On a manager. Fails when Docker does not answer, so "no service" is never a guess. */
export function buildServiceNodesScript(name: string): string {
  const q = shq(name);
  return [
    `docker node ls -q >/dev/null || exit 1`,
    `docker service inspect ${q} >/dev/null 2>&1 || { echo ${NO_SERVICE}; exit 0; }`,
    `TUGRA_T=$(docker service ps ${q} -q --no-trunc) || exit 1`,
    `[ -z "$TUGRA_T" ] || docker inspect --type task --format '${TASK_NODE} {{.NodeID}} {{.Status.State}}' $TUGRA_T`,
  ].join("\n");
}

export interface ServiceNodes {
  exists: boolean;
  /** Nodes with a running task. */
  running: string[];
  /** Every node a listed task was given to, the ended ones included. */
  seen: string[];
}

export function parseServiceNodes(output: string): ServiceNodes {
  const running = new Set<string>();
  const seen = new Set<string>();
  let exists = true;
  for (const line of output.split("\n").map((l) => l.trim())) {
    if (line === NO_SERVICE) exists = false;
    const m = line.match(/^TUGRA_TASK_NODE ([a-z0-9]+) ([a-z]+)$/);
    if (!m) continue;
    seen.add(m[1]);
    if (m[2] === "running") running.add(m[1]);
  }
  return { exists, running: [...running], seen: [...seen] };
}

/** Before the service starts on the server that holds the data: the app's own container there lets go of the volumes. It is kept, so it can come back. */
export function buildStandDownScript(name: string): string {
  const q = shq(name);
  return [
    `docker info >/dev/null 2>&1 || { echo "Docker does not answer on the server that holds this app's data"; exit 1; }`,
    `if [ "$(docker inspect --type container --format '{{.State.Running}}' ${q} 2>/dev/null)" = true ]; then`,
    `  docker stop ${q} >/dev/null || exit 1`,
    `  echo ${STOOD_DOWN}`,
    `fi`,
    `exit 0`,
  ].join("\n");
}

export function stoodDown(output: string): boolean {
  return output.split("\n").some((l) => l.trim() === STOOD_DOWN);
}

/** Does the app's own container (not its service) run on this server? */
export function buildOwnContainerScript(name: string): string {
  return `docker inspect --type container --format '{{.State.Running}}' ${shq(name)} 2>/dev/null || true`;
}

const HAS_VOLUME = "TUGRA_HAS_VOLUME";

/** Is one of these volumes on this server already (a copy or a restore made it before the app ever ran)? Fails when Docker does not answer. */
export function buildVolumesExistScript(volumes: string[]): string {
  return [
    `docker info >/dev/null 2>&1 || exit 1`,
    `for TUGRA_V in ${volumes.map(shq).join(" ")}; do docker volume inspect "$TUGRA_V" >/dev/null 2>&1 && { echo ${HAS_VOLUME}; break; }; done`,
    `exit 0`,
  ].join("\n");
}

export function hasVolume(output: string): boolean {
  return output.split("\n").some((l) => l.trim() === HAS_VOLUME);
}

/** Waits (a minute at most) until no task of the service runs on this server; fails when one still does. */
export function buildTasksGoneScript(name: string): string {
  const tasks = `docker ps -q --filter label=com.docker.swarm.service.name=${shq(name)}`;
  return [
    `TUGRA_I=0`,
    `while [ "$TUGRA_I" -lt 20 ] && [ -n "$(${tasks})" ]; do TUGRA_I=$((TUGRA_I+1)); sleep 3; done`,
    `TUGRA_T=$(${tasks}) || exit 1`,
    `[ -z "$TUGRA_T" ] || exit 1`,
  ].join("\n");
}

/** The service never came up and is gone: its last task lets go of the volumes first, then the app's own container runs again. */
export function buildStandUpScript(name: string): string {
  return `${buildTasksGoneScript(name)}\ndocker start ${shq(name)} >/dev/null`;
}

/** The service runs: the app's own container is not needed any more. `rm` without force refuses a running one; its volumes stay. */
export function buildStoodDownRemoveScript(name: string): string {
  return `docker rm ${shq(name)} >/dev/null 2>&1 || true`;
}

/** Take the service away for good and say whether it is gone. Volumes stay on their server. On a manager. */
export function buildServiceRetireScript(name: string): string {
  return [
    `docker node ls -q >/dev/null || exit 1`,
    buildServiceRemoveScript(name),
    `if docker service inspect ${shq(name)} >/dev/null 2>&1; then exit 1; fi`,
    `exit 0`,
  ].join("\n");
}
