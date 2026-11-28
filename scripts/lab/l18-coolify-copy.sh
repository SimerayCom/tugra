#!/usr/bin/env bash
# L18: the COPY move of the same Coolify-shaped estate to a SECOND box, through the guided run, and the same app-to-database login check there.
#
# The estate and the control plane are L17's (scripts/lab/coolify-scenario.sh). The target is box B: a docker-in-docker box with its own dockerd,
# its own default bridge, its own :80/:443 and /data, and a Tugra agent installed on it by the real installer line. The run is created in the
# `other-server` placement (mode takeover, topology two-box) and driven through PREFLIGHT, IMPORT, DATA_SEED, FREEZE (approved), DATA_FINAL,
# REMAP_ENV and DEPLOY_DARK: the data crosses the hub relay, the migrator that moves it is the REAL installer line the run mints (it is run here,
# on the source host), and Tugra starts the databases and the app on box B beside the stopped copy of Coolify's data.
#
# Judged on box B, against the SOURCE (not against what Tugra would mint):
#   - the Tugra database records carry the source user, database and password (IMPORT, as in L17);
#   - every source credential logs in over TCP to the host name the moved app uses, and a wrong password does not;
#   - the app on box B reads and writes both databases with the env it was started with;
#   - the data on the PHYSICAL lane (the plan carries dbDataModes {<PostgreSQL item>: volume}, "Volume copy", so the whole cluster crosses): roles
#     with their password hashes, schema, ownership, grants and rows are byte-identical to before the move, the second role logs in with its own
#     password. On the LOGICAL lane (no dbDataModes: the dump, `pg_dump -Fc --no-owner --no-acl`, agent/internal/migrate/recipe.go) the rows,
#     schema and sequences must be identical, and the roles, the second role, ownership and grants are recorded as a FINDING (PG_ACCESS=dropped in
#     the summary; L_INTEGRITY_ACCESS=require fails it, as everywhere in the lab);
#   - the manifest of the moved containers differs from the source only by the declared attributes.
# Then the run is aborted before CUTOVER: Coolify is authoritative again, its containers are the same containers and run again, nothing was lost.
#
# What it does not reach: CUTOVER on two boxes flips DNS through a DNS provider, which a runner does not have (Tier B, two real hosts).
#
# L18_DATA_LANE=physical|logical   the PostgreSQL data lane the run is ASKED for (default physical: the plan carries the volume copy and the run
#                                  fails when the plan refuses it); logical sends no data mode, so the dump lane runs
# L18_PG_IMAGE=postgres:18-alpine  another image (PG 18 keeps its cluster one level down: the physical lane is refused, so use logical with it)
# L18_ENGINES=pg,redis[,mariadb]   the engines of the box (MariaDB is always the logical dump)
set -euo pipefail
# shellcheck source=coolify-scenario.sh
. "$(dirname "${BASH_SOURCE[0]}")/coolify-scenario.sh"

CS_NAME=l18
CB_ENGINES="${L18_ENGINES:-pg,redis}"
CB_PG_IMAGE="${L18_PG_IMAGE:-$CB_PG_IMAGE}"
CS_DATA_LANE="${L18_DATA_LANE:-physical}"
case "$CS_DATA_LANE" in
  physical) CS_DB_MODE=volume ;;
  logical) CS_DB_MODE="" ;;
  *) lab_die "L18_DATA_LANE is physical or logical, not $CS_DATA_LANE" ;;
esac
export CB_ENGINES CB_PG_IMAGE CS_DATA_LANE CS_DB_MODE
cs_boot
cb_box_up b
CS_BOXES="c b"
cb_enroll b lab-copytarget B
cb_agent_asserts b
cs_baseline

cs_prepare other-server "$B_SERVER_ID" '{"ttlPolicy":"skip-ack"}'
drv start "$CS_RUN_ID"
drv drive "$CS_RUN_ID" --until IMPORT=PASSED --approve --operate --timeout 900
cs_assert_db_records

# the data: the real migrator line (run on this host, the source), the FREEZE the owner approves, the final copy, the env remap, the dark deploy on box B
drv drive "$CS_RUN_ID" --until DEPLOY_DARK=PASSED --approve --operate --timeout 3600
lab_log "DEPLOY_DARK passed: Tugra's databases and app run on box B"

cs_db_ids
cs_assert_moved b
cb_no_host_marker b
cb_no_host_marker c
cb_no_host_marker host

# the source is as the run says: stopped by FREEZE (documented), never removed, same containers
lab_check "the Coolify source containers still exist with the same ids (nothing was removed or recreated)" bash -c "
  while read -r n id; do [ \"\$(docker inspect -f '{{.Id}}' \"\$n\")\" = \"\$id\" ] || exit 1; done <'$LAB_DIR/cs.ids.m0'"

# abort before CUTOVER: Coolify is authoritative again
drv abort "$CS_RUN_ID"
lab_wait 300 "the run to end ABORTED" bash -c "[ \"\$(node '$LAB_SELF_DIR/run-driver.mjs' status '$CS_RUN_ID' | awk '{print \$2}')\" = ABORTED ]"
lab_wait 120 "Coolify's containers to run again" same_containers_running
lab_check "after the abort the SOURCE credentials log in again over TCP" cb_logins "container:$CB_APP_CTR" "$CB_APP_CTR"
lab_wait 120 "the app to answer through Coolify's proxy again" bash -c "curl -fsS --max-time 15 --resolve '${CB_HOSTS%% *}:${CB_PORT_HTTPS}:127.0.0.1' --cacert '$CB_DIR/pki/ca.pem' 'https://${CB_HOSTS%% *}:${CB_PORT_HTTPS}/cgi-bin/db' | grep -q '^ok count='"
cs_assert_agent_untouched
lab_pass "L18 copy to a second box ($CB_PG_IMAGE, data lane $CS_DATA_LANE): credentials carried, the app on box B logs in, the data is as it was, aborted clean"
