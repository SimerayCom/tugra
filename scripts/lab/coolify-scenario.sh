#!/usr/bin/env bash
# The parts L17 (in place) and L18 (copy to a second box) share: set the Coolify-shaped estate up, record what it looks like BEFORE the move,
# drive the real guided run, and judge what the moved estate looks like AFTER. Sourced, never executed.
#
# The rule being tested (the owner's, non-negotiable): a move off Coolify keeps EVERYTHING identical unless the owner explicitly chose
# otherwise: database users, passwords and names, env values, ports, hostnames, volumes and their data, the image (exact digest), restart
# policy, healthchecks, limits, certificates, persistent storage. A move never rotates anything. So every judgement below compares the moved
# estate with what the SOURCE credentials and the SOURCE manifest say, never with what Tugra itself would have minted.
# shellcheck shell=bash

CS_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=coolify-box.sh
. "$CS_SELF_DIR/coolify-box.sh"

drv() { node "$CS_SELF_DIR/run-driver.mjs" "$@"; }
mdiff() { node "$CS_SELF_DIR/manifest-diff.mjs" "$@"; }
sha16() { sha256sum | cut -c1-16; }
# the value of KEY in a file of KEY=VALUE lines written by the driver (ids and hashes only)
kvget() { sed -n "s/^$2=//p" "$1" | head -1; }

# cs_dump: what a person needs to see when a scenario fails (every line is an id, a state or a fixed code: no secret is ever in a log here)
cs_dump() {
  local rc=$?
  [ "$rc" -eq 0 ] && return 0
  {
    echo "--- scenario failed (exit $rc) ---"
    if [ -n "${CS_RUN_ID:-}" ]; then echo "--- run events"; drv events "$CS_RUN_ID" 2>&1 | tail -80 || true; fi
    echo "--- docker ps -a (host)"; docker ps -a --format '{{.Names}} {{.Image}} {{.Status}}' 2>&1 | head -60 || true
    for b in ${CS_BOXES:-}; do echo "--- docker ps -a (box $b)"; docker exec "lab-box-$b" docker ps -a --format '{{.Names}} {{.Image}} {{.Status}}' 2>&1 | head -40 || true; done
    echo "--- agent log (host), last 60 lines"; docker logs --tail 60 "$CB_AGENT_NAME" 2>&1 || true
    echo "--- hub log, last 60 lines"; tail -60 "$LAB_DIR/hub.log" 2>&1 || true
    echo "--- coolify-proxy and tugra-proxy"; docker ps -a --filter name=proxy --format '{{.Names}} {{.Status}}' 2>&1 || true
  } >&2
  return "$rc"
}

# cs_boot <box-c-name>: the estate. Box C (docker in docker) holds the Coolify control plane and its own agent, box A (this host) is the worker.
cs_boot() {
  lab_guard_destructive
  lab_load
  lab_need docker node jq curl openssl sha256sum
  [ "$(uname -s)" = Linux ] || lab_die "the in-place scenarios run on a Linux docker host (a CI runner): :80/:443 and /data/coolify must be the host's"
  lab_log "=== $CS_NAME: the Coolify-shaped estate ==="
  trap cs_dump EXIT
  cb_cleanup >/dev/null 2>&1 || true
  # the hand-written lab agent would be a second candidate for "the same machine": it is not part of this estate
  docker stop lab-agent >/dev/null 2>&1 || true
  CS_BOXES="c"
  cb_box_up c
  [ -f "$CB_SPEC" ] || cb_plan "$(cb_worker_ip)"
  cb_enroll c lab-controlplane C
  cb_agent_asserts c
  coolify_worker_up
  cb_enroll host lab-worker W
  cb_agent_asserts host
  cb_agent_canary_loopback host
  cb_control_plane_up c
  cb_load
  # the lab app's log in checks use the app's own container; its image digest is the one the registry holds
  CS_APP_IMAGE_ID="$(docker image inspect -f '{{.Id}}' "${CB_APP_IMAGE}:${CB_APP_TAG}")"
  CS_AGENT_ID_BEFORE="$(docker inspect -f '{{.Id}}' "$CB_AGENT_NAME")"
}

