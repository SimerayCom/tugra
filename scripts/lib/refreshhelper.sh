#!/usr/bin/env bash
#
# The detached helper of a hub-started refresh: recreates the lagging services (the update helper and/or the bundled agent)
# from OUTSIDE them (a container cannot recreate itself), under the host stack lock, then prunes Tugra's old release images.
# Runs as a container from the release's updater image (docker + compose + this library baked in), started by the refresh
# script (the local agent runs it; the agent is one of the services being recreated).
#
#   refreshhelper_run <repo dir> <project> <version> <lock dir> <my container name> <services...>
#
# The lock is handed to this helper by whoever started it (stacklock_handoff); it waits for that, takes nothing else,
# re-checks the install is consistent (stackcheck.sh) right before recreating, and releases the lock when it ends. Output:
# `TUGRA_HELPER ...` lines with fixed codes only (the hub reads them back from the container's log).
# Exit: 0 done, 1 the recreate failed, 3 never got the lock, 5 the install is inconsistent (nothing was changed).

refreshhelper_run() {
  local repo="${1%/}" project="$2" version="$3" lock="$4" me="$5"; shift 5
  local rc
  sleep "${REFRESHHELPER_DELAY:-5}"
  if ! stacklock_wait_owner "$lock" "$me" "${REFRESHHELPER_LOCK_WAIT:-60}"; then echo "TUGRA_HELPER error=no-lock"; return 3; fi
  # shellcheck disable=SC2064
  trap "stacklock_release '$lock' '$me'" EXIT
  if ! stackcheck_verify "$repo" "$project" "$version" >/dev/null; then echo "TUGRA_HELPER error=stack-mismatch"; return 5; fi
  docker compose --profile updater --project-directory "$repo/deploy" --env-file "$repo/.env" -f "$repo/deploy/docker-compose.yml" up -d --no-deps "$@"
  rc=$?
  echo "TUGRA_HELPER up=$rc"
  [ "$rc" -eq 0 ] || return 1
  # Prune only while the install still agrees on the release it serves (never the running release, never the rollback target).
  if stackcheck_verify "$repo" "$project" "$version" >/dev/null; then
    bash "${REFRESHHELPER_PRUNE:-/opt/tugra/scripts/update.sh}" --prune-images "$version" || true
  else
    echo "TUGRA_HELPER prune=skipped"
  fi
  return 0
}
