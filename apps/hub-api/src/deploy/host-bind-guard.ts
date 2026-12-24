/**
 * Host folders an app binds (its "Host folders" and the `-v` / `--mount` of its Docker options). The hub checks a path as it is written;
 * where it really leads is only known on the server, and Docker resolves it again at EVERY start of the container. So two rules:
 *
 *  1. On the server, right before the containers start, every folder is followed through its symbolic links and the REAL path is held to
 *     the same rules as the written one (no system folder), plus the folders only the server knows: Docker's own data folder and the keys
 *     and settings of a Coolify that is or was installed there ({@link hostBindGuardSteps}).
 *  2. No folder may sit inside a folder that a container can write ({@link nestedHostBind}): that container could swap the inner folder for
 *     a link after the check, and the next restart would follow it. The compose gate has the same rule inside one stack.
 *
 * An app the instance owner allowed host-level options for is not held to either.
 */
import { posix } from "node:path";
import { SAFE_HOST_FILES, SENSITIVE_PREFIXES } from "./compose-safety";
import { ambiguousHostPath, dockerOptionBinds } from "./docker-options-safety";

export interface HostBind {
  path: string;
  writable: boolean;
}

export interface HostBindApp {
  id: string;
  source?: string | null;
  hostMounts?: unknown;
  dockerOptions?: string | null;
  allowPrivilegedDockerOptions?: boolean | null;
}

const clean = (p: string): string => posix.normalize(p.replace(/\/{2,}/g, "/")).replace(/\/+$/, "") || "/";
const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

/** Every host path a `docker run` app binds, normalized (never trimmed: Docker does not); throws on one that reads two ways. A compose app has none here: its binds live under the compose gate. */
export function hostBindsOf(app: Omit<HostBindApp, "id">): HostBind[] {
  if (app.source === "COMPOSE") return [];
  const mounts = Array.isArray(app.hostMounts) ? (app.hostMounts as { hostPath?: unknown; readOnly?: unknown }[]) : [];
  const all = [
    ...mounts.filter((m) => typeof m?.hostPath === "string").map((m) => ({ path: m.hostPath as string, writable: !m.readOnly })), // as the run line does
    ...dockerOptionBinds(app.dockerOptions),
  ].map((b) => {
    if (ambiguousHostPath(b.path)) throw new Error('a host folder path cannot have a space at its ends, a control character or a ".." part');
    return { ...b, path: clean(b.path) };
  });
  return all.filter((b) => !SAFE_HOST_FILES.has(b.path));
}

const inside = (inner: string, outer: string): boolean => inner !== outer && inner.startsWith(outer === "/" ? "/" : `${outer}/`);

/**
 * The first pair in which one folder sits inside a writable other one: within `own`, or between `own` and `others` (either way round).
 * An app that binds the whole server does so by the owner's decision, holds the server already, and would stop every other app: not counted.
 */
export function nestedHostBind(own: readonly HostBind[], others: readonly HostBind[]): { inner: string; outer: string; ownIs: "inner" | "outer" } | null {
  for (const a of own) {
    for (const b of [...own, ...others]) {
      if (b.writable && b.path !== "/" && inside(a.path, b.path)) return { inner: a.path, outer: b.path, ownIs: "inner" };
      if (a.writable && inside(b.path, a.path)) return { inner: b.path, outer: a.path, ownIs: "outer" };
    }
  }
  return null;
}

/**
 * Runs in a throwaway container that sees the server's file system read-only under $H. Follows every link itself (an absolute target starts
 * again at the server's root, which `readlink -f` would take for the helper's own). Exit 1 with one line on the first folder it refuses.
 * Kept to what bash 3.2 has, so the spec runs the real text.
 */