# cs_baseline: what the estate looks like before the move: the manifest of the containers, the data hashes, the served certificate, the
# answers of the app. Everything is a hash or a name.
cs_baseline() {
  local h="${CB_HOSTS%% *}" i
  lab_check "the app answers /health through coolify-proxy over HTTPS (certificate verified against the lab CA)" bash -c "[ \"\$(curl -sS --max-time 15 --resolve '$h:${CB_PORT_HTTPS}:127.0.0.1' --cacert '$CB_DIR/pki/ca.pem' 'https://$h:${CB_PORT_HTTPS}/cgi-bin/health')\" = ok ]"
  lab_check "the app logs in to PostgreSQL with its own env (DATABASE_URL) and writes" bash -c "curl -fsS --max-time 15 --resolve '$h:${CB_PORT_HTTPS}:127.0.0.1' --cacert '$CB_DIR/pki/ca.pem' 'https://$h:${CB_PORT_HTTPS}/cgi-bin/db' | grep -q '^ok count='"
  lab_check "the app logs in to Redis with its own env (REDIS_URL) and writes" bash -c "curl -fsS --max-time 15 --resolve '$h:${CB_PORT_HTTPS}:127.0.0.1' --cacert '$CB_DIR/pki/ca.pem' 'https://$h:${CB_PORT_HTTPS}/cgi-bin/redis' | grep -q '^ok hits='"
  lab_log "baseline: every SOURCE credential logs in over TCP and a wrong password does not"
  cb_logins "container:$CB_APP_CTR" "$CB_APP_CTR"
  i="$(cb_db_index postgres)"
  CS_PG_USER="$(cb_get "dbs.$i.user")"; CS_PG_DB="$(cb_get "dbs.$i.db")"
  cb_pg_hashes "$CB_PG_CTR" "$CS_PG_USER" "$CS_PG_DB" >"$LAB_DIR/cs.pg.m0"
  docker exec "$CB_PG_CTR" psql -U "$CS_PG_USER" -d "$CS_PG_DB" -Atc 'select count(*) from items' >"$LAB_DIR/cs.items.m0"
  cb_cert_serial "$h" >"$LAB_DIR/cs.cert.m0"
  cb_cert_issuer "$h" >"$LAB_DIR/cs.issuer.m0"
  sha256sum "$CB_PROXY_DIR/acme.json" | cut -d' ' -f1 >"$LAB_DIR/cs.acme.m0"
  [ -s "$LAB_DIR/cs.cert.m0" ] || lab_die "coolify-proxy serves no certificate for $h"
  local ctrs=("$CB_PG_CTR" "$CB_REDIS_CTR" "$CB_APP_CTR" coolify-proxy)
  [ -z "${CB_MARIADB_CTR:-}" ] || ctrs+=("$CB_MARIADB_CTR")
  mdiff capture "${ctrs[@]}" >"$LAB_DIR/cs.m0.json"
  docker ps -a --no-trunc --format '{{.Names}} {{.ID}}' | grep -E "^($CB_PG_CTR|$CB_REDIS_CTR|$CB_APP_CTR|coolify-proxy) " | sort >"$LAB_DIR/cs.ids.m0"
  lab_log "baseline recorded (manifest of ${#ctrs[@]} containers, data hashes, certificate serial)"
}

# cs_prepare <kind> [target-server-id]: connect through the control plane's agent, plan, create the campaign (not started). Sets CS_RUN_ID.
cs_prepare() {
  local kind="$1" target="${2:-}" options="${3:-}" f="$LAB_DIR/cs.prepare.env" t="$LAB_DIR/cs.campaign.env"
  drv prepare --team "$TEAM_ID" --read-server "$C_SERVER_ID" --worker-server "$W_SERVER_ID" --coolify-worker lab-srv-worker >"$f"
  lab_check "the plan holds both databases and the app of the worker box" bash -c "grep -q 'ITEMS=.*database' '$f' && grep -q 'ITEMS=.*app' '$f'"
  drv campaign --session "$(kvget "$f" SESSION_ID)" --plan-hash "$(kvget "$f" PLAN_HASH)" --source lab-srv-worker --kind "$kind" ${target:+--target "$target"} \
    --observe-minutes 1 ${options:+--options "$options"} >"$t"
  CS_RUN_ID="$(kvget "$t" RUN_ID)"
  [ -n "$CS_RUN_ID" ] || lab_die "the campaign made no run"
  lab_log "run $CS_RUN_ID created ($kind)"
}

