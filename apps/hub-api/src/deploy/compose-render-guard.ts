/**
 * Static pre-check of a repository's compose files BEFORE `docker compose config` reads them on the agent.
 *
 * `docker compose config` is not a passive parser: it follows a top-level `include:` (pulls in any YAML on the host,
 * e.g. /root/.docker/config.json, which is valid YAML and holds registry credentials) and loads every `env_file`
 * (an absolute `/etc/tugra/.env` has its values interpolated into `environment`). The hub validates the RENDERED output,
 * but by then the host file is already inlined in the output (and in the preview shown to the user), so the read has to
 * be refused before it happens. The agent only has POSIX tools, so this is a strict textual scan that fails CLOSED:
 * it rejects anything it cannot positively read (YAML escapes inside a quoted key, an alias used as a key, complex
 * `? key` syntax), because a textual scan cannot follow what a real YAML parser would resolve.
 *
 * Rejected, per compose file (the configured file plus every `extends.file` it reaches, at most MAX_FILES):
 *  - a top-level (or any) `include:` key;
 *  - any `env_file` / `label_file` / `file` (extends.file, secrets/configs file) path that is absolute, starts with `~`,
 *    has a `..` segment, carries `$` interpolation, is a YAML alias, or resolves (realpath) outside the checkout;
 *  - an extended compose file that itself resolves outside the checkout.
 * Messages are fixed text prefixed `TUGRA_GUARD:`; the offending path is echoed only as the repo wrote it (sanitized).
 */

export const RENDER_GUARD_MARKER = "TUGRA_GUARD:";
const MAX_FILES = 32;

// The awk program prints `P<TAB>token` for every path-ish token of an env_file / label_file / file key (block lists,
// flow lists, `- path: x` maps and inline flow maps are all flattened to tokens) and `F<TAB>token` for the `file` key
// (a candidate extended compose file). It never decides; the shell loop does.
const AWK = String.raw`
function emit(kind, text,   n, i, t, parts) {
  gsub(/[][{},"']/, " ", text)
  n = split(text, parts, /[ \t]+/)
  for (i = 1; i <= n; i++) {
    t = parts[i]
    if (t == "" || t == "-" || t ~ /:$/ || t == "true" || t == "false" || t ~ /^[!&|>]/) continue
    printf "P\t%s\n", t
    if (kind == "F") printf "F\t%s\n", t
  }
}
BEGIN { cont = -1 }
{
  line = $0
  sub(/\r$/, "", line)
  if (line ~ /^[ \t]*#/) next
  gsub(/[ \t]+#.*$/, "", line)
  if (line ~ /^[ \t]*$/) next
  match(line, /[^ \t]/); ind = RSTART - 1
  body = substr(line, ind + 1)
  if (cont >= 0) {
    if (ind > cont || (ind == cont && body ~ /^-([ \t]|$)/)) { emit(ckind, body); next }
    cont = -1
  }
  rest = line
  while (match(rest, /(^|[^A-Za-z0-9_.-])["']?(env_file|label_file|file)["']?[ \t]*:/)) {
    key = substr(rest, RSTART, RLENGTH)
    gsub(/[^a-z_]/, "", key)
    kind = (key == "file") ? "F" : "P"
    rest = substr(rest, RSTART + RLENGTH)
    if (rest ~ /^[ \t]*$/) { cont = ind; ckind = kind } else emit(kind, rest)
  }
}
`;

