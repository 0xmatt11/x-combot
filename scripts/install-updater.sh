#!/bin/sh
# Install the self-update timer. Run as root on the host.
# Paths and the account name come from arguments. Nothing here is a secret.
set -eu

ROOT=""
USER_NAME=""
STATE_DIR=""
INTERVAL="5min"
ENABLE_KICK=0

usage() {
  echo "Usage: install-updater.sh --root <install-dir> --user <service-user> [--state-dir <dir>] [--interval 5min] [--enable-kick]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT=${2:-}; shift 2 ;;
    --user) USER_NAME=${2:-}; shift 2 ;;
    --state-dir) STATE_DIR=${2:-}; shift 2 ;;
    --interval) INTERVAL=${2:-}; shift 2 ;;
    --enable-kick) ENABLE_KICK=1; shift ;;
    *) usage ;;
  esac
done

if [ -z "$ROOT" ] || [ -z "$USER_NAME" ]; then
  usage
fi
if [ -z "$STATE_DIR" ]; then
  STATE_DIR="${ROOT}/.xcombot-updater"
fi

NODE_BIN=$(command -v node)
TSX="${ROOT}/node_modules/tsx/dist/cli.mjs"
SRC="$(cd "$(dirname "$0")/.." && pwd)"

install -d -o "$USER_NAME" -g "$USER_NAME" -m 0750 "$STATE_DIR"
install -d -o "$USER_NAME" -g "$USER_NAME" -m 0750 "${STATE_DIR}/requests" "${STATE_DIR}/builds" "${STATE_DIR}/outbox"

render() {
  sed \
    -e "s#@INSTALL_ROOT@#${ROOT}#g" \
    -e "s#@SERVICE_USER@#${USER_NAME}#g" \
    -e "s#@STATE_DIR@#${STATE_DIR}#g" \
    -e "s#@INTERVAL@#${INTERVAL}#g" \
    -e "s#@NODE_BIN@#${NODE_BIN}#g" \
    -e "s#@TSX@#${TSX}#g" \
    "$1"
}

render "${SRC}/deploy/systemd/x-combot-update.service.in" > /etc/systemd/system/x-combot-update.service
render "${SRC}/deploy/systemd/x-combot-update.timer.in" > /etc/systemd/system/x-combot-update.timer
render "${SRC}/deploy/systemd/x-combot-backup.service.in" > /etc/systemd/system/x-combot-backup.service
render "${SRC}/deploy/systemd/x-combot-backup.timer.in" > /etc/systemd/system/x-combot-backup.timer

install -m 0755 "${SRC}/deploy/sbin/xcombot-service-ctl" /usr/local/sbin/xcombot-service-ctl
render "${SRC}/deploy/sudoers/xcombot-update.in" > /etc/sudoers.d/xcombot-update
chmod 0440 /etc/sudoers.d/xcombot-update
visudo -cf /etc/sudoers.d/xcombot-update

if [ "$ENABLE_KICK" -eq 1 ]; then
  install -m 0755 "${SRC}/deploy/sbin/xcombot-update-kick" /usr/local/sbin/xcombot-update-kick
  echo "${USER_NAME} ALL=(root) NOPASSWD: /usr/local/sbin/xcombot-update-kick" > /etc/sudoers.d/xcombot-update-kick
  chmod 0440 /etc/sudoers.d/xcombot-update-kick
  visudo -cf /etc/sudoers.d/xcombot-update-kick
fi

systemctl daemon-reload
systemctl enable --now x-combot-update.timer
systemctl enable --now x-combot-backup.timer
echo "Update timer installed. Set backup paths in the environment before the first backup run."
