#!/bin/sh
# Codex does not wake when a background command ends. This runs the waiter over and over and, each time it returns,
# queues a message with "codex queue", which does wake an idle session.
#
#   ./codex-relay.sh 'node wait.mjs --source events.log' [<directory of the waiter's files, default $WAKE_DIR or .wake>]
#
# Start it from inside Codex (it needs CODEX_THREAD_ID), outside the sandbox, as one of Codex's own background
# terminals: detached with nohup or setsid, /stop cannot reach it. It keeps running after you quit
# Codex, and each event then runs a turn you do not see: create .wake/stop to end it. It also ends by itself after
# RELAY_MAX_HOURS (default 8), at the first event past that.
#
# The queued message arrives with the user's authority, so it never carries the event text.
# It goes to the shared background server first, then to a Codex that runs without one. RELAY_NO_SERVER=1 leaves the
# shared server alone.
thread=${CODEX_THREAD_ID:?not running inside a Codex shell}
command=${1:?usage: codex-relay.sh '<waiter command>'}
dir=${2:-${WAKE_DIR:-.wake}}
# Inside the sandbox it could hear events and never deliver one. Better to end now: then no waiter runs, and the stop hook says so.
if [ ! -w "${CODEX_HOME:-$HOME/.codex}" ]; then
  echo 'relay: NOT started. It is inside the sandbox and cannot reach Codex. Start it again with sandbox_permissions "require_escalated".' >&2
  exit 1
fi
export WAKE_PARENT=$$ # the waiter ends when this relay does: alone it would look like a waiter, and wake nobody
name=$(printf '%s\n' "$command" | sed -n 's/.*--as \([A-Za-z0-9_.-][A-Za-z0-9_.-]*\).*/\1/p')
message="A watched event arrived. Read the newest lines in $dir/${name:-default}.events."
[ ! -e "$dir/stop" ] || { echo "relay: $dir/stop exists, so nothing is watched; remove it to start" >&2; exit 1; }
ends=$(( $(date +%s) + ${RELAY_MAX_HOURS:-8} * 3600 ))
while [ ! -e "$dir/stop" ] && [ "$(date +%s)" -lt "$ends" ]; do
  sh -c "$command" >/dev/null || exit $?
  [ -e "$dir/stop" ] && break
  until { [ -z "$RELAY_NO_SERVER" ] && codex queue --remote unix:// --thread "$thread" --message "$message"; } ||
    codex queue --thread "$thread" --message "$message"; do
    echo "relay: could not queue, trying again" >&2
    sleep 10
    [ -e "$dir/stop" ] && exit 1
  done
done
