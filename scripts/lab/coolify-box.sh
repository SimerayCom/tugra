#!/usr/bin/env bash
# The Coolify-shaped box of the in-place and copy scenarios (L17, L18). Sourced, never executed.
#
# What the earlier fixtures were not: they were Tugra-shaped (the source PostgreSQL ran as the user `tugra`, every check was a local-socket
# `psql` that trusts anyone, no app logged in to anything). A real Coolify box looks like this, and it is what the products meets on a
# customer's server:
#   - the worker box (box A, the runner itself): `coolify-proxy` (Traefik, :80/:443, an acme.json), the network `coolify`, a PostgreSQL and a
#     Redis named by their 24-character uuid with their OWN random user, database and passwords (a second role too), a limit, a healthcheck, a
#     published port, a volume; an app container `<uuid>-<13 digits>` whose DATABASE_URL and REDIS_URL point at them by the uuid host.
#   - the control plane (box C, a docker-in-docker box: its own dockerd, its own network): the containers `coolify` (holds APP_KEY) and
#     `coolify-db` (a Coolify-shaped schema with the passwords encrypted the way Laravel does). The agent of box C reads it. The takeover
#     refuses a box that runs the control plane, which is why the worker is another box.
#   - the Tugra agent on box A and box C installed by the REAL installer line (`curl .../install/agent.sh | sh -s -- ...`), so it runs the
#     way production does: on Docker's default bridge, the docker socket, a state volume and /etc/tugra.
# Every identity (user, database, password) is drawn at random (coolify-box.mjs plan): a fixture can never agree with what Tugra mints
# (`tugra`, a slug, a fresh password) by accident. Nothing here prints a secret; a password is read into a shell variable at the moment of
# use and handed to a container through its environment, never through argv.
# shellcheck shell=bash

CB_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=fleet.sh
. "$CB_SELF_DIR/fleet.sh"

: "${CB_DIR:=$LAB_DIR/cb}"
: "${CB_PROXY_DIR:=/data/coolify/proxy}"
: "${CB_NET:=coolify}"
: "${CB_HOSTS:=app.lab.test api.lab.test}"
: "${CB_PORT_HTTP:=80}"
: "${CB_PORT_HTTPS:=443}"
: "${CB_PORT_API:=8080}"
: "${CB_TRAEFIK_IMAGE:=traefik:v3.6}"
: "${CB_PG_IMAGE:=postgres:17-alpine}"
: "${CB_REDIS_IMAGE:=redis:7.2-alpine}"
: "${CB_MARIADB_IMAGE:=mariadb:11}"
: "${CB_COOLIFY_VERSION:=4.7.5}"
: "${CB_ENGINES:=pg,redis}"
: "${CB_APP_IMAGE:=localhost:${LAB_REGISTRY_PORT}/lab-coolify-app}"
: "${CB_APP_TAG:=1}"
: "${CB_DIND_IMAGE:=docker:27-dind}"
CB_SPEC="$CB_DIR/box.json"
CB_ENV="$CB_DIR/box.env"
CB_AGENT_NAME=tugra-agent

cb_tool() { node "$CB_SELF_DIR/coolify-box.mjs" "$@"; }
# cb_get <dotted.path>: ONE value of the box spec. Callers assign it to a variable; it is never echoed, logged or put in a check text.
cb_get() { cb_tool get "$CB_SPEC" "$1"; }
cb_sudo() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }

cb_load() { [ -f "$CB_ENV" ] || lab_die "no box: run coolify_box_up first"; set -a; . "$CB_ENV"; set +a; }

# ---- the identity of the box: random, held in one 0600 file --------------------------------------------------------------------

cb_plan() {
  mkdir -p "$CB_DIR"; chmod 700 "$CB_DIR"
  local special=() worker_ip="${1:-10.0.0.10}"
  [ "${L17_PW_SPECIAL:-0}" != 1 ] || special=(--special)
  # shellcheck disable=SC2154
  cb_tool plan "$CB_SPEC" --worker-ip "$worker_ip" --hosts "${CB_HOSTS// /,}" --engines "$CB_ENGINES" --app-image "$CB_APP_IMAGE" --app-tag "$CB_APP_TAG" \
    --pg-image "$CB_PG_IMAGE" --redis-image "$CB_REDIS_IMAGE" --mariadb-image "$CB_MARIADB_IMAGE" ${special[@]+"${special[@]}"}
  # the names (never a secret) other scripts need
  local n=0 kind
  {
    echo "CB_APP_CTR=$(cb_get app.container)"
    echo "CB_APP_UUID=$(cb_get app.uuid)"
    echo "CB_APP_VOLUME=$(cb_get app.volume)"
    while kind="$(cb_tool get "$CB_SPEC" "dbs.$n.engine" 2>/dev/null)"; do
      case "$kind" in
        postgres) echo "CB_PG_CTR=$(cb_get "dbs.$n.container")"; echo "CB_PG_VOLUME=$(cb_get "dbs.$n.volume")"; echo "CB_PG_PORT=$(cb_get "dbs.$n.publicPort")" ;;
        redis) echo "CB_REDIS_CTR=$(cb_get "dbs.$n.container")"; echo "CB_REDIS_VOLUME=$(cb_get "dbs.$n.volume")" ;;
        mariadb) echo "CB_MARIADB_CTR=$(cb_get "dbs.$n.container")"; echo "CB_MARIADB_VOLUME=$(cb_get "dbs.$n.volume")" ;;
      esac
      n=$((n + 1))
    done
    echo "CB_DB_COUNT=$n"
  } >"$CB_ENV"
}

