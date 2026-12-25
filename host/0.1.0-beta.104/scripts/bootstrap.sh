#!/bin/sh
# Tugra one-command installer.
#
#   curl -fsSL https://tugra.io/install | sh
#
# It installs the prerequisites it can (git), clones the repo, and runs
# scripts/install.sh — which installs Docker if missing and brings the stack up,
# so a fresh Linux box goes from nothing to a running Tugra in one command.
#
# Pass installer flags through after `--`, e.g. a TLS domain:
#   curl -fsSL https://tugra.io/install | sh -s -- --domain tugra.example.com
#
# Check a host without changing anything (never installs git, never touches an existing checkout):
#   curl -fsSL https://tugra.io/install | sh -s -- --doctor
#
# By default it installs the newest PUBLISHED release (the highest vX.Y.Z tag; a stable release wins over
# pre-releases, and while there is no stable release yet the newest beta is used) with its prebuilt images.
# --channel stable installs the newest STABLE release instead (it stops if none is published yet; on an existing install
# it never picks a release older than the installed one). --channel beta / auto pick as without the flag. TUGRA_REF and
# TUGRA_VERSION always win over the channel:
#   curl -fsSL https://tugra.io/install | sh -s -- --channel stable
# Pin what you run: TUGRA_REF may be a branch, a tag or a full commit SHA (TUGRA_REF=main installs the
# development branch), and TUGRA_SHA256=<hex> additionally verifies scripts/install.sh before it is executed:
#   curl -fsSL https://tugra.io/install | TUGRA_REF=v0.1.0 TUGRA_SHA256=<hex> sh
#
# A release (the default, or TUGRA_REF=vX.Y.Z) is checked before its installer runs: its compose file and scripts must match the
# list the release signed (host/<version>/HOSTFILES, ed25519). A mismatch, a bad signature or a missing list stops the install.
# A branch or a commit is not checked (it has no signed list); TUGRA_RELEASE_CHECK=0 turns the check off.
#
# Prefer to read before you run (recommended for any root-level installer)? Clone first:
#   git clone https://github.com/SimerayCom/tugra.git && cd tugra && less scripts/install.sh && ./scripts/install.sh
set -eu

REPO_URL="${TUGRA_REPO_URL:-https://github.com/SimerayCom/tugra.git}"
REPO_REF="${TUGRA_REF:-}"
DIR="${TUGRA_DIR:-tugra}"

say() { printf '\033[38;5;179m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

# --- which ref: the newest published release unless TUGRA_REF says otherwise ---
# latest_release: the highest release tag on the remote. Only vMAJOR.MINOR.PATCH[-alpha|beta|rc.N] tags count;
# a stable release sorts above every pre-release of the same version (rank 9 vs 1-3). Pure git + awk, no API.
release_tags() { git ls-remote --tags --refs "$REPO_URL" 'v*' 2>/dev/null | awk '{ sub("^refs/tags/", "", $2); print $2 }'; }
newest_tag() { # the highest release tag on stdin
  awk '
    /^v[0-9]+[.][0-9]+[.][0-9]+(-(alpha|beta|rc)[.][0-9]+)?$/ {
      n = split(substr($0, 2), part, "-"); split(part[1], v, ".")
      rank = 9; num = 0
      if (n > 1) { split(part[2], p, "."); rank = (p[1] == "alpha") ? 1 : (p[1] == "beta") ? 2 : 3; num = p[2] }
      printf "%06d%06d%06d%d%06d %s\n", v[1], v[2], v[3], rank, num, $0
    }' | sort | tail -n 1 | cut -d' ' -f2
}
latest_release() { release_tags | newest_tag; }

# --- --channel (install.sh stores it): checked here, before anything is installed or fetched ---
_channel=""; _channel_set=0; _envfile=".env"; _prev=""
for _a in "$@"; do
  case "$_prev" in --channel) _channel="$_a" ;; --env-file) _envfile="$_a" ;; esac
  case "$_a" in --channel) _channel_set=1; _channel="" ;; --channel=*) _channel_set=1; _channel="${_a#--channel=}" ;; esac
  _prev="$_a"
