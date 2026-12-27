#!/usr/bin/env bash
#
# Build provenance: "was this image built by Tugra's own release workflow?" Sourced by scripts/update.sh after lib/hostfiles.sh.
#
# lib/hostfiles.sh already proves that the PUBLISHER KEY signed the image digests of a release. This is a second, independent proof:
# every published image carries a Sigstore attestation that GitHub's release workflow made while it built the image. It is signed with
# a certificate that lives ten minutes and names the workflow and the tag, and it is written into the public Rekor log. So a stolen
# signing key alone, or write access to the registry alone, does not get an image installed.
#
# Only curl and openssl are needed (what cosign / `gh attestation verify` do, for the one kind of attestation our releases carry):
#   1. the attestation bundle is read from the registry, next to the image (OCI referrers API, or its `sha256-<digest>` fallback tag),
#   2. the certificate chains to the pinned Fulcio root AT THE TIME the log entry was made (the certificate itself has expired since),
#   3. Rekor's signed entry timestamp proves that time, and that the entry is about this certificate, this signature and this payload,
#   4. the certificate's identity is this repository's release workflow, run by GitHub Actions for the tag of this version (or, for a
#      manually dispatched release, for main),
#   5. the certificate's key signed the statement, and the statement is a SLSA provenance of exactly this image and digest.
# Not checked: the certificate's CT timestamp and the log's inclusion proof (the signed entry timestamp is Rekor's own promise of it).
#
# The list of a release's compose file and scripts (HOSTFILES) is proven the same way: the workflow attests it under the name
# tugra-host-files/<version>, and the bundle is published next to the list (pv_check_host_files).
#
# Needs from hostfiles.sh: _hf_json_flat, _hf_flat_get, _hf_hex_or_fail, hf_sha256, hf_version_ok, HF_REL_*.

PV_REPOSITORY="https://github.com/SimerayCom/tugra"
PV_WORKFLOW=".github/workflows/release.yml"
PV_OIDC_ISSUER="https://token.actions.githubusercontent.com"
PV_REGISTRY="ghcr.io"
PV_IMAGE_PREFIX="simeraycom/tugra-"
PV_HOST_FILES="tugra-host-files"
PV_PREDICATE="https://slsa.dev/provenance/v1"
PV_BUNDLE_TYPE="application/vnd.dev.sigstore.bundle"
PV_PAYLOAD_TYPE="application/vnd.in-toto+json"
PV_MAX_BYTES=262144
PV_MAX_BUNDLES=8