# cs_db_ids: id of the Tugra database of each engine, from the hub (names and ids only)
cs_db_ids() {
  local out; out="$(drv databases "$TEAM_ID")"
  CS_PG_DBID="$(awk '$3 == "POSTGRES" {print $1; exit}' <<<"$out")"
  CS_REDIS_DBID="$(awk '$3 == "REDIS" {print $1; exit}' <<<"$out")"
  [ -n "$CS_PG_DBID" ] || lab_die "the import made no PostgreSQL database in Tugra"
  [ -n "$CS_REDIS_DBID" ] || lab_die "the import made no Redis database in Tugra"
}

# cs_assert_db_records: THE assertion of the live failure. The Tugra record of every database carries the SOURCE credentials: the user and
# database name equal the source container's, and a hash of the password equals the hash of the source password. Today IMPORT mints
# `username null, database <slug>, a fresh password` for every Coolify database, so this fails.
cs_assert_db_records() {
  cs_db_ids
  local i got want
  i="$(cb_db_index postgres)"
  got="$(drv db-creds "$CS_PG_DBID")"
  want="$(cb_get "dbs.$i.user") $(cb_get "dbs.$i.db") $(printf %s "$(cb_get "dbs.$i.password")" | sha256sum | cut -c1-16)"
  lab_check "the Tugra PostgreSQL record carries the SOURCE user, database and password (credentials carried, nothing rotated)" test "$got" = "$want"
  i="$(cb_db_index redis)"
  got="$(drv db-creds "$CS_REDIS_DBID" | awk '{print $3}')"
  want="$(printf %s "$(cb_get "dbs.$i.password")" | sha256sum | cut -c1-16)"
  lab_check "the Tugra Redis record carries the SOURCE password" test "$got" = "$want"
}

# cs_tugra_ctr_of <db-id>: the container Tugra runs a database in
cs_tugra_ctr_of() { printf 'tugra_db_%s' "$1"; }

# cs_moved_app: the container the moved app runs in (the running one that is not Coolify's)
cs_moved_app() {
  local box="${1:-host}"
  cb_dk "$box" ps --filter "ancestor=$CS_APP_IMAGE_ID" --format '{{.Names}}' | grep -v "^$CB_APP_CTR\$" | head -1
}

# cs_app_get <ctr> <path> <regex>: the app, in its own container, answers a CGI path (it logs in to its databases with the env it was started with)
cs_app_get() { cb_docker exec "$1" wget -qO- "http://127.0.0.1:8080$2" | grep "$3" >/dev/null; }
cs_app_resolves() { local h; h="$(cb_app_url_host "$1" DATABASE_URL | cut -d' ' -f1)"; cb_docker exec "$1" getent hosts "$h" >/dev/null; }

# cs_assert_moved <host|b>: the judgement of the moved estate, against the SOURCE: A identity, B logins, D data, C the app. The caller has set
# CS_PG_DBID and CS_REDIS_DBID. `box` is where the moved estate runs.
cs_assert_moved() {
  local box="$1" app pgc rdc want got
  CB_BOX=""; [ "$box" = host ] || CB_BOX="$box"
  app="$(cs_moved_app "$box")"
  [ -n "$app" ] || lab_die "no moved app container is running on $box"
  pgc="$(cs_tugra_ctr_of "$CS_PG_DBID")"; rdc="$(cs_tugra_ctr_of "$CS_REDIS_DBID")"
  lab_check "A. identity: the moved containers differ from the source only by declared, tracked attributes (image, credentials, command, ports, URL shape)" cs_manifest_check "$box" "$app" "$pgc" "$rdc"
  lab_log "B. every SOURCE credential logs in over TCP to the host name the moved app uses; a wrong password is refused"
  cb_logins "container:$app" "$app"
  want="$(cat "$LAB_DIR/cs.pg.m0")"
  got="$(cb_pg_hashes "$pgc" "$CS_PG_USER" "$CS_PG_DB")"
  if [ "$got" = "$want" ]; then
    lab_log "ok: D. data: the roles (with password hashes), schema, ownership, grants and rows are byte-identical to before the move"
  elif [ "${CS_DATA_LANE:-physical}" = logical ] && [ "$(sed -n 's/^dump=//p' <<<"$got")" = "$(sed -n 's/^dump=//p' <<<"$want")" ]; then
    lab_log "FINDING: D. the logical dump lane keeps the rows, schema, ownership and grants but not the role password hashes (recorded to drop by the runbook)"
  else
    lab_die "D. data: the moved database is NOT byte-identical to the source (roles or dump hash differ)"
  fi
  lab_check "C. the app, in its own container, reads and writes PostgreSQL with the env it was started with" cs_app_get "$app" /cgi-bin/db '^ok count='
  lab_check "C. the app reads and writes Redis with its REDIS_URL" cs_app_get "$app" /cgi-bin/redis '^ok hits='
  lab_check "C. the Coolify uuid host name the app was configured with resolves inside the moved app" cs_app_resolves "$app"
  CB_BOX=""
}