export const HOST_BIND_CHECK = [
  "set -f",
  "resolve() {",
  '  local rest="$1" cur="" c t n=0',
  '  while [ -n "$rest" ]; do',
  '    while [ "${rest#/}" != "$rest" ]; do rest="${rest#/}"; done',
  '    [ -n "$rest" ] || break',
  '    c="${rest%%/*}"',
  '    if [ "$c" = "$rest" ]; then rest=""; else rest="${rest#*/}"; fi',
  '    case "$c" in .) continue ;; ..) cur="${cur%/*}"; continue ;; esac',
  // a folder that cannot be searched hides whether the next part is a link: unknown is not "no link"
  '    if [ -d "$H$cur/" ] && [ ! -x "$H$cur/" ]; then return 1; fi',
  '    if [ -L "$H$cur/$c" ]; then',
  "      n=$((n+1)); [ $n -le 40 ] || return 1",
  // the trailing x keeps a line break at the end of the target, which the command substitution would drop
  '      t=$(readlink -n "$H$cur/$c" && printf x) || return 1; t="${t%x}"; [ -n "$t" ] || return 1',
  '      case "$t" in /*) cur="" ;; esac',
  '      if [ -n "$rest" ]; then rest="$t/$rest"; else rest="$t"; fi',
  '    else cur="$cur/$c"; fi',
  "  done",
  '  R="${cur:-/}"',
  "}",
  '# is $1 the folder $2 or inside it?',
  'within() { [ "$2" = / ] && return 0; case "$1/" in "$2"/*) return 0 ;; esac; return 1; }',
  'refuse() { printf \'TUGRA: the host folder %s %s - refusing to deploy\\n\' "$1" "$2"; exit 1; }',
  // $1 (mode $2) holds $3: can a container that binds $1 write the way to $3? Read-only does not reach the disks mounted below it on every
  // server (Docker, kernel and runtime decide), and this container's own read-only view of the server shows whether it does here.
  "writes() {",
  '  [ "$2" = r ] || return 0',
  "  local a b c d at opts rest",
  '  [ -r "$MI" ] || return 0',
  "  while read -r a b c d at opts rest; do",
  '    case ",$opts," in *,ro,*) continue ;; esac',
  // the kernel writes a space, tab, line break and backslash as \\040 and the like
  '    at=$(printf "%bx" "$at"); at="${at%x}"',
  '    case "$at" in "$H"/*) at="${at#"$H"}" ;; *) continue ;; esac',
  '    if [ "$at" != "$1" ] && within "$at" "$1" && within "$3" "$at"; then return 0; fi',
  '  done <"$MI"',
  "  return 1",
  "}",
  'MI="${TUGRA_HB_MI:-/proc/self/mountinfo}"',
  'KEEP=""',
  'for p in "$TUGRA_HB_ROOT" /data/coolify/ssh /data/coolify/source; do',
  '  case "$p" in /*) ;; *) continue ;; esac',
  '  [ -e "$H$p" ] || [ -L "$H$p" ] || continue',
  '  resolve "$p" || continue',
  '  KEEP="$KEEP$R',
  '"',
  "done",
  // image-based systems (Fedora CoreOS and the like) keep /mnt in /var and link to it: there /var/mnt IS /mnt
  'HOME_OF=""',
  'if [ -L "$H/mnt" ] && resolve /mnt && [ "$R" = /var/mnt ]; then HOME_OF=/var/mnt; fi',
  'SEEN=""',
  "while IFS= read -r l; do",
  '  [ -n "$l" ] || continue',
  '  SEEN="$SEEN$l',
  '"',
  '  if resolve "${l#?}"; then SEEN="$SEEN${l%"${l#?}"}$R',
  '"; fi',
  "done <<TUGRA_EOF",
  '$(printf %s "$TUGRA_HB_SEEN" | base64 -d; printf %s "$TUGRA_HB_OWN" | base64 -d)',
  "TUGRA_EOF",
  "while IFS= read -r l; do",
  '  [ -n "$l" ] || continue',
  '  m="${l%"${l#?}"}"; p="${l#?}"',
  '  resolve "$p" || refuse "$p" "could not be followed to its real path"',
  '  real="$R"',
  '  [ "$real" != / ] || refuse "$p" "leads to the whole server"',
  "  own=n; for s in $HOME_OF; do ! within \"$real\" \"$s\" || own=y; done",
  `  if [ $own = n ]; then for s in ${SENSITIVE_PREFIXES.join(" ")}; do ! within "$real" "$s" || refuse "$p" "leads to a protected system folder"; done; fi`,
  "  while IFS= read -r k; do",
  '    [ -n "$k" ] || continue',
  '    if within "$real" "$k" || within "$k" "$real"; then refuse "$p" "reaches the data of Docker or of Coolify"; fi',
  '  done <<TUGRA_EOF',
  "$KEEP",
  "TUGRA_EOF",
  "  while IFS= read -r o; do",
  '    [ -n "$o" ] || continue',
  '    om="${o%"${o#?}"}"; op="${o#?}"',
  '    if [ "$op" = "$real" ] || [ "$op" = / ]; then continue; fi',
  '    if { within "$real" "$op" && writes "$op" "$om" "$real"; } || { within "$op" "$real" && writes "$real" "$m" "$op"; }; then refuse "$p" "sits inside, or around, a folder that a container on this server uses and one of the two can be written (if that is the running version of this app, stop the app first)"; fi',
  '  done <<TUGRA_EOF',
  "$SEEN",
  "TUGRA_EOF",
  "done <<TUGRA_EOF",
  '$(printf %s "$TUGRA_HB_OWN" | base64 -d)',
  "TUGRA_EOF",
  "exit 0",
].join("\n");

