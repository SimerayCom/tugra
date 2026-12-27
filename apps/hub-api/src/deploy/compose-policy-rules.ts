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
  fix: string;
  /** false = no admin exception can excuse it, in any stance (default true for a critical rule). */
  excusable?: false;
}

// Every refusal in compose-safety.ts NAMES its rule. The message is for people and repeats text of the compose file, so nothing is decided from it.
//
// HOST READS AND CROSS-CONTAINER REFERENCES are critical AND never excusable (no exception, no grace window, no stance): `include`,
// `extends`, top-level / service `secrets` and `configs` make Compose read files the policy never saw (a host file bind, or another
// compose file), `volumes_from` / `external_links` reach another container's mounts and network, and a stored compose that `build`s
// runs build steps nobody reviewed. With all of them refused outright, nothing can add to the model Compose resolves: the text the
// policy validated (after the hub's own interpolation) IS the model that is activated.
const RULES = [
  // A name only a Tugra-managed container may answer to (service name, hostname, link, alias). Not excusable: a tenant answering as the ingress proxy is
  // an impersonation of what other apps trust, whatever the app's age.
  { rule: "reserved-name", severity: "critical", field: "services", excusable: false, fix: "Rename the service, hostname, link or network alias: names starting with tugra- or tugra_ belong to Tugra-managed containers (the ingress proxy answers to tugra-proxy)." },
  // A name outside the plain-name grammar (non-ASCII, control or invisible characters, spaces): Docker reads names with Go's Unicode rules, the
  // policy with JavaScript's, and outside ASCII they disagree (reserved-names.ts). Not excusable: it is how a reserved name gets past the check.
  { rule: "name-grammar", severity: "critical", field: "services", excusable: false, fix: "Use plain names: ASCII letters, digits, '.', '_' and '-' only, starting with a letter, digit or '_' (no spaces, accents, control or invisible characters) for service names, hostnames, container names, network aliases, links, networks and label keys." },
  { rule: "owned-image", severity: "critical", field: "image", excusable: false, fix: "Use an image from a registry (or one your own app built): the Tugra-owned local images belong to the hub and to one app each." },
  { rule: "unvalidated-file", severity: "critical", field: "compose", excusable: false, fix: "Remove include / extends / secrets / configs: Compose would read files from the host that this policy never validated. Put the settings in the compose file itself." },
  { rule: "cross-container-ref", severity: "critical", field: "services", excusable: false, fix: "Remove volumes_from / external_links: they reach another container's mounts or network. Share data through a named volume of this app, or request a network grant." },
  { rule: "stored-build", severity: "critical", field: "build", excusable: false, fix: "A pasted compose cannot build: use an image, or deploy the project from Git so the hub validates the build." },
  { rule: "docker-socket", severity: "critical", field: "volumes", fix: "Remove the docker.sock bind: a container with the socket controls every container on the host. Use the app's API or a socket proxy you run yourself." },
  { rule: "host-plugin", severity: "critical", field: "services", fix: "Remove the key: it runs a host-side plugin or mounts the Docker API socket." },
  { rule: "privileged", severity: "critical", field: "privileged", fix: "Remove `privileged: true` (and hook `privileged`). Add only the specific capability the app needs, from the allowed list." },
  { rule: "host-namespace", severity: "critical", field: "namespaces", fix: "Remove the host / container / service namespace sharing (network_mode, pid, ipc, uts, userns_mode, cgroup)." },
  { rule: "dangerous-cap", severity: "critical", field: "cap_add", fix: "Remove the capability from cap_add; only the allowed list (see the docs) can be added." },
  { rule: "host-device", severity: "critical", field: "devices", fix: "Remove the host device passthrough." },
  { rule: "security-opt", severity: "critical", field: "security_opt", fix: "Remove the security_opt entry (only no-new-privileges, SELinux label values and the default AppArmor profile are accepted)." },
  { rule: "host-bind", severity: "critical", field: "volumes", fix: "Bind only paths inside the app's own data folder (a relative ./path), or use a named volume. Host paths outside it need the instance owner's per-app override." },
  { rule: "host-file-read", severity: "critical", field: "env_file", fix: "Keep env_file inside the app's own folder (a relative path) and remove label_file." },
  { rule: "log-driver", severity: "critical", field: "logging", fix: "Use the json-file, local, journald or none log driver, and a log drain to send the logs elsewhere." },
  { rule: "network-address", severity: "critical", field: "networks.ipam", fix: "Use a private range (for example 172.30.10.0/24) in networks.<name>.ipam, or remove ipam and let Docker choose one." },
  { rule: "foreign-network", severity: "critical", field: "networks", fix: "Remove external / named networks. Services share the app's own project network; to reach another app, request a network grant for this project." },
  { rule: "foreign-volume", severity: "critical", field: "volumes", fix: "Remove external / named volumes and volume drivers: a volume belongs to its app and is named by the hub." },
  { rule: "image-tag", severity: "critical", field: "build.tags", fix: "Remove build.tags and `image:` from services that build: the hub names build outputs per app." },
  { rule: "reserved-label", severity: "critical", field: "labels", fix: "Remove labels in the traefik.* / tugra.* / com.docker.* namespaces: they route traffic or identify managed objects." },
  { rule: "build-escape", severity: "critical", field: "build", fix: "Remove the build feature that reaches outside the repository checkout." },
  { rule: "unknown-key", severity: "warning", field: "services", fix: "Remove the key or replace it with a reviewed compose-spec key." },
  { rule: "interpolation", severity: "warning", field: "values", fix: "Write the value literally: names of labels, containers, networks and users cannot come from variables." },
  { rule: "container-name", severity: "warning", field: "container_name", fix: "Choose a container_name that does not start with tugra- / tugra_ (or remove it)." },
  { rule: "top-level-key", severity: "warning", field: "compose", fix: "Remove include / extends / secrets / configs: files outside this compose are not loaded." },
  // No rule of its own, so not a warning: it fails closed and nothing excuses it.
  { rule: "other", severity: "critical", field: "compose", excusable: false, fix: "Change the compose so it passes the policy (see the message)." },
] as const satisfies readonly RuleDef[];