/** The shell function definition (one array element) + the call. `file` is a shell expression for the compose file. */
export function renderGuardSteps(cloneVar: string, fileExpr: string): string[] {
  const fn = String.raw`tugra_render_guard() {
  _rg_root=$(cd "$1" && pwd -P) || { echo "${RENDER_GUARD_MARKER} the checkout directory is not readable"; return 1; }
  _rg_nl='
'
  _rg_q=$2
  _rg_seen=
  _rg_count=0
  while [ -n "$_rg_q" ]; do
    _rg_cur=@{_rg_q%%"$_rg_nl"*}
    if [ "$_rg_cur" = "$_rg_q" ]; then _rg_q=; else _rg_q=@{_rg_q#*"$_rg_nl"}; fi
    [ -n "$_rg_cur" ] || continue
    case "$_rg_nl$_rg_seen" in *"$_rg_nl$_rg_cur$_rg_nl"*) continue;; esac
    _rg_seen="$_rg_seen$_rg_cur$_rg_nl"
    _rg_count=$((_rg_count+1))
    if [ "$_rg_count" -gt ${MAX_FILES} ]; then echo "${RENDER_GUARD_MARKER} the compose file extends too many other files"; return 1; fi
    [ -f "$_rg_cur" ] || continue
    _rg_real=$(readlink -f "$_rg_cur" 2>/dev/null || realpath "$_rg_cur" 2>/dev/null) || _rg_real=
    case "$_rg_real/" in "$_rg_root"/*) ;; *) echo "${RENDER_GUARD_MARKER} a compose file resolves outside the repository"; return 1;; esac
    _rg_dir=$(dirname "$_rg_cur")
    _rg_body=$(grep -v '^[[:space:]]*#' "$_rg_cur" 2>/dev/null) || _rg_body=
    if printf '%s\n' "$_rg_body" | grep -Eq '(^|[^A-Za-z0-9_.-])["'"'"']?include["'"'"']?[[:space:]]*:'; then
      echo "${RENDER_GUARD_MARKER} a top-level include is not allowed (it reads other files on the host)"; return 1
    fi
    if printf '%s\n' "$_rg_body" | grep -Eq '"[^"]*\\[xuU][0-9A-Fa-f]+[^"]*"[[:space:]]*:|^[[:space:]]*(-[[:space:]]+)*\*[A-Za-z0-9_-]+[[:space:]]*:|^[[:space:]]*\?[[:space:]]|(^|[[:space:]:])![!<]'; then
      echo "${RENDER_GUARD_MARKER} the compose file uses YAML syntax the pre-render check cannot verify (escaped or aliased keys, tags, complex keys)"; return 1
    fi
    _rg_toks=$(printf '%s\n' "$_rg_body" | awk '@{AWK}') || { echo "${RENDER_GUARD_MARKER} the compose file could not be scanned"; return 1; }
    _rg_tab=$(printf '\t')
    while IFS="$_rg_tab" read -r _rg_kind _rg_tok; do
      [ -n "$_rg_tok" ] || continue
      _rg_show=$(printf '%s' "$_rg_tok" | tr -c 'A-Za-z0-9._/-' '?' | cut -c1-80)
      case "$_rg_tok" in
        '*'*) echo "${RENDER_GUARD_MARKER} a path is a YAML alias ($_rg_show)"; return 1;;
        /*|'~'*) echo "${RENDER_GUARD_MARKER} an absolute path in env_file/label_file/extends is not allowed ($_rg_show)"; return 1;;
        *'$'*) echo "${RENDER_GUARD_MARKER} a path uses variable interpolation ($_rg_show)"; return 1;;
        ..|../*|*/..|*/../*) echo "${RENDER_GUARD_MARKER} a path with .. is not allowed ($_rg_show)"; return 1;;
      esac
      if [ "$_rg_kind" = P ] && [ -e "$_rg_dir/$_rg_tok" ]; then
        _rg_tr=$(readlink -f "$_rg_dir/$_rg_tok" 2>/dev/null || realpath "$_rg_dir/$_rg_tok" 2>/dev/null) || _rg_tr=
        case "$_rg_tr/" in "$_rg_root"/*) ;; *) echo "${RENDER_GUARD_MARKER} a path resolves outside the repository ($_rg_show)"; return 1;; esac
      fi
      if [ "$_rg_kind" = F ]; then
        case "$_rg_tok" in *.yml|*.yaml) _rg_q="$_rg_q$_rg_dir/$_rg_tok$_rg_nl";; esac
      fi
    done <<TUGRA_GUARD_EOF
$_rg_toks
TUGRA_GUARD_EOF
  done
  return 0
}`;
  const body = fn.replaceAll("@{AWK}", () => AWK.replaceAll("'", "'\"'\"'")).replaceAll("@{", "${");
  return [body, `tugra_render_guard "${cloneVar}" ${fileExpr} || exit 1`];
}
