#!/usr/bin/env bash
# A ready-made server image with Tugra on it (a snapshot that new servers are created from), for any provider.
#
#   install.sh --prepare-image    on a new build server: Docker, the images of this release, the firewall, and a service that
#                                 installs Tugra the first time a server made from the image starts. Runs `prepare` below.
#   bash scripts/lib/image.sh seal [--yes]   the last step before the snapshot: removes what belongs to the build server alone
#                                 (SSH keys, machine id, cloud-init state, logs, shell history), then runs `check`.
#   bash scripts/lib/image.sh check          read-only: 0 when nothing of the build server is left, 1 with the list otherwise.
#   first-boot                    run by the service: makes this server's own secrets and starts Tugra (scripts/install.sh).
#   info                          the panel's address, and the setup code while there is no owner (root only).
#   motd                          the same without the code: what the login message prints (it is a world-readable file).
#
# The rule: the image holds no secret. Every password, key and the owner's setup code are made on the new server by
# install.sh, so `prepare` never writes a .env, `check` refuses an image that has one, and `first-boot` refuses to start
# with a .env it did not make itself. No default account exists: the owner is created in the panel with the setup code.
#
# Test seam: TUGRA_IMAGE_ROOT prefixes every path outside the checkout (empty on a real server); commands are looked up on PATH.
set -euo pipefail

IM_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IM_REPO="$(cd "$IM_DIR/../.." && pwd)"
IM_ROOT="${TUGRA_IMAGE_ROOT:-}"
IM_STATE="$IM_ROOT/var/lib/tugra"
IM_VERSION_FILE="$IM_STATE/image-version"   # written by prepare: the release this image carries
IM_STARTED="$IM_STATE/first-boot.started"   # the .env next to it was made on this server
IM_DONE="$IM_STATE/first-boot.done"
IM_LOG="$IM_ROOT/var/log/tugra-first-boot.log"
IM_ENV="$IM_REPO/.env"
IM_UNIT="tugra-first-boot.service"
IM_VERSION_RE='^[0-9]+[.][0-9]+[.][0-9]+(-(alpha|beta|rc)[.][0-9]+)?$'