done
if [ "$_channel_set" = 1 ]; then
  case "$_channel" in stable|beta|auto) ;; *) die "--channel must be one of: stable, beta, auto (got: $_channel). Nothing was changed." ;; esac
fi

# --channel stable: the newest stable release, unless that would be older than what is installed here (the hub's database
# migrations do not go back). Where it cannot be told, the release stays the one a run without the flag would pick.
pick_stable() {
  _stable="$(release_tags | grep -E '^v[0-9]+[.][0-9]+[.][0-9]+$' | newest_tag)"
  case "$_envfile" in /*) _envpath="$_envfile" ;; *) _envpath="$DIR/$_envfile" ;; esac
  if [ ! -f "$_envpath" ]; then # a fresh install
    [ -n "$_stable" ] || die "there is no stable Tugra release yet: use --channel beta or --channel auto, or leave the flag out. Nothing was installed."
    REPO_REF="$_stable"
    return 0
  fi
  _have="v$(grep '^TUGRA_VERSION=' "$_envpath" | head -n 1 | cut -d= -f2- | tr -d "\"' \r")"
  if [ -n "$_stable" ] && [ -n "$(printf '%s\n' "$_have" | newest_tag)" ] \
     && [ "$(printf '%s\n%s\n' "$_have" "$_stable" | newest_tag)" = "$_stable" ]; then
    REPO_REF="$_stable"
  fi
}

# --- --doctor is READ-ONLY: it must not install git, move an existing checkout to another release or clone into ./tugra ---
# The doctor of an installed host runs from the checkout that host already has (./$DIR, or the one the running stack was
# started from), exactly as it is. Only on a host with no checkout at all does it use a throwaway clone of the release,
# deleted afterwards (that host has nothing installed, so there is nothing else to look at).
_doctor=0
for _a in "$@"; do if [ "$_a" = "--doctor" ]; then _doctor=1; fi; done
if [ "$_doctor" = 1 ]; then
  _found=""
  if [ -f "$DIR/scripts/install.sh" ]; then _found="$DIR"
  elif [ -f "$HOME/tugra/scripts/install.sh" ]; then _found="$HOME/tugra"
  elif [ "${TUGRA_DOCTOR_DOCKER_LOOKUP:-1}" != 0 ] && command -v docker >/dev/null 2>&1; then
    # a container started from an app's image has the labels of that image, so the name must be one the stack gives;
    # compose records the directory of the compose file (<checkout>/deploy) on every container it started
    _cid="$(docker ps -a --filter label=com.docker.compose.project=tugra --format '{{.ID}} {{.Names}}' 2>/dev/null | awk '$2 ~ /^tugra[-_](postgres|redis|hub-api|web|agent|tugra-updater)[-_][0-9]+$/ || $2 == "tugra-updater" { print $1 }' | head -n 1 || true)"
    if [ -n "$_cid" ]; then
      _wd="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$_cid" 2>/dev/null || true)"
      if [ -n "$_wd" ] && [ -f "$_wd/../scripts/install.sh" ]; then _found="$(cd "$_wd/.." && pwd)"; fi
    fi
  fi
  if [ -n "$_found" ]; then
    say "Running the doctor from the existing checkout $_found (nothing is fetched or changed) …"
    cd "$_found"
    exec ./scripts/install.sh "$@"
  fi
  command -v git >/dev/null 2>&1 || die "no Tugra checkout was found here and git is not installed (the doctor changes nothing, so it will not install it). Run it from the checkout (./scripts/install.sh --doctor), or install git and re-run."
  if [ -z "$REPO_REF" ]; then
    REPO_REF="$(latest_release)" || REPO_REF=""
    [ -n "$REPO_REF" ] || die "could not find a published Tugra release at $REPO_URL — check your network, or set TUGRA_REF"
  fi
  _tmp="$(mktemp -d "${TMPDIR:-/tmp}/tugra-doctor.XXXXXX")" || die "could not create a temporary directory"
  trap 'rm -rf "$_tmp"' EXIT INT TERM
  say "No Tugra checkout here: running the doctor from a throwaway copy of $REPO_REF (removed afterwards) …"
  git -C "$_tmp" init -q && git -C "$_tmp" remote add origin "$REPO_URL" \
    && git -C "$_tmp" fetch --depth 1 origin "$REPO_REF" >/dev/null 2>&1 \
    && git -C "$_tmp" checkout -q FETCH_HEAD >/dev/null 2>&1 \
    || die "could not fetch $REPO_REF from $REPO_URL — check the ref and your network"
  cd "$_tmp"
  _rc=0
  ./scripts/install.sh "$@" || _rc=$?
  exit "$_rc"
fi

# --- prerequisite: git (needed to fetch the repo; install.sh handles Docker) ---
if ! command -v git >/dev/null 2>&1; then
  say "Installing git…"
  if   command -v apt-get >/dev/null 2>&1; then apt-get update -y >/dev/null 2>&1 && apt-get install -y git >/dev/null 2>&1
  elif command -v dnf     >/dev/null 2>&1; then dnf install -y git >/dev/null 2>&1
  elif command -v yum     >/dev/null 2>&1; then yum install -y git >/dev/null 2>&1
  elif command -v apk     >/dev/null 2>&1; then apk add --no-cache git >/dev/null 2>&1
  elif command -v pacman  >/dev/null 2>&1; then pacman -Sy --noconfirm git >/dev/null 2>&1
  elif command -v zypper  >/dev/null 2>&1; then zypper -n install git >/dev/null 2>&1
  else die "git is required and no supported package manager was found. Install git, then re-run."
  fi
  command -v git >/dev/null 2>&1 || die "git install failed — install it manually, then re-run."
fi

if [ -z "$REPO_REF" ]; then
  say "Looking up the latest Tugra release…"
  REPO_REF="$(latest_release)" || REPO_REF=""
  [ -n "$REPO_REF" ] || die "could not find a published Tugra release at $REPO_URL — check your network, or set TUGRA_REF=main to install the development branch"
  if [ "$_channel" = stable ] && [ -z "${TUGRA_VERSION:-}" ]; then pick_stable; fi
  say "Latest release: $REPO_REF"
fi

# --- fetch (clone fresh, or fast-forward an existing checkout) ---
# is_branch_fetch: after `fetch origin REF`, true when REF is a BRANCH (its remote-tracking ref points at what
# was just fetched). Only then do we create a local branch tracking origin, so `git pull` keeps working;
# a tag or a commit SHA is checked out detached (upgrade by re-running bootstrap with a new TUGRA_REF).
is_branch_fetch() {
  _tip="$(git -C "$DIR" rev-parse -q --verify "refs/remotes/origin/$REPO_REF" 2>/dev/null)" || return 1
  [ "$_tip" = "$(git -C "$DIR" rev-parse -q --verify FETCH_HEAD 2>/dev/null)" ]
}

# Only a repo that has a commit counts as an existing checkout (a half-made `git init` from a failed run does not).
if [ -d "$DIR/.git" ] && git -C "$DIR" rev-parse -q --verify HEAD >/dev/null 2>&1; then
  say "Updating existing checkout in ./$DIR …"
  # Fail loud: refuse to install a STALE checkout when the fetch fails (network / bad TUGRA_REF), instead
  # of swallowing it with `|| true` and silently installing old code.
  git -C "$DIR" fetch --depth 1 origin "$REPO_REF" >/dev/null 2>&1 \
    || die "could not fetch origin/$REPO_REF — check your network or TUGRA_REF; refusing to install a stale checkout"
  # Files the in-app updater replaced with a signed release copy (it records `<sha256>  <path>` for each in
  # .tugra-host-applied) are release-managed, not operator edits: put back any that still match that record, so the
  # fetch can move to the new ref. A file edited AFTER the in-app update no longer matches and is left for the guard below.
  if [ -f "$DIR/.tugra-host-applied" ]; then
    while read -r _rsha _rpath; do
      case "$_rpath" in *..*) continue ;; deploy/docker-compose.yml|scripts/*.sh|scripts/lib/*.sh) ;; *) continue ;; esac
      [ -f "$DIR/$_rpath" ] || continue
      if   command -v sha256sum >/dev/null 2>&1; then _rgot="$(sha256sum "$DIR/$_rpath" | cut -d' ' -f1)"
      elif command -v shasum    >/dev/null 2>&1; then _rgot="$(shasum -a 256 "$DIR/$_rpath" | cut -d' ' -f1)"
      else _rgot=""
      fi
      [ -n "$_rgot" ] && [ "$_rgot" = "$_rsha" ] && git -C "$DIR" checkout -q -- "$_rpath" 2>/dev/null
    done < "$DIR/.tugra-host-applied"
    true
  fi
  # Don't silently discard an operator's local edits (the old `reset --hard` did).
  if git -C "$DIR" rev-parse --verify -q HEAD >/dev/null && ! git -C "$DIR" diff --quiet HEAD 2>/dev/null; then
    die "./$DIR has uncommitted local changes — commit/stash them, or set TUGRA_DIR to a fresh path, then re-run"
  fi
  if is_branch_fetch; then
    git -C "$DIR" checkout -q -B "$REPO_REF" --track "origin/$REPO_REF" >/dev/null 2>&1 \
      || die "could not check out origin/$REPO_REF in ./$DIR"
  else
    git -C "$DIR" checkout -q -B "$REPO_REF" FETCH_HEAD >/dev/null 2>&1 \
      || die "could not check out origin/$REPO_REF in ./$DIR"
  fi
else
  say "Fetching $REPO_URL @ $REPO_REF …"
  # Fetch BY REF (branch, tag or full commit SHA — `clone --branch` rejects a SHA). No fallback to a plain
  # clone: a bad TUGRA_REF must fail loudly, never silently install the default branch.
  _made=0; [ -e "$DIR" ] || _made=1
  _madegit=0; [ -d "$DIR/.git" ] || _madegit=1
  # A half-made checkout must not linger (an unborn .git would wedge the next run): remove what THIS run created.
  fresh_die() {
    if [ "$_made" = 1 ]; then rm -rf "$DIR"; elif [ "$_madegit" = 1 ]; then rm -rf "$DIR/.git"; fi
    die "$@"
  }
  mkdir -p "$DIR" || die "could not create ./$DIR"
  git -C "$DIR" init -q || fresh_die "git init failed in ./$DIR"
  # Idempotent over a leftover .git that already has an origin.
  { git -C "$DIR" remote add origin "$REPO_URL" 2>/dev/null || git -C "$DIR" remote set-url origin "$REPO_URL"; } \
    || fresh_die "could not set remote $REPO_URL"
  git -C "$DIR" fetch --depth 1 origin "$REPO_REF" >/dev/null 2>&1 \
    || fresh_die "could not fetch TUGRA_REF=$REPO_REF from $REPO_URL — check the ref and your network"
  if is_branch_fetch; then
    # A branch: local branch tracking origin/<ref>, so the documented `git pull && ./scripts/install.sh` works.
    git -C "$DIR" checkout -q -B "$REPO_REF" --track "origin/$REPO_REF" >/dev/null 2>&1 \
      || fresh_die "could not check out TUGRA_REF=$REPO_REF in ./$DIR"
  else
    git -C "$DIR" checkout -q FETCH_HEAD >/dev/null 2>&1 \
      || fresh_die "could not check out TUGRA_REF=$REPO_REF in ./$DIR"
  fi
fi

# --- a release: every file it signed must be in the checkout exactly as signed (BEFORE the installer runs as root) ---
# A release publishes, next to versions.json, host/<version>/HOSTFILES: the sha256 of its compose file and every scripts/*.sh and
# scripts/lib/*.sh, signed (ed25519) with the release key below. A release tag fetched here is checked against it: the signature,
# the version it names, and each file's digest. Anything missing or different stops the install. A mirror or a fork with its own
# signed list sets TUGRA_HOSTFILES_URL (the host/ base, https) and TUGRA_PUBLISHER_KEY; TUGRA_RELEASE_CHECK=0 turns the check off.
TUGRA_OFFICIAL_PUBLISHER_KEY="MCowBQYDK2VwAyEA4+vvlIQS9SWHEKc0Fo1UD2ZW+DSl0AJA9hOK5NeiXBE="
rc_sha256() {
  if   command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum    >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else return 1
  fi
}
rc_fetch() { # <url> <dest> <max bytes>: https (or file://, a local copy) only
  case "$1" in
    https://*) if command -v curl >/dev/null 2>&1; then curl -fsSL --proto '=https' --proto-redir '=https' --max-time 60 --max-filesize "$3" -o "$2" "$1" 2>/dev/null
               elif command -v wget >/dev/null 2>&1; then wget -q -T 60 -O "$2" "$1"
               else return 1; fi ;;
    file://*) cp "${1#file://}" "$2" 2>/dev/null ;;
    *) return 1 ;;
  esac
}
rc_verify_sig() { # <file> <sig (base64)> <key (base64 SubjectPublicKeyInfo)> <work dir>
  { printf -- '-----BEGIN PUBLIC KEY-----\n'; printf '%s' "$3" | tr -d '[:space:]' | fold -w 64; printf '\n-----END PUBLIC KEY-----\n'; } > "$4/key.pem"
  tr -d '[:space:]' < "$2" | openssl base64 -d -A > "$4/sig.bin" 2>/dev/null || return 1
  [ "$(wc -c < "$4/sig.bin" | tr -d '[:space:]')" = "64" ] || return 1
  openssl pkeyutl -verify -pubin -inkey "$4/key.pem" -rawin -in "$1" -sigfile "$4/sig.bin" >/dev/null 2>&1
}
verify_release_files() {
  _ver="${REPO_REF#v}"
  _base="${TUGRA_HOSTFILES_URL:-https://simeraycom.github.io/tugra/host}"
  _key="${TUGRA_PUBLISHER_KEY:-$TUGRA_OFFICIAL_PUBLISHER_KEY}"
  command -v openssl >/dev/null 2>&1 || die "openssl is needed to check the release's signature — install it, then re-run (or set TUGRA_RELEASE_CHECK=0)"
  # ed25519 file verification (`pkeyutl -verify -rawin`) needs OpenSSL 3+: RHEL/Rocky/Alma 8, Debian 11 and Ubuntu 20.04 ship 1.1.1, macOS LibreSSL has no -rawin.
  # Say so up front instead of failing as "does not carry a valid signature" — still fail-closed, never a silent skip.
  _ov="$(openssl version 2>/dev/null | head -n 1)"
  case "$_ov" in "OpenSSL "[012].*) _old=1 ;; *) _old=0 ;; esac
  if [ "$_old" = "1" ] || ! openssl pkeyutl -help 2>&1 | grep -q rawin; then
    die "checking the release's signature needs OpenSSL 3 or newer; this host has: ${_ov:-an openssl that cannot verify it} — install a newer OpenSSL, or set TUGRA_RELEASE_CHECK=0 to skip the check (then nothing proves the downloaded installer is the one this release signed, and a tampered download would run as root)"
  fi
  _w="$(mktemp -d "${TMPDIR:-/tmp}/tugra-release.XXXXXX")" || die "could not create a temporary directory"
  rc_fetch "$_base/$_ver/HOSTFILES" "$_w/HOSTFILES" 262144 && rc_fetch "$_base/$_ver/HOSTFILES.sig" "$_w/HOSTFILES.sig" 512 \
    || { rm -rf "$_w"; die "could not download the signed file list of $REPO_REF from $_base/$_ver — refusing to install files nobody can vouch for (TUGRA_RELEASE_CHECK=0 skips this check)"; }
  rc_verify_sig "$_w/HOSTFILES" "$_w/HOSTFILES.sig" "$_key" "$_w" \
    || { rm -rf "$_w"; die "the signed file list of $REPO_REF does not carry a valid signature — refusing to run its installer"; }
  _n=0; _bad=""; _seen=0
  while IFS= read -r _line || [ -n "$_line" ]; do
    _n=$((_n + 1))
    if [ "$_n" -eq 1 ]; then [ "$_line" = "tugra-host-files v1" ] || _bad="$_bad (header)"; continue; fi
    if [ "$_n" -eq 2 ]; then [ "$_line" = "version $_ver" ] || _bad="$_bad (the list is for another version)"; continue; fi
    _sha="${_line%%  *}"; _path="${_line#*  }"
    case "$_sha" in *[!0-9a-f]*|"") _bad="$_bad (line $_n)"; continue ;; esac
    [ "${#_sha}" -eq 64 ] || { _bad="$_bad (line $_n)"; continue; }
    case "$_path" in *..*|/*|"") _bad="$_bad (line $_n)"; continue ;; deploy/docker-compose.yml|scripts/*.sh|scripts/lib/*.sh) ;; *) _bad="$_bad (line $_n)"; continue ;; esac
    _got="$( [ -f "$DIR/$_path" ] && rc_sha256 "$DIR/$_path" || true)"
    [ "$_got" = "$_sha" ] || _bad="$_bad $_path"
    _seen=$((_seen + 1))
  done < "$_w/HOSTFILES"
  rm -rf "$_w"
  [ "$_seen" -ge 1 ] || _bad="$_bad (no files listed)"
  [ -z "$_bad" ] || die "./$DIR does not match the files release $REPO_REF signed:$_bad — refusing to run its installer"
  say "Release $REPO_REF: $_seen files match its signed list"
}
if printf '%s\n' "$REPO_REF" | grep -Eq '^v[0-9]+[.][0-9]+[.][0-9]+(-(alpha|beta|rc)[.][0-9]+)?$'; then
  if [ "${TUGRA_RELEASE_CHECK:-1}" = "0" ]; then
    say "TUGRA_RELEASE_CHECK=0: the files of $REPO_REF are NOT checked against its signed list"
  else
    verify_release_files
  fi
fi

# Optional integrity pin: TUGRA_SHA256=<hex> must equal the sha256 of scripts/install.sh at the fetched ref
# (publish the expected value alongside the release). Mismatch aborts BEFORE the installer runs as root.
if [ -n "${TUGRA_SHA256:-}" ]; then
  if   command -v sha256sum >/dev/null 2>&1; then _got="$(sha256sum "$DIR/scripts/install.sh" | cut -d' ' -f1)"
  elif command -v shasum    >/dev/null 2>&1; then _got="$(shasum -a 256 "$DIR/scripts/install.sh" | cut -d' ' -f1)"
  else die "TUGRA_SHA256 is set but neither sha256sum nor shasum is available"
  fi
  [ "$_got" = "$TUGRA_SHA256" ] || die "scripts/install.sh checksum mismatch (expected $TUGRA_SHA256, got $_got) — refusing to run it"
fi

# --- run the installer (it installs Docker if missing + brings the stack up) ---
# A release tag installs that release's published images (not a local build of the checkout): pin the version
# the installer pulls, unless the operator chose one explicitly.
case "$REPO_REF" in
  v[0-9]*.[0-9]*.[0-9]*) if [ -z "${TUGRA_VERSION:-}" ]; then TUGRA_VERSION="${REPO_REF#v}"; export TUGRA_VERSION; fi ;;
esac
cd "$DIR"
say "Running the installer…"
exec ./scripts/install.sh "$@"
