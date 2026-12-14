#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
source "${SCRIPT_DIR}/common.sh"

DRY_RUN=0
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
RECOVERY_KEY="${BRIEFDESK_RECOVERY_KEY:-}"
RECOVERY_KEY_FILE="${BRIEFDESK_RECOVERY_KEY_FILE:-}"

API_LABEL="com.briefdesk.daemon"
WORKER_LABEL="com.briefdesk.worker"
API_PLIST_SRC="${SOURCE_DIR}/deploy/macos/${API_LABEL}.plist"
WORKER_PLIST_SRC="${SOURCE_DIR}/deploy/macos/${WORKER_LABEL}.plist"

usage() {
  cat <<'EOF'
BriefDesk macOS Upgrader (Stop -> Pre-upgrade Encrypted Backup -> Migrate -> Restart)

Usage:
  upgrade-macos.sh [options]

Options:
  --dry-run                    Print planned upgrade & migration steps without mutating host
  --source-dir <dir>           New BriefDesk release/repo directory (default: repo root)
  --app-dir <dir>              Installed app directory (default: /opt/briefdesk/app)
  --node-bin <path>            Path to Node binary (default: /opt/briefdesk/node/bin/node)
  --data-dir <dir>             Data directory (default: /var/lib/briefdesk/data)
  --keys-dir <dir>             Keys directory (default: /var/lib/briefdesk/keys)
  --backup-dir <dir>           Encrypted backup directory (default: /var/lib/briefdesk/backups)
  --log-dir <dir>              Daemon log directory (default: /var/log/briefdesk)
  --plist-dir <dir>            LaunchDaemon directory (default: /Library/LaunchDaemons)
  --recovery-key <key>         Recovery key for mandatory pre-upgrade encrypted backup
  --recovery-key-file <path>   File containing recovery key for pre-upgrade encrypted backup
  --service-user <user>        Dedicated service user (default: _briefdesk)
  --help, -h                   Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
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
    --recovery-key)
      RECOVERY_KEY="$2"
      shift 2
      ;;
    --recovery-key-file)
      RECOVERY_KEY_FILE="$2"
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

APP_STAGE=""
PLIST_STAGE=""
UPGRADE_LOCK=""
BACKUP_RUN_DIR=""
API_WAS_LOADED=0
WORKER_WAS_LOADED=0
STOP_ATTEMPTED=0
PLISTS_CHANGING=0
RESTART_ATTEMPTED=0

log() {
  printf '[upgrade-macos] %s\n' "$*"
}

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
    return 0
  fi
  "$@"
}

as_service() {
  sudo -u "$SERVICE_USER" -- "$@"
}

with_recovery_key() {
  if [[ -n "$RECOVERY_KEY_FILE" ]]; then
    as_service "$@" --recovery-key-file "$RECOVERY_KEY_FILE"
  else
    BRIEFDESK_RECOVERY_KEY="$RECOVERY_KEY" sudo --preserve-env=BRIEFDESK_RECOVERY_KEY -u "$SERVICE_USER" -- "$@"
  fi
}

preflight() {
  if [[ "$DRY_RUN" -eq 0 ]]; then
    [[ "$(id -u)" == 0 ]] || die 'Run upgrade-macos.sh as root (or use --dry-run).'
    SERVICE_UID="$(id -u "$SERVICE_USER")" || die "Service account does not exist: $SERVICE_USER"
    [[ "$SERVICE_UID" != 0 ]] || die 'The BriefDesk service account must be non-root.'
  fi
  normalize_deployment_paths
  check_service_paths
  check_log_paths
  check_ancestors "$DB_PATH" "$BASE_VAR_DIR" "$DATA_DIR"
  check_owned_path "$DB_PATH" file "${SERVICE_UID:-0}"
  check_runtime

  local path
  for path in "$API_PLIST_SRC" "$WORKER_PLIST_SRC" "$SOURCE_DIR/src/cli.mjs"; do
    [[ -f "$path" ]] || die "Missing release input: $path"
  done
  run_cmd plutil -lint "$API_PLIST_SRC" "$WORKER_PLIST_SRC"
  [[ "$DRY_RUN" -eq 0 ]] || return 0

  launchctl print system >/dev/null || die 'Cannot inspect the launchd system domain.'
  [[ -d "$APP_DIR" && -f "$API_PLIST_DEST" && -f "$WORKER_PLIST_DEST" ]] || die 'The deployed application and both LaunchDaemons must exist.'
  plutil -lint "$API_PLIST_DEST" "$WORKER_PLIST_DEST"
  [[ -f "$DB_PATH" && -d "$VAULT_DIR" && -s "$KEY_FILE" ]] || die 'The database, Vault, and master.key must exist.'
  for path in "$DB_PATH" "$KEY_FILE" "$VAULT_DIR"; do
    as_service test -r "$path" || die "The service account cannot read $path"
  done
  for path in "$(dirname "$DB_PATH")" "$(dirname "$VAULT_DIR")" "$KEYS_DIR"; do
    as_service test -w "$path" && as_service test -x "$path" || die "The service account cannot restore into $path"
  done

  if [[ -n "$RECOVERY_KEY_FILE" ]]; then
    RECOVERY_KEY_FILE="$(canonical_path "$RECOVERY_KEY_FILE")"
    [[ -f "$RECOVERY_KEY_FILE" ]] || die 'The recovery key file must be a regular file.'
    as_service "$NODE_BIN" -e 'try { if (!require("node:fs").readFileSync(process.argv[1], "utf8").trim()) process.exit(1); } catch { process.exit(1); }' "$RECOVERY_KEY_FILE" \
      || die 'The recovery key file must be readable by the service account and non-empty.'
  elif [[ ! "$RECOVERY_KEY" =~ [^[:space:]] ]]; then
    die 'A recovery key is required for the encrypted pre-upgrade backup.'
  fi
}

