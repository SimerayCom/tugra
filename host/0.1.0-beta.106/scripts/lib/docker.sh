#!/usr/bin/env bash
# Docker Engine for a fresh host, from Docker's own apt repository at pinned versions (sourced by scripts/install.sh).
#
# The repository's signing key is checked against its published fingerprint before apt trusts it, and every package is
# installed at the exact version below: no get.docker.com script, no "whatever is newest today". The versions were read
# from download.docker.com's Packages index for every codename and architecture listed (amd64 and arm64) on 2026-12-19;
# raise them deliberately, never at install time.
#
# tugra_docker_install_pinned returns:
#   0  Docker installed and answering
#   3  this OS has no pinned versions here (the caller decides: fall back, or refuse)
#   4  the repository's signing key does not have the expected fingerprint (never fall back: something is wrong)
#   5  the install itself failed
# TUGRA_DOCKER_ROOT prefixes every file path (tests); empty on a real host.

TUGRA_DOCKER_KEY_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
TUGRA_DOCKER_CE_VERSION="29.10.2"
TUGRA_DOCKER_CONTAINERD_VERSION="2.4.3"
TUGRA_DOCKER_COMPOSE_VERSION="5.8.1"
TUGRA_DOCKER_BUILDX_VERSION="0.39.1"

# "<distro> <release> <codename>" for an OS with pinned versions, nothing otherwise.
tugra_docker_target() {
  local f="${TUGRA_DOCKER_ROOT:-}/etc/os-release" id="" ver="" code=""
  [ -r "$f" ] || return 0
  id="$(sed -n 's/^ID=//p' "$f" | tr -d '"' | head -n 1)"
  ver="$(sed -n 's/^VERSION_ID=//p' "$f" | tr -d '"' | head -n 1)"
  code="$(sed -n 's/^VERSION_CODENAME=//p' "$f" | tr -d '"' | head -n 1)"
  case "$id $ver $code" in
    "ubuntu 22.04 jammy" | "ubuntu 24.04 noble" | "ubuntu 26.04 resolute" | "debian 12 bookworm" | "debian 13 trixie") printf '%s %s %s\n' "$id" "$ver" "$code" ;;
  esac
}

# The five packages at their pinned versions for one target: `tugra_docker_pins ubuntu 24.04 noble`.
tugra_docker_pins() {
  local s="-1~$1.$2~$3"
  printf 'docker-ce=5:%s%s docker-ce-cli=5:%s%s containerd.io=%s%s docker-compose-plugin=%s%s docker-buildx-plugin=%s%s\n' \
    "$TUGRA_DOCKER_CE_VERSION" "$s" "$TUGRA_DOCKER_CE_VERSION" "$s" "$TUGRA_DOCKER_CONTAINERD_VERSION" "$s" \
    "$TUGRA_DOCKER_COMPOSE_VERSION" "$s" "$TUGRA_DOCKER_BUILDX_VERSION" "$s"
}

tugra_docker_install_pinned() {
  local log="${1:-/dev/null}" target distro release codename arch pins root="${TUGRA_DOCKER_ROOT:-}"
  target="$(tugra_docker_target)"
  [ -n "$target" ] || return 3
  command -v apt-get >/dev/null 2>&1 || return 3
  read -r distro release codename <<EOF
$target
EOF
  arch="$(dpkg --print-architecture 2>/dev/null || true)"
  case "$arch" in amd64 | arm64) ;; *) return 3 ;; esac
  pins="$(tugra_docker_pins "$distro" "$release" "$codename")"

  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q >>"$log" 2>&1 || return 5
  apt-get install -y -q ca-certificates curl gnupg >>"$log" 2>&1 || return 5
  local tmp fpr
  tmp="$(mktemp)" || return 5
  if ! curl -fsSL --proto '=https' --retry 3 --max-time 60 "https://download.docker.com/linux/$distro/gpg" -o "$tmp" >>"$log" 2>&1; then
    rm -f "$tmp"; return 5
  fi
  fpr="$(gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')"
  if [ "$fpr" != "$TUGRA_DOCKER_KEY_FPR" ]; then
    printf 'Docker signing key fingerprint mismatch: got %s, expected %s\n' "${fpr:-none}" "$TUGRA_DOCKER_KEY_FPR" >>"$log"
    rm -f "$tmp"; return 4
  fi
  mkdir -p "$root/etc/apt/keyrings" "$root/etc/apt/sources.list.d" || { rm -f "$tmp"; return 5; }
  cp "$tmp" "$root/etc/apt/keyrings/docker.asc" && chmod 0644 "$root/etc/apt/keyrings/docker.asc" || { rm -f "$tmp"; return 5; }
  rm -f "$tmp"
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' "$arch" "$distro" "$codename" \
    > "$root/etc/apt/sources.list.d/docker.list" || return 5
  chmod 0644 "$root/etc/apt/sources.list.d/docker.list"
  apt-get update -q >>"$log" 2>&1 || return 5
  # shellcheck disable=SC2086 # the pins are separate words on purpose
  apt-get install -y -q --no-install-recommends $pins >>"$log" 2>&1 || return 5
  systemctl enable --now docker >>"$log" 2>&1 || true
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 || return 5
  return 0
}

# Docker for a host that has none. The pinned apt install where this OS has pins; elsewhere Docker's get.docker.com script, unless
# TUGRA_DOCKER_PINNED_ONLY=1 (then 3: refused). A key mismatch (4) or a failed pinned install (5) never falls back. Sets
# TUGRA_DOCKER_HOW to "pinned" or "script" for the caller's message.
tugra_docker_install() {
  local log="${1:-/dev/null}" rc
  TUGRA_DOCKER_HOW=""
  tugra_docker_install_pinned "$log"; rc=$?
  case "$rc" in
    0) TUGRA_DOCKER_HOW="pinned"; return 0 ;;
    3) [ "${TUGRA_DOCKER_PINNED_ONLY:-0}" = "1" ] && return 3 ;;
    *) return "$rc" ;;
  esac
  command -v curl >/dev/null 2>&1 || return 5
  TUGRA_DOCKER_HOW="script"
  curl -fsSL --proto '=https' https://get.docker.com | sh >>"$log" 2>&1 || return 5
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 || return 5
  return 0
}
