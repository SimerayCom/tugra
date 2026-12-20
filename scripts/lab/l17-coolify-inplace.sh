#!/usr/bin/env bash
# L17: a real-Coolify-shaped IN-PLACE takeover, end to end, on one box, through the guided run (the first scenario of the lab that runs it).
#
# What it is: the worker box (this host) runs exactly what a Coolify server runs: `coolify-proxy` (Traefik on :80/:443 with an acme.json
# that holds a certificate), a PostgreSQL and a Redis named by their uuid, each with its OWN random user, database and passwords (plus a second
# role), a limit, a healthcheck, a published port and a volume, and an app whose DATABASE_URL and REDIS_URL point at them by the uuid host. The
# Coolify control plane (`coolify`, `coolify-db`) runs on a second docker daemon (a docker-in-docker box), because the takeover refuses a box that
# runs it. The Tugra agents are installed by the REAL installer line and run on Docker's default bridge, as in production. The run is created
# through the REST API from what the hub reads out of that Coolify (no seeded import result): PREFLIGHT, IMPORT, REMAP_ENV, DEPLOY_DARK,
# VERIFY (approved), CUTOVER (the proxy swap, the databases started by Tugra on Coolify's data), then the judgement: the SOURCE credentials log in
# over TCP (and a wrong password does not), the app logs in with its own env, the data is byte-identical, nothing was rotated, the certificate
# and ports are as they should be, Coolify's containers are stopped and not removed. Then the one click back (give back).
#
# It fails today on exactly the live failure: IMPORT mints `username null, database <slug>, a fresh password` for a Coolify database (the Tugra
# record is asserted against the source), and CUTOVER then starts Tugra's container with a role that does not exist in Coolify's data. It also
# fails on any hub script that assumes it runs on the host (it runs inside the agent container: TUGRA_HOST_UNAVAILABLE, /data/coolify, 127.0.0.1).
#
# What a runner cannot prove: a Let's Encrypt certificate cannot be issued here, so the `issued` half of CUTOVER ends `cutover.inplace-certs-pending`
# after the swap, the domain checks and the databases passed. That outcome is accepted and printed as a FINDING (R-ACME: the product has no ACME
# test CA hook yet); every other CUTOVER failure fails the scenario. When CUTOVER does pass, OBSERVE and FINALIZE are driven too.
#
# L17_FAULT:
#   none (default)
#   retry-after-upgrade  the LIVE situation: run the previous release (L17_OLD_REF, default the release before HEAD) to the CUTOVER failure it
#                        has today, restart the hub on THIS build against the same hub database, press "Try again" on CUTOVER, and require success
#                        with no other action
#   hub-kill             SIGKILL the hub while CUTOVER runs, start it again, the run must recover without a data change
#   agent-restart        restart the agent container while CUTOVER runs, same expectation
# L17_PW_SPECIAL=1       passwords with characters a URL must percent-encode (@ : / ? # %)
# L17_ENGINES=pg,redis,mariadb  adds a MariaDB: its Tugra record, login, data hash, manifest and give back are judged like the others. The separate
#                        root password of the source is a decided FINDING (Tugra uses one password for the user and root, the importer records it);
#                        L17_STRICT_FIDELITY=1 makes it a failure
# L17_STRICT_FIDELITY=1  every TRACKED difference of the manifest fails (the restart policy, healthcheck, limits, labels, network, aliases, mounts,
#                        the command line and env var that mirror a carried password, the MariaDB root password), except the container's own name
# L17_STRICT_HOST=1      the host name inside a connection URL must be unchanged too (the workflow's `strict` input sets both)
set -euo pipefail
# shellcheck source=coolify-scenario.sh
. "$(dirname "${BASH_SOURCE[0]}")/coolify-scenario.sh"

CS_NAME=l17
FAULT="${L17_FAULT:-none}"
CB_ENGINES="${L17_ENGINES:-pg,redis}"
export CB_ENGINES
cs_boot
cs_baseline
H="${CB_HOSTS%% *}"

