#!/usr/bin/env bash
#
# Consistency check of the install, sourced where the stack is about to be changed on behalf of a release (the hub's
# refresh script runs it in the release's updater image, and the detached refresh helper runs it again just before it
# recreates anything): the release the hub is serving, the compose project and the images it names, and the .env must all
# be the SAME release. If rollback or a half-finished update left .env on another release than the one serving, a
# `compose up` would pull the services onto that other release - so nothing is changed and the reason is printed.
#
#   stackcheck_verify <repo dir> <compose project> <release version>
#     0  consistent
#     1  not consistent: prints `TUGRA_STEP error=stack-mismatch:<what>` (env | project | images | hub) and changes nothing
#
# Needs docker + the compose plugin and the checkout at <repo dir> (a host path the caller mounted at the same path).

_stackcheck_compose() {
  local repo="$1"; shift
  docker compose --profile updater --project-directory "$repo/deploy" --env-file "$repo/.env" -f "$repo/deploy/docker-compose.yml" "$@"
}

stackcheck_verify() {
  local repo="${1%/}" project="$2" version="${3#v}" envv name img tag
  envv="$(grep '^TUGRA_VERSION=' "$repo/.env" 2>/dev/null | head -n1 | cut -d= -f2- | tr -d '[:space:]')"
  if [ "${envv#v}" != "$version" ]; then echo "TUGRA_STEP error=stack-mismatch:env"; return 1; fi

  name="$(_stackcheck_compose "$repo" config 2>/dev/null | sed -n 's/^name:[[:space:]]*//p' | head -n1 | tr -d '[:space:]"')"
  if [ "$name" != "$project" ]; then echo "TUGRA_STEP error=stack-mismatch:project"; return 1; fi

  # Every Tugra release image the compose file resolves to must be this release (a digest pin after the tag is fine).
  while IFS= read -r img; do
    case "$img" in
      */tugra-hub:*|*/tugra-web:*|*/tugra-agent:*|*/tugra-updater:*)
        tag="${img##*/}"; tag="${tag#*:}"; tag="${tag%%@*}"
        if [ "${tag#v}" != "$version" ]; then echo "TUGRA_STEP error=stack-mismatch:images"; return 1; fi
        ;;
    esac
  done <<EOF_IMAGES
$(_stackcheck_compose "$repo" config --images 2>/dev/null)
EOF_IMAGES

  # The hub that is serving right now runs this release.
  local cid have
  cid="$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=hub-api" | head -n1)"
  have="$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$cid" 2>/dev/null | tr -d '[:space:]')"
  if [ -z "$cid" ] || [ "${have#v}" != "$version" ]; then echo "TUGRA_STEP error=stack-mismatch:hub"; return 1; fi
  return 0
}
