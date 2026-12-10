#!/bin/sh
# Install the self-update timer. Run as root on the host.
# Paths and the account name come from arguments. Nothing here is a secret.
# Backup units are not installed unless --with-backups is passed.
set -eu

ROOT=""
USER_NAME=""
STATE_DIR=""
INTERVAL="5min"
ENABLE_KICK=0
WITH_BACKUPS=0

help() {
  cat <<'EOF'
Usage: install-updater.sh --root <install-dir> --user <service-user> [options]

Installs the update timer. Does not install a backup timer unless --with-backups
is passed. If a backup timer for this bot is already installed, --with-backups
leaves that timer alone.

Options:
  --state-dir <dir>   updater state directory (default: <install-dir>/.xcombot-updater)
  --interval <span>   how often the update timer runs (default: 5min)
  --enable-kick       let the service account start the update unit immediately
  --with-backups      install this script's backup timer when none is already present,
                      and install the manual backup helper
  --help              show this help
EOF
}

# Names of installed backup timers for this bot, one per line.
backup_timer_names() {
  dirs="${XCOMBOT_SYSTEMD_DIRS-/etc/systemd/system /lib/systemd/system /usr/lib/systemd/system /run/systemd/system}"
  # shellcheck disable=SC2086
  for dir in $dirs; do
    [ -d "$dir" ] || continue
    find "$dir" -maxdepth 1 -type f \( -name '*x-combot*backup*.timer' -o -name '*backup*x-combot*.timer' \) -printf '%f\n' 2>/dev/null || true
  done
  if [ -z "${XCOMBOT_SYSTEMD_DIRS+x}" ] && command -v systemctl >/dev/null 2>&1; then
    systemctl list-unit-files --type=timer --no-legend --no-pager 2>/dev/null \
      | awk '{ print $1 }' \
      | grep -E '(x-combot.*backup|backup.*x-combot)\.timer$' || true
  fi
}

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  help
  exit 0
fi

if [ "${XCOMBOT_INSTALL_TEST:-}" = "backup-timers" ]; then
  names="$(backup_timer_names | awk 'NF && !seen[$0]++')"
  if [ -n "$names" ]; then
    printf '%s\n' "$names"
    exit 0
  fi
  exit 1
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --root) ROOT=${2:-}; shift 2 ;;
    --user) USER_NAME=${2:-}; shift 2 ;;
    --state-dir) STATE_DIR=${2:-}; shift 2 ;;
    --interval) INTERVAL=${2:-}; shift 2 ;;
    --enable-kick) ENABLE_KICK=1; shift ;;
    --with-backups) WITH_BACKUPS=1; shift ;;
    --help|-h) help; exit 0 ;;
    *) help >&2; exit 2 ;;
  esac
done

if [ -z "$ROOT" ] || [ -z "$USER_NAME" ]; then
  help >&2
  exit 2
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

if [ "$WITH_BACKUPS" -eq 1 ]; then
  install -m 0755 "${SRC}/deploy/sbin/xcombot-backup" /usr/local/sbin/xcombot-backup
  render "${SRC}/deploy/sudoers/xcombot-backup.in" > /etc/sudoers.d/xcombot-backup
  chmod 0440 /etc/sudoers.d/xcombot-backup
  visudo -cf /etc/sudoers.d/xcombot-backup
  existing="$(backup_timer_names | awk 'NF && !seen[$0]++')"
  if [ -n "$existing" ]; then
    echo "A backup timer for this bot is already installed. Leaving it alone."
  else
    render "${SRC}/deploy/systemd/x-combot-backup.service.in" > /etc/systemd/system/x-combot-backup.service
    render "${SRC}/deploy/systemd/x-combot-backup.timer.in" > /etc/systemd/system/x-combot-backup.timer
  fi
fi

systemctl daemon-reload
systemctl enable --now x-combot-update.timer
if [ "$WITH_BACKUPS" -eq 1 ] && [ -z "${existing:-}" ]; then
  systemctl enable --now x-combot-backup.timer
  echo "Backup timer installed. Set the backup paths in the environment before the first run."
fi
echo "Update timer installed."