# cb_envfile <path> KEY=<spec path> ...: a 0600 env file for `docker run --env-file`; the values come from the spec, never from argv.
cb_envfile() {
  local f="$1" kv; shift
  (umask 077; : >"$f")
  for kv in "$@"; do printf '%s=%s\n' "${kv%%=*}" "$(cb_get "${kv#*=}")" >>"$f"; done
}

# ---- the worker box ----------------------------------------------------------------------------------------------------------------

cb_ports_free() {
  local p
  for p in "$CB_PORT_HTTP" "$CB_PORT_HTTPS"; do
    if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
      exec 3>&- 3<&-
      lab_die "port $p is in use on this host: the in-place takeover needs :80 and :443 (a CI runner has them free; stop whatever listens here)"
    fi
  done
}

cb_net_up() { docker network inspect "$CB_NET" >/dev/null 2>&1 || docker network create --label "$FLEET_LABEL" --label coolify.managed=true "$CB_NET" >/dev/null; }

cb_proxy_up() {
  cb_sudo mkdir -p "$CB_PROXY_DIR/dynamic"
  rm -rf "$CB_DIR/pki"
  # shellcheck disable=SC2046
  eval "$(cb_tool acme "$CB_DIR/pki" $CB_HOSTS)"
  cb_sudo install -m 600 "$CB_ACME" "$CB_PROXY_DIR/acme.json"
  CB_CA="$CB_DIR/pki/ca.pem"
  fleet_pull "$CB_TRAEFIK_IMAGE"
  # Coolify's own proxy line (4.x): the http challenge resolver `letsencrypt`, the docker provider, an acme.json under /traefik
  fleet_run --name coolify-proxy --network "$CB_NET" --restart unless-stopped \
    --label coolify.managed=true --label coolify.type=proxy --label coolify.proxyType=TRAEFIK --label traefik.enable=true \
    -p "${CB_PORT_HTTP}:80" -p "${CB_PORT_HTTPS}:443" -p "${CB_PORT_HTTPS}:443/udp" -p "${CB_PORT_API}:8080" \
    -v /var/run/docker.sock:/var/run/docker.sock:ro -v "$CB_PROXY_DIR/:/traefik" \
    --health-cmd 'wget -qO- http://127.0.0.1:80/ping || exit 1' --health-interval 4s --health-timeout 2s --health-retries 5 \
    "$CB_TRAEFIK_IMAGE" \
    --ping=true --ping.entrypoint=http --api.dashboard=true --entrypoints.http.address=:80 --entrypoints.https.address=:443 \
    --entrypoints.http.http.encodequerysemicolons=true --entrypoints.https.http.encodequerysemicolons=true \
    --providers.file.directory=/traefik/dynamic/ --providers.file.watch=true --certificatesresolvers.letsencrypt.acme.httpchallenge=true \
    --certificatesresolvers.letsencrypt.acme.storage=/traefik/acme.json --certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=http \
    --providers.docker=true --providers.docker.exposedbydefault=false
  lab_wait 60 "coolify-proxy to be healthy" bash -c '[ "$(docker inspect -f "{{.State.Health.Status}}" coolify-proxy)" = healthy ]'
}

# cb_db_label <resource-name>: the Coolify labels of a database container
cb_db_labels() { printf '%s\n' --label coolify.managed=true --label coolify.type=database --label "coolify.name=$1" --label "coolify.resourceName=$1" --label coolify.projectName=Lab --label coolify.environmentName=production --label coolify.version=4.0.0-beta.470; }

cb_pg_wait() { # <ctr> <user>
  lab_wait 120 "postgres $1" docker exec "$1" pg_isready -U "$2"
  sleep 3
  lab_wait 60 "postgres $1 after its init restart" docker exec "$1" pg_isready -U "$2"
}

# cb_pg_up: the PostgreSQL of the box, as Coolify starts one: its own user and database, a published port, a memory limit, a healthcheck.
cb_pg_up() {
  local i ctr user db pass2 user2 vol port img name
  i="$(cb_db_index)"
  ctr="$(cb_get "dbs.$i.container")"; user="$(cb_get "dbs.$i.user")"; db="$(cb_get "dbs.$i.db")"; user2="$(cb_get "dbs.$i.user2")"
  vol="$(cb_get "dbs.$i.volume")"; port="$(cb_get "dbs.$i.publicPort")"; img="$(cb_get "dbs.$i.image")"; name="$(cb_get "dbs.$i.name")"
  [ "$user" != tugra ] || lab_die "a Coolify-shaped fixture must not use the user Tugra mints"
  fleet_pull "$img"
  fleet_volume "$vol"
  cb_envfile "$CB_DIR/pg.env" "POSTGRES_USER=dbs.$i.user" "POSTGRES_PASSWORD=dbs.$i.password" "POSTGRES_DB=dbs.$i.db"
  # shellcheck disable=SC2046
  fleet_run --name "$ctr" --network "$CB_NET" --restart unless-stopped --memory "$(cb_get "dbs.$i.memory")" --cpus "$(cb_get "dbs.$i.cpus")" \
    $(cb_db_labels "$name" | tr '\n' ' ') -p "0.0.0.0:${port}:5432" --env-file "$CB_DIR/pg.env" \
    --health-cmd 'pg_isready -U $POSTGRES_USER -d $POSTGRES_DB' --health-interval 5s --health-timeout 5s --health-retries 10 --health-start-period 5s \
    -v "$vol:$(fleet_pg_mount "$img")" "$img"
  cb_pg_wait "$ctr" "$user"
  pass2="$(cb_get "dbs.$i.password2")"
  # seed through the container's own socket as the superuser: the SEED is not the check (the checks below log in over TCP with a password)
  docker exec -i "$ctr" psql -X -q -U "$user" -d "$db" -v ON_ERROR_STOP=1 >/dev/null <<SQL
create extension if not exists pgcrypto;
create role "$user2" login password '$pass2';
create table items (id serial primary key, note text not null, created_at timestamptz not null default now());
insert into items (note) select 'seed-' || g from generate_series(1, 3) g;
create table ro_owned (id int primary key, v text);
insert into ro_owned values (1, 'a'), (2, 'b');
alter table ro_owned owner to "$user2";
grant select on items to "$user2";
create schema reports;
create table reports.daily (d date primary key, n int);
insert into reports.daily values (date '2026-01-01', 7);
create sequence lab_seq start 1000;
select nextval('lab_seq');
SQL
  unset pass2
}

cb_db_index() { local n=0 k; while k="$(cb_tool get "$CB_SPEC" "dbs.$n.engine" 2>/dev/null)"; do [ "$k" != "${1:-postgres}" ] || { echo "$n"; return; }; n=$((n + 1)); done; lab_die "no ${1:-postgres} in the box"; }

cb_redis_ping() { REDISCLI_AUTH="$2" docker exec -e REDISCLI_AUTH "$1" redis-cli ping | grep PONG >/dev/null; }
cb_maria_ping() { MYSQL_PWD="$2" docker exec -e MYSQL_PWD "$1" mariadb-admin -uroot ping; }

cb_redis_up() {
  local i ctr vol img name pw
  i="$(cb_db_index redis)"
  ctr="$(cb_get "dbs.$i.container")"; vol="$(cb_get "dbs.$i.volume")"; img="$(cb_get "dbs.$i.image")"; name="$(cb_get "dbs.$i.name")"
  fleet_pull "$img"
  fleet_volume "$vol"
  cb_envfile "$CB_DIR/redis.env" "REDIS_PASSWORD=dbs.$i.password"
  # Coolify starts Redis with the password on the command line and keeps it in REDIS_PASSWORD
  # shellcheck disable=SC2046
  fleet_run --name "$ctr" --network "$CB_NET" --restart unless-stopped --memory "$(cb_get "dbs.$i.memory")" --cpus "$(cb_get "dbs.$i.cpus")" \
    $(cb_db_labels "$name" | tr '\n' ' ') --env-file "$CB_DIR/redis.env" -v "$vol:/data" \
    --health-cmd 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ping | grep PONG' --health-interval 5s --health-timeout 5s --health-retries 10 \
    "$img" sh -c 'exec redis-server --requirepass "$REDIS_PASSWORD" --appendonly yes'
  pw="$(cb_get "dbs.$i.password")"
  lab_wait 60 "redis $ctr" cb_redis_ping "$ctr" "$pw"
  REDISCLI_AUTH="$pw" docker exec -e REDISCLI_AUTH "$ctr" redis-cli set seed:1 value-one >/dev/null
  REDISCLI_AUTH="$pw" docker exec -e REDISCLI_AUTH "$ctr" redis-cli set seed:2 value-two >/dev/null
  unset pw
}

cb_mariadb_up() {
  local i ctr vol img name pw
  i="$(cb_db_index mariadb)"
  ctr="$(cb_get "dbs.$i.container")"; vol="$(cb_get "dbs.$i.volume")"; img="$(cb_get "dbs.$i.image")"; name="$(cb_get "dbs.$i.name")"
  fleet_pull "$img"
  fleet_volume "$vol"
  cb_envfile "$CB_DIR/maria.env" "MARIADB_ROOT_PASSWORD=dbs.$i.rootPassword" "MARIADB_USER=dbs.$i.user" "MARIADB_PASSWORD=dbs.$i.password" "MARIADB_DATABASE=dbs.$i.db"
  # shellcheck disable=SC2046
  fleet_run --name "$ctr" --network "$CB_NET" --restart unless-stopped --memory "$(cb_get "dbs.$i.memory")" --cpus "$(cb_get "dbs.$i.cpus")" \
    $(cb_db_labels "$name" | tr '\n' ' ') --env-file "$CB_DIR/maria.env" -v "$vol:/var/lib/mysql" "$img"
  pw="$(cb_get "dbs.$i.rootPassword")"
  lab_wait 180 "mariadb $ctr" cb_maria_ping "$ctr" "$pw"
  sleep 2
  lab_wait 60 "mariadb $ctr after its init restart" cb_maria_ping "$ctr" "$pw"
  MYSQL_PWD="$pw" docker exec -e MYSQL_PWD "$ctr" mariadb -uroot "$(cb_get "dbs.$i.db")" -e "create table items (id int auto_increment primary key, note varchar(40) not null); insert into items (note) values ('seed-1'), ('seed-2'), ('seed-3');"
  unset pw
}

# cb_app_image: the lab app. alpine plus the three clients, a busybox httpd and three CGI scripts. `/health` answers ok; `/db` and `/redis`
# log in to the databases OVER TCP with the credentials of the container's OWN environment (DATABASE_URL, REDIS_URL), write a row and
# answer ok with a count, or HTTP 500. Pushed to the local registry so the container really has a registry digest.
cb_app_image() {
  local d="$CB_DIR/appimg"
  rm -rf "$d"; mkdir -p "$d/cgi"
  cat >"$d/Dockerfile" <<'DOCKERFILE'
FROM alpine:3.21
RUN apk add --no-cache busybox-extras postgresql-client redis mariadb-client
COPY start.sh /app/start.sh
COPY cgi/ /app/cgi/
RUN chmod +x /app/start.sh /app/cgi/*
EXPOSE 8080
CMD ["/app/start.sh"]
DOCKERFILE
  cat >"$d/start.sh" <<'SH'
#!/bin/sh
# the container's own environment, kept for the CGI scripts (httpd does not hand its environment on reliably)
export -p > /app/env.sh
mkdir -p /www/cgi-bin
cp /app/cgi/* /www/cgi-bin/
exec httpd -f -p 8080 -h /www
SH
  cat >"$d/cgi/health" <<'SH'
#!/bin/sh
echo "Content-Type: text/plain"; echo
echo ok
SH
  cat >"$d/cgi/db" <<'SH'
#!/bin/sh
. /app/env.sh
fail() { echo "Status: 500 Internal Server Error"; echo "Content-Type: text/plain"; echo; echo "fail $1"; exit 0; }
[ -n "${DATABASE_URL:-}" ] || fail nourl
psql "$DATABASE_URL" -X -Atq -c "insert into items (note) values ('w')" >/dev/null 2>&1 || fail write
c="$(psql "$DATABASE_URL" -X -Atq -c "select count(*) from items" 2>/dev/null)" || fail read
echo "Content-Type: text/plain"; echo
echo "ok count=$c"
SH
  cat >"$d/cgi/redis" <<'SH'
#!/bin/sh
. /app/env.sh
fail() { echo "Status: 500 Internal Server Error"; echo "Content-Type: text/plain"; echo; echo "fail $1"; exit 0; }
[ -n "${REDIS_URL:-}" ] || fail nourl
n="$(redis-cli -u "$REDIS_URL" --no-auth-warning incr probe:hits 2>&1)"
case "$n" in ''|*[!0-9]*) fail auth ;; esac
v="$(redis-cli -u "$REDIS_URL" --no-auth-warning get seed:1 2>&1)"
echo "Content-Type: text/plain"; echo
echo "ok hits=$n seed=$v"
SH
  cat >"$d/cgi/mariadb" <<'SH'
#!/bin/sh
. /app/env.sh
fail() { echo "Status: 500 Internal Server Error"; echo "Content-Type: text/plain"; echo; echo "fail $1"; exit 0; }
[ -n "${MARIADB_URL:-}" ] || fail nourl
# mysql://user:pass@host:port/db, taken apart with sh only
rest="${MARIADB_URL#*://}"; cred="${rest%%@*}"; hp="${rest#*@}"; u="${cred%%:*}"; p="${cred#*:}"
host="${hp%%:*}"; port="${hp#*:}"; port="${port%%/*}"; db="${hp#*/}"
# the URL carries the user and the password percent-encoded (as a URL must); the mariadb client takes them as they are: decode
pct() { printf '%b' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')"; }
u="$(pct "$u")"; p="$(pct "$p")"
c="$(MYSQL_PWD="$p" mariadb -h "$host" -P "$port" -u "$u" "$db" -N -B -e "insert into items (note) values ('w'); select count(*) from items" 2>/tmp/mariadb.err)" || {
  # only the client's error number (1045 access denied, 2005 unknown host, 1049 no such database): its text names the user
  fail "login $(sed -n 's/^ERROR \([0-9][0-9]*\).*/\1/p' /tmp/mariadb.err | head -1)"
}
echo "Content-Type: text/plain"; echo
echo "ok count=$c"
SH
  docker build -q -t "${CB_APP_IMAGE}:${CB_APP_TAG}" "$d" >/dev/null
  docker push -q "${CB_APP_IMAGE}:${CB_APP_TAG}" >/dev/null
}

cb_app_up() {
  local h rule="" uuid ctr
  uuid="$(cb_get app.uuid)"; ctr="$(cb_get app.container)"
  for h in $CB_HOSTS; do rule="${rule:+$rule || }Host(\`$h\`)"; done
  cb_envfile "$CB_DIR/app.env" "PORT=app.env.PORT" "NODE_ENV=app.env.NODE_ENV" "COOLIFY_FQDN=app.env.COOLIFY_FQDN" "COOLIFY_URL=app.env.COOLIFY_URL" \
    "DATABASE_URL=app.env.DATABASE_URL" "REDIS_URL=app.env.REDIS_URL"
  case ",$CB_ENGINES," in *,mariadb,*) printf 'MARIADB_URL=%s\n' "$(cb_get app.env.MARIADB_URL)" >>"$CB_DIR/app.env" ;; esac
  fleet_volume "$(cb_get app.volume)"
  fleet_run --name "$ctr" --network "$CB_NET" --restart unless-stopped --env-file "$CB_DIR/app.env" -v "$(cb_get app.volume):/app/uploads" \
    --label coolify.managed=true --label coolify.type=application --label "coolify.applicationId=$(cb_get app.id)" --label "coolify.name=$ctr" \
    --label "coolify.resourceName=$(cb_get app.name)" --label coolify.pullRequestId=0 --label coolify.version=4.0.0-beta.470 \
    --label traefik.enable=true \
    --label traefik.http.middlewares.gzip.compress=true \
    --label traefik.http.middlewares.redirect-to-https.redirectscheme.scheme=https \
    --label "traefik.http.routers.http-0-$uuid.entryPoints=http" --label "traefik.http.routers.http-0-$uuid.middlewares=redirect-to-https" \
    --label "traefik.http.routers.http-0-$uuid.rule=$rule" --label "traefik.http.routers.http-0-$uuid.service=http-0-$uuid" \
    --label "traefik.http.routers.https-0-$uuid.entryPoints=https" --label "traefik.http.routers.https-0-$uuid.middlewares=gzip" \
    --label "traefik.http.routers.https-0-$uuid.rule=$rule" --label "traefik.http.routers.https-0-$uuid.service=https-0-$uuid" \
    --label "traefik.http.routers.https-0-$uuid.tls.certresolver=letsencrypt" --label "traefik.http.routers.https-0-$uuid.tls=true" \
    --label "traefik.http.services.http-0-$uuid.loadbalancer.server.port=8080" --label "traefik.http.services.https-0-$uuid.loadbalancer.server.port=8080" \
    "${CB_APP_IMAGE}:${CB_APP_TAG}" >/dev/null
  lab_wait 60 "the app container to answer on its own port" docker exec "$ctr" wget -qO- http://127.0.0.1:8080/cgi-bin/health
  lab_wait 90 "coolify-proxy to route the app by its Host name" cb_app_routed
}
cb_app_routed() { [ "$(cb_curl_code "${CB_HOSTS%% *}" /cgi-bin/health)" = 200 ]; }

