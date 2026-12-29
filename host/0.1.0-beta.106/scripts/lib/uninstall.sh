#!/usr/bin/env bash
# `install.sh --uninstall`: take Tugra's own stack off this host (sourced by scripts/install.sh).
#
# Removed: the containers and networks of the `tugra` compose project (hub, web, Postgres, Redis, the local agent, the updater),
# Tugra's proxy container (tugra-proxy) with its error page server (tugra-error-page), the tugra-panel network and the host facts the installer wrote (/etc/tugra).
# Kept unless --delete-data: the stack's volumes (the hub's database, Redis, the agent's state) and .env (its secrets), so running the
# installer again brings the same hub back. Never removed: any other container (the apps and databases Tugra deployed keep running,
# without Tugra's proxy in front of them), any image, swap, the backups directory and this checkout.
#
# The plan is printed first, always. --dry-run stops there. Otherwise the run needs a typed confirmation on a terminal, or --yes.
# Test seams: UNINSTALL_FS_ROOT prefixes /etc/tugra.

UNINSTALL_PROJECT="tugra"

_un_docker() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }
_un_stack_containers() { docker ps -a --filter "label=com.docker.compose.project=$UNINSTALL_PROJECT" --format '{{.Names}}' 2>/dev/null | sort; }
_un_stack_volumes() { docker volume ls --filter "label=com.docker.compose.project=$UNINSTALL_PROJECT" --format '{{.Name}}' 2>/dev/null | sort; }
_un_proxy() { docker ps -a --filter 'name=^/tugra-proxy$' --filter 'name=^/tugra-error-page$' --format '{{.Names}}' 2>/dev/null; }
_un_panel_net() { docker network ls --filter 'name=^tugra-panel$' --format '{{.Name}}' 2>/dev/null; }
_un_others() {
  # every container that is neither in the stack nor the proxy: never touched
  docker ps -a --format '{{.Names}}|{{.Label "com.docker.compose.project"}}' 2>/dev/null |
    awk -F'|' -v p="$UNINSTALL_PROJECT" '$2 != p && $1 != "tugra-proxy" && $1 != "tugra-error-page" {n++} END {print n + 0}'
}

# Prints the plan. $1 = 1 when data is deleted too.
tugra_uninstall_plan() {
  local del="$1" c v
  printf 'Tugra uninstall plan for this host:\n'
  for c in $(_un_stack_containers) $(_un_proxy); do printf '  remove   container %s\n' "$c"; done
  [ -n "$(_un_panel_net)" ] && printf '  remove   network   tugra-panel\n'
  [ -d "${UNINSTALL_FS_ROOT:-}/etc/tugra" ] && printf '  remove   directory /etc/tugra (host facts)\n'
  for v in $(_un_stack_volumes); do
    if [ "$del" = "1" ]; then printf '  DELETE   volume    %s (its data is gone for good)\n' "$v"; else printf '  keep     volume    %s\n' "$v"; fi
  done
  if [ -f "$ENV_FILE" ]; then
    if [ "$del" = "1" ]; then printf '  DELETE   file      %s (the secrets of this hub)\n' "$ENV_FILE"; else printf '  keep     file      %s\n' "$ENV_FILE"; fi
  fi
  printf '  keep     %s other container(s) on this host (apps and databases Tugra deployed keep running, without its proxy)\n' "$(_un_others)"
  printf '  keep     every image, swap, the backups directory and this checkout\n'
  if [ "$del" != "1" ]; then
    printf 'Run the installer again to bring the same hub back; add --delete-data to delete its data as well.\n'
  fi
}

# The confirmation: --yes, or the exact word(s) typed on the terminal. Returns 1 to stop.
_un_confirm() {
  local del="$1" word="uninstall" answer=""
  [ "$del" = "1" ] && word="delete data"
  [ "${ASSUME_YES:-0}" = "1" ] && return 0
  if [ ! -r /dev/tty ] || [ ! -t 1 ]; then
    printf 'Nothing was changed: run again with --yes to go ahead (no terminal to ask on).\n' >&2
    return 1
  fi
  printf "Type '%s' to go ahead: " "$word" > /dev/tty
  read -r answer < /dev/tty || answer=""
  [ "$answer" = "$word" ] && return 0
  printf 'Nothing was changed.\n' >&2
  return 1
}

# The whole command. $1 = delete data (0/1), $2 = dry run (0/1). Exit codes: 0 done (or planned), 1 stopped, 2 no Docker here.
tugra_uninstall() {
  local del="${1:-0}" dry="${2:-0}" c v rc=0
  _un_docker || { printf 'Docker is not running here, so there is no Tugra stack to remove.\n' >&2; return 2; }
  tugra_uninstall_plan "$del"
  [ "$dry" = "1" ] && return 0
  _un_confirm "$del" || return 1
  # the stack first (its own compose file when this checkout has it, so its networks go with it), then whatever is left of it
  if [ -f "${COMPOSE_FILE:-}" ]; then
    local envargs=()
    [ -f "${ENV_FILE:-}" ] && envargs=(--env-file "$ENV_FILE")
    docker compose --profile updater -p "$UNINSTALL_PROJECT" ${envargs[@]+"${envargs[@]}"} -f "$COMPOSE_FILE" down --remove-orphans >/dev/null 2>&1 || rc=1
  fi
  for c in $(_un_stack_containers) $(_un_proxy); do docker rm -f "$c" >/dev/null 2>&1 || rc=1; done
  [ -n "$(_un_panel_net)" ] && { docker network rm tugra-panel >/dev/null 2>&1 || rc=1; }
  rm -rf "${UNINSTALL_FS_ROOT:-}/etc/tugra" 2>/dev/null || rc=1
  if [ "$del" = "1" ]; then
    for v in $(_un_stack_volumes); do docker volume rm "$v" >/dev/null 2>&1 || rc=1; done
    rm -f "$ENV_FILE" 2>/dev/null || rc=1
  fi
  # On a server made from an image (lib/image.sh): its first start must not install Tugra again.
  if [ -e "${UNINSTALL_FS_ROOT:-}/var/lib/tugra/first-boot.started" ]; then : > "${UNINSTALL_FS_ROOT:-}/var/lib/tugra/first-boot.done" || rc=1; fi
  if [ "$rc" -eq 0 ]; then printf 'Tugra was removed from this host.\n'; else printf 'Tugra was removed in part: some items could not be removed (see the plan above).\n' >&2; fi
  return "$rc"
}
