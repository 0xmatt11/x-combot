#!/bin/sh
# Nightly encrypted copy of bot state. The archive is what you pull off the machine.
# Required environment:
#   XCOMBOT_BACKUP_SOURCE   directory to archive (the bot state directory)
#   XCOMBOT_BACKUP_DEST     directory that receives the encrypted archive
#   XCOMBOT_BACKUP_RECIPIENT  age recipient (a public key, not a secret)
set -eu

if [ -z "${XCOMBOT_BACKUP_SOURCE:-}" ] || [ -z "${XCOMBOT_BACKUP_DEST:-}" ] || [ -z "${XCOMBOT_BACKUP_RECIPIENT:-}" ]; then
  echo "Backup is not configured yet."
  exit 0
fi

mkdir -p "$XCOMBOT_BACKUP_DEST"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
archive="${XCOMBOT_BACKUP_DEST}/state-${stamp}.tar.gz.age"
parent=$(dirname "$XCOMBOT_BACKUP_SOURCE")
base=$(basename "$XCOMBOT_BACKUP_SOURCE")
tar -C "$parent" -cz "$base" | age -r "$XCOMBOT_BACKUP_RECIPIENT" -o "$archive"
chmod 0600 "$archive"
echo "Wrote an encrypted state archive."