# coolify_worker_up: the whole worker box (A). Needs :80 and :443 free.
coolify_worker_up() {
  lab_guard_destructive
  cb_ports_free
  [ -f "$CB_SPEC" ] || cb_plan "$(cb_worker_ip)"
  cb_net_up
  cb_proxy_up
  case ",$CB_ENGINES," in *,pg,*) cb_pg_up ;; esac
  case ",$CB_ENGINES," in *,redis,*) cb_redis_up ;; esac
  case ",$CB_ENGINES," in *,mariadb,*) cb_mariadb_up ;; esac
  cb_app_image
  cb_app_up
  lab_log "coolify box up: proxy, $(grep -c '^CB_.*_CTR=' "$CB_ENV") containers, app $(cb_get app.container | cut -c1-8)..."
}

# ---- reading the box over the wire (never a secret in a log) --------------------------------------------------------------------

# cb_curl <host> [path] [curl args...]: through the proxy by Host name, certificate verified against the lab CA
cb_curl() {
  local h="$1" p="${2:-/}"
  shift; [ $# -eq 0 ] || shift
  curl -sS --max-time 15 --resolve "$h:${CB_PORT_HTTPS}:127.0.0.1" --cacert "$CB_DIR/pki/ca.pem" "$@" "https://$h:${CB_PORT_HTTPS}$p"
}
cb_curl_code() { local h="$1" p="${2:-/}"; shift; [ $# -eq 0 ] || shift; cb_curl "$h" "$p" -o /dev/null -w '%{http_code}' "$@" 2>/dev/null || echo 000; }
# cb_curl_insecure: the same without verification (what the swap serves while the new certificate is not issued)
cb_cert_serial() { # <host>: the serial number of the certificate :443 serves for the host
  echo | openssl s_client -connect "127.0.0.1:${CB_PORT_HTTPS}" -servername "$1" 2>/dev/null | openssl x509 -noout -serial 2>/dev/null | sed 's/^serial=//'
}
cb_cert_issuer() { echo | openssl s_client -connect "127.0.0.1:${CB_PORT_HTTPS}" -servername "$1" 2>/dev/null | openssl x509 -noout -issuer 2>/dev/null | sed 's/^issuer=//'; }

# cb_docker <args...>: the docker CLI of the box a check runs against: the host, or the docker-in-docker box named by $CB_BOX (a login check
# hands a password to its container through the environment, so the names of those variables pass through `docker exec` here too)
cb_docker() { if [ -n "${CB_BOX:-}" ]; then docker exec -e PGPASSWORD -e REDISCLI_AUTH -e MYSQL_PWD "lab-box-$CB_BOX" docker "$@"; else docker "$@"; fi; }

# ---- the login checks: OVER TCP, with a password, from a container of its own ----------------------------------------------------
#
# The checks that were missing: every old check was `docker exec <db> psql -U <user>` on the unix socket, which the official image leaves on
# `trust`, so a missing role was visible but a wrong password never was, and nothing connected the way an app does.
# A login runs in a SEPARATE container (the app image carries the three clients) on a network the database is on, or in the network
# namespace of the app container, so the name it connects to is the name the app uses. The password goes in through the environment.

# cb_login_pg <netspec> <host> <port> <user> <db> <password-spec-path>: exit 0 when `select 1` works. <netspec> is a network name or container:<name>.
cb_login_pg() {
  local net="$1" host="$2" port="$3" user="$4" db="$5" pw
  pw="$(cb_get "$6")"
  PGPASSWORD="$pw" cb_docker run --rm --network "$net" -e PGPASSWORD "${CB_APP_IMAGE}:${CB_APP_TAG}" psql -X -Atq -h "$host" -p "$port" -U "$user" -d "$db" -c 'select 1' 2>/dev/null | grep -x 1 >/dev/null
}
# a password that is NOT the database's: the negative control that proves password authentication is on
cb_login_pg_wrong() {
  local net="$1" host="$2" port="$3" user="$4" db="$5"
  PGPASSWORD="wrong-$(cb_tool pw 16)" cb_docker run --rm --network "$net" -e PGPASSWORD "${CB_APP_IMAGE}:${CB_APP_TAG}" psql -X -Atq -h "$host" -p "$port" -U "$user" -d "$db" -c 'select 1' 2>/dev/null | grep -x 1 >/dev/null
}
cb_login_redis() { # <netspec> <host> <port> <password-spec-path>
  local pw; pw="$(cb_get "$4")"
  REDISCLI_AUTH="$pw" cb_docker run --rm --network "$1" -e REDISCLI_AUTH "${CB_APP_IMAGE}:${CB_APP_TAG}" redis-cli --no-auth-warning -h "$2" -p "$3" ping 2>/dev/null | grep -x PONG >/dev/null
}
cb_login_redis_wrong() {
  REDISCLI_AUTH="wrong-$(cb_tool pw 16)" cb_docker run --rm --network "$1" -e REDISCLI_AUTH "${CB_APP_IMAGE}:${CB_APP_TAG}" redis-cli --no-auth-warning -h "$2" -p "$3" ping 2>/dev/null | grep -x PONG >/dev/null
}
cb_login_mariadb() { # <netspec> <host> <port> <user> <db> <password-spec-path>
  local pw; pw="$(cb_get "$6")"
  MYSQL_PWD="$pw" cb_docker run --rm --network "$1" -e MYSQL_PWD "${CB_APP_IMAGE}:${CB_APP_TAG}" mariadb -h "$2" -P "$3" -u "$4" "$5" -N -B -e 'select 1' 2>/dev/null | grep -x 1 >/dev/null
}
cb_login_mariadb_wrong() {
  MYSQL_PWD="wrong-$(cb_tool pw 16)" cb_docker run --rm --network "$1" -e MYSQL_PWD "${CB_APP_IMAGE}:${CB_APP_TAG}" mariadb -h "$2" -P "$3" -u "$4" "$5" -N -B -e 'select 1' 2>/dev/null | grep -x 1 >/dev/null
}

# cb_app_url_host <ctr> <ENV_KEY>: "host port" of a connection URL in a container's env (the credentials never leave the pipe)
cb_app_url_host() { cb_docker exec "$1" sh -c "printf %s \"\$$2\"" | cb_tool url-parts; }

# cb_logins <netspec> <app-ctr> [lane]: every credential of the box, from the SOURCE spec, against the host name the app uses. Fails on a missing
# login and on a negative control that logs in. `lane` is given only when the estate has MOVED (physical | logical): on a logical PostgreSQL
# lane the second role is not carried (pg_dump --no-owner --no-acl) and that is a FINDING, not a failure; the separate MariaDB root password is a
# FINDING on a moved estate too (Tugra uses one password for the user and root) unless L17_STRICT_FIDELITY=1. Without `lane` (the source, give
# back) everything is strict.
cb_logins() {
  local net="$1" app="$2" lane="${3:-}" host port i n=0 kind
  while kind="$(cb_tool get "$CB_SPEC" "dbs.$n.engine" 2>/dev/null)"; do
    case "$kind" in
      postgres)
        read -r host port < <(cb_app_url_host "$app" DATABASE_URL)
        lab_check "the source user logs in to $host:$port over TCP with the SOURCE password" cb_login_pg "$net" "$host" "$port" "$(cb_get "dbs.$n.user")" "$(cb_get "dbs.$n.db")" "dbs.$n.password"
        if [ "$lane" = logical ]; then
          if cb_login_pg "$net" "$host" "$port" "$(cb_get "dbs.$n.user2")" "$(cb_get "dbs.$n.db")" "dbs.$n.password2"; then lab_log "ok: the second role logs in with its OWN password"
          else lab_log "FINDING: the second role does not exist on the destination: the logical dump lane carries no roles (pg_dump --no-owner --no-acl)"; fi
        else
          lab_check "the second role logs in with its OWN password" cb_login_pg "$net" "$host" "$port" "$(cb_get "dbs.$n.user2")" "$(cb_get "dbs.$n.db")" "dbs.$n.password2"
        fi
        lab_check "negative control: a wrong password is refused (password authentication is on)" cb_not cb_login_pg_wrong "$net" "$host" "$port" "$(cb_get "dbs.$n.user")" "$(cb_get "dbs.$n.db")" ;;
      redis)
        read -r host port < <(cb_app_url_host "$app" REDIS_URL)
        lab_check "redis AUTH with the SOURCE password works on $host:$port" cb_login_redis "$net" "$host" "$port" "dbs.$n.password"
        lab_check "negative control: a wrong redis password is refused" cb_not cb_login_redis_wrong "$net" "$host" "$port" ;;
      mariadb)
        read -r host port < <(cb_app_url_host "$app" MARIADB_URL)
        lab_check "the mariadb user logs in with the SOURCE password" cb_login_mariadb "$net" "$host" "$port" "$(cb_get "dbs.$n.user")" "$(cb_get "dbs.$n.db")" "dbs.$n.password"
        if [ -z "$lane" ] || [ "${L17_STRICT_FIDELITY:-0}" = 1 ]; then
          lab_check "the mariadb root logs in with the SOURCE root password (a separate secret)" cb_login_mariadb "$net" "$host" "$port" root "$(cb_get "dbs.$n.db")" "dbs.$n.rootPassword"
        elif cb_login_mariadb "$net" "$host" "$port" root "$(cb_get "dbs.$n.db")" "dbs.$n.rootPassword"; then lab_log "ok: the mariadb root logs in with the SOURCE root password"
        else lab_log "FINDING: the SOURCE mariadb root password is not accepted on the destination: Tugra uses one password for the user and root (the importer records it)"; fi
        lab_check "negative control: a wrong mariadb password is refused" cb_not cb_login_mariadb_wrong "$net" "$host" "$port" "$(cb_get "dbs.$n.user")" "$(cb_get "dbs.$n.db")" ;;
    esac
    n=$((n + 1))
  done
}
cb_not() { ! "$@"; }