# ---- the previous release, for the upgrade-then-retry scenario --------------------------------------------------------------------
if [ "$FAULT" = retry-after-upgrade ]; then
  OLD_REF="${L17_OLD_REF:-$(git -C "$LAB_ROOT" describe --tags --abbrev=0 HEAD^ 2>/dev/null || true)}"
  [ -n "$OLD_REF" ] || lab_die "retry-after-upgrade needs L17_OLD_REF or a git history with a release tag before HEAD (check out with fetch-depth: 0)"
  OLD_DIR="$LAB_DIR/old-release"
  lab_log "building the previous release $OLD_REF in $OLD_DIR"
  rm -rf "$OLD_DIR"; git -C "$LAB_ROOT" worktree prune; git -C "$LAB_ROOT" worktree add --detach "$OLD_DIR" "$OLD_REF" >/dev/null
  (cd "$OLD_DIR" && pnpm install --frozen-lockfile >"$LAB_DIR/old-build.log" 2>&1 && pnpm --filter @tugra/shared build >>"$LAB_DIR/old-build.log" 2>&1 &&
    (cd apps/hub-api && npx prisma generate >>"$LAB_DIR/old-build.log" 2>&1 && pnpm build >>"$LAB_DIR/old-build.log" 2>&1)) ||
    { tail -30 "$LAB_DIR/old-build.log" >&2; lab_die "could not build the previous release $OLD_REF"; }
  "$LAB_SELF_DIR/hub.sh" restart --root "$OLD_DIR"
  lab_log "the hub now runs $OLD_REF (the release a customer is on)"
  lab_wait 120 "the agents to reconnect to the old hub" bash -c "[ \"\$(node '$LAB_SELF_DIR/seed.mjs' server-status '$W_SERVER_ID')\" = ONLINE ] && [ \"\$(node '$LAB_SELF_DIR/seed.mjs' server-status '$C_SERVER_ID')\" = ONLINE ]"
fi

# ---- the guided run, through the REST API -------------------------------------------------------------------------------------------
cs_prepare in-place
drv start "$CS_RUN_ID"
drv drive "$CS_RUN_ID" --until IMPORT=PASSED --approve --timeout 600
drv step "$CS_RUN_ID" IMPORT >&2

if [ "$FAULT" != retry-after-upgrade ]; then
  # 1. IMPORT built the Tugra databases from what Coolify holds: the credentials are the source's (this is what fails today)
  cs_assert_db_records
fi

drv drive "$CS_RUN_ID" --until REMAP_ENV=PASSED --approve --timeout 600
drv drive "$CS_RUN_ID" --until VERIFY=WAITING_APPROVAL --approve --timeout 900
lab_log "DEPLOY_DARK passed: Tugra's side is up on a dark proxy and answered like Coolify"
cs_assert_agent_untouched

# ---- CUTOVER -------------------------------------------------------------------------------------------------------------------------
cutover_settle() { # drive until CUTOVER passed or the run failed; prints "<status> <code>"
  drv drive "$CS_RUN_ID" --until CUTOVER=PASSED --until-run FAILED,COMPLETED --keep-going --approve --timeout "${1:-1500}" >/dev/null 2>&1 || true
  drv step "$CS_RUN_ID" CUTOVER | awk '{print $1, $2}'
}

# the owner's VERIFY approval (the test of Tugra's side that DEPLOY_DARK ran is what is approved). It is the run's point of no return (the
# hub binds it with ponr: true since the takeover lane was wired in), so the driver needs --approve-ponr: --approve alone stops there.
drv drive "$CS_RUN_ID" --until VERIFY=PASSED --approve --approve-ponr --timeout 300
case "$FAULT" in
  hub-kill | agent-restart)
    lab_wait 300 "CUTOVER to start" bash -c "[ \"\$(node '$LAB_SELF_DIR/run-driver.mjs' step '$CS_RUN_ID' CUTOVER | awk '{print \$1}')\" = RUNNING ]"
    if [ "$FAULT" = hub-kill ]; then
      "$LAB_SELF_DIR/hub.sh" kill; sleep 3; "$LAB_SELF_DIR/hub.sh" start
    else
      docker restart "$CB_AGENT_NAME" >/dev/null
    fi
    lab_log "$FAULT injected while CUTOVER ran" ;;
esac
RESULT="$(cutover_settle)"
lab_log "CUTOVER: $RESULT"

