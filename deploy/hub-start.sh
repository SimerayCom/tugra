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
if [ -n "$stopping" ]; then
  # the release that comes next must not find the record open
  node dist/prisma/settle-migration.js --now
  exit 143
fi

step prisma migrate deploy
migrated=$? # not `rc`: the next step sets that one
if [ "$migrated" -ne 0 ]; then
  # another hub may be at the migrations, which makes this one fail: it is not stopped
  [ -n "$stopping" ] || step node dist/prisma/settle-migration.js
  # told to stop: 10 seconds in all, so what is left of the own migration is ended at once (in the foreground, so that nothing cuts this short)
  [ -z "$stopping" ] || node dist/prisma/settle-migration.js --now
fi
[ -z "$stopping" ] || exit 143
[ "$migrated" -eq 0 ] || exit "$migrated"

# `exec` makes node process 1, so a stop reaches the hub and it flushes what it holds.
trap - TERM INT
exec node dist/main.js
