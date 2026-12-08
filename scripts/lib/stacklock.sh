#!/usr/bin/env bash
#
# Host-side stack lock, sourced by scripts/update.sh (updates and rollbacks), scripts/lib/refreshhelper.sh (the detached
# helper that recreates the update helper and the bundled agent) and by the hub's refresh script (run by the local agent).
#
# WHY: three actors recreate the same compose services: an in-app update (and its rollback), the hub-started refresh, and
# the helper container that outlives the script that started it. A Redis lease only covered a window the hub guessed; a
# helper that stalled past it could resume in the middle of the next update. This lock is on the HOST (inside the
# checkout's gitignored backups/ dir), so every actor sees it whatever container it runs in.
#
#   stacklock_path <repo dir>                                  the lock directory
#   stacklock_acquire <dir> <owner> <purpose> [<wait secs>]    0 acquired, 1 busy (a live owner), 2 cannot create it
#   stacklock_release <dir> <owner>                            removes the lock only when <owner> still holds it
#   stacklock_handoff <dir> <from> <to>                        <from> passes the lock to <to> (the detached helper)
#   stacklock_wait_owner <dir> <owner> <secs>                  waits until <owner> holds it (the helper waits for its handoff)
#   stacklock_owner <dir>                                      who holds it (empty = nobody)
#
# <owner> is a CONTAINER id or name (the updater, the agent or the helper: `hostname` inside a container is its short id).
# A lock is stale when its owner container is gone or not running, or it is older than STACKLOCK_MAX_AGE (default 3600 s;
# the longest real operation is an update pulling images, bounded well below that): a process that dies inside a container
# that keeps running cannot hold the stack forever. An owner that cannot be inspected (a daemon hiccup) counts as alive.
# Needs docker for the liveness check, mkdir/mv/date/sleep. No jq.

stacklock_path() { printf '%s/backups/.tugra-stack.lock' "${1%/}"; }

stacklock_self() { hostname 2>/dev/null | tr -d '[:space:]'; }

stacklock_owner() { local f="$1/owner" line; [ -f "$f" ] || return 0; read -r line < "$f" 2>/dev/null || line=""; printf '%s' "${line%% *}"; }

_stacklock_epoch() { local f="$1/owner" line rest; [ -f "$f" ] || return 0; read -r line < "$f" 2>/dev/null || line=""; rest="${line#* }"; printf '%s' "${rest%% *}"; }

# 0 when <id> is (or may be) alive, 1 when it is certainly gone.
_stacklock_alive() {
  local out
  out="$(docker inspect --type container -f '{{.State.Running}}' "$1" 2>&1)" || {
    case "$out" in *"No such"*) return 1 ;; esac
    return 0
  }
  [ "$out" = "true" ]
}

# 0 when the lock held by <owner> (taken at <epoch>) can be taken over.
_stacklock_stale() {
  local owner="$1" epoch="$2" now max="${STACKLOCK_MAX_AGE:-3600}"
  now="$(date +%s)"
  case "$epoch" in ''|*[!0-9]*) ;; *) [ $((now - epoch)) -gt "$max" ] && return 0 ;; esac
  _stacklock_alive "$owner" && return 1
  return 0
}

_stacklock_write() {
  local dir="$1" owner="$2" purpose="$3" tmp="$1/.owner.$$"
  printf '%s %s %s\n' "$owner" "$(date +%s)" "$purpose" > "$tmp" 2>/dev/null && mv -f "$tmp" "$dir/owner" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 1; }
}

# Take over a stale lock: serialised by a short-lived mutex, and only when the owner is still the one that was judged dead.
_stacklock_steal() {
  local dir="$1" owner="$2" purpose="$3" dead="$4" cur
  mkdir "$dir.steal" 2>/dev/null || {
    # a mutex whose taker died must not block every future takeover
    [ -n "$(find "$dir.steal" -maxdepth 0 -mmin +1 2>/dev/null)" ] && rmdir "$dir.steal" 2>/dev/null
    return 1
  }
  cur="$(stacklock_owner "$dir")"
  if [ "$cur" = "$dead" ] && _stacklock_write "$dir" "$owner" "$purpose"; then
    rmdir "$dir.steal" 2>/dev/null
    return 0
  fi
  rmdir "$dir.steal" 2>/dev/null
  return 1
}

stacklock_acquire() {
  local dir="$1" owner="$2" purpose="${3:-}" wait="${4:-0}" end cur epoch empty_since=""
  mkdir -p "$(dirname "$dir")" 2>/dev/null || return 2
  end=$(( $(date +%s) + wait ))
  while :; do
    if mkdir "$dir" 2>/dev/null; then
      _stacklock_write "$dir" "$owner" "$purpose" || { rm -rf "$dir" 2>/dev/null; return 2; }
      return 0
    fi
    [ -d "$dir" ] || return 2
    cur="$(stacklock_owner "$dir")"
    if [ -z "$cur" ]; then
      # between the taker's mkdir and its owner write: wait a moment, then treat an ownerless lock as abandoned
      [ -n "$empty_since" ] || empty_since="$(date +%s)"
      if [ $(( $(date +%s) - empty_since )) -ge 15 ] && _stacklock_steal "$dir" "$owner" "$purpose" ""; then return 0; fi
    else
      empty_since=""
      epoch="$(_stacklock_epoch "$dir")"
      if _stacklock_stale "$cur" "$epoch" && _stacklock_steal "$dir" "$owner" "$purpose" "$cur"; then return 0; fi
    fi
    [ "$(date +%s)" -ge "$end" ] && return 1
    sleep 1
  done
}

stacklock_release() {
  local dir="$1" owner="$2"
  [ "$(stacklock_owner "$dir")" = "$owner" ] || return 1
  rm -rf "$dir" 2>/dev/null
  return 0
}

stacklock_handoff() {
  local dir="$1" from="$2" to="$3"
  [ "$(stacklock_owner "$dir")" = "$from" ] || return 1
  _stacklock_write "$dir" "$to" handoff
}

stacklock_wait_owner() {
  local dir="$1" owner="$2" secs="${3:-30}" end
  end=$(( $(date +%s) + secs ))
  while [ "$(stacklock_owner "$dir")" != "$owner" ]; do
    [ "$(date +%s)" -ge "$end" ] && return 1
    sleep 1
  done
  return 0
}
