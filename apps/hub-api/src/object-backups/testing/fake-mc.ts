/**
 * Spec-only stand-in for the MinIO client: a filesystem-backed `mc` (aliases `src` and `dst` are directories of buckets) that
 * supports exactly what the object-backup helper script calls. Lets obk-script.exec.spec.ts run the REAL helper script (bash +
 * gpg + jq + coreutils) end to end without a MinIO server or docker.
 */
export const FAKE_MC = `#!/bin/bash
# Filesystem-backed stand-in for the MinIO client, enough for the backup helper script.
R="\${FAKE_ROOT:?}"
while [ $# -gt 0 ]; do case "$1" in --limit-upload|--limit-download) echo "$1 $2" >> "$R/limits.log"; shift 2;; *) break;; esac; done
cmd="$1"; shift
json=0; rec=0; ign=0
args=()
for a in "$@"; do case "$a" in --json) json=1;; --recursive) rec=1;; --ignore-existing) ign=1;; *) args+=("$a");; esac; done
path() { printf '%s' "$R/$1"; }
case "$cmd" in
  ls)
    p="\${args[0]}"
    if [[ "$p" != */* ]]; then
      [ -d "$R/$p" ] || exit 1
      for b in "$R/$p"/*/; do [ -d "$b" ] || continue; n="$(basename "$b")"; if [ $json = 1 ]; then jq -nc --arg k "$n/" '{status:"success",type:"folder",key:$k}'; else echo "$n/"; fi; done
      exit 0
    fi
    root="$R/\${p%/}"
    [ -d "$root" ] || { [ -n "\${FAKE_LS_EMPTY_OK:-}" ] && exit 0; if [ $json = 1 ]; then jq -nc '{status:"error"}'; fi; exit 1; }
    ( cd "$root" && find . -type f | sed 's|^\\./||' | LC_ALL=C sort ) | while IFS= read -r k; do
      f="$root/$k"; sz=$(wc -c < "$f" | tr -d ' '); et=$(md5sum < "$f" | cut -d' ' -f1)
      if [ -n "\${FAKE_ETAG_MULTIPART:-}" ]; then et="$et-2"; fi
      jq -nc --arg k "$k" --argjson s "$sz" --arg e "$et" '{status:"success",type:"file",lastModified:"2026-01-01T00:00:00Z",size:$s,key:$k,etag:$e}'
    done
    ;;
  cat) f="$R/\${args[0]}"; [ -f "$f" ] || { echo "Object does not exist" >&2; exit 1; }; cat "$f";;
  pipe) f="$R/\${args[0]}"; [ -n "\${FAKE_PIPE_FAIL:-}" ] && [[ "$f" == *"$FAKE_PIPE_FAIL"* ]] && { cat >/dev/null; echo "Access Denied" >&2; exit 1; }; mkdir -p "$(dirname "$f")"; cat > "$f";;
  cp) cp "$R/\${args[0]}" "$R/\${args[1]}";;
  rm) f="$R/\${args[0]}"; rm -f "$f";;
  stat) f="$R/\${args[0]}"; [ -f "$f" ] || exit 1; if [ $json = 1 ]; then jq -nc --argjson s "$(wc -c < "$f" | tr -d ' ')" '{status:"success",size:$s}'; fi;;
  mb) mkdir -p "$R/\${args[0]}";;
  version) touch "$R/versioning.\${args[1]//\\//_}";;
  ilm) cat > "$R/ilm.json";;
  *) echo "fake mc: unsupported $cmd" >&2; exit 2;;
esac
`;
