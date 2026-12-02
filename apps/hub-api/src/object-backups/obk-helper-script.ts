/**
 * The script the object-backup helper container runs (`bash -c`, inside a hardened container of the agent's OWN image:
 * mc, gpg, jq and coreutils are all in that image). A CONSTANT: it carries no per-run value and no secret. Everything it needs
 * arrives in the container's environment (`MC_HOST_src`, `MC_HOST_dst` and `OBK_PASS` by name from the host shell, never on an
 * argv; the non-secret parameters as validated `-e NAME=value`). Object keys are only ever handled base64-encoded in lists and
 * decoded into a quoted variable that goes to mc as ONE argument: no key is ever interpolated into a command string.
 *
 * Output: marker lines only (`TUGRA_OBK ...`: counts and fixed codes, never an object key or a credential), parsed by obk-parse.ts.
 * Per bucket: list the source, read the previous manifest from the target (`.tugra-manifest.json.gpg`, decrypted), upload only
 * new/changed objects as `<key>.gpg` (mc cat | gpg --symmetric | mc pipe, one stream at a time, rate limited both ways),
 * checkpoint the manifest, remove what left the source (the target is versioned), write the manifest back atomically, then verify.
 * Edit this file in one place only; obk-script.exec.spec.ts runs it against a filesystem-backed mc.
 */