# ---- data hashes of the databases (no secret: only a hash is kept) -------------------------------------------------------------

# cb_pg_hashes <ctr> <user> <db>: roles-only dump (role attributes AND password hashes), a plain dump (schema, ownership, grants, rows) and
# the sequence values, as three hashes. Over the container's socket: the data is what is compared here, not the login.
cb_pg_hashes() {
  local c="$1" u="$2" d="$3"
  printf 'roles=%s\n' "$(cb_docker exec "$c" pg_dumpall -U "$u" --roles-only 2>/dev/null | grep -v -E '^--|^\\(un)?restrict ' | sha256sum | cut -c1-16)"
  # pg_dump 17.6+ prints a random restrict token on its first and last line: it is not data
  printf 'dump=%s\n' "$(cb_docker exec "$c" pg_dump -U "$u" -d "$d" --no-comments 2>/dev/null | grep -v -E '^\\(un)?restrict ' | sha256sum | cut -c1-16)"
  # the same dump without ownership and grants: what a logical lane (pg_dump --no-owner --no-acl) can and must carry. Equal on every lane.
  printf 'data=%s\n' "$(cb_docker exec "$c" pg_dump -U "$u" -d "$d" --no-comments --no-owner --no-acl 2>/dev/null | grep -v -E '^\\(un)?restrict ' | sha256sum | cut -c1-16)"
}

