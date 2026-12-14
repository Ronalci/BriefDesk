#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
source "${SCRIPT_DIR}/macos-common.sh"

DRY_RUN=0
CONFIRMED=0
PURGE_DATA=0
REMOVE_USER=0
SERVICE_USER="${BRIEFDESK_SERVICE_USER:-_briefdesk}"
SERVICE_GROUP="${BRIEFDESK_SERVICE_GROUP:-_briefdesk}"
APP_DIR="${BRIEFDESK_APP_DIR:-/opt/briefdesk/app}"
BASE_VAR_DIR="${BRIEFDESK_VAR_DIR:-/var/lib/briefdesk}"
DATA_DIR="${BRIEFDESK_DATA_DIR:-${BASE_VAR_DIR}/data}"
KEYS_DIR="${BRIEFDESK_KEYS_DIR:-${BASE_VAR_DIR}/keys}"
BACKUP_DIR="${BRIEFDESK_BACKUP_DIR:-${BASE_VAR_DIR}/backups}"
LOG_DIR="${BRIEFDESK_LOG_DIR:-/var/log/briefdesk}"
PLIST_DIR="${BRIEFDESK_PLIST_DIR:-/Library/LaunchDaemons}"

API_LABEL="com.briefdesk.daemon"
WORKER_LABEL="com.briefdesk.worker"

usage() {
  cat <<'EOF'
BriefDesk macOS Uninstaller (Safe Default: Keeps Data & Encrypted Backups)

Usage:
  uninstall-macos.sh [options]

Options:
  --dry-run                Show services to stop, paths to remove & paths preserved (safe for CI)
  --confirm                Required to execute removal when not in --dry-run mode
  --purge-data             Also remove SQLite, Vault, and master.key (backups are ALWAYS preserved)
  --remove-user            Also remove dedicated _briefdesk macOS user & group
  --app-dir <dir>          Installed app directory (default: /opt/briefdesk/app)
  --data-dir <dir>         Data directory (default: /var/lib/briefdesk/data)
  --keys-dir <dir>         Keys directory (default: /var/lib/briefdesk/keys)
  --backup-dir <dir>       Backup directory (always preserved; default: /var/lib/briefdesk/backups)
  --log-dir <dir>          Log directory (default: /var/log/briefdesk)
  --plist-dir <dir>        LaunchDaemon directory (default: /Library/LaunchDaemons)
  --service-user <user>    Dedicated service user (default: _briefdesk)
  --help, -h               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --confirm)
      CONFIRMED=1
      shift
      ;;
    --purge-data)
      PURGE_DATA=1
      shift
      ;;
    --remove-user)
      REMOVE_USER=1
      shift
      ;;
    --app-dir)
      APP_DIR="$2"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="$2"
      shift 2
      ;;
    --keys-dir)
      KEYS_DIR="$2"
      shift 2
      ;;
    --backup-dir)
      BACKUP_DIR="$2"
      shift 2
      ;;
    --log-dir)
      LOG_DIR="$2"
      shift 2
      ;;
    --plist-dir)
      PLIST_DIR="$2"
      shift 2
      ;;
    --service-user)
      SERVICE_USER="$2"
      SERVICE_GROUP="$2"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

log() {
  printf '[uninstall-macos] %s\n' "$*"
}

run_cmd() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