# Sigstore's public trust root (https://github.com/sigstore/root-signing, targets/trusted_root.json). Pinned on purpose: a trust root that is
# downloaded together with what it has to prove proves nothing. The release workflow runs this file against the images it just built
# before it announces them, so a root that changed is noticed there and not on the servers (docs/RELEASING.md).
PV_FULCIO_ROOT="MIIB9zCCAXygAwIBAgIUALZNAPFdxHPwjeDloDwyYChAO/4wCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMTEwMDcxMzU2NTlaFw0zMTEwMDUxMzU2NThaMCoxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjERMA8GA1UEAxMIc2lnc3RvcmUwdjAQBgcqhkjOPQIBBgUrgQQAIgNiAAT7XeFT4rb3PQGwS4IajtLk3/OlnpgangaBclYpsYBr5i+4ynB07ceb3LP0OIOZdxexX69c5iVuyJRQ+Hz05yi+UF3uBWAlHpiS5sh0+H2GHE7SXrk1EC5m1Tr19L9gg92jYzBhMA4GA1UdDwEB/wQEAwIBBjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBRYwB5fkUWlZql6zJChkyLQKsXF+jAfBgNVHSMEGDAWgBRYwB5fkUWlZql6zJChkyLQKsXF+jAKBggqhkjOPQQDAwNpADBmAjEAj1nHeXZp+13NWBNa+EDsDP8G1WWg1tCMWP/WHPqpaVo0jhsweNFZgSs0eE7wYI4qAjEA2WB9ot98sIkoF3vZYdd3/VtWB5b9TNMea7Ix/stJ5TfcLLeABLE4BNJOsQ4vnBHJ"
PV_FULCIO_INTERMEDIATE="MIICGjCCAaGgAwIBAgIUALnViVfnU0brJasmRkHrn/UnfaQwCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMjA0MTMyMDA2MTVaFw0zMTEwMDUxMzU2NThaMDcxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjEeMBwGA1UEAxMVc2lnc3RvcmUtaW50ZXJtZWRpYXRlMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYpAd9HP1vBBH1U5CV77LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3tHSaexLcYpSASr1kS0N/RgBJz/9jWCiXno3sweTAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUHAwMwEgYDVR0TAQH/BAgwBgEB/wIBADAdBgNVHQ4EFgQU39Ppz1YkEZb5qNjpKFWixi4YZD8wHwYDVR0jBBgwFoAUWMAeX5FFpWapesyQoZMi0CrFxfowCgYIKoZIzj0EAwMDZwAwZAIwPCsQK4DYiZYDPIaDi5HFKnfxXx6ASSVmERfsynYBiX2X6SJRnZU84/9DZdnFvvxmAjBOt6QpBlc4J/0DxvkTCqpclvziL6BCCPnjdlIB3Pu3BxsPmygUY7Ii2zbdCdliiow="
PV_REKOR_KEY="MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2G2Y+2tabdTV5BcGiBIx0a9fAFwrkBbmLSGtks4L3qX6yYY0zufBnhC8Ur/iy55GhWP/9A/bY2LhC30M9+RYtw=="
PV_REKOR_LOG_ID="c0d23d6ad406973f9559f3ba2d1ca01f84147d8ffc5b8445c224f98b9591801d"   # sha256 of that key

PV_ERROR=""   # operator-facing reason when a pv_check_* function returns 1

_pv_pem() { # <label> <base64 DER>
  printf -- '-----BEGIN %s-----\n' "$1"; printf '%s' "$2" | fold -w 64; printf '\n-----END %s-----\n' "$1"
}
_pv_b64() { printf '%s' "$1" | openssl base64 -d -A > "$2" 2>/dev/null && [ -s "$2" ]; } # <base64> <file>
_pv_num_ok() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "${#1}" -le 18 ]; }

# _pv_get <url> <dest> [<Accept header>]: https only, bounded. 0 ok, 1 not reachable, 2 the server says there is no such thing (404).
_pv_token=""
_pv_get() {
  local url="$1" dest="$2" code size
  set -- --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 60 \
    --max-filesize "$PV_MAX_BYTES" --write-out '%{http_code}' ${3:+-H "Accept: $3"} ${_pv_token:+-H "Authorization: Bearer $_pv_token"} --output "$dest" "$url"
  code="$(curl "$@" 2>/dev/null)" || return 1
  case "$code" in 200) ;; 404) return 2 ;; *) return 1 ;; esac
  size="$(wc -c < "$dest" 2>/dev/null | tr -d '[:space:]')"
  _pv_num_ok "$size" && [ "$size" -gt 0 ] && [ "$size" -le "$PV_MAX_BYTES" ]
}

# The registry hands out a pull token for a public image to anyone; nothing of this install is sent.
_pv_login() { # <image path> <work dir>
  local flat
  _pv_token=""
  _pv_get "https://$PV_REGISTRY/token?service=$PV_REGISTRY&scope=repository:$1:pull" "$2/token" || return 1
  flat="$(_hf_json_flat "$2/token")" || return 1
  _pv_token="$(_hf_flat_get "$flat" token)"
  case "$_pv_token" in ''|*[!A-Za-z0-9._~+/=-]*) _pv_token=""; return 1 ;; esac
}