# cb_maria_hash <ctr> <user> <db> <password-spec-path>: a hash of the schema and the rows, read with the database's own user over the socket of its container
cb_maria_hash() {
  local pw; pw="$(cb_get "$4")"
  MYSQL_PWD="$pw" cb_docker exec -e MYSQL_PWD "$1" mariadb-dump -u"$2" --skip-comments --single-transaction "$3" 2>/dev/null | sha256sum | cut -c1-16
}

# ---- a second and third box: docker in docker ----------------------------------------------------------------------------------

# cb_box_up <name>: a box with its OWN dockerd, its own network namespace and default bridge, its own :80/:443 and /data. `localhost:5000`
# inside it reaches the lab registry through a socat container, so the images the lab pushed can be pulled there under the same name.
cb_box_up() {
  local n="lab-box-$1" host
  host="$(lab_host_addr)"
  docker rm -f "$n" >/dev/null 2>&1 || true
  docker run -d --privileged --name "$n" --label "$FLEET_LABEL" -e DOCKER_TLS_CERTDIR= "$CB_DIND_IMAGE" >/dev/null
  lab_wait 120 "dockerd inside $n" docker exec "$n" docker info
  docker exec "$n" apk add --no-cache curl >/dev/null
  docker exec "$n" docker pull -q alpine:3.21 >/dev/null
  docker exec "$n" docker run -d --name registry-bridge --restart unless-stopped --network host alpine:3.21 \
    sh -c "apk add --no-cache socat >/dev/null && exec socat TCP-LISTEN:${LAB_REGISTRY_PORT},fork,reuseaddr TCP:${host}:${LAB_REGISTRY_PORT}" >/dev/null
  lab_wait 60 "the registry bridge inside $n" docker exec "$n" wget -qO- "http://127.0.0.1:${LAB_REGISTRY_PORT}/v2/"
}
# cb_dk <box|host> <docker args...>: the docker CLI of a box (a docker-in-docker box by name; `host` is this machine)
cb_dk() { local b="$1"; shift; if [ "$b" = host ]; then docker "$@"; else docker exec "lab-box-$b" docker "$@"; fi; }

