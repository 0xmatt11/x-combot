#!/usr/bin/env bash
# tty1 entry. dashboard (default) or log. Does not open a port.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODE_FILE="${X_COMBOT_TTY_MODE_FILE:-$ROOT/data/console-mode}"
MODE=""
if [[ -f "$MODE_FILE" ]]; then
  MODE="$(tr -cd 'a-z' < "$MODE_FILE" | head -c 16)"
fi
if [[ "$MODE" != "dashboard" && "$MODE" != "log" ]]; then
  MODE="${X_COMBOT_TTY_MODE:-dashboard}"
fi
LOG="${X_COMBOT_LOG:-$ROOT/logs/bot.log}"
case "$MODE" in
  log)
    mkdir -p "$(dirname "$LOG")"
    touch "$LOG"
    exec tail -n 40 -F "$LOG"
    ;;
  dashboard)
    exec "$ROOT/node_modules/.bin/tsx" "$ROOT/scripts/status-dashboard.ts"
    ;;
  *)
    echo "X_COMBOT_TTY_MODE must be dashboard or log" >&2
    exit 2
    ;;
esac
