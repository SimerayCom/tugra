/**
 * The compose policy's RULES, as data: every refusal belongs to a rule with a severity and a fix, so the same engine
 * answers a deploy ("what blocks, and how do I fix it"), the impact analysis ("which existing apps would this affect") and
 * the grace / exception model (which rule may be excused, for how long).
 *
 * critical = the directive gives HOST or CROSS-TENANT access (the docker socket, privileged, host namespaces, dangerous
 * capabilities, devices, binds outside the app's own folder, networks / volumes that belong to somebody else, a shared
 * image tag, a router hijack through reserved labels). Everything else is a warning: the compose is not following the
 * contract, but the directive does not by itself reach another tenant or the host.
 *
 * What is claimed: these are checks the hub enforces on the compose a team member submits, and the agent re-checks the
 * file system side (bind sources, env files) at deploy. They are NOT a virtual-machine boundary: containers of different
 * teams on one Docker host still share the kernel and the daemon.
 */

export type Severity = "critical" | "warning";

export interface Violation {
  /** Stable rule id (what an exception names, what the analysis groups by). */
  rule: string;
  severity: Severity;
  /** The compose field the rule is about (best effort, e.g. `volumes`, `network_mode`, `build.tags`). */
  field: string;
  /** What is wrong, in the engine's own words (never a resolved variable value: see compose-effective scrubbing). */
  message: string;
  /** What to change. */
  fix: string;
}

interface RuleDef {
  rule: string;
  severity: Severity;
  field: string;
  test: RegExp;
  fix: string;
}

// ORDER MATTERS: the first matching rule wins.
const RULES: RuleDef[] = [
  { rule: "docker-socket", severity: "critical", field: "volumes", test: /docker socket/i, fix: "Remove the docker.sock bind: a container with the socket controls every container on the host. Use the app's API or a socket proxy you run yourself." },
  { rule: "host-plugin", severity: "critical", field: "services", test: /use_api_socket|provider \(|models \(|credential_spec/i, fix: "Remove the key: it runs a host-side plugin or mounts the Docker API socket." },
  { rule: "privileged", severity: "critical", field: "privileged", test: /privileged/i, fix: "Remove `privileged: true` (and hook `privileged`). Add only the specific capability the app needs, from the allowed list." },
  { rule: "host-namespace", severity: "critical", field: "namespaces", test: /network_mode host|pid host|ipc host|uts host|userns_mode|cgroup host|cgroup_parent|host\/container|attaching to the host network/i, fix: "Remove the host / container / service namespace sharing (network_mode, pid, ipc, uts, userns_mode, cgroup)." },
  { rule: "dangerous-cap", severity: "critical", field: "cap_add", test: /cap_add/i, fix: "Remove the capability from cap_add; only the allowed list (see the docs) can be added." },
  { rule: "host-device", severity: "critical", field: "devices", test: /devices|device_cgroup/i, fix: "Remove the host device passthrough." },
  { rule: "security-opt", severity: "critical", field: "security_opt", test: /security_opt/i, fix: "Remove the security_opt entry (only no-new-privileges, SELinux label values and the default AppArmor profile are accepted)." },
  { rule: "host-bind", severity: "critical", field: "volumes", test: /host bind|sensitive host path|managed files|home-relative|outside the build directory|writable bind of the checkout|develop\.watch path|nested/i, fix: "Bind only paths inside the app's own data folder (a relative ./path), or use a named volume. Host paths outside it need the instance owner's per-app override." },
  { rule: "host-file-read", severity: "critical", field: "env_file", test: /env_file|label_file/i, fix: "Keep env_file inside the app's own folder (a relative path) and remove label_file." },
  { rule: "foreign-network", severity: "critical", field: "networks", test: /external network|granted|Tugra-managed network|network_mode joins|network name .* interpolation|explicit name .* network|host network|network "/i, fix: "Remove external / named networks. Services share the app's own project network; to reach another app, request a network grant for this project." },
  { rule: "foreign-volume", severity: "critical", field: "volumes", test: /external volume|Tugra-managed volume|explicit name .* volume|driver_opts|driver "/i, fix: "Remove external / named volumes and volume drivers: a volume belongs to its app and is named by the hub." },
  { rule: "image-tag", severity: "critical", field: "build.tags", test: /build\.tags|image tag|image name/i, fix: "Remove build.tags and `image:` from services that build: the hub names build outputs per app." },
  { rule: "reserved-label", severity: "critical", field: "labels", test: /reserved .* namespace|label key/i, fix: "Remove labels in the traefik.* / tugra.* / com.docker.* namespaces: they route traffic or identify managed objects." },
  { rule: "build-escape", severity: "critical", field: "build", test: /build\.(secrets|ssh|additional_contexts|privileged|entitlements|network|cache)|build context|build\.dockerfile|type local/i, fix: "Remove the build feature that reaches outside the repository checkout." },
  { rule: "unknown-key", severity: "warning", field: "services", test: /unknown (service|top-level|build) key|only reviewed|not reviewed|unexpected shape|expected a list|hook/i, fix: "Remove the key or replace it with a reviewed compose-spec key." },
  { rule: "interpolation", severity: "warning", field: "values", test: /interpolation/i, fix: "Write the value literally: names of labels, containers, networks and users cannot come from variables." },
  { rule: "container-name", severity: "warning", field: "container_name", test: /container_name/i, fix: "Choose a container_name that does not start with tugra- / tugra_ (or remove it)." },
  { rule: "top-level-key", severity: "warning", field: "compose", test: /include|models|top-level (secrets|configs)|secrets|configs|extends|volumes_from|external_links|build \(/i, fix: "Remove include / extends / secrets / configs: files outside this compose are not loaded." },
];

export function classifyViolation(message: string): Violation {
  for (const r of RULES) {
    if (r.test.test(message)) return { rule: r.rule, severity: r.severity, field: r.field, message, fix: r.fix };
  }
  return { rule: "other", severity: "warning", field: "compose", message, fix: "Change the compose so it passes the policy (see the message)." };
}

/** Rule ids that carry critical severity (what a time-boxed exception can name). */
export const CRITICAL_RULES: readonly string[] = [...new Set(RULES.filter((r) => r.severity === "critical").map((r) => r.rule))];
export const ALL_RULES: readonly string[] = [...new Set(RULES.map((r) => r.rule)), "other"];