# cb_agent_install <box|host> <token>: the REAL installer line, as the product's own page shows it (`curl .../install/agent.sh | sh -s -- ...`),
# run on the box. No hand-written `docker run`.
cb_agent_install() {
  local b="$1" tok="$2" hub
  hub="ws://$(lab_host_addr):${LAB_HUB_PORT}/agent"
  if [ "$b" = host ]; then
    curl -fsSL "http://127.0.0.1:${LAB_HUB_PORT}/install/agent.sh" | CB_TOKEN="$tok" sh -c 'exec sh -s -- --hub "$1" --hub-insecure --token "$CB_TOKEN" --image "$2"' _ "$hub" "$LAB_IMAGE" >"$LAB_DIR/agent-install.$b.log" 2>&1 ||
      { tail -20 "$LAB_DIR/agent-install.$b.log" >&2; lab_die "the real agent installer failed on box $b"; }
  else
    docker exec -e "CB_TOKEN=$tok" "lab-box-$b" sh -c "curl -fsSL 'http://$(lab_host_addr):${LAB_HUB_PORT}/install/agent.sh' | sh -s -- --hub '$hub' --hub-insecure --token \"\$CB_TOKEN\" --image '$LAB_IMAGE'" >"$LAB_DIR/agent-install.$b.log" 2>&1 ||
      { tail -20 "$LAB_DIR/agent-install.$b.log" >&2; lab_die "the real agent installer failed on box $b"; }
  fi
}