validate_removal_plan() {
  local backup_input
  backup_input="$(absolute_path "$BACKUP_DIR")"
  APP_DIR="$(safe_target "$APP_DIR")"
  LOG_DIR="$(safe_target "$LOG_DIR")"
  PLIST_DIR="$(safe_target "$PLIST_DIR")"
  DATA_DIR="$(safe_target "$DATA_DIR")"
  KEYS_DIR="$(safe_target "$KEYS_DIR")"
  BACKUP_DIR="$(canonical_path "$BACKUP_DIR")"
  API_PLIST_DEST="$(safe_target "${PLIST_DIR}/${API_LABEL}.plist")"
  WORKER_PLIST_DEST="$(safe_target "${PLIST_DIR}/${WORKER_LABEL}.plist")"
  KEY_FILE="$(safe_target "${KEYS_DIR}/master.key")"

  local target preserved
  require_disjoint "$DATA_DIR" "$BACKUP_DIR"
  for target in "$APP_DIR" "$LOG_DIR" "$API_PLIST_DEST" "$WORKER_PLIST_DEST"; do
    for preserved in "$DATA_DIR" "$KEYS_DIR" "$BACKUP_DIR"; do
      require_disjoint "$target" "$preserved"
    done
  done
  # Keep a configured backup symlink itself if it is inside a removal tree.
  local prefix="$backup_input" parent entry
  while [[ "$prefix" != / && -n "$prefix" ]]; do
    prefix="${prefix%/}"
    parent="$(canonical_path "${prefix%/*}/")"
    entry="${parent%/}/${prefix##*/}"
    if [[ -L "$entry" ]]; then
      for target in "$APP_DIR" "$LOG_DIR" "$DATA_DIR" "$API_PLIST_DEST" "$WORKER_PLIST_DEST"; do
        require_disjoint "$target" "$entry"
      done
    fi
    prefix="${prefix%/*}"
  done
  for target in "$APP_DIR" "$LOG_DIR" "$DATA_DIR" "$KEYS_DIR" "$BACKUP_DIR"; do
    [[ ! -e "$target" || -d "$target" ]] || die "Expected directory: $target"
  done
  if [[ "$PURGE_DATA" -eq 1 ]]; then
    require_disjoint "$DATA_DIR" "$KEYS_DIR"
    require_disjoint "$KEY_FILE" "$BACKUP_DIR"
  fi
  for target in "$API_PLIST_DEST" "$WORKER_PLIST_DEST" "$KEY_FILE"; do
    [[ ! -e "$target" || -f "$target" ]] || die "Expected regular file: $target"
  done
}

remove_target() (
  local option="$1" path="$2" parent="${2%/*}"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    run_cmd rm "$option" -- "$path"
    return
  fi
  [[ -e "$path" || -L "$path" ]] || return 0
  reject_symlinks "$path"
  # Pin the validated parent while removing its entry, including a file in keys/.
  cd -P "${parent:-/}"
  [[ "$(pwd -P)" == "${parent:-/}" ]] || die "Cleanup parent changed: $parent"
  local name="./${path##*/}"
  [[ ! -L "$name" ]] || die "Cleanup target became a symbolic link: $path"
  rm "$option" -- "$name"
)

print_plan() {
  log "Services to stop: ${WORKER_LABEL}, ${API_LABEL}"
  log "Program & config paths to remove: ${WORKER_PLIST_DEST}, ${API_PLIST_DEST}, ${APP_DIR}, ${LOG_DIR}"
  if [[ "${PURGE_DATA}" -eq 1 ]]; then
    log "Data paths to purge (--purge-data): ${DATA_DIR}, ${KEYS_DIR}/master.key"
    log "Paths preserved (always kept): ${BACKUP_DIR}"
  else
    log "Paths preserved (safe default): ${DATA_DIR}, ${KEYS_DIR}, ${BACKUP_DIR}"
  fi
  if [[ "${REMOVE_USER}" -eq 1 ]]; then
    log "Service account to remove (--remove-user): ${SERVICE_USER} / ${SERVICE_GROUP}"
  fi
}

main() {
  validate_removal_plan
  print_plan

  if [[ "${DRY_RUN}" -eq 0 && "${CONFIRMED}" -eq 0 ]]; then
    log "Safety stop: pass --confirm to execute uninstall (or --dry-run to preview)."
    exit 0
  fi

  if [[ "${DRY_RUN}" -eq 0 && "$(id -u)" -ne 0 ]]; then
    echo "Error: uninstall-macos.sh must run as root when --confirm is set (use sudo or --dry-run)." >&2
    exit 1
  fi

  stop_service "$WORKER_LABEL"
  stop_service "$API_LABEL"

  remove_target -f "$WORKER_PLIST_DEST"
  remove_target -f "$API_PLIST_DEST"
  remove_target -rf "$APP_DIR"
  remove_target -rf "$LOG_DIR"

  if [[ "${PURGE_DATA}" -eq 1 ]]; then
    remove_target -rf "$DATA_DIR"
    remove_target -f "$KEY_FILE"
    log "Purged instance data and master.key; encrypted backups preserved in ${BACKUP_DIR}."
  else
    log "Preserved instance data (${DATA_DIR}), keys (${KEYS_DIR}), and backups (${BACKUP_DIR})."
  fi

  if [[ "${REMOVE_USER}" -eq 1 ]]; then
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      echo "[dry-run] dscl . -delete /Users/${SERVICE_USER} || true"
      echo "[dry-run] dscl . -delete /Groups/${SERVICE_GROUP} || true"
    else
      dscl . -delete "/Users/${SERVICE_USER}" >/dev/null 2>&1 || true
      dscl . -delete "/Groups/${SERVICE_GROUP}" >/dev/null 2>&1 || true
    fi
  fi

  log "Uninstall complete."
}

main
