#!/bin/sh
# What the hub's container runs: apply the database migrations, then become the hub. Runs in the hub's directory.
#
# A migration can be cut off: an update that waited too long recreates the container, a host restarts. Its record then stays open and no release
# starts on it, the previous one included. dist/prisma/settle-migration.js closes such a record with what really happened (it reads the answer
# from the database and touches no data), before the migrations run and once more when they fail or when this container is told to stop.
child= stopping=

# The shell is process 1: without a trap a stop is ignored, and after the grace period everything is killed with the record open.
stop() {
  stopping=1
  [ -z "$child" ] || kill -TERM "$child" 2>/dev/null
}
trap stop TERM INT

# Run a step that a stop can end. A trapped signal ends `wait` early, so it waits again until the step is really gone.
step() {
  "$@" &
  child=$!
  [ -z "$stopping" ] || kill -TERM "$child" 2>/dev/null
  while :; do
    wait "$child"; rc=$?
    kill -0 "$child" 2>/dev/null || break
  done
  child=
  return "$rc"
}

step node dist/prisma/settle-migration.js # if it can not tell, `migrate deploy` gives the reason
[ -z "$stopping" ] || exit 143

step prisma migrate deploy
rc=$?
if [ "$rc" -ne 0 ]; then
  # in the foreground: a stop has 10 seconds in all, and this is what they are for
  node dist/prisma/settle-migration.js --now
fi
[ -z "$stopping" ] || exit 143
[ "$rc" -eq 0 ] || exit "$rc"

# `exec` makes node process 1, so a stop reaches the hub and it flushes what it holds.
trap - TERM INT
exec node dist/main.js