cb_agent_log_has() { cb_dk "$1" logs "$CB_AGENT_NAME" 2>&1 | grep "$2" >/dev/null; }
cb_no_helpers() { [ -z "$(cb_dk "$1" ps -aq --filter name=tugra-hx-)" ]; }
cb_jq() { printf '%s' "$1" | jq -e "$2" >/dev/null; }

# cb_agent_asserts <box|host>: the agent is what production runs, and the isolation is the one that bit us: default bridge, no host pid,
# exactly the installer's mounts, TUGRA_AGENT_IMAGE set; from inside it /data/coolify is absent and 127.0.0.1:443 is not the host's.
cb_agent_asserts() {
  local b="$1" insp
  insp="$(cb_dk "$b" inspect "$CB_AGENT_NAME")"
  lab_check "the agent runs on Docker's default bridge (not the host network)" cb_jq "$insp" '.[0].HostConfig.NetworkMode | (. == "default" or . == "bridge")'
  lab_check "the agent has no host pid namespace and is not privileged" cb_jq "$insp" '.[0].HostConfig | (.PidMode == "") and (.Privileged == false)'
  lab_check "the agent mounts exactly the installer's three paths" cb_jq "$insp" '[.[0].Mounts[].Destination] | sort == ["/etc/tugra", "/root/.tugra", "/var/run/docker.sock"]'
  lab_check "TUGRA_AGENT_IMAGE is set on the agent" cb_jq "$insp" '[.[0].Config.Env[] | select(startswith("TUGRA_AGENT_IMAGE="))] | length == 1'
  lab_check "canary: /data/coolify does not exist inside the agent container (the host's does)" cb_not cb_dk "$b" exec "$CB_AGENT_NAME" test -e /data/coolify
}
# the loopback canary needs a proxy listening on the box's :443
cb_agent_canary_loopback() {
  lab_check "canary: 127.0.0.1:443 inside the agent is not the host's proxy" cb_not cb_dk "$1" exec "$CB_AGENT_NAME" curl -ksS -m 3 -o /dev/null https://127.0.0.1/
}
# no script that assumed the host ran in the agent: no TUGRA_HOST_UNAVAILABLE in its log, no tugra-hx-* helper left
cb_no_host_marker() {
  lab_check "no TUGRA_HOST_UNAVAILABLE marker in the agent log of box $1" cb_not cb_agent_log_has "$1" TUGRA_HOST_UNAVAILABLE
  lab_check "no tugra-hx-* helper container is left on box $1" cb_no_helpers "$1"
}

