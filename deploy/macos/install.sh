#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
source "${SCRIPT_DIR}/common.sh"

DRY_RUN=0
SKIP_START=0
SERVICE_USER="${BRIEFDESK_SERVICE_USER:-_briefdesk}"
SERVICE_GROUP="${BRIEFDESK_SERVICE_GROUP:-_briefdesk}"
SOURCE_DIR="${REPO_ROOT}"
APP_DIR="${BRIEFDESK_APP_DIR:-/opt/briefdesk/app}"
NODE_BIN="${BRIEFDESK_NODE_BIN:-/opt/briefdesk/node/bin/node}"
BASE_VAR_DIR="${BRIEFDESK_VAR_DIR:-/var/lib/briefdesk}"
DATA_DIR="${BRIEFDESK_DATA_DIR:-${BASE_VAR_DIR}/data}"
DB_PATH="${BRIEFDESK_DB_PATH:-${DATA_DIR}/briefdesk.sqlite}"
VAULT_DIR="${BRIEFDESK_VAULT_DIR:-${DATA_DIR}/vault}"
KEYS_DIR="${BRIEFDESK_KEYS_DIR:-${BASE_VAR_DIR}/keys}"
BACKUP_DIR="${BRIEFDESK_BACKUP_DIR:-${BASE_VAR_DIR}/backups}"
LOG_DIR="${BRIEFDESK_LOG_DIR:-/var/log/briefdesk}"
PLIST_DIR="${BRIEFDESK_PLIST_DIR:-/Library/LaunchDaemons}"

API_LABEL="com.briefdesk.daemon"
WORKER_LABEL="com.briefdesk.worker"
API_PLIST_SRC="${SOURCE_DIR}/deploy/macos/${API_LABEL}.plist"
WORKER_PLIST_SRC="${SOURCE_DIR}/deploy/macos/${WORKER_LABEL}.plist"

usage() {
  cat <<'EOF'
BriefDesk macOS Native Installer (Dual LaunchDaemon: API + Worker)

Usage:
  install-macos.sh [options]

Options:
  --dry-run                Print planned actions without mutating the host (safe for CI)
  --source-dir <dir>       BriefDesk release/repo directory (default: repo root)
  --app-dir <dir>          Install app directory (default: /opt/briefdesk/app)
  --node-bin <path>        Path to Node >=24.15.0 binary (default: /opt/briefdesk/node/bin/node)
  --data-dir <dir>         Data directory for SQLite & Vault (default: /var/lib/briefdesk/data)
  --keys-dir <dir>         Master key directory (default: /var/lib/briefdesk/keys)
  --backup-dir <dir>       Encrypted backup directory (default: /var/lib/briefdesk/backups)
  --log-dir <dir>          Daemon log directory (default: /var/log/briefdesk)
  --plist-dir <dir>        LaunchDaemon directory (default: /Library/LaunchDaemons)
  --service-user <user>    Dedicated non-admin user (default: _briefdesk)
  --skip-start             Install files & plists without bootstrapping launchd services
  --help, -h               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-start)
      SKIP_START=1
      shift
      ;;
    --source-dir)
      SOURCE_DIR="$2"
      API_PLIST_SRC="${SOURCE_DIR}/deploy/macos/${API_LABEL}.plist"
      WORKER_PLIST_SRC="${SOURCE_DIR}/deploy/macos/${WORKER_LABEL}.plist"
      shift 2
      ;;
    --app-dir)
      APP_DIR="$2"
      shift 2
      ;;
    --node-bin)
      NODE_BIN="$2"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="$2"
      DB_PATH="${DATA_DIR}/briefdesk.sqlite"
      VAULT_DIR="${DATA_DIR}/vault"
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
  printf '[install-macos] %s\n' "$*"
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

require_root() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    log "dry-run mode active: skipping root check and host mutations"
    return 0
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Error: install-macos.sh must run as root (use sudo or --dry-run)." >&2
    exit 1
  fi
}