stage_release() {
  local lock="${APP_DIR}.upgrade-lock"
  mkdir -m 0700 "$lock" || die "Cannot acquire upgrade lock: $lock"
  UPGRADE_LOCK="$lock"
  APP_STAGE="$(mktemp -d "${APP_DIR%/*}/.briefdesk-upgrade.XXXXXXXX")"
  chmod 0755 "$APP_STAGE"
  install -d -m 0755 "$APP_STAGE/release"
  sync_release "$APP_STAGE/release"

  PLIST_STAGE="$(mktemp -d "$PLIST_DIR/.briefdesk-plists.XXXXXXXX")"
  cp -p "$API_PLIST_DEST" "$PLIST_STAGE/old-api.plist"
  cp -p "$WORKER_PLIST_DEST" "$PLIST_STAGE/old-worker.plist"
  stage_plist "$API_PLIST_SRC" "$PLIST_STAGE/old-api.plist" "$PLIST_STAGE/api.plist" "$API_LABEL"
  stage_plist "$WORKER_PLIST_SRC" "$PLIST_STAGE/old-worker.plist" "$PLIST_STAGE/worker.plist" "$WORKER_LABEL"
}

reserve_backup_directory() {
  local parent="$BACKUP_DIR"
  while [[ ! -d "$parent" ]]; do parent="$(dirname "$parent")"; done
  if as_service test -w "$parent" && as_service test -x "$parent"; then
    as_service mkdir -p -m 0700 "$BACKUP_DIR"
  elif [[ ! -d "$BACKUP_DIR" ]]; then
    make_root_directory "$BACKUP_DIR"
    chmod 0700 "$BACKUP_DIR"
    chown -h "$SERVICE_USER:$SERVICE_GROUP" "$BACKUP_DIR"
  else
    die "The service account cannot write to $BACKUP_DIR"
  fi
  BACKUP_RUN_DIR="$(as_service mktemp -d "$BACKUP_DIR/pre-upgrade.XXXXXXXX")"
}

backup_path() {
  [[ -n "$BACKUP_RUN_DIR" ]] || return 1
  set -- "$BACKUP_RUN_DIR"/briefdesk-pre-upgrade-*.bdbak
  [[ "$#" -eq 1 && -f "$1" && ! -L "$1" ]] || return 1
  printf '%s\n' "$1"
}

rename_path() {
  "$NODE_BIN" -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$1" "$2"
}

start_service() {
  launchctl bootstrap system "$2" && launchctl kickstart -k "system/$1"
}

start_and_verify() {
  local host port attempt
  host="$(plutil -extract EnvironmentVariables.BRIEFDESK_HOST raw -o - "$API_PLIST_DEST")"
  port="$(plutil -extract EnvironmentVariables.BRIEFDESK_PORT raw -o - "$API_PLIST_DEST")"
  case "$host" in
    0.0.0.0) host=127.0.0.1 ;;
    ::) host='[::1]' ;;
    *:*) host="[$host]" ;;
  esac
  start_service "$API_LABEL" "$API_PLIST_DEST"
  for ((attempt=0; attempt<10; attempt++)); do
    if curl -fsS --max-time 2 "http://$host:$port/api/v1/health" >/dev/null; then
      start_service "$WORKER_LABEL" "$WORKER_PLIST_DEST"
      launchctl print "system/$WORKER_LABEL" >/dev/null
      return
    fi
    sleep 1
  done
  die 'The upgraded API did not pass its health check.'
}

rollback_upgrade() {
  local backup failed=0
  if [[ "$RESTART_ATTEMPTED" -eq 1 ]]; then
    stop_service "$WORKER_LABEL" || failed=1
    stop_service "$API_LABEL" || failed=1
    [[ "$failed" -eq 0 ]] || return 1
  fi

  if [[ -d "$APP_STAGE/previous" ]]; then
    if [[ -d "$APP_DIR" ]]; then rename_path "$APP_DIR" "$APP_STAGE/release" || return 1; fi
    rename_path "$APP_STAGE/previous" "$APP_DIR" || failed=1
  fi
  if [[ "$PLISTS_CHANGING" -eq 1 ]]; then
    rename_path "$PLIST_STAGE/old-api.plist" "$API_PLIST_DEST" || failed=1
    rename_path "$PLIST_STAGE/old-worker.plist" "$WORKER_PLIST_DEST" || failed=1
  fi
  if backup="$(backup_path)"; then
    with_recovery_key "$NODE_BIN" "$APP_STAGE/release/src/cli.mjs" restore \
      --in "$backup" --target-db "$DB_PATH" --target-vault "$VAULT_DIR" --target-key-file "$KEY_FILE" || failed=1
  fi
  [[ "$failed" -eq 0 ]] || return 1
  if [[ "$API_WAS_LOADED" -eq 1 ]] && ! launchctl print "system/$API_LABEL" >/dev/null 2>&1; then
    start_service "$API_LABEL" "$API_PLIST_DEST" || failed=1
  fi
  if [[ "$WORKER_WAS_LOADED" -eq 1 ]] && ! launchctl print "system/$WORKER_LABEL" >/dev/null 2>&1; then
    start_service "$WORKER_LABEL" "$WORKER_PLIST_DEST" || failed=1
  fi
  return "$failed"
}

finish_upgrade() {
  local status="$1"
  trap - EXIT
  trap '' INT TERM
  if [[ "$status" -ne 0 && "$STOP_ATTEMPTED" -eq 1 ]]; then
    if rollback_upgrade; then
      log 'Upgrade failed. Previous application, configuration, and service state restored.'
    else
      printf 'Error: rollback incomplete. Preserved application staging at %s, plist staging at %s and backups at %s.\n' \
        "$APP_STAGE" "$PLIST_STAGE" "$BACKUP_RUN_DIR" >&2
      if [[ -n "$UPGRADE_LOCK" ]]; then rmdir "$UPGRADE_LOCK" || true; fi
      exit "$status"
    fi
  fi
  if [[ -n "$PLIST_STAGE" ]]; then rm -rf -- "$PLIST_STAGE" || true; fi
  if [[ -n "$APP_STAGE" && "$status" -ne 0 ]]; then rm -rf -- "$APP_STAGE" || true; fi
  if [[ -n "$UPGRADE_LOCK" ]]; then rmdir "$UPGRADE_LOCK" || true; fi
  exit "$status"
}

main() {
  preflight
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log 'Would stage the release and render plists in protected sibling directories.'
    stop_service "$WORKER_LABEL"
    stop_service "$API_LABEL"
    run_cmd sudo -u "$SERVICE_USER" "$NODE_BIN" "$SOURCE_DIR/src/cli.mjs" upgrade --dry-run --backup-dir "$BACKUP_DIR"
    log 'Would publish the application and both plists after the encrypted backup and migrations succeed.'
    run_cmd launchctl bootstrap system "$API_PLIST_DEST"
    run_cmd launchctl bootstrap system "$WORKER_PLIST_DEST"
    return 0
  fi

  trap 'finish_upgrade "$?"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  stage_release
  reserve_backup_directory
  if launchctl print "system/$API_LABEL" >/dev/null 2>&1; then API_WAS_LOADED=1; fi
  if launchctl print "system/$WORKER_LABEL" >/dev/null 2>&1; then WORKER_WAS_LOADED=1; fi
  STOP_ATTEMPTED=1
  stop_service "$WORKER_LABEL"
  stop_service "$API_LABEL"

  log 'Creating the mandatory encrypted backup and applying migrations using the staged release.'
  with_recovery_key "$NODE_BIN" "$APP_STAGE/release/src/cli.mjs" upgrade \
    --data-dir "$DATA_DIR" --db "$DB_PATH" --vault "$VAULT_DIR" --key-file "$KEY_FILE" --backup-dir "$BACKUP_RUN_DIR"
  local backup
  backup="$(backup_path)" || die 'No encrypted pre-upgrade backup was produced.'

  prepare_logs
  rename_path "$APP_DIR" "$APP_STAGE/previous"
  rename_path "$APP_STAGE/release" "$APP_DIR"
  PLISTS_CHANGING=1
  rename_path "$PLIST_STAGE/api.plist" "$API_PLIST_DEST"
  rename_path "$PLIST_STAGE/worker.plist" "$WORKER_PLIST_DEST"
  RESTART_ATTEMPTED=1
  start_and_verify
  log "Upgrade complete. Previous application at $APP_STAGE/previous. Encrypted backup at $backup."
}

main