# cb_enroll <box|host> <name> <prefix>: a new Tugra server, enrolled by the REAL installer on that box; waits until it is ONLINE and leaves
# <prefix>_SERVER_ID in $LAB_DIR/enroll.<prefix>.env (loaded into this shell)
cb_enroll() {
  local b="$1" name="$2" pre="$3" tk id
  lab_seed server --name "$name" --prefix "$pre" >"$LAB_DIR/enroll.$pre.env"
  set -a; . "$LAB_DIR/enroll.$pre.env"; set +a
  tk="${pre}_ENROLL_TOKEN"; id="${pre}_SERVER_ID"
  cb_agent_install "$b" "${!tk}"
  lab_wait 120 "the agent installed on $b to go ONLINE" bash -c "[ \"\$(node '$LAB_SELF_DIR/seed.mjs' server-status '${!id}')\" = ONLINE ]"
  lab_log "ok: the agent installed on $b by the real installer is ONLINE (server ${!id})"
}

# cb_control_plane_up <box>: the Coolify control plane on a docker-in-docker box: `coolify` (holds APP_KEY) and `coolify-db` (a Coolify-shaped
# schema describing the worker box's apps and databases, secrets encrypted the way Laravel does). The spec (cb_plan) must exist.
cb_control_plane_up() {
  local b="$1" pw key
  cb_dk "$b" network create coolify >/dev/null
  cb_dk "$b" pull -q postgres:15-alpine >/dev/null
  pw="$(cb_tool pw 32)"
  POSTGRES_PASSWORD="$pw" docker exec -e POSTGRES_PASSWORD "lab-box-$b" docker run -d --name coolify-db --network coolify --restart unless-stopped \
    -e POSTGRES_USER=coolify -e POSTGRES_DB=coolify -e POSTGRES_PASSWORD postgres:15-alpine >/dev/null
  unset pw
  lab_wait 120 "coolify-db to accept connections" docker exec "lab-box-$b" docker exec coolify-db pg_isready -U coolify
  sleep 3
  lab_wait 60 "coolify-db after its init restart" docker exec "lab-box-$b" docker exec coolify-db pg_isready -U coolify
  cb_tool sql "$CB_SPEC" | docker exec -i "lab-box-$b" docker exec -i coolify-db psql -X -q -U coolify -d coolify -v ON_ERROR_STOP=1 >/dev/null
  cb_dk "$b" pull -q alpine:3.21 >/dev/null
  cb_dk "$b" tag alpine:3.21 "ghcr.io/coollabsio/coolify:${CB_COOLIFY_VERSION}"
  key="$(cb_get appKey)"
  APP_KEY="$key" docker exec -e APP_KEY "lab-box-$b" docker run -d --name coolify --network coolify --restart unless-stopped -e APP_KEY \
    "ghcr.io/coollabsio/coolify:${CB_COOLIFY_VERSION}" sleep 2147483647 >/dev/null
  unset key
}

# cb_worker_ip: the address the Coolify `servers` row of the worker carries (the owner links the machines explicitly, so it is a name only)
cb_worker_ip() { hostname -I 2>/dev/null | awk '{print $1}' | grep . || echo 10.0.0.10; }

# ---- teardown ----------------------------------------------------------------------------------------------------------------------

# cb_cleanup: everything the box and the takeover made on this host. Only on a disposable host (lab_guard_destructive).
cb_cleanup() {
  lab_guard_destructive
  local c
  for c in $(docker ps -aq --filter 'name=^lab-box-' 2>/dev/null); do docker rm -f -v "$c" >/dev/null 2>&1 || true; done
  for c in tugra-proxy tugra-agent; do docker rm -f "$c" >/dev/null 2>&1 || true; done
  for c in $(docker ps -aq --filter 'name=^tugra_db_' 2>/dev/null) $(docker ps -aq --filter 'name=^tugra-app-' 2>/dev/null); do docker rm -f -v "$c" >/dev/null 2>&1 || true; done
  docker volume rm -f tugra-agent-data >/dev/null 2>&1 || true
  fleet_cleanup
  docker network rm "$CB_NET" >/dev/null 2>&1 || true
  cb_sudo rm -rf /data/coolify 2>/dev/null || true
  rm -rf "$CB_DIR"
}