find_unused_system_id() {
  local id=390
  while dscl . -list /Users UniqueID 2>/dev/null | awk '{print $2}' | grep -qx "${id}" \
     || dscl . -list /Groups PrimaryGroupID 2>/dev/null | awk '{print $2}' | grep -qx "${id}"; do
    id=$((id + 1))
  done
  printf '%s\n' "${id}"
}

ensure_service_account() {
  log "Ensuring dedicated non-admin service account '${SERVICE_USER}' (group '${SERVICE_GROUP}')"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] dscl . -read /Groups/${SERVICE_GROUP} || create hidden system group ${SERVICE_GROUP}"
    echo "[dry-run] dscl . -read /Users/${SERVICE_USER} || create hidden non-admin user ${SERVICE_USER} (UserShell=/usr/bin/false, NFSHomeDirectory=${BASE_VAR_DIR})"
    return 0
  fi

  local sys_id=""
  if ! dscl . -read "/Groups/${SERVICE_GROUP}" >/dev/null 2>&1; then
    sys_id="$(find_unused_system_id)"
    dscl . -create "/Groups/${SERVICE_GROUP}"
    dscl . -create "/Groups/${SERVICE_GROUP}" PrimaryGroupID "${sys_id}"
    dscl . -create "/Groups/${SERVICE_GROUP}" RealName "BriefDesk Service Group"
    dscl . -create "/Groups/${SERVICE_GROUP}" Password "*"
  else
    sys_id="$(dscl . -read "/Groups/${SERVICE_GROUP}" PrimaryGroupID | awk '{print $2}')"
  fi

  if ! dscl . -read "/Users/${SERVICE_USER}" >/dev/null 2>&1; then
    local uid="${sys_id}"
    if dscl . -list /Users UniqueID 2>/dev/null | awk '{print $2}' | grep -qx "${uid}"; then
      uid="$(find_unused_system_id)"
    fi
    dscl . -create "/Users/${SERVICE_USER}"
    dscl . -create "/Users/${SERVICE_USER}" UniqueID "${uid}"
    dscl . -create "/Users/${SERVICE_USER}" PrimaryGroupID "${sys_id}"
    dscl . -create "/Users/${SERVICE_USER}" RealName "BriefDesk Service Account"
    dscl . -create "/Users/${SERVICE_USER}" UserShell /usr/bin/false
    dscl . -create "/Users/${SERVICE_USER}" NFSHomeDirectory "${BASE_VAR_DIR}"
    dscl . -create "/Users/${SERVICE_USER}" Password "*"
    dscl . -create "/Users/${SERVICE_USER}" IsHidden 1
  fi
}

check_inputs() {
  local input
  for input in "$API_PLIST_SRC" "$WORKER_PLIST_SRC" "$SOURCE_DIR/src/cli.mjs"; do
    [[ -f "$input" ]] || die "Missing release input: $input"
  done
  run_cmd plutil -lint "$API_PLIST_SRC" "$WORKER_PLIST_SRC"
  check_runtime
}

setup_directories_and_key() {
  log "Creating directories with strict permissions (0700 for data/keys/backups, 0600 for master.key)"
  make_root_directory "$APP_DIR"
  # Claim the legacy state anchor and mutable parents before privileged child operations.
  make_root_directory "$BASE_VAR_DIR"
  run_cmd chmod 0755 "$BASE_VAR_DIR"
  local directory
  for directory in "$DATA_DIR" "$KEYS_DIR" "$BACKUP_DIR" "$VAULT_DIR"; do
    make_root_directory "$directory"
    run_cmd chmod 0700 "$directory"
  done

  check_ancestors "$KEY_FILE"
  check_owned_path "$KEY_FILE" file "${SERVICE_UID:-0}"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    log "Would generate a 32-byte key if needed at ${KEY_FILE}"
  elif [[ ! -e "$KEY_FILE" ]]; then
    (umask 077; set -o noclobber; openssl rand -hex 32 > "$KEY_FILE")
  fi
  check_owned_path "$KEY_FILE" file "${SERVICE_UID:-0}"
  run_cmd chown -h "${SERVICE_USER}:${SERVICE_GROUP}" "$KEY_FILE"
  run_cmd chmod 0600 "$KEY_FILE"
  for directory in "$VAULT_DIR" "$BACKUP_DIR" "$KEYS_DIR" "$DATA_DIR"; do
    run_cmd chown -h "${SERVICE_USER}:${SERVICE_GROUP}" "$directory"
  done
  prepare_logs
}