# _pv_bundles <image path> <digest> <work dir>: download the image's Sigstore bundles as <work>/bundle.<n>.
# 0 = at least one, 1 = the registry could not be read, 2 = the image has none.
_pv_bundles() {
  local base="https://$PV_REGISTRY/v2/$1" digest="$2" work="$3" index="application/vnd.oci.image.index.v1+json" rc flat i=0 n=0 type ref layer
  rc=0; _pv_get "$base/referrers/sha256:$digest" "$work/refs" "$index" || rc=$?
  if [ "$rc" -eq 2 ]; then rc=0; _pv_get "$base/manifests/sha256-$digest" "$work/refs" "$index" || rc=$?; fi
  [ "$rc" -eq 0 ] || return "$rc"
  flat="$(_hf_json_flat "$work/refs")" || return 1
  while [ "$n" -lt "$PV_MAX_BUNDLES" ] && [ "$i" -lt 64 ]; do
    ref="$(_hf_flat_get "$flat" manifests "$i" digest)"; type="$(_hf_flat_get "$flat" manifests "$i" artifactType)"; i=$((i + 1))
    [ -n "$ref" ] || break
    case "$type" in "$PV_BUNDLE_TYPE"*) ;; *) continue ;; esac
    _pv_ref_ok "$ref" || continue
    _pv_get "$base/manifests/$ref" "$work/manifest" "application/vnd.oci.image.manifest.v1+json" || return 1
    layer="$(_hf_flat_get "$(_hf_json_flat "$work/manifest")" layers 0 digest)"
    _pv_ref_ok "$layer" || continue
    _pv_get "$base/blobs/$layer" "$work/bundle.$n" || return 1
    n=$((n + 1))
  done
  [ "$n" -gt 0 ] || return 2
}
_pv_ref_ok() { local re='^sha256:[0-9a-f]{64}$'; [[ "$1" =~ $re ]]; }

