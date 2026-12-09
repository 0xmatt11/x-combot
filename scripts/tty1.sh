#!/usr/bin/env bash
# tty1 entry. dashboard (default) or log. Does not open a port.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MODE="${X_COMBOT_TTY_MODE:-dashboard}"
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
