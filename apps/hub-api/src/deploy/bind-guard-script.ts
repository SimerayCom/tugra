/**
 * AGENT-SIDE guard for the file system reach of a tenant compose. The hub validates the bind sources and env files LEXICALLY;
 * a lexical check cannot see a symlink, so the same list is re-checked where the files are: on the agent, immediately before
 * `compose up`, walking every component below the app's data folder and refusing any that is a symbolic link (and any path
 * that does not resolve under the folder's real path). Diagnostics name the item's NUMBER, never the path (the path may have
 * come from a variable).
 *
 * What this does and does not give: it closes "a symlink in the app's folder points at a host path" at deploy time. A container
 * that can write its own bind can still put a symlink INSIDE that bind, which Docker never follows for that mount; and no
 * bind may sit inside another bind of the same app (the policy refuses it), so a container cannot swap the source of a sibling
 * bind. It does not make containers of different teams on one Docker host separate machines.
 */
import { parseComposeYaml } from "./compose-yaml";
import { posix } from "node:path";

function shq(v: string): string {
  return `'${v.replaceAll("'", "'\\''")}'`;
}

function toArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : v == null ? [] : [v];
}

/** Every host path of the (effective, validated) compose that Compose will open on the agent and that sits in the data folder:
 *  bind sources and service env files, absolute, normalized, deduplicated. */
export function guardPathsOf(effectiveYaml: string, dataRoot: string): string[] {
  let doc: unknown;
  try {
    doc = parseComposeYaml(effectiveYaml);
  } catch {
    return [];
  }
  const out = new Set<string>();
  const add = (p: unknown) => {
    if (typeof p !== "string" || p === "" || p.startsWith("~")) return;
    const abs = posix.isAbsolute(p) ? posix.normalize(p) : posix.join(dataRoot, p);
    if (abs === dataRoot || abs.startsWith(`${dataRoot}/`)) out.add(abs);
  };
  const services = doc && typeof doc === "object" ? (doc as { services?: unknown }).services : null;
  if (!services || typeof services !== "object") return [];
  for (const svc of Object.values(services as Record<string, unknown>)) {
    if (!svc || typeof svc !== "object") continue;
    const s = svc as Record<string, unknown>;
    for (const v of toArray(s.volumes)) {
      if (typeof v === "string") {
        // short syntax: `name:/path` is a NAMED VOLUME; only a path-looking source (/abs, ./rel, ../x) is a host bind
        const src = v.includes(":") ? v.split(":")[0] : "";
        if (src.startsWith("/") || src.startsWith(".")) add(src);
      } else if (v && typeof v === "object") {
        const o = v as { type?: unknown; source?: unknown };
        if (o.type == null || o.type === "bind") add(o.source);
      }
    }
    for (const e of toArray(s.env_file)) add(typeof e === "string" ? e : e && typeof e === "object" ? (e as { path?: unknown }).path : null);
  }
  return [...out].sort();
}

/** The shell steps (empty when there is nothing under the data folder to check). */
export function bindGuardSteps(dataRoot: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  const list = paths.map((p, i) => `${shq(posix.relative(dataRoot, p))}`).join(" ");
  return [
    `TUGRA_DR=${shq(dataRoot)}`,
    `[ -d "$TUGRA_DR" ] && [ ! -L "$TUGRA_DR" ] || { echo "TUGRA: the app's data folder is missing or is a symbolic link - refusing to deploy"; exit 1; }`,
    `TUGRA_DRR=$(cd "$TUGRA_DR" && pwd -P)`,
    `TUGRA_BI=0`,
    `for TUGRA_B in ${list}; do`,
    `  TUGRA_BI=$((TUGRA_BI+1))`,
    `  TUGRA_ACC="$TUGRA_DR"`,
    `  if [ -n "$TUGRA_B" ]; then`,
    `    OLDIFS=$IFS; IFS=/; set -f; for TUGRA_C in $TUGRA_B; do`,
    `      [ -n "$TUGRA_C" ] || continue`,
    `      TUGRA_ACC="$TUGRA_ACC/$TUGRA_C"`,
    `      if [ -L "$TUGRA_ACC" ]; then set +f; IFS=$OLDIFS; echo "TUGRA: bind or env file number $TUGRA_BI goes through a symbolic link in the app's data folder - refusing to deploy"; exit 1; fi`,
    `      [ -e "$TUGRA_ACC" ] || break`,
    `    done; set +f; IFS=$OLDIFS`,
    `  fi`,
    `  if [ -e "$TUGRA_ACC" ]; then`,
    `    TUGRA_RP=$(cd -P "$TUGRA_ACC" 2>/dev/null && pwd -P || { cd -P "$(dirname "$TUGRA_ACC")" 2>/dev/null && printf '%s/%s' "$(pwd -P)" "$(basename "$TUGRA_ACC")"; }) || TUGRA_RP=""`,
    `    case "$TUGRA_RP/" in "$TUGRA_DRR"/*) ;; *) echo "TUGRA: bind or env file number $TUGRA_BI resolves outside the app's data folder - refusing to deploy"; exit 1 ;; esac`,
    `  fi`,
    `done`,
  ];
}