install_plists() (
  log "Installing dual LaunchDaemon plists to $PLIST_DIR"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "Would render and install $API_PLIST_DEST and $WORKER_PLIST_DEST (0600)"
    return 0
  fi
  make_root_directory "$PLIST_DIR"
  local stage previous_api="" previous_worker=""
  stage="$(mktemp -d "${PLIST_DIR}/.briefdesk-install.XXXXXXXX")"
  trap 'rm -rf -- "$stage"' EXIT
  if [[ -f "$API_PLIST_DEST" ]]; then previous_api="$API_PLIST_DEST"; fi
  if [[ -f "$WORKER_PLIST_DEST" ]]; then previous_worker="$WORKER_PLIST_DEST"; fi
  stage_plist "$API_PLIST_SRC" "$previous_api" "$stage/api.plist" "$API_LABEL"
  stage_plist "$WORKER_PLIST_SRC" "$previous_worker" "$stage/worker.plist" "$WORKER_LABEL"
  mv -f "$stage/api.plist" "$API_PLIST_DEST"
  mv -f "$stage/worker.plist" "$WORKER_PLIST_DEST"
  rm -rf -- "$stage"
  trap - EXIT
)

start_daemons() {
  if [[ "${SKIP_START}" -eq 1 ]]; then
    log "--skip-start enabled: skipping launchctl bootstrap"
    return 0
  fi

  log "Bootstrapping dual LaunchDaemons via launchctl"
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "[dry-run] launchctl bootout system/${WORKER_LABEL} || true"
    echo "[dry-run] launchctl bootout system/${API_LABEL} || true"
    echo "[dry-run] launchctl bootstrap system ${API_PLIST_DEST}"
    echo "[dry-run] launchctl kickstart -k system/${API_LABEL}"
    echo "[dry-run] launchctl bootstrap system ${WORKER_PLIST_DEST}"
    echo "[dry-run] launchctl kickstart -k system/${WORKER_LABEL}"
    return 0
  fi

  launchctl bootout "system/${WORKER_LABEL}" >/dev/null 2>&1 || true
  launchctl bootout "system/${API_LABEL}" >/dev/null 2>&1 || true
  launchctl bootstrap system "${API_PLIST_DEST}"
  launchctl kickstart -k "system/${API_LABEL}"
  launchctl bootstrap system "${WORKER_PLIST_DEST}"
  launchctl kickstart -k "system/${WORKER_LABEL}"
}

main() {
  require_root
  SERVICE_UID="$(id -u "$SERVICE_USER" 2>/dev/null || true)"
  [[ "$SERVICE_UID" != 0 ]] || die 'The BriefDesk service account must be non-root.'
  normalize_deployment_paths
  check_service_paths
  check_log_paths
  check_inputs
  ensure_service_account
  SERVICE_UID="$(id -u "$SERVICE_USER" 2>/dev/null || true)"
  setup_directories_and_key
  sync_release "$APP_DIR"
  install_plists
  start_daemons
  log "Installation plan completed."
  log "Verify with: curl -fsS http://127.0.0.1:3456/api/v1/health && launchctl print system/${API_LABEL} && launchctl print system/${WORKER_LABEL}"
}

main