export type RuleId = (typeof RULES)[number]["rule"];
const RULE_BY_ID: ReadonlyMap<string, RuleDef> = new Map<string, RuleDef>(RULES.map((r) => [r.rule, r]));

/** The refusal `message` under the rule the check that made it names. */
export function violationOf(rule: RuleId, message: string): Violation {
  const { severity, field, fix } = RULE_BY_ID.get(rule)!;
  return { rule, severity, field, message, fix };
}

/** Critical rules no exception and no grace window can excuse. */
export const NON_EXCUSABLE_RULES: ReadonlySet<string> = new Set([...RULE_BY_ID.values()].filter((r) => r.excusable === false).map((r) => r.rule));
/** Rule ids a time-boxed admin exception can name: critical and excusable. */
export const CRITICAL_RULES: readonly string[] = [...RULE_BY_ID.values()].filter((r) => r.severity === "critical" && r.excusable !== false).map((r) => r.rule);
export const ALL_RULES: readonly string[] = [...RULE_BY_ID.keys()];

// ── ENFORCEMENT STANCE ───────────────────────────────────────────────────────────────────────────────────────────────────
// What happens to a violation depends on the APP, not on the rule alone:
//   - an app created after the policy existed (`legacy: false`) is held to all of it from its first deploy: no exception, no grace;
//   - an app that predates it (`legacy: true`) keeps running untouched, and on its NEXT deploy: a CRITICAL violation blocks unless
//     an instance admin recorded a time-boxed exception that names that rule (max 30 days, with a reason, audited, expiry
//     visible); a WARNING is allowed until the grace date the upgrade recorded, then blocks like everything else.
// There is no indefinite exemption anywhere: both the exception and the grace window end on a recorded date.

