#!/usr/bin/env bash
#
# Host-side stack lock, sourced by scripts/update.sh (updates and rollbacks) and by scripts/lib/refreshhelper.sh (the
# detached helper that recreates the update helper and the bundled agent).
#
# The lock is a kernel advisory lock (flock(1)) on one file in the bind-mounted install dir. Every container on the host
# shares one kernel, so it works across containers, and the KERNEL drops it when the last process holding the open file
# description dies: there is no owner id to verify, no stale-lock detection, no age-based takeover and no handoff. A holder
# that is paused still holds it (nothing else may recreate services meanwhile); a holder that is killed frees it.
# Children of the holder inherit the descriptor, so a writer that outlives its parent still holds the stack.
#
#   stacklock_path <repo dir>                          the lock file
#   stacklock_acquire <file> [<wait secs>]             0 held (descriptor in STACKLOCK_FD), 1 busy, 2 cannot lock here
#   stacklock_release                                  closes the descriptor (the lock goes with it)
#   stacklock_busy <file>                              0 when somebody holds it right now, 1 when it is free
#
# Needs flock(1) with `-n <fd>` (util-linux, or busybox's applet). Descriptor 9 is the held lock, 8 a short-lived probe. No
# timeouts are passed to flock: waiting is a poll of the non-blocking form, once a second.

STACKLOCK_FD=""

stacklock_path() { printf '%s/backups/.tugra-stack.flock' "${1%/}"; }

stacklock_acquire() {
  local file="$1" wait="${2:-0}" end
  command -v flock >/dev/null 2>&1 || return 2
  mkdir -p "$(dirname "$file")" 2>/dev/null || return 2
  [ -z "$STACKLOCK_FD" ] || return 2 # this shell already holds one: never open a second descriptor for it
  { exec 9>>"$file"; } 2>/dev/null || return 2
  end=$(( $(date +%s) + wait ))
  while :; do
    if flock -n 9 2>/dev/null; then STACKLOCK_FD=9; return 0; fi
    if [ "$(date +%s)" -ge "$end" ]; then
      exec 9>&-
      return 1
    fi
    sleep 1
  done
}

stacklock_release() {
  [ -n "$STACKLOCK_FD" ] || return 0
  exec 9>&-
  STACKLOCK_FD=""
}

stacklock_busy() {
  local file="$1"
  command -v flock >/dev/null 2>&1 || return 1
  [ -e "$file" ] || return 1
  { exec 8>>"$file"; } 2>/dev/null || return 1
  if flock -n 8 2>/dev/null; then exec 8>&-; return 1; fi
  exec 8>&-
  return 0
}