# pv_verify_bundle <bundle file> <image name (ghcr.io/…)> <digest> <version>: offline. 0 = proven; 1 = PV_ERROR says what is wrong.
pv_verify_bundle() {
  local work rc=0
  work="$(mktemp -d)" || { PV_ERROR="no temporary folder"; return 1; }
  _pv_verify "$work" "$@" || rc=1
  rm -rf "$work"
  return "$rc"
}
_pv_verify() {
  local w="$1" bundle="$2" image="$3" digest="$4" version="$5" flat entry stmt body cert sig payload at index san issuer
  PV_ERROR="it is not an attestation this check understands"
  flat="$(_hf_json_flat "$bundle" 2>/dev/null)" || return 1
  _pv_entry() { _hf_flat_get "$flat" verificationMaterial tlogEntries 0 "$@"; }
  cert="$(_hf_flat_get "$flat" verificationMaterial certificate rawBytes)"
  [ -n "$cert" ] || cert="$(_hf_flat_get "$flat" verificationMaterial x509CertificateChain certificates 0 rawBytes)"
  payload="$(_hf_flat_get "$flat" dsseEnvelope payload)"; sig="$(_hf_flat_get "$flat" dsseEnvelope signatures 0 sig)"
  at="$(_pv_entry integratedTime)"; index="$(_pv_entry logIndex)"; body="$(_pv_entry canonicalizedBody)"
  [ "$(_hf_flat_get "$flat" dsseEnvelope payloadType)" = "$PV_PAYLOAD_TYPE" ] && _pv_num_ok "$at" && _pv_num_ok "$index" || return 1
  _pv_b64 "$cert" "$w/leaf.der" && _pv_b64 "$payload" "$w/payload" && _pv_b64 "$sig" "$w/sig" && _pv_b64 "$body" "$w/body" \
    && _pv_b64 "$(_pv_entry inclusionPromise signedEntryTimestamp)" "$w/set" || return 1
  openssl x509 -inform DER -in "$w/leaf.der" -out "$w/leaf.pem" 2>/dev/null && openssl x509 -in "$w/leaf.pem" -noout -pubkey > "$w/leaf.pub" 2>/dev/null || return 1
  _pv_pem CERTIFICATE "$PV_FULCIO_ROOT" > "$w/root.pem"; _pv_pem CERTIFICATE "$PV_FULCIO_INTERMEDIATE" > "$w/inter.pem"; _pv_pem "PUBLIC KEY" "$PV_REKOR_KEY" > "$w/rekor.pub"

  # Rekor signs the RFC 8785 form of these four fields; the body goes in exactly as it came.
  PV_ERROR="the transparency log's signature does not verify"
  printf '{"body":"%s","integratedTime":%s,"logID":"%s","logIndex":%s}' "$body" "$at" "$PV_REKOR_LOG_ID" "$index" > "$w/entry"
  openssl dgst -sha256 -verify "$w/rekor.pub" -signature "$w/set" "$w/entry" >/dev/null 2>&1 || return 1

  PV_ERROR="its certificate was not issued by Sigstore"
  openssl verify -no-CApath -no-CAstore -attime "$at" -CAfile "$w/root.pem" -untrusted "$w/inter.pem" -purpose any "$w/leaf.pem" >/dev/null 2>&1 || return 1

  PV_ERROR="the transparency log entry is about something else"
  body="$(_hf_json_flat "$w/body" 2>/dev/null)" || return 1
  [ "$(_hf_flat_get "$body" kind)" = "dsse" ] && [ "$(_hf_flat_get "$body" spec payloadHash algorithm)" = "sha256" ] \
    && [ "$(_hf_flat_get "$body" spec payloadHash value)" = "$(hf_sha256 "$w/payload")" ] \
    && [ "$(_hf_flat_get "$body" spec signatures 0 signature)" = "$sig" ] || return 1
  _pv_b64 "$(_hf_flat_get "$body" spec signatures 0 verifier)" "$w/logged.pem" && openssl x509 -in "$w/logged.pem" -outform DER -out "$w/logged.der" 2>/dev/null \
    && cmp -s "$w/logged.der" "$w/leaf.der" || return 1

  PV_ERROR="its signature does not verify"
  { printf 'DSSEv1 %s %s %s ' "${#PV_PAYLOAD_TYPE}" "$PV_PAYLOAD_TYPE" "$(wc -c < "$w/payload" | tr -d '[:space:]')"; cat "$w/payload"; } > "$w/pae"
  openssl dgst -sha256 -verify "$w/leaf.pub" -signature "$w/sig" "$w/pae" >/dev/null 2>&1 || return 1

  san="$(openssl x509 -in "$w/leaf.pem" -noout -ext subjectAltName 2>/dev/null | sed -n '2,$p' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  PV_ERROR="it was made by ${san#URI:}, not by Tugra's release workflow for $version"
  case "$san" in
    "URI:$PV_REPOSITORY/$PV_WORKFLOW@refs/tags/v$version"|"URI:$PV_REPOSITORY/$PV_WORKFLOW@refs/heads/main") ;;
    *) return 1 ;;
  esac
  # Fulcio's "issuer" extension: who vouched for that identity. GitHub Actions, and nobody else, may name a workflow of ours.
  issuer="$(openssl x509 -in "$w/leaf.pem" -noout -text 2>/dev/null | awk 'hit { gsub(/^[ \t]+|[ \t\r]+$/, ""); print; exit } /1\.3\.6\.1\.4\.1\.57264\.1\.1: *$/ { hit = 1 }')"
  PV_ERROR="its certificate does not come from GitHub Actions"
  [ "$issuer" = "$PV_OIDC_ISSUER" ] || return 1

  PV_ERROR="it describes another image"
  stmt="$(_hf_json_flat "$w/payload" 2>/dev/null)" || return 1
  [ "$(_hf_flat_get "$stmt" _type)" = "https://in-toto.io/Statement/v1" ] && [ "$(_hf_flat_get "$stmt" predicateType)" = "$PV_PREDICATE" ] \
    && [ "$(_hf_flat_get "$stmt" subject 0 name)" = "$image" ] && [ "$(_hf_flat_get "$stmt" subject 0 digest sha256)" = "$digest" ] || return 1
  PV_ERROR=""
}