/** The agent-side steps, under `set -e` and before anything of the running app is touched. Empty when the app binds no host folder. */
export function hostBindGuardSteps(app: HostBindApp): string[] {
  if (app.allowPrivilegedDockerOptions) return [];
  const binds = hostBindsOf(app);
  if (binds.length === 0) return [];
  if (!/^[A-Za-z0-9_-]+$/.test(app.id)) throw new Error("invalid app id");
  const name = `tugra_${app.id}`;
  const own = binds.map((b) => `${b.writable ? "w" : "r"}${b.path}\n`).join("");
  return [
    'if [ -n "${TUGRA_AGENT_IMAGE:-}" ]; then',
    // what the app containers of this server bind now, stopped ones included (they can be started again). A stopped container of THIS app
    // does not count: it can change nothing, and this deploy replaces it
    // Every answer Docker owes is required: a list that could not be read is not an empty one.
    '  tugra_hb_stop() { echo "TUGRA: could not check the host folders of the app: $1"; exit 1; }',
    `  TUGRA_HB_PS=$(docker ps -a --filter 'name=^/tugra_' --format '{{.ID}}/{{.State}}/{{.Names}}') || tugra_hb_stop "the containers of this server could not be listed"`,
    '  TUGRA_HB_SEEN=""',
    "  for c in $TUGRA_HB_PS; do",
    `    case "$c" in (*/exited/${name}|*/created/${name}|*/exited/${name}-*|*/created/${name}-*) continue ;; esac`,
    `    if b=$(docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}{{if .RW}}w{{else}}r{{end}}{{.Source}}{{"\\n"}}{{end}}{{end}}' "\${c%%/*}" 2>/dev/null); then`,
    `      TUGRA_HB_SEEN="$TUGRA_HB_SEEN$b`,
    `"`,
    // gone since the list was read: nothing to compare with
    `    else b=$(docker ps -aq --filter "id=\${c%%/*}") && [ -z "$b" ] || tugra_hb_stop "a container could not be read"; fi`,
    "  done",
    "  TUGRA_HB_SEEN=$(printf %s \"$TUGRA_HB_SEEN\" | sort -u | base64 | tr -d '\\n')",
    `  TUGRA_HB_ROOT=$(docker info -f '{{.DockerRootDir}}') && [ -n "$TUGRA_HB_ROOT" ] || tugra_hb_stop "the data folder of Docker is unknown"`,
    // read-only, no network, no capability but reading; label=disable: with SELinux on, a denied lookup would read as "not a link"
    "  docker run --rm --pull never --network none --cap-drop ALL --cap-add DAC_READ_SEARCH --security-opt no-new-privileges --security-opt label=disable \\",
    `    --label tugra.role=host-probe -v /:/host:ro -e H=/host -e TUGRA_HB_ROOT="$TUGRA_HB_ROOT" -e TUGRA_HB_SEEN="$TUGRA_HB_SEEN" -e TUGRA_HB_OWN='${b64(own)}' \\`,
    `    --entrypoint bash "$TUGRA_AGENT_IMAGE" -c "$(printf %s '${b64(HOST_BIND_CHECK)}' | base64 -d)" </dev/null || { echo "TUGRA: the app's host folders did not pass the check on the server"; exit 1; }`,
    "else",
    '  echo "TUGRA: this agent is too old to check where the app\'s host folders lead: update the agent"; exit 1',
    "fi",
  ];
}
