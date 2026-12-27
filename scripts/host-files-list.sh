#!/usr/bin/env bash
#
# Prints the host files list of a release (HOSTFILES: the sha256 of the compose file and of every installer/updater script) for the
# commit this script is in. The release workflow makes the build attestation of the list from this, in a job that installs no
# dependency; scripts/sign-host-files.mjs builds the copy that is signed and published, and the two must be the same bytes
# (release-workflow.spec.ts compares them, and so does the release before it publishes). Format: apps/hub-api/src/update/host-files.ts.
#
#   bash scripts/host-files-list.sh 1.2.3 > HOSTFILES
set -euo pipefail

version="${1:-}"
version_re='^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$'
[[ "$version" =~ $version_re ]] || { printf 'host-files-list: need a release version\n' >&2; exit 1; }
cd "$(dirname "${BASH_SOURCE[0]}")/.."

files=(deploy/docker-compose.yml scripts/install.sh scripts/update.sh scripts/bootstrap.sh scripts/hub-migrate.sh scripts/lib/*.sh)

printf 'tugra-host-files v1\nversion %s\n' "$version"
printf '%s\n' "${files[@]}" | LC_ALL=C sort | while IFS= read -r f; do
  sha="$(sha256sum < "$f")"
  printf '%s  %s\n' "${sha%% *}" "$f"
done
