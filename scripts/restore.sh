#!/usr/bin/env bash
# Copy a decrypted backup into a stopped install.
# Decrypt the archive yourself first. This script does not decrypt.
# It refuses to run while the bot service or process is active.
set -euo pipefail

ROOT="${X_COMBOT_RESTORE_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
SRC="${1:-}"
DATA_DIR="${X_COMBOT_DATA_DIR:-$ROOT/data}"

if [[ -z "$SRC" || "$SRC" == "-h" || "$SRC" == "--help" ]]; then
  echo "Usage: npm run restore -- /path/to/decrypted-backup" >&2
  echo "Stop the bot service first." >&2
  echo "Copies bot.sqlite, chat-keys.json, chat-remote-keys.json, tokens.json, and .env." >&2
  exit 2
fi

service_active() {
  if [[ -n "${X_COMBOT_RESTORE_ACTIVE_CMD:-}" ]]; then
    bash -c "$X_COMBOT_RESTORE_ACTIVE_CMD"
    return $?
  fi
  if command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet x-combot.service; then
      return 0
    fi
  fi
  if pgrep -f -- 'tsx src/index\.ts' >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

if service_active; then
  echo "Refusing to restore while the bot service is active. Stop it first." >&2
  exit 1
fi

for name in bot.sqlite chat-keys.json chat-remote-keys.json tokens.json .env; do
  if [[ ! -f "$SRC/$name" ]]; then
    echo "Missing ${name} in the decrypted backup directory." >&2
    exit 1
  fi
done

mkdir -p "$DATA_DIR"
# A leftover WAL from a crash would replay over the restored database.
rm -f "$DATA_DIR/bot.sqlite-wal" "$DATA_DIR/bot.sqlite-shm"
install -m 0600 "$SRC/bot.sqlite" "$DATA_DIR/bot.sqlite"
install -m 0600 "$SRC/chat-keys.json" "$DATA_DIR/chat-keys.json"
install -m 0600 "$SRC/chat-remote-keys.json" "$DATA_DIR/chat-remote-keys.json"
install -m 0600 "$SRC/tokens.json" "$DATA_DIR/tokens.json"
install -m 0600 "$SRC/.env" "$ROOT/.env"
for extra in bot.sqlite-wal bot.sqlite-shm; do
  if [[ -f "$SRC/$extra" ]]; then
    install -m 0600 "$SRC/$extra" "$DATA_DIR/$extra"
  fi
done
echo "Restored data files. Start the service when you are ready."
