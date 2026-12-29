#!/usr/bin/env bash
#
# The detached helper of an updater/agent refresh, used by BOTH paths: the hub-started refresh (run by the local agent) and
# the updater's own self-refresh after an update or at start-up. It recreates the lagging services from OUTSIDE them (a
# container cannot recreate itself) and runs as a container from the release's updater image (docker + compose + this
# library baked in, or the checkout's copy).
#
#   refreshhelper_run <repo dir> <project> <version> <lock file> <host-files digest or ""> <services...>
#
# It takes the host stack lock ITSELF (lib/stacklock.sh; nobody hands it over, and it is released the moment this process
# and its children are gone, however it ends), re-checks the install is consistent (lib/stackcheck.sh) with the lock held,
# applies the signed host files, recreates the named services with `up -d --no-deps`, then prunes Tugra's old release images.
# Its whole output is a FIXED vocabulary - `TUGRA_HELPER <code>` lines with codes and exit statuses only; raw docker/compose
# output is never printed, so the container's log can hold nothing secret:
#   locked                      the lock is held (the parent waits for this or for the exit)
#   verified                    the install agrees on the release
#   hostfiles=applied|failed    the signed compose/scripts were (not) applied
#   up=<exit> diag=<class>      the recreate's exit status, and a class of what it printed (disk_full, registry_denied, ...)
#   prune=skipped               the install stopped agreeing after the recreate
#   agent=adopted|restored      an agent compose did not know (see below) was replaced by the compose one, or put back
#   error=lock-busy|stack-mismatch:<what>|no-flock
# Exit: 0 done, 1 the recreate failed, 3 the lock is busy (or flock is missing), 5 the install is inconsistent (nothing changed).

_refreshhelper_classify() {
  case "$(printf '%s' "$1" | tr 'A-Z' 'a-z')" in
    *"no space left"*) echo disk_full ;;
    *denied*|*unauthorized*|*"authentication required"*) echo registry_denied ;;
    *"manifest unknown"*|*"no such image"*|*"not found"*) echo image_missing ;;
    *"port is already allocated"*) echo port_in_use ;;
    *"already in use"*|*conflict*) echo name_conflict ;;
    *timeout*|*"connection refused"*|*"no such host"*|*tls*|*"temporary failure"*) echo network ;;
    *) echo unknown ;;
  esac
}

# An agent that updated itself was recreated with `docker run` and lost its compose labels: compose does not see it as the
# service any more, wants to create one and fails because the name is taken, on every attempt. Such a container is renamed out of
# the way - it keeps running - only when it is provably this stack's agent (its name, no compose project, the agent image and the
# stack's own identity volume). Prints the new name when it renamed one.
_refreshhelper_set_aside_agent() {
  local name="$1-agent-1" facts
  facts="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}|{{.Config.Image}}|{{range .Mounts}}{{if eq .Destination "/root/.tugra"}}{{.Name}}{{end}}{{end}}' "$name" 2>/dev/null)" || return 0
  case "$facts" in
    "|"*"/tugra-agent:"*"|$1_tugra-agent-data"|"|"*"/tugra-agent@"*"|$1_tugra-agent-data") ;;
    *) return 0 ;;
  esac
  docker rename "$name" "$name-unmanaged" >/dev/null 2>&1 && echo "$name-unmanaged"
}

# After the recreate: the compose agent is up -> the old one goes; otherwise the old one gets its name back.
_refreshhelper_settle_agent() {
  local name="$1-agent-1" old="$2"
  if [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}} {{.State.Running}}' "$name" 2>/dev/null)" = "$1 true" ]; then
    docker rm -f "$old" >/dev/null 2>&1 || true
    echo "TUGRA_HELPER agent=adopted"
    return 0
  fi
  # only a container this attempt created through compose is removed to free the name
  [ "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$name" 2>/dev/null)" = "$1" ] && docker rm -f "$name" >/dev/null 2>&1
  docker rename "$old" "$name" >/dev/null 2>&1 || true
  docker start "$name" >/dev/null 2>&1 || true
  echo "TUGRA_HELPER agent=restored"
}

refreshhelper_run() {
  local repo="${1%/}" project="$2" version="$3" lock="$4" hfdigest="$5" out rc chk; shift 5
  local rcl aside=""
  stacklock_acquire "$lock" "${REFRESHHELPER_LOCK_WAIT:-20}"
  rcl=$?
  if [ "$rcl" -eq 2 ]; then echo "TUGRA_HELPER error=no-flock"; return 3; fi
  if [ "$rcl" -ne 0 ]; then echo "TUGRA_HELPER error=lock-busy"; return 3; fi
  echo "TUGRA_HELPER locked"
  chk="$(stackcheck_verify "$repo" "$project" "$version" 2>/dev/null)" || {
    printf '%s\n' "$chk" | sed -n 's/^TUGRA_STEP error=stack-mismatch:\([a-z]*\)$/TUGRA_HELPER error=stack-mismatch:\1/p' | head -n1
    return 5
  }
  echo "TUGRA_HELPER verified"
  if [ -n "$hfdigest" ]; then
    if bash "${REFRESHHELPER_UPDATE:-/opt/tugra/scripts/update.sh}" --apply-host-files "$version" "$hfdigest" >/dev/null 2>&1; then echo "TUGRA_HELPER hostfiles=applied"; else echo "TUGRA_HELPER hostfiles=failed"; fi
  fi
  # Give the process that started this helper time to report before the services under it (it may be the agent) are recreated.
  sleep "${REFRESHHELPER_DELAY:-5}"
  case " $* " in *" agent "*) aside="$(_refreshhelper_set_aside_agent "$project")" ;; esac
  out="$(docker compose --profile updater --project-directory "$repo/deploy" --env-file "$repo/.env" -f "$repo/deploy/docker-compose.yml" up -d --no-deps "$@" 2>&1)"
  rc=$?
  echo "TUGRA_HELPER up=$rc diag=$(_refreshhelper_classify "$out")"
  [ -z "$aside" ] || _refreshhelper_settle_agent "$project" "$aside"
  [ "$rc" -eq 0 ] || return 1
  # Prune only while the install still agrees on the release it serves (never the running release, never the rollback target).
  if stackcheck_verify "$repo" "$project" "$version" >/dev/null 2>&1; then
    bash "${REFRESHHELPER_PRUNE:-/opt/tugra/scripts/update.sh}" --prune-images "$version" >/dev/null 2>&1 || true
  else
    echo "TUGRA_HELPER prune=skipped"
  fi
  return 0
}
