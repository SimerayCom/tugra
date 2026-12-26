/**
 * What runs on one swarm node, asked on a manager before the node is emptied. The template prints only names, the kinds of mounts and the placement
 * rules: never a whole service spec (it carries environment values and volume driver options).
 */
import { shq } from "./deploy-script";

export interface NodeService {
  id: string;
  name: string;
  global: boolean;
  /** Running tasks of the service on this node. */
  tasks: number;
  /** Keeps something on the node's own disk: a volume of the default driver, or a writable folder of the server. */
  localData: boolean;
  /** Docker placement expressions, as the service has them (`node.id==…`). */
  constraints: string[];
}

const MOUNT = '{{.Type}}{{if .ReadOnly}}@ro{{end}}{{with .VolumeOptions}}{{with .DriverConfig}}{{if .Name}}@{{.Name}}{{end}}{{if .Options}}@options{{end}}{{end}}{{end}},';
const SERVICE =
  "TUGRA_NODE_SVC {{.ID}} {{if .Spec.Mode.Global}}global{{else}}replicated{{end}} " +
  `m={{with .Spec.TaskTemplate.ContainerSpec}}{{range .Mounts}}${MOUNT}{{end}}{{end}} ` +
  "c={{with .Spec.TaskTemplate.Placement}}{{json .Constraints}}{{end}} n={{json .Spec.Name}}";

/** Exits non-zero whenever Docker does not answer in full, so an empty list always means an empty node. */
export function buildNodeServicesScript(nodeId: string): string {
  return [
    `TUGRA_T=$(docker node ps ${shq(nodeId)} -q --no-trunc --filter desired-state=running) || exit 1`,
    `[ -n "$TUGRA_T" ] || { echo TUGRA_NODE_DONE; exit 0; }`,
    `TUGRA_S=$(docker inspect --type task --format '{{.ServiceID}}' $TUGRA_T) || exit 1`,
    `for TUGRA_I in $TUGRA_S; do echo "TUGRA_NODE_TASK $TUGRA_I"; done`,
    `docker service inspect --format ${shq(SERVICE)} $(printf '%s\\n' "$TUGRA_S" | sort -u) || exit 1`,
    `echo TUGRA_NODE_DONE`,
  ].join("\n");
}

/** A mount as printed above: `volume`, `volume@ro`, `volume@nfs`, `volume@local@options` (a network share, most often), `bind`, `tmpfs`, `cluster`. */
function isLocalData(mount: string): boolean {
  const [type, ...marks] = mount.split("@");
  if (type === "bind") return !marks.includes("ro");
  if (type !== "volume") return false;
  return marks.every((m) => m === "ro" || m === "local");
}

/** null when the answer is not complete: a list that may lack a service must not be shown as the whole. */
export function parseNodeServices(output: string): NodeService[] | null {
  const lines = output.split("\n").map((l) => l.trim());
  if (!lines.includes("TUGRA_NODE_DONE")) return null;
  const tasks = new Map<string, number>();
  const services: NodeService[] = [];
  for (const line of lines) {
    const task = line.match(/^TUGRA_NODE_TASK (\S+)$/);
    if (task) {
      tasks.set(task[1], (tasks.get(task[1]) ?? 0) + 1);
      continue;
    }
    const s = line.match(/^TUGRA_NODE_SVC (\S+) (global|replicated) m=(\S*) c=(\[.*\]|null|) n=(".*")$/);
    if (!s) continue;
    try {
      const constraints: unknown = s[4] ? JSON.parse(s[4]) : [];
      services.push({
        id: s[1],
        name: String(JSON.parse(s[5])),
        global: s[2] === "global",
        tasks: 0,
        localData: s[3].split(",").filter(Boolean).some(isLocalData),
        constraints: Array.isArray(constraints) ? constraints.map(String) : [],
      });
    } catch {
      return null;
    }
  }
  if ([...tasks.keys()].some((id) => !services.some((x) => x.id === id))) return null;
  return services.map((x) => ({ ...x, tasks: tasks.get(x.id) ?? 0 }));
}
