#!/usr/bin/env bash
# Pids of node or tsx that are running this checkout's src/index.ts.
# Shells and ssh are ignored, even when their command line mentions that path.
# Ancestors of the excluded pid are ignored so the guard does not see itself.
#
# Usage: live_bot_pids <repo-root> <exclude-pid>

live_bot_pids() {
  local root="$1"
  local exclude="${2:-}"
  local index resolved
  index="${root}/src/index.ts"
  resolved="$(readlink -f "$index" 2>/dev/null || printf '%s' "$index")"

  declare -A skip=()
  local pid="$exclude"
  while [[ -n "$pid" && "$pid" != "0" ]]; do
    skip["$pid"]=1
    if [[ ! -r "/proc/${pid}/status" ]]; then
      break
    fi
    pid="$(awk '/^PPid:/ { print $2; exit }' "/proc/${pid}/status" 2>/dev/null || printf '0')"
  done

  local cmdfile comm base cwd arg abs real
  local -a args
  shopt -s nullglob
  for cmdfile in /proc/[0-9]*/cmdline; do
    pid="${cmdfile#/proc/}"
    pid="${pid%/cmdline}"
    [[ -n "${skip[$pid]:-}" ]] && continue
    comm="$(tr -d '\0' <"/proc/${pid}/comm" 2>/dev/null || true)"
    case "$comm" in
      ssh|sshd|bash|sh|dash|zsh|ksh|ash|sudo|su|login|systemd) continue ;;
    esac
    mapfile -d '' args <"$cmdfile" || true
    [[ ${#args[@]} -gt 0 ]] || continue
    base="$(basename "${args[0]}")"
    case "$base" in
      node|nodejs|tsx) ;;
      *) continue ;;
    esac
    cwd="$(readlink -f "/proc/${pid}/cwd" 2>/dev/null || true)"
    for arg in "${args[@]}"; do
      case "$arg" in
        /*) abs="$arg" ;;
        *)
          [[ -n "$cwd" ]] || continue
          abs="${cwd}/${arg}"
          ;;
      esac
      real="$(readlink -f "$abs" 2>/dev/null || true)"
      if [[ -n "$real" && "$real" == "$resolved" ]]; then
        printf '%s\n' "$pid"
        break
      fi
    done
  done
}
