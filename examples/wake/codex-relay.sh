#!/bin/sh
# Codex does not wake when a background command ends. This runs the waiter over and over and, each time it returns,
# queues a message with "codex queue", which does wake an idle session.
#
#   ./codex-relay.sh node wait.mjs --source events.log [--as <name>] [--dir <path>]
#
# A stop hook starts it for you: check-waiter.mjs --relay. By hand, start it from inside Codex (it needs CODEX_THREAD_ID),
# outside the sandbox, as one of Codex's own background terminals. Started by the hook it ends with Codex; by hand it
# goes on, and each event then runs a turn you do not see. .wake/stop ends either at the next event. It also ends after
# RELAY_MAX_HOURS (default 8), at the first event past that.
#
# The queued message arrives with the user's authority, so it never carries the event text.
# It goes through the shared background server when one runs, which reaches a Codex started without it too; else directly.
thread=${CODEX_THREAD_ID:?not running inside a Codex shell}
: "${1:?usage: codex-relay.sh <waiter command>}"
# The waiter's own --dir and --as say where its files are.
dir=${WAKE_DIR:-.wake}
name=default
before=
for word in "$@"; do
  case $before in --dir) dir=$word ;; --as) name=$word ;; esac
  before=$word
done
# Inside the sandbox it could hear events and never deliver one. Better to end now: then no waiter runs, and the stop hook says so.
if [ ! -w "${CODEX_HOME:-$HOME/.codex}" ]; then
  echo 'relay: NOT started. It is inside the sandbox and cannot reach Codex. Start it again with sandbox_permissions "require_escalated".' >&2
  exit 1
fi
export WAKE_PARENT=$$ # the waiter ends when this relay does: alone it would look like a waiter, and wake nobody
message="A watched event arrived. Read the newest lines in $dir/$name.events."
[ ! -e "$dir/stop" ] || { echo "relay: $dir/stop exists, so nothing is watched; remove it to start" >&2; exit 1; }
ends=$(( $(date +%s) + ${RELAY_MAX_HOURS:-8} * 3600 ))
while [ ! -e "$dir/stop" ] && [ "$(date +%s)" -lt "$ends" ]; do
  "$@" >/dev/null || exit $?
  [ -e "$dir/stop" ] && break
  until codex queue --remote unix:// --thread "$thread" --message "$message" ||
    codex queue --thread "$thread" --message "$message"; do
    echo "relay: could not queue, trying again" >&2
    sleep 10
    [ -e "$dir/stop" ] && exit 1
  done
done