say()  { printf '==> %s\n' "$*"; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }
im_need_root() { [ -n "$IM_ROOT" ] || [ "$(id -u)" = "0" ] || die "run this as root"; }
im_env() { { grep "^$1=" "$IM_ENV" 2>/dev/null || true; } | head -n 1 | cut -d= -f2- | tr -d "\"' \r"; }
# The homes a person can sign in to.
im_homes() { local h; for h in "$IM_ROOT/root" "$IM_ROOT"/home/*; do [ -d "$h" ] && printf '%s\n' "$h"; done; return 0; }
# A Docker volume or container directory: the data of something that ran here.
im_docker_leftovers() { find "$IM_ROOT/var/lib/docker/volumes" "$IM_ROOT/var/lib/docker/containers" -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true; }

# --- prepare ---------------------------------------------------------------------------------------------------------
im_pull() {
  local ref
  for ref in "$@"; do
    say "Pulling $ref"
    docker pull "$ref" >/dev/null || die "could not pull $ref"
  done
}
im_pull_images() {
  local refs proxy
  # The names come from the compose file itself. There is no .env here, so compose warns about unset variables: not an error.
  refs="$(TUGRA_VERSION="$1" docker compose --profile updater -f "$IM_REPO/deploy/docker-compose.yml" config --images 2>/dev/null | sed '/^[[:space:]]*$/d' | sort -u)" || refs=""
  [ -n "$refs" ] || die "could not read the image names from deploy/docker-compose.yml"
  im_pull $refs   # separate words on purpose
  # The proxy's images are named by the hub, not by the compose file: ask it (no network, no database).
  proxy="$(docker run --rm --network none -e PANEL_IP_ROUTE=1 --entrypoint node "ghcr.io/simeraycom/tugra-hub:$1" dist/deploy/print-proxy-setup.js 2>/dev/null \
    | grep -oE '[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}' | sort -u)" || proxy=""
  [ -n "$proxy" ] || say "The proxy's images could not be read; a new server will download them when it first starts."
  im_pull $proxy
}
im_firewall() {
  local port ports
  command -v ufw >/dev/null 2>&1 || die "ufw is not installed"
  ports="$({ sshd -T 2>/dev/null || true; } | awk '$1 == "port" {print $2}' | sort -u)"
  for port in ${ports:-22} 80 443; do ufw allow "$port/tcp" >/dev/null || die "could not open port $port in ufw"; done
  ufw --force enable >/dev/null || die "could not turn ufw on"
}
im_write_service() {
  mkdir -p "$IM_STATE" "$IM_ROOT/etc/systemd/system" "$IM_ROOT/etc/update-motd.d"
  # After cloud-init's network stage (SSH keys, host name, network), and tried again when the network or a registry was not ready.
  cat > "$IM_ROOT/etc/systemd/system/$IM_UNIT" <<EOF
[Unit]
Description=Install Tugra the first time this server starts
Documentation=https://tugra.io/docs/server-image
Wants=network-online.target
After=network-online.target docker.service cloud-init.service cloud-init-network.service
Requires=docker.service
ConditionPathExists=!/var/lib/tugra/first-boot.done
StartLimitIntervalSec=1d
StartLimitBurst=5

[Service]
# Not oneshot: multi-user.target would wait for the whole installation, and cloud-init's last stage (the owner's own scripts) with it.
Type=exec
Environment=HOME=/root
WorkingDirectory=$IM_REPO
ExecStart=/usr/bin/env bash "$IM_REPO/scripts/lib/image.sh" first-boot
Restart=on-failure
RestartSec=60

[Install]
WantedBy=multi-user.target
EOF
  cat > "$IM_ROOT/etc/update-motd.d/99-tugra" <<EOF
#!/bin/sh
[ -f "$IM_REPO/scripts/lib/image.sh" ] && exec bash "$IM_REPO/scripts/lib/image.sh" motd
exit 0
EOF
  chmod 0644 "$IM_ROOT/etc/systemd/system/$IM_UNIT"
  chmod 0755 "$IM_ROOT/etc/update-motd.d/99-tugra"
}
image_prepare() {
  local version="${TUGRA_VERSION:-}" log="$IM_ROOT/var/log/tugra-prepare-image.log" rc=0
  im_need_root
  printf '%s\n' "$version" | grep -Eq "$IM_VERSION_RE" || die "an image is made from a release: set TUGRA_VERSION (the one-line installer does it)"
  case "$IM_REPO" in *[!A-Za-z0-9/._-]*) die "this checkout's path has a space or a special character: use a plain path such as /opt/tugra" ;; esac
  [ ! -e "$IM_ENV" ] || die "$IM_ENV exists, so Tugra was installed here. Its secrets would be in every server made from the image: use a new build server."
  [ ! -e "$IM_ROOT/etc/tugra/host-facts.json" ] || die "Tugra or its agent was installed on this server: use a new build server."
  # Asked from Docker too, whose data may be in another directory.
  if [ -n "$(im_docker_leftovers)" ] || [ -n "$({ docker ps -aq; docker volume ls -q; } 2>/dev/null || true)" ]; then
    die "Docker already has containers or volumes here: use a new build server."
  fi
  command -v cloud-init >/dev/null 2>&1 || die "cloud-init is needed: it gives each new server its own SSH keys and access"
  # shellcheck source=docker.sh
  . "$IM_DIR/docker.sh"
  [ -n "$(TUGRA_DOCKER_ROOT="$IM_ROOT" tugra_docker_target)" ] || die "an image can be made on Ubuntu 22.04, 24.04 or 26.04, or Debian 12 or 13"
  mkdir -p "$IM_ROOT/var/log"

  say "Installing security updates and the packages Tugra needs"
  export DEBIAN_FRONTEND=noninteractive
  { apt-get update -q && apt-get -y -q -o Dpkg::Options::=--force-confold upgrade \
    && apt-get install -y -q ca-certificates curl git openssl ufw; } >"$log" 2>&1 || die "apt failed (log: $log)"
  if ! command -v docker >/dev/null 2>&1; then
    say "Installing Docker"
    TUGRA_DOCKER_ROOT="$IM_ROOT" tugra_docker_install_pinned "$log" || rc=$?
    [ "$rc" = "0" ] || die "could not install Docker (code $rc, log: $log)"
  fi
  docker compose version >/dev/null 2>&1 || die "the Docker Compose v2 plugin is missing"
  im_pull_images "$version"
  im_firewall
  im_write_service
  printf '%s\n' "$version" > "$IM_VERSION_FILE"
  systemctl daemon-reload || die "systemctl daemon-reload failed"
  systemctl enable "$IM_UNIT" >/dev/null 2>&1 || die "could not enable $IM_UNIT"
  say "Ready. Tugra $version is not running here: it is installed when a server made from this image starts."
  say "Do not restart this server. The last step, before you power it off and take the snapshot:"
  printf '    bash %s/scripts/lib/image.sh seal\n' "$IM_REPO"
}

# --- check -----------------------------------------------------------------------------------------------------------
IM_BAD=0
im_bad() { printf '  ✗ %s\n' "$*"; IM_BAD=$((IM_BAD + 1)); }
# What only the operator can put right.
im_check_operator() {
  local f h left
  [ -f "$IM_VERSION_FILE" ] || im_bad "the image was not prepared (install.sh --prepare-image)"
  [ -f "$IM_ROOT/etc/systemd/system/$IM_UNIT" ] || im_bad "$IM_UNIT is missing: a new server would not install Tugra"
  # The checkout is exactly the release: no .env, no backup, no key, no edited script.
  if left="$(git -C "$IM_REPO" status --porcelain --ignored 2>/dev/null)"; then
    [ -z "$left" ] || im_bad "files in $IM_REPO that are not part of the release: $(printf '%s\n' "$left" | cut -c4- | head -n 5 | tr '\n' ' ')"
  else
    im_bad "$IM_REPO is not a readable git checkout"
  fi
  case "$(git -C "$IM_REPO" config --get remote.origin.url 2>/dev/null || true)" in *://*@*) im_bad "the git address of $IM_REPO holds a user name or a token" ;; esac
  [ -z "$(im_docker_leftovers)" ] || im_bad "Docker has containers or volumes: they would be copied to every server"
  for f in "$IM_STARTED" "$IM_DONE" "$IM_LOG" "$IM_ROOT/etc/tugra/host-facts.json"; do
    [ ! -e "$f" ] || im_bad "${f#"$IM_ROOT"} shows that Tugra was installed here"
  done
  while IFS= read -r h; do
    # Any other file there but the public ones is taken for a private key.
    left="$(find "$h/.ssh" -type f ! -name authorized_keys ! -name 'known_hosts*' ! -name config ! -name '*.pub' 2>/dev/null | head -n 3 | tr '\n' ' ' || true)"
    [ -z "$left" ] || im_bad "private key in ${h#"$IM_ROOT"}/.ssh: ${left//"$IM_ROOT"/}"
    for f in .docker/config.json .netrc .git-credentials .aws .config/gh; do
      if [ -d "$h/$f" ] || [ -s "$h/$f" ]; then im_bad "${h#"$IM_ROOT"}/$f may hold a password or a token"; fi
    done
  done < <(im_homes)
  # A password hash, even of a locked account ("!" in front of it), would be the same on every server. An empty field needs no password.
  left="$(awk -F: '$2 !~ /^[!*]*$/ || $2 == "" {print $1}' "$IM_ROOT/etc/shadow" 2>/dev/null | tr '\n' ' ')" || left="(/etc/shadow could not be read) "
  [ -z "$left" ] || im_bad "a password is set, or none is asked, for: ${left}(remove it with: usermod -p '*' <name>)"
}
# What seal removes.
im_check_sealed() {
  local f h
  for f in "$IM_ROOT/var/lib/docker/engine-id" "$IM_ROOT/etc/docker/key.json" "$IM_ROOT/var/lib/systemd/random-seed" \
           "$IM_ROOT/var/lib/systemd/credential.secret" "$IM_ROOT"/etc/ssh/ssh_host_*; do
    [ ! -e "$f" ] || im_bad "${f#"$IM_ROOT"} is the build server's own"
  done
  case "$(tr -d '[:space:]' < "$IM_ROOT/etc/machine-id" 2>/dev/null || true)" in ""|uninitialized) ;; *) im_bad "/etc/machine-id is set: every server would have the same id" ;; esac
  [ -z "$(find "$IM_ROOT/var/lib/cloud/instances" -mindepth 1 -maxdepth 1 2>/dev/null || true)" ] || im_bad "/var/lib/cloud/instances holds the build server's own data"
  while IFS= read -r h; do
    [ ! -s "$h/.ssh/authorized_keys" ] || im_bad "${h#"$IM_ROOT"}/.ssh/authorized_keys lets its keys into every server"
    for f in .bash_history .zsh_history; do [ ! -s "$h/$f" ] || im_bad "${h#"$IM_ROOT"}/$f shows the commands typed here"; done
  done < <(im_homes)
}
image_check() {
  im_need_root
  IM_BAD=0
  im_check_operator
  im_check_sealed
  if [ "$IM_BAD" = "0" ]; then say "Nothing of the build server is left in the image."; return 0; fi
  printf 'The image is not ready: %s problem(s).\n' "$IM_BAD" >&2
  return 1
}

# --- seal ------------------------------------------------------------------------------------------------------------
image_seal() {
  local yes="${1:-}" answer="" h
  im_need_root
  [ -f "$IM_VERSION_FILE" ] || die "this server was not prepared: run install.sh --prepare-image first"
  # Only a build server: a server where Tugra runs would lose its SSH access and its Docker service.
  [ ! -e "$IM_ENV" ] && [ ! -e "$IM_STARTED" ] && [ ! -e "$IM_DONE" ] || die "Tugra is installed here, so this is not a build server. Nothing was changed."
  im_check_operator
  [ "$IM_BAD" = "0" ] || die "put this right first. Nothing was changed."
  if [ "$yes" != "--yes" ]; then
    printf 'This removes the SSH keys that let you in, the host keys, the machine id, logs and shell history of THIS server.\nYou cannot sign in to it again after this session.\n'
    { [ -r /dev/tty ] && [ -t 1 ]; } || die "nothing was changed: run again with --yes (no terminal to ask on)"
    printf "Type 'seal' to go ahead: " > /dev/tty
    IFS= read -r answer < /dev/tty || answer=""
    [ "$answer" = "seal" ] || die "nothing was changed"
  fi
  # Docker writes its engine id when it starts, so it stays off from here on; its images are what the image is for.
  systemctl stop docker.socket docker.service >/dev/null 2>&1 || true
  # The random seed is written when its service stops, at power-off too: stopped here, it does not come back.
  systemctl stop systemd-random-seed.service >/dev/null 2>&1 || true
  rm -f "$IM_ROOT/var/lib/docker/engine-id" "$IM_ROOT/etc/docker/key.json" "$IM_ROOT/var/lib/systemd/credential.secret" "$IM_ROOT/var/lib/systemd/random-seed"
  rm -f "$IM_ROOT"/etc/ssh/ssh_host_*
  while IFS= read -r h; do rm -f "$h/.ssh/authorized_keys" "$h/.bash_history" "$h/.zsh_history"; done < <(im_homes)
  # An empty file (not a missing one) makes systemd write a new id at the next start.
  : > "$IM_ROOT/etc/machine-id"
  [ -L "$IM_ROOT/var/lib/dbus/machine-id" ] || rm -f "$IM_ROOT/var/lib/dbus/machine-id"
  # Not `cloud-init clean`: it also deletes the provider's own scripts under /var/lib/cloud/scripts.
  rm -rf "$IM_ROOT"/var/lib/cloud/instances/* "$IM_ROOT/var/lib/cloud/instance" "$IM_ROOT"/var/lib/cloud/data/* "$IM_ROOT"/var/lib/cloud/sem/*
  apt-get clean >/dev/null 2>&1 || true
  find "$IM_ROOT/tmp" "$IM_ROOT/var/tmp" -xdev -mindepth 1 -delete 2>/dev/null || true
  rm -rf "$IM_ROOT"/var/log/journal/*
  find "$IM_ROOT/var/log" -type f \( -name '*.gz' -o -name '*.[0-9]' -o -name '*-????????' \) -delete 2>/dev/null || true
  find "$IM_ROOT/var/log" -type f -exec sh -c 'for f; do : > "$f"; done' _ {} + 2>/dev/null || true
  image_check || return 1
  say "Power the server off now and take the snapshot. Do not start it again: it would install Tugra on itself."
  say "A shell writes its history when it closes, so type the first command in every shell that is open here:"
  printf '    unset HISTFILE\n    poweroff\n'
}

# --- first boot ------------------------------------------------------------------------------------------------------
# A default route, not just any address: Docker's own bridge has one before the network is up.
im_network_up() { [ -n "$(ip -4 route show default 2>/dev/null || true)" ]; }
# The service's output goes to the journal; the login message sends the owner to the log, so the reason is there too.
im_boot_die() { printf 'error: %s\n' "$*" >> "$IM_LOG"; die "$@"; }
# A run that did not finish left an .env. Its secrets stay. The address it wrote for the plain http://<ip>/ setup goes, so that the
# installer decides it again as on a first run: with the address this server has now, and with its fallback when port 80 does not come up.
im_forget_address() {
  local tmp
  [ "$(im_env PANEL_IP_ROUTE)" = "1" ] || return 0
  case "$(im_env HUB_PUBLIC_URL)" in http://*) ;; *) return 0 ;; esac
  tmp="$(umask 077; mktemp "$IM_ENV.XXXXXX")" || return 1
  if grep -vE '^(HUB|WEB)_PUBLIC_URL=' "$IM_ENV" > "$tmp" && mv "$tmp" "$IM_ENV"; then return 0; fi
  rm -f "$tmp"; return 1
}
image_first_boot() {
  local version code rc=0 n=0
  im_need_root
  if [ -e "$IM_DONE" ]; then say "Tugra is already installed here."; return 0; fi
  mkdir -p "$IM_STATE" "$IM_ROOT/var/log"
  # Only root can read it: the installer prints the setup code. The code is taken out again afterwards.
  (umask 077; : >> "$IM_LOG"); chmod 0600 "$IM_LOG"
  if [ -e "$IM_ENV" ] && [ ! -e "$IM_STARTED" ]; then
    im_boot_die "$IM_ENV was already in the image, so its secrets are not this server's own. Nothing was started. Delete that file, then run: systemctl start $IM_UNIT"
  fi
  version="$(tr -d '[:space:]' < "$IM_VERSION_FILE" 2>/dev/null || true)"
  # A second run keeps the release the first one wrote: the owner may have finished it by hand and updated since, and a hub never goes back.
  if [ -e "$IM_ENV" ] && [ -n "$(im_env TUGRA_VERSION)" ]; then version="$(im_env TUGRA_VERSION)"; fi
  printf '%s\n' "$version" | grep -Eq "$IM_VERSION_RE" || im_boot_die "$IM_VERSION_FILE does not name a release"
  # The address goes into the panel's configuration, so wait for one instead of installing with "localhost".
  until im_network_up; do
    n=$((n + 1)); [ "$n" -lt "${TUGRA_IMAGE_IP_TRIES:-60}" ] || im_boot_die "this server has no IPv4 route yet"
    sleep 1
  done
  if [ -e "$IM_ENV" ]; then im_forget_address || im_boot_die "could not write $IM_ENV"; fi
  : > "$IM_STARTED"
  say "Installing Tugra $version (log: $IM_LOG)"
  TUGRA_VERSION="$version" "$IM_REPO/scripts/install.sh" >>"$IM_LOG" 2>&1 </dev/null || rc=$?
  code="$(im_env SETUP_CODE)"
  case "$code" in ""|*[!0-9A-Za-z]*) ;; *) sed -i.tmp -f <(printf 's/%s/(run: image.sh info)/g\n' "$code") "$IM_LOG" && rm -f "$IM_LOG.tmp" ;; esac
  chmod 0600 "$IM_LOG"
  [ "$rc" = "0" ] || die "the installation did not finish (code $rc, log: $IM_LOG)"
  : > "$IM_DONE"
  say "Tugra is installed: $(im_env WEB_PUBLIC_URL)"
}

# --- what the owner sees ---------------------------------------------------------------------------------------------
# 0 when the hub says that the owner account exists: the setup code does nothing any more.
im_has_owner() {
  local port; port="$(im_env HUB_PORT)"
  case "$(curl -fsS --max-time 2 "http://127.0.0.1:${port:-3000}/api/v1/instance/status" 2>/dev/null || true)" in *'"initialized":true'*) return 0 ;; esac
  return 1
}
image_info() { # $1 = 1: with the setup code
  local with_code="$1" url code
  if [ ! -e "$IM_DONE" ]; then
    if systemctl is-failed --quiet "$IM_UNIT" 2>/dev/null; then
      printf 'Tugra could not be installed on this server. Log: %s\nTry again: systemctl reset-failed %s; systemctl start %s\n' "$IM_LOG" "$IM_UNIT" "$IM_UNIT"
    else
      printf 'Tugra is being installed on this server. It takes a few minutes. Log: %s\n' "$IM_LOG"
    fi
    return 0
  fi
  [ -f "$IM_ENV" ] || return 0   # uninstalled
  url="$(im_env WEB_PUBLIC_URL)"; code="$(im_env SETUP_CODE)"
  printf 'Tugra panel: %s\n' "$url"
  if [ -z "$code" ] || im_has_owner; then return 0; fi
  if [ "$with_code" = "1" ]; then
    printf 'Setup code:  %s\nOpen the panel and enter it to create the owner account.\n' "$code"
  else
    printf 'No owner yet? Show the setup code with: sudo bash %s/scripts/lib/image.sh info\n' "$IM_REPO"
  fi
  [ "$(im_env TUGRA_STATS)" = "0" ] || printf 'Anonymous usage counts (no names, addresses or secrets) are on: turn them off in Settings.\n'
}

case "${1:-}" in
  prepare)    image_prepare ;;
  seal)       image_seal "${2:-}" ;;
  check)      image_check ;;
  first-boot) image_first_boot ;;
  info)       im_need_root; image_info 1 ;;
  motd)       image_info 0 ;;
  *) die "usage: image.sh prepare | seal [--yes] | check | first-boot | info | motd" ;;
esac