# the manifest of the moved containers against the one taken before the move (names mapped); TRACKED lines are printed as FINDINGs
cs_manifest_check() {
  local box="$1" app="$2" pgc="$3" rdc="$4" strict=() dk=docker
  [ "$box" = host ] || dk="docker exec lab-box-$box docker"
  [ "${L17_STRICT_FIDELITY:-0}" != 1 ] || strict=(--strict)
  [ "${L17_STRICT_HOST:-0}" != 1 ] || strict+=(--strict-host)
  mdiff capture --docker "$dk" "$pgc" "$rdc" "$app" >"$LAB_DIR/cs.m1.json"
  local rc=0
  mdiff diff "$LAB_DIR/cs.m0.json" "$LAB_DIR/cs.m1.json" --map "$CB_PG_CTR=$pgc" --map "$CB_REDIS_CTR=$rdc" --map "$CB_APP_CTR=$app" ${strict[@]+"${strict[@]}"} >"$LAB_DIR/cs.diff.txt" || rc=$?
  # the proxy is not a moved container: it is stopped, not recreated. Drop its lines from the report.
  grep -v '^.*coolify-proxy' "$LAB_DIR/cs.diff.txt" | sed 's/^/[manifest] /' >&2 || true
  return "$rc"
}

# cs_assert_certs_and_ports: E. Tugra's proxy owns :80/:443, Coolify's is stopped (never removed, never started on a reboot), its acme.json is untouched, and
# the certificate served on :443 is still Coolify's (the fallback) until a new one is issued.
cs_assert_certs_and_ports() {
  local h="${CB_HOSTS%% *}" now
  lab_check "E. tugra-proxy publishes :80 and :443" bash -c "docker port tugra-proxy | grep -q '^80/tcp' && docker port tugra-proxy | grep -q '^443/tcp'"
  lab_check "E. coolify-proxy still exists, is stopped and will not come back on a reboot (restart policy no)" bash -c "[ \"\$(docker inspect -f '{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}' coolify-proxy)\" = 'false no' ]"
  lab_check "E. Coolify's acme.json is byte-identical to before the move" test "$(sha256sum "$CB_PROXY_DIR/acme.json" | cut -d' ' -f1)" = "$(cat "$LAB_DIR/cs.acme.m0")"
  now="$(cb_cert_serial "$h")"
  if [ "$now" = "$(cat "$LAB_DIR/cs.cert.m0")" ]; then
    lab_log "ok: E. $h still serves Coolify's certificate (the fallback) after the swap"
  else
    lab_log "E. $h serves a NEW certificate (issuer: $(cb_cert_issuer "$h" | cut -c1-80)): the issued half of CUTOVER ran"
  fi
  lab_check "E. the domain answers over HTTPS through tugra-proxy" test "$(cb_curl_code "$h" /cgi-bin/health -k)" = 200
}

# every Coolify database and app container of the source is still the same container (id) and runs
same_containers_running() {
  local n id
  while read -r n id; do
    [ "$n" != coolify-proxy ] || continue
    [ "$(docker inspect -f '{{.Id}} {{.State.Running}}' "$n")" = "$id true" ] || return 1
  done <"$LAB_DIR/cs.ids.m0"
}

# cs_assert_source_stopped_not_removed: every Coolify container of the box is stopped, never removed, same id, restart policy no
cs_assert_source_stopped_not_removed() {
  local n id
  while read -r n id; do
    [ "$n" != coolify-proxy ] || continue
    lab_check "Coolify's $n is stopped, not removed, and is the very same container (id)" bash -c "[ \"\$(docker inspect -f '{{.Id}} {{.State.Running}}' '$n')\" = '$id false' ]"
  done <"$LAB_DIR/cs.ids.m0"
}

# cs_assert_agent_untouched: F. the agent itself did not restart or change during the move
cs_assert_agent_untouched() {
  lab_check "F. the agent container is the same one that was installed (not recreated by the move)" test "$(docker inspect -f '{{.Id}}' "$CB_AGENT_NAME")" = "$CS_AGENT_ID_BEFORE"
  cb_no_host_marker host
  cb_no_host_marker c
}
