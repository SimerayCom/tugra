#!/usr/bin/env bash
#
# Consistency check of the install, sourced where the stack is about to be changed on behalf of a release (the detached
# refresh helper runs it under the host stack lock, right before it applies host files or recreates anything): the release
# the hub is serving, the compose project and the images it names for EVERY required service, and the .env must all be the
# SAME release. If rollback or a half-finished update left .env on another release than the one serving, a `compose up`
# would pull the services onto that other release - so nothing is changed and the reason is printed.
#
#   stackcheck_verify <repo dir> <compose project> <release version>
#     0  consistent
#     1  not consistent or not checkable: prints `TUGRA_STEP error=stack-mismatch:<what>` (env | project | compose | images | hub)
#        and changes nothing. A compose model that does not resolve, or an image list that is empty, is a FAILURE (never a pass).
#
# Needs docker + the compose plugin and the checkout at <repo dir> (a host path the caller mounted at the same path).

_stackcheck_compose() {
  local repo="$1"; shift
  docker compose --profile updater --project-directory "$repo/deploy" --env-file "$repo/.env" -f "$repo/deploy/docker-compose.yml" "$@"
}

# The `image:` the resolved model gives <service> (stdin: `compose config` YAML).
_stackcheck_image_of() {
  awk -v svc="$1" '
    /^services:/ { in_s=1; next }
    /^[A-Za-z]/ { in_s=0 }
    in_s && /^  [A-Za-z0-9_.-]+:[[:space:]]*$/ { cur=$1; sub(":", "", cur); next }
    in_s && cur==svc && /^    image:/ { sub(/^    image:[[:space:]]*/, ""); gsub(/"/, ""); print; exit }
  '
}

stackcheck_verify() {
  local repo="${1%/}" project="$2" version="${3#v}" envv cfg name svc img tag cid have imgs
  envv="$(grep '^TUGRA_VERSION=' "$repo/.env" 2>/dev/null | head -n1 | cut -d= -f2- | tr -d "\"'[:space:]")"
  if [ "${envv#v}" != "$version" ]; then echo "TUGRA_STEP error=stack-mismatch:env"; return 1; fi

  # The compose model must resolve at all.
  cfg="$(_stackcheck_compose "$repo" config 2>/dev/null)" || cfg=""
  if [ -z "$cfg" ]; then echo "TUGRA_STEP error=stack-mismatch:compose"; return 1; fi
  name="$(printf '%s\n' "$cfg" | sed -n 's/^name:[[:space:]]*//p' | head -n1 | tr -d '[:space:]"')"
  if [ "$name" != "$project" ]; then echo "TUGRA_STEP error=stack-mismatch:project"; return 1; fi
  # `config --images` is a second, independent reading of the same model: its EXIT STATUS must be success and it must list
  # something (partial output of a failing command counts for nothing).
  imgs="$(_stackcheck_compose "$repo" config --images 2>/dev/null)" || imgs=""
  if [ -z "$imgs" ]; then echo "TUGRA_STEP error=stack-mismatch:compose"; return 1; fi

  # EVERY required service names an image of this release (a digest pin after the tag is fine; the repository may be a mirror).
  for svc in hub-api web tugra-updater agent; do
    img="$(printf '%s\n' "$cfg" | _stackcheck_image_of "$svc")"
    tag="${img##*/}"; tag="${tag#*:}"; tag="${tag%%@*}"
    if [ -z "$img" ] || [ "$tag" = "${img##*/}" ] || [ "${tag#v}" != "$version" ]; then echo "TUGRA_STEP error=stack-mismatch:images"; return 1; fi
  done

  # The hub that is serving right now runs this release.
  # (a container started from an app's image has the labels of that image: the name says whether it is the hub)
  cid="$(docker ps --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=hub-api" --format '{{.ID}} {{.Names}}' | awk -v own="^([0-9a-f]+_)?${project}[-_]hub-api[-_][0-9]+$" '$2 ~ own { print $1 }' | head -n1)"
  have="$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$cid" 2>/dev/null | tr -d '[:space:]')"
  if [ -z "$cid" ] || [ "${have#v}" != "$version" ]; then echo "TUGRA_STEP error=stack-mismatch:hub"; return 1; fi
  return 0
}