export const OBK_HELPER_SCRIPT = `set -u
set -o pipefail
umask 077
export LC_ALL=C
MC="\${OBK_MC:-mc}"
W="\${OBK_W:-/tmp/w}"
TAB="$(printf '\\t')"
CKPT_EVERY="\${OBK_CKPT_EVERY:-500}"
CKPT_S="\${OBK_CKPT_S:-60}"
SAMPLE_N="\${OBK_SAMPLE:-5}"
export GNUPGHOME="\${GNUPGHOME:-/tmp/gnupg}"
log() { printf 'TUGRA_OBK %s\\n' "$*"; }
die() { log "ERR $1"; exit "\${2:-3}"; }
mkdir -p "$W" "$GNUPGHOME" && chmod 700 "$GNUPGHOME" 2>/dev/null
PP="\${OBK_PP:-/tmp/.pp}"
printf %s "\${OBK_PASS:-}" > "$PP"
unset OBK_PASS
[ -s "$PP" ] || die no-passphrase 3
command -v gpg >/dev/null 2>&1 || die no-gpg 5
command -v jq >/dev/null 2>&1 || die no-jq 5
command -v "$MC" >/dev/null 2>&1 || die no-mc 5
LIM="\${OBK_LIMIT:-20}Mi"
DSTB="\${OBK_DST_BUCKET:?}"
PREFIX="\${OBK_PREFIX:-}"

GPG_OPTS="--batch --yes --quiet --no-tty --pinentry-mode loopback --passphrase-file $PP"
enc() { gpg $GPG_OPTS --compress-algo none --symmetric --cipher-algo AES256; }
encz() { gpg $GPG_OPTS --symmetric --cipher-algo AES256; }
dec() { gpg $GPG_OPTS --decrypt; }
tmo() { local s="$1"; shift; if command -v timeout >/dev/null 2>&1; then timeout "$s" "$@"; else "$@"; fi; }
# the object key of a base64 line field, byte exact (trailing newlines survive the command substitution)
unkey() { KEY="$(printf %s "$1" | base64 -d 2>/dev/null; printf x)"; KEY="\${KEY%x}"; }
num() { case "$1" in ''|*[!0-9]*) echo 0;; *) echo "$1";; esac; }
sumcol() { awk -F'\\t' -v c="$2" '{s+=$c} END{printf "%.0f", s}' "$1"; }
cnt() { wc -l < "$1" | tr -d ' '; }

manifest_json() { # $1 = sorted "key<TAB>size<TAB>etag" file, $2 = bucket
  local n; n="$(cnt "$1")"
  printf '{"v":1,"bucket":"%s","updated":"%s","count":%s,"entries":[\\n' "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$n"
  awk -F'\\t' 'NR>1{printf ",\\n"} {printf "[\\"%s\\",%s,\\"%s\\"]",$1,$2,$3} END{printf "\\n"}' "$1"
  printf ']}\\n'
}

# $1 = target prefix path, $2 = work dir. Sets MSTATE (ok|missing|corrupt) and writes $2/old.id
load_manifest() {
  local p="$1" d="$2" have=0 i
  : > "$d/old.id"
  MSTATE=missing
  for i in 1 2 3; do
    if tmo 60 "$MC" stat --json "$p/.tugra-manifest.json.gpg" >/dev/null 2>&1; then have=1; break; fi
    sleep "\${OBK_RETRY_S:-2}"
  done
  [ "$have" = 1 ] || return 0
  MSTATE=corrupt
  if "$MC" cat "$p/.tugra-manifest.json.gpg" 2>/dev/null </dev/null | dec 2>/dev/null > "$d/old.json" && [ "$(tail -n1 "$d/old.json")" = "]}" ]; then
    awk -F'"' '/^\\["/ {n=split($3,s,/[],]/); printf "%s\\t%s\\t%s\\n",$2,s[2],$4}' "$d/old.json" | LC_ALL=C sort -u > "$d/old.id"
    local want; want="$(head -n1 "$d/old.json" | sed -n 's/.*"count":\\([0-9]*\\),.*/\\1/p')"
    if [ -n "$want" ] && [ "$want" = "$(cnt "$d/old.id")" ]; then MSTATE=ok; else : > "$d/old.id"; fi
  fi
  rm -f "$d/old.json"
  return 0
}

# The manifest is replaced atomically: streamed to a side key first, then server-side copied over the real one only after
# the whole stream succeeded, so an interrupted write can never leave a truncated manifest behind.
put_manifest() { # $1 = id file, $2 = bucket, $3 = target prefix path
  manifest_json "$1" "$2" | encz 2>/dev/null | "$MC" pipe "$3/.tugra-manifest.json.gpg.new" >/dev/null 2>&1 || return 1
  "$MC" cp "$3/.tugra-manifest.json.gpg.new" "$3/.tugra-manifest.json.gpg" >/dev/null 2>&1 </dev/null || return 1
  "$MC" rm "$3/.tugra-manifest.json.gpg.new" >/dev/null 2>&1 </dev/null
  return 0
}

issue() { B_ISSUES="\${B_ISSUES:+$B_ISSUES,}$1"; }

upload_one() { # $1 = bucket, $2 = key
  "$MC" --limit-download "$LIM" cat "src/$1/$2" 2>"$B_DIR/e_cat" </dev/null | enc 2>/dev/null | "$MC" --limit-upload "$LIM" pipe "dst/$DSTB/$PREFIX$1/$2.gpg" >/dev/null 2>"$B_DIR/e_pipe"
  local rc=$?
  if [ "$rc" -ne 0 ] && [ "$B_FAILS" -lt 20 ]; then head -c 400 "$B_DIR/e_cat" "$B_DIR/e_pipe" >> "$B_DIR/errs" 2>/dev/null; fi
  return "$rc"
}

classify() { # first matching fixed code in the captured mc stderr of this bucket
  local f="$1"
  [ -s "$f" ] || { echo -; return; }
  if grep -qiE 'access denied|AccessDenied|forbidden' "$f"; then echo access-denied
  elif grep -qiE 'NoSuchBucket|bucket does not exist' "$f"; then echo no-such-bucket
  elif grep -qiE 'SignatureDoesNotMatch|InvalidAccessKeyId' "$f"; then echo signature
  elif grep -qiE 'quota|QuotaExceeded|TooManyBuckets|insufficient' "$f"; then echo quota
  elif grep -qiE 'timeout|timed out|deadline' "$f"; then echo timeout
  elif grep -qiE 'connection refused|no such host|unreachable|EOF' "$f"; then echo unreachable
  else echo mc-error; fi
}

bucket_backup() {
  local b="$1"
  local DSTP="dst/$DSTB/$PREFIX$b"
  B_DIR="$W/b"; rm -rf "$B_DIR"; mkdir -p "$B_DIR"
  B_ISSUES=""; B_FAILS=0
  local d="$B_DIR" st=ok src_n=0 src_b=0 up_n=0 up_b=0 del_n=0 del_fail=0 reserved=0 same_n=0 old_n=0
  local final_n=0 final_b=0 dst_n=0 dst_b=0 vs_n=0 vs_ok=0 vs_md5=0 miss=0 extra=0 mism=0 k s e n

  local lsq='(select(.status=="error") | "E"), (select(.status=="success" and .key==".tugra-manifest.json") | "R"), (select(.status=="success" and .type=="file" and .key != ".tugra-manifest.json" and ((.key|endswith("/"))|not)) | [(.key|@base64), (.size|tostring), ((.etag // "")|gsub("[^A-Za-z0-9-]";"")), (.lastModified // "")] | @tsv)'
  if ! tmo 1800 "$MC" ls --recursive --json "src/$b" 2>/dev/null </dev/null | jq -r "$lsq" > "$d/ls.tsv" 2>/dev/null || grep -qx E "$d/ls.tsv"; then
    log "BUCKET $b status=failed src=0:0 up=0:0 del=0 skip=0 fail=0 kept=0 dst=0:0 man=0:0 mstate=- vs=0:0:0 err=- issues=list-failed"
    return
  fi
  reserved="$(grep -cx R "$d/ls.tsv")"
  grep -vxF -e E -e R "$d/ls.tsv" | LC_ALL=C sort -t "$TAB" -k1,1 -u > "$d/new.tsv"; rm -f "$d/ls.tsv"
  cut -f1-3 "$d/new.tsv" | LC_ALL=C sort -u > "$d/new.id"
  src_n="$(cnt "$d/new.tsv")"; src_b="$(sumcol "$d/new.tsv" 2)"
  rm -f "$d/new.tsv"

  load_manifest "$DSTP" "$d"
  if [ "$MSTATE" = corrupt ]; then
    # A manifest that exists but cannot be read is a wrong key or a foreign object: never overwrite the backup under it.
    log "BUCKET $b status=failed src=$src_n:$src_b up=0:0 del=0 skip=$reserved fail=0 kept=0 dst=0:0 man=0:0 mstate=corrupt vs=0:0:0 err=- issues=manifest-unreadable"
    rm -rf "$B_DIR"
    return
  fi
  old_n="$(cnt "$d/old.id")"
  LC_ALL=C comm -13 "$d/old.id" "$d/new.id" > "$d/up.id"
  LC_ALL=C comm -12 "$d/old.id" "$d/new.id" > "$d/same.id"
  same_n="$(cnt "$d/same.id")"
  cut -f1 "$d/old.id" | LC_ALL=C sort -u > "$d/oldk"
  cut -f1 "$d/new.id" | LC_ALL=C sort -u > "$d/newk"
  LC_ALL=C comm -23 "$d/oldk" "$d/newk" > "$d/del.k"
  LC_ALL=C comm -23 "$d/old.id" "$d/new.id" | awk -F'\\t' 'NR==FNR{d[$1]=1;next} ($1 in d)' "$d/del.k" - > "$d/delpend.id"
  : > "$d/done.id"; : > "$d/errs"

  # ---- upload new / changed objects (one stream at a time, rate limited) ----
  local up_total last_ck; up_total="$(cnt "$d/up.id")"; last_ck="$(date +%s)"; n=0
  while IFS="$TAB" read -r k s e <&3; do
    n=$((n+1)); s="$(num "$s")"
    unkey "$k"
    if upload_one "$b" "$KEY"; then
      printf '%s\\t%s\\t%s\\n' "$k" "$s" "$e" >> "$d/done.id"; up_n=$((up_n+1)); up_b=$((up_b+s))
    else
      B_FAILS=$((B_FAILS+1))
    fi
    if [ $((n % 100)) -eq 0 ]; then log "PROG $b $n/$up_total $up_b"; fi
    if [ $((n % CKPT_EVERY)) -eq 0 ] && [ $(( $(date +%s) - last_ck )) -ge "$CKPT_S" ]; then
      cat "$d/same.id" "$d/done.id" "$d/delpend.id" | LC_ALL=C sort -u > "$d/ck.id"
      put_manifest "$d/ck.id" "$b" "$DSTP" && last_ck="$(date +%s)"
    fi
  done 3< "$d/up.id"
  [ "$B_FAILS" -eq 0 ] || issue upload-failed

  # ---- remove what left the source (versioning keeps it 30 days); never when the source looks emptied ----
  : > "$d/delfail.k"
  if [ "$src_n" -eq 0 ] && [ "$old_n" -gt 0 ]; then
    issue source-empty
    cp "$d/del.k" "$d/delfail.k"
  else
    while IFS= read -r k <&3; do
      unkey "$k"
      if "$MC" rm "dst/$DSTB/$PREFIX$b/$KEY.gpg" >/dev/null 2>&1 </dev/null || ! "$MC" stat "dst/$DSTB/$PREFIX$b/$KEY.gpg" >/dev/null 2>&1 </dev/null; then
        del_n=$((del_n+1))
      else
        del_fail=$((del_fail+1)); printf '%s\\n' "$k" >> "$d/delfail.k"
      fi
    done 3< "$d/del.k"
    [ "$del_fail" -eq 0 ] || issue delete-failed
  fi
  awk -F'\\t' 'NR==FNR{d[$1]=1;next} ($1 in d)' "$d/delfail.k" "$d/delpend.id" > "$d/delfail.id"

  # ---- the manifest of what is now on the target ----
  cat "$d/same.id" "$d/done.id" "$d/delfail.id" | LC_ALL=C sort -u > "$d/final.id"
  final_n="$(cnt "$d/final.id")"; final_b="$(sumcol "$d/final.id" 2)"
  if [ "$MSTATE" = ok ] && [ "$(cnt "$d/up.id")" -eq 0 ] && [ "$del_n" -eq 0 ] && [ "$del_fail" -eq 0 ]; then
    : # nothing changed: the manifest on the target is already exact
  elif ! put_manifest "$d/final.id" "$b" "$DSTP"; then issue manifest-write-failed; st=failed; fi

  # ---- verification: counts, key sets, and a decrypted sample ----
  cut -f1 "$d/final.id" | LC_ALL=C sort -u > "$d/finalk"
  local dsq='(select(.status=="error") | "E"), (select(.status=="success" and .type=="file" and (.key|endswith(".gpg")) and .key != ".tugra-manifest.json.gpg") | [(.key[0:-4]|@base64), (.size|tostring)] | @tsv)'
  if tmo 1800 "$MC" ls --recursive --json "$DSTP/" 2>/dev/null </dev/null | jq -r "$dsq" > "$d/dst.all" 2>/dev/null && ! grep -qx E "$d/dst.all"; then
    cp "$d/dst.all" "$d/dst.tsv"; rm -f "$d/dst.all"
    cut -f1 "$d/dst.tsv" | LC_ALL=C sort -u > "$d/dstk"
    dst_n="$(cnt "$d/dst.tsv")"; dst_b="$(sumcol "$d/dst.tsv" 2)"
    miss="$(LC_ALL=C comm -23 "$d/finalk" "$d/dstk" | wc -l | tr -d ' ')"
    extra="$(LC_ALL=C comm -13 "$d/finalk" "$d/dstk" | wc -l | tr -d ' ')"
    [ "$miss" -eq 0 ] || issue target-missing
    if [ "$extra" -ne 0 ] && [ "$B_FAILS" -eq 0 ] && [ "$del_fail" -eq 0 ]; then issue target-extra; fi
  else
    issue dst-list-failed
  fi
  mism="$(LC_ALL=C comm -3 "$d/finalk" "$d/newk" | wc -l | tr -d ' ')"
  [ "$mism" -eq 0 ] || [ "$B_FAILS" -gt 0 ] || [ "$del_fail" -gt 0 ] || [ "$src_n" -eq 0 ] || issue manifest-mismatch
  rm -f "$d/dst.tsv" "$d/dst.all"

  awk -F'\\t' '$2<=268435456' "$d/final.id" > "$d/cand.id"
  shuf -n "$SAMPLE_N" "$d/cand.id" > "$d/samp.id" 2>/dev/null
  while IFS="$TAB" read -r k s e <&3; do
    unkey "$k"; vs_n=$((vs_n+1))
    local ff="$W/.fifo" sz md5 ok=1
    rm -f "$ff"; mkfifo "$ff"
    ( md5sum < "$ff" | cut -d' ' -f1 > "$d/s.md5" ) &
    local pid=$!
    sz="$("$MC" --limit-download "$LIM" cat "$DSTP/$KEY.gpg" 2>/dev/null </dev/null | dec 2>/dev/null | tee "$ff" | wc -c | tr -d ' ')"
    local rc=$?
    wait "$pid" 2>/dev/null
    md5="$(cat "$d/s.md5" 2>/dev/null)"
    [ "$rc" -eq 0 ] && [ "$sz" = "$s" ] || ok=0
    e="$(printf %s "$e" | tr 'A-F' 'a-f')"
    if printf %s "$e" | grep -qE '^[0-9a-f]{32}$'; then vs_md5=$((vs_md5+1)); [ "$md5" = "$e" ] || ok=0; fi
    [ "$ok" -eq 1 ] && vs_ok=$((vs_ok+1))
    rm -f "$ff"
  done 3< "$d/samp.id"
  [ "$vs_ok" -eq "$vs_n" ] || issue sample-mismatch

  if [ "$st" != failed ] && [ -n "$B_ISSUES" ]; then st=partial; fi
  local ec; ec="$(classify "$d/errs")"
  log "BUCKET $b status=$st src=$src_n:$src_b up=$up_n:$up_b del=$del_n skip=$reserved fail=$B_FAILS kept=$same_n dst=$dst_n:$dst_b man=$final_n:$final_b mstate=$MSTATE vs=$vs_n:$vs_ok:$vs_md5 err=$ec issues=\${B_ISSUES:--}"
  rm -rf "$B_DIR"
}

bucket_restore() {
  local b="$OBK_RS_BUCKET" tb="$OBK_RS_TARGET" ow="\${OBK_RS_OVERWRITE:-0}"
  local DSTP="dst/$DSTB/$PREFIX$b" PFX
  PFX="$(printf %s "\${OBK_RS_PFX_B64:-}" | base64 -d 2>/dev/null; printf x)"; PFX="\${PFX%x}"
  B_DIR="$W/r"; rm -rf "$B_DIR"; mkdir -p "$B_DIR"
  local d="$B_DIR" total=0 restored=0 skipped=0 failed=0 bytes=0 k s e sz
  load_manifest "$DSTP" "$d"
  [ "$MSTATE" = ok ] || die "manifest-$MSTATE" 7
  "$MC" mb --ignore-existing "src/$tb" >/dev/null 2>&1 || die target-bucket 6
  local want; want="$(cnt "$d/old.id")"
  while IFS="$TAB" read -r k s e <&3; do
    unkey "$k"
    case "$KEY" in "$PFX"*) ;; *) continue;; esac
    s="$(num "$s")"; total=$((total+1))
    if [ "$ow" != 1 ] && "$MC" stat "src/$tb/$KEY" >/dev/null 2>&1 </dev/null; then skipped=$((skipped+1)); continue; fi
    if "$MC" --limit-download "$LIM" cat "$DSTP/$KEY.gpg" 2>/dev/null </dev/null | dec 2>/dev/null | "$MC" --limit-upload "$LIM" pipe "src/$tb/$KEY" >/dev/null 2>&1; then
      sz="$("$MC" stat --json "src/$tb/$KEY" 2>/dev/null </dev/null | jq -r '.size // empty' 2>/dev/null)"
      if [ "$sz" = "$s" ]; then restored=$((restored+1)); bytes=$((bytes+s)); else failed=$((failed+1)); fi
    else
      failed=$((failed+1))
    fi
    if [ $((total % 100)) -eq 0 ]; then log "PROG $b $total/$want $bytes"; fi
  done 3< "$d/old.id"
  log "RESTORED $b total=$total restored=$restored skipped=$skipped failed=$failed bytes=$bytes"
  rm -rf "$B_DIR"
}

# ---- run ----
tmo 120 "$MC" ls src >/dev/null 2>&1 </dev/null || die src-unreachable 4
tmo 120 "$MC" ls dst >/dev/null 2>&1 </dev/null || die dst-unreachable 4
if [ "\${OBK_MODE:-backup}" = restore ]; then
  bucket_restore
  log "DONE restore"
  exit 0
fi
"$MC" mb --ignore-existing "dst/$DSTB" >/dev/null 2>&1 </dev/null || die target-bucket 6
"$MC" version enable "dst/$DSTB" >/dev/null 2>&1 </dev/null || die versioning 6
if printf %s "\${OBK_ILM_B64:-}" | base64 -d 2>/dev/null | "$MC" ilm rule import "dst/$DSTB" >/dev/null 2>&1; then ILM=ok; else ILM=fail; fi
log "SETUP lifecycle=$ILM"
BUCKETS="\${OBK_BUCKETS:-}"
if [ -z "$BUCKETS" ]; then
  BUCKETS="$(tmo 120 "$MC" ls --json src 2>/dev/null </dev/null | jq -r 'select(.status=="success") | .key | rtrimstr("/")' 2>/dev/null | grep -E '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$' | tr '\\n' ' ')"
  [ -n "$BUCKETS" ] || log "SETUP buckets=none"
fi
NB=0
for b in $BUCKETS; do
  NB=$((NB+1))
  bucket_backup "$b"
done
log "DONE buckets=$NB"
exit 0
`;