if [ "$FAULT" = retry-after-upgrade ]; then
  case "$RESULT" in
    "FAILED cutover.inplace-database-verify-failed")
      lab_log "reproduced on the previous release: CUTOVER failed with cutover.inplace-database-verify-failed and was put back (the live failure)" ;;
    "PASSED"*) lab_log "FINDING: the previous release already passes CUTOVER here: nothing to heal, the upgrade-then-retry path is not exercised (set L17_OLD_REF to the release a customer is on)" ;;
    *) lab_die "the previous release ended CUTOVER as '$RESULT', not as the live failure (cutover.inplace-database-verify-failed)" ;;
  esac
  lab_check "the failed CUTOVER was put back cleanly: Coolify's proxy serves again and the app answers" bash -c "[ \"\$(docker inspect -f '{{.State.Running}}' coolify-proxy)\" = true ] && curl -fsS --max-time 15 --resolve '$H:${CB_PORT_HTTPS}:127.0.0.1' --cacert '$CB_DIR/pki/ca.pem' 'https://$H:${CB_PORT_HTTPS}/cgi-bin/health' | grep -qx ok"
  # the upgrade: this build, the same hub database; then the owner presses "Try again" on CUTOVER and does nothing else
  "$LAB_SELF_DIR/hub.sh" restart --current
  lab_wait 120 "the agents to reconnect to the upgraded hub" bash -c "[ \"\$(node '$LAB_SELF_DIR/seed.mjs' server-status '$W_SERVER_ID')\" = ONLINE ]"
  lab_log "the hub now runs this build; pressing Try again on CUTOVER"
  drv retry "$CS_RUN_ID" CUTOVER
  RESULT="$(cutover_settle)"
  lab_log "CUTOVER after the retry: $RESULT"
  cs_assert_db_records
fi

case "$RESULT" in
  "PASSED"*) CUTOVER_PASSED=1 ;;
  "FAILED cutover.inplace-certs-pending")
    CUTOVER_PASSED=0
    lab_log "FINDING (R-ACME): CUTOVER swapped the ports and every domain answered, but a runner cannot get a Let's Encrypt certificate: cutover.inplace-certs-pending. The issued half of CUTOVER needs an ACME test CA (Pebble) and a product hook." ;;
  *) lab_die "CUTOVER did not complete: '$RESULT' (the live failure is cutover.inplace-database-verify-failed: Tugra's database container did not log in on Coolify's data)" ;;
esac

# ---- the judgement, on the moved estate ----------------------------------------------------------------------------------------------
cs_db_ids
takeover_swapped() { drv inplace "$CS_RUN_ID" | jq -e '(.status == "SWAPPED" or .status == "VERIFIED") and ([.items[]? | select(.skipped != true) | .domains[]? | select(.finalCheck != "ok")] | length == 0)' >/dev/null; }
lab_check "the takeover is swapped and every domain answers" takeover_swapped
cs_assert_moved host
cs_assert_certs_and_ports
cs_assert_source_stopped_not_removed
cs_assert_agent_untouched

if [ "$CUTOVER_PASSED" = 1 ]; then
  # OBSERVE (one minute) and FINALIZE. Negative control: the app stopped for a moment in the window is seen.
  drv drive "$CS_RUN_ID" --until OBSERVE=PASSED --approve --timeout 600
  drv drive "$CS_RUN_ID" --until-run COMPLETED --approve --timeout 600
  lab_log "OBSERVE and FINALIZE passed; the run is COMPLETED"
else
  lab_log "OBSERVE and FINALIZE are not reached on a runner (see the ACME FINDING above)"
fi

# ---- give back: one click back to Coolify -------------------------------------------------------------------------------------------
drv giveback "$CS_RUN_ID"
lab_wait 300 "Coolify's proxy to serve again" bash -c "[ \"\$(docker inspect -f '{{.State.Running}}' coolify-proxy)\" = true ]"
lab_check "give back: coolify-proxy runs again with its original restart policy" bash -c "[ \"\$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' coolify-proxy)\" = unless-stopped ]"
lab_check "give back: Coolify's database and app containers are the same containers (ids) and run again" same_containers_running
lab_wait 180 "the app to answer through Coolify's proxy again" bash -c "curl -fsS --max-time 15 --resolve '$H:${CB_PORT_HTTPS}:127.0.0.1' --cacert '$CB_DIR/pki/ca.pem' 'https://$H:${CB_PORT_HTTPS}/cgi-bin/db' | grep -q '^ok count='"
lab_check "give back: Tugra's proxy no longer runs (no second owner of :80/:443)" bash -c "[ -z \"\$(docker ps -q --filter name=tugra-proxy)\" ]"
lab_log "give back: every SOURCE credential logs in again, over TCP"
cb_logins "container:$CB_APP_CTR" "$CB_APP_CTR"
rows_now() { docker exec "$CB_PG_CTR" psql -U "$CS_PG_USER" -d "$CS_PG_DB" -Atc 'select count(*) from items'; }
lab_check "give back: Coolify's PostgreSQL holds the rows the app wrote during the Tugra period (the data was never copied away)" test "$(rows_now)" -gt "$(cat "$LAB_DIR/cs.items.m0")"
cs_assert_agent_untouched
lab_pass "L17 in-place takeover (fault: $FAULT): credentials carried, the app logs in, nothing rotated, given back clean"