# pv_check_image <hub|web|updater|agent> <index digest> <version>: 0 = built by our release workflow, 1 = PV_ERROR says why not.
pv_check_image() {
  local name="$1" digest="$2" version="$3" path="$PV_IMAGE_PREFIX$1" work f rc=0 why=""
  PV_ERROR=""
  _hf_hex_or_fail "$digest" && [ -n "$digest" ] && hf_version_ok "$version" || { PV_ERROR="the $name image has no digest to check"; return 1; }
  command -v curl >/dev/null 2>&1 || { PV_ERROR="this updater image has no curl — run git pull && ./scripts/install.sh once to refresh it"; return 1; }
  work="$(mktemp -d)" || { PV_ERROR="no temporary folder"; return 1; }
  if _pv_login "$path" "$work"; then _pv_bundles "$path" "$digest" "$work" || rc=$?; else rc=1; fi
  case "$rc" in
    0)
      rc=1
      for f in "$work"/bundle.*; do
        if pv_verify_bundle "$f" "$PV_REGISTRY/$path" "$digest" "$version"; then rc=0; break; fi
        why="$PV_ERROR"
      done
      [ "$rc" -eq 0 ] || PV_ERROR="the build attestation of the $name image is not good: $why" ;;
    2) rc=1; PV_ERROR="the $name image has no build attestation" ;;
    *) rc=1; PV_ERROR="could not download the build attestation of the $name image from $PV_REGISTRY" ;;
  esac
  rm -rf "$work"
  return "$rc"
}

# pv_check_host_files <HOSTFILES> <bundle file> <version>: offline. 0 = this very list was made by our release workflow for <version>.
pv_check_host_files() {
  local digest
  PV_ERROR="there is no list of the release's compose file and scripts to check"
  hf_version_ok "$3" && digest="$(hf_sha256 "$1")" && [ -n "$digest" ] || return 1
  pv_verify_bundle "$2" "$PV_HOST_FILES/$3" "$digest" "$3" && return 0
  PV_ERROR="the build attestation of the release's compose file and scripts is not good: ${PV_ERROR/another image/other files}"
  return 1
}

# The agent is pulled by its per-platform digest while the attestation is about the index: the index, fetched by its own digest, must list them.
_pv_check_agent_platforms() { # <index digest> <platform digest…>
  local index="$1" work flat d rc=0; shift
  work="$(mktemp -d)" || { PV_ERROR="no temporary folder"; return 1; }
  if _pv_login "${PV_IMAGE_PREFIX}agent" "$work" && _pv_get "https://$PV_REGISTRY/v2/${PV_IMAGE_PREFIX}agent/manifests/sha256:$index" "$work/index" "application/vnd.oci.image.index.v1+json"; then
    if [ "$(hf_sha256 "$work/index")" = "$index" ] && flat="$(_hf_json_flat "$work/index")"; then
      for d in "$@"; do
        [ -n "$d" ] || continue
        case "$flat" in *$'\tdigest\tsha256:'"$d"*) ;; *) rc=1; PV_ERROR="the agent image for this release is not part of the attested one" ;; esac
      done
    else rc=1; PV_ERROR="the registry's agent image is not the attested one"
    fi
  else rc=1; PV_ERROR="could not read the agent image's platforms from $PV_REGISTRY"
  fi
  rm -rf "$work"
  return "$rc"
}

# pv_check_release <version>: every image hf_signed_release just loaded into HF_REL_*. An image the signed entry does not name is not pulled either.
pv_check_release() {
  local version="$1"
  pv_check_image hub "$HF_REL_HUB" "$version" && pv_check_image web "$HF_REL_WEB" "$version" || return 1
  if [ -n "$HF_REL_UPDATER" ]; then pv_check_image updater "$HF_REL_UPDATER" "$version" || return 1; fi
  if [ -n "$HF_REL_AGENT_AMD64$HF_REL_AGENT_ARM64" ]; then
    pv_check_image agent "$HF_REL_AGENT" "$version" && _pv_check_agent_platforms "$HF_REL_AGENT" "$HF_REL_AGENT_AMD64" "$HF_REL_AGENT_ARM64" || return 1
  fi
}