export interface ComposePolicyStance {
  /** The app predates the policy (existing app). */
  legacy: boolean;
  /** Rules an ACTIVE (unexpired, unrevoked) admin exception excuses for this app. Ignored for a non-legacy app. */
  excusedRules: string[];
  /** End of the warning grace window (ISO). Null = no grace (enforced). Ignored for a non-legacy app. */
  graceEndsAt: string | null;
  /** The instant the decision is made at (ISO). */
  now: string;
  /** The ACTIVE exceptions behind `excusedRules` (what a deployment records it relied on). Optional: absent = nothing is tracked. */
  exceptions?: { id: string; rules: string[]; expiresAt: string }[];
  /** Filled by decideViolations: the exceptions this decision actually used (one per excused rule: the one that runs longest). */
  usedExceptionIds?: Set<string>;
}

/** The strictest stance: a new app, everything blocks. */
export const STRICT_STANCE: ComposePolicyStance = { legacy: false, excusedRules: [], graceEndsAt: null, now: "" };

export interface PolicyDecision {
  blocking: Violation[];
  /** Violations let through, each with why (an active exception, or the warning grace window). */
  allowed: { violation: Violation; because: "exception" | "grace" }[];
}

export function decideViolations(violations: Violation[], stance: ComposePolicyStance): PolicyDecision {
  const blocking: Violation[] = [];
  const allowed: PolicyDecision["allowed"] = [];
  const now = stance.now ? Date.parse(stance.now) : Date.now();
  for (const v of violations) {
    if (!stance.legacy) {
      blocking.push(v);
    } else if (v.severity === "critical") {
      if (!NON_EXCUSABLE_RULES.has(v.rule) && stance.excusedRules.includes(v.rule)) {
        allowed.push({ violation: v, because: "exception" });
        recordExceptionUse(stance, v.rule);
      } else blocking.push(v);
    } else if (stance.graceEndsAt && now < Date.parse(stance.graceEndsAt)) {
      allowed.push({ violation: v, because: "grace" });
    } else {
      blocking.push(v);
    }
  }
  return { blocking, allowed };
}

/** Remember which active exception carried `rule`: when several do, the one that runs longest (the others ending sooner changes nothing). */
function recordExceptionUse(stance: ComposePolicyStance, rule: string): void {
  if (!stance.usedExceptionIds || !stance.exceptions) return;
  let best: { id: string; at: number } | null = null;
  for (const e of stance.exceptions) {
    if (!e.rules.includes(rule)) continue;
    const at = Date.parse(e.expiresAt);
    if (!best || at > best.at) best = { id: e.id, at };
  }
  if (best) stance.usedExceptionIds.add(best.id);
}

/** The preflight text a blocked deploy shows: each blocking rule, the field, what is wrong and how to fix it. */
export function formatBlocking(blocking: Violation[], stance: ComposePolicyStance): string {
  const lines = blocking.slice(0, 20).map((v) => `- [${v.severity}] ${v.rule} (${v.field}): ${v.message}. Fix: ${v.fix}`);
  const more = blocking.length > 20 ? `\n- ... and ${blocking.length - 20} more` : "";
  const has = stance.legacy && stance.excusedRules.length > 0 ? `\nThe exceptions running for this app cover ${stance.excusedRules.join(", ")}, and only those rules.` : "";
  const how = stance.legacy
    ? "This app predates the policy: its running version is untouched. A critical rule can be excused for up to 30 days by an instance admin (recorded, audited), except host-file and cross-container directives, which nothing excuses; warnings are allowed until the recorded grace date, then enforced."
    : "This app is held to the policy from its first deploy; there is no exception for it.";
  return `compose policy blocks this deploy (${blocking.length} rule${blocking.length === 1 ? "" : "s"}); nothing was changed and the running version, if any, is untouched.\n${lines.join("\n")}${more}${has}\n${how}`;
}
