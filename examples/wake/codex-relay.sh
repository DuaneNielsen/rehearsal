#!/bin/sh
# Codex does not wake when a background command ends. This runs the waiter over and over and, each time it returns,
# queues a message with "codex queue", which does wake an idle session.
#
#   ./codex-relay.sh 'node wait.mjs --source events.log'
#
# Start it from inside Codex (it needs CODEX_THREAD_ID) and outside the sandbox. It keeps running after you quit
# Codex, and each event then runs a turn you do not see: create .wake/stop to end it. It also ends by itself after
# RELAY_MAX_HOURS (default 8), at the first event past that.
#
# The queued message arrives with the user's authority, so it never carries the event text.
thread=${CODEX_THREAD_ID:?not running inside a Codex shell}
command=${1:?usage: codex-relay.sh '<waiter command>'}
dir=${WAKE_DIR:-.wake}
message="A watched event arrived. Read the newest lines in $dir/default.events."
ends=$(( $(date +%s) + ${RELAY_MAX_HOURS:-8} * 3600 ))
while [ ! -e "$dir/stop" ] && [ "$(date +%s)" -lt "$ends" ]; do
  sh -c "$command" >/dev/null || exit $?
  [ -e "$dir/stop" ] && break
  until codex queue --remote unix:// --thread "$thread" --message "$message" ||
    codex queue --thread "$thread" --message "$message"; do
    echo "relay: could not queue, trying again" >&2
    sleep 10
    [ -e "$dir/stop" ] && exit 1
  done
done
