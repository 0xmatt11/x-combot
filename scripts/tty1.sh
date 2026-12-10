#!/usr/bin/env bash
# tty1 entry. dashboard (default) or log. Watches the mode file and switches.
# Does not open a port. Restart this unit once after an upgrade so it is this script.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODE_FILE="${X_COMBOT_TTY_MODE_FILE:-$ROOT/data/console-mode}"
LOG="${X_COMBOT_LOG:-$ROOT/logs/bot.log}"
POLL="${X_COMBOT_TTY_POLL_SEC:-1}"

read_mode() {
  local mode=""
  if [[ -f "$MODE_FILE" ]]; then
    mode="$(tr -cd 'a-z' < "$MODE_FILE" | head -c 16)"
  fi
  if [[ "$mode" != "dashboard" && "$mode" != "log" ]]; then
    mode="${X_COMBOT_TTY_MODE:-dashboard}"
  fi
  printf '%s' "$mode"
}

child=""
stop_child() {
  if [[ -z "${child}" ]]; then
    return 0
  fi
  kill -- "-${child}" 2>/dev/null || kill "${child}" 2>/dev/null || true
  wait "${child}" 2>/dev/null || true
  child=""
}

on_term() {
  stop_child
  exit 0
}
trap on_term INT TERM
trap stop_child EXIT
set -m || true

current=""
while true; do
  mode="$(read_mode)"
  if [[ -n "${child}" ]] && ! kill -0 "${child}" 2>/dev/null; then
    wait "${child}" 2>/dev/null || true
    child=""
    current=""
  fi
  if [[ "$mode" != "$current" || -z "${child}" ]]; then
    stop_child
    current="$mode"
    case "$mode" in
      log)
        mkdir -p "$(dirname "$LOG")"
        touch "$LOG"
        if [[ -n "${X_COMBOT_TTY_TAIL_CMD:-}" ]]; then
          # Operator override for tests. Not a shell pipeline.
          ${X_COMBOT_TTY_TAIL_CMD} &
        else
          tail -n 40 -F "$LOG" &
        fi
        ;;
      dashboard)
        if [[ -n "${X_COMBOT_TTY_DASHBOARD_CMD:-}" ]]; then
          ${X_COMBOT_TTY_DASHBOARD_CMD} &
        else
          "$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/status-dashboard.ts" &
        fi
        ;;
      *)
        echo "X_COMBOT_TTY_MODE must be dashboard or log" >&2
        exit 2
        ;;
    esac
    child=$!
  fi
  sleep "$POLL"
done
