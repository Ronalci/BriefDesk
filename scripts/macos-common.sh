# Shared by the macOS installer, upgrader, and uninstaller.

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

absolute_path() {
  local path="$1"
  [[ -n "$path" && "$path" != *$'\n'* && "$path" != *$'\r'* ]] || die 'Invalid empty or multiline path.'
  [[ "$path" == /* ]] || path="$(pwd -P)/${path}"
  printf '%s\n' "$path"
}

# Resolve symlinks and case on existing components, including for missing leaves.
canonical_path() {
  local path parent name
  path="$(absolute_path "$1")" || return
  while [[ "$path" != / && "$path" == */ ]]; do path="${path%/}"; done
  if [[ -e "$path" || -L "$path" ]]; then
    realpath "$path"
    return
  fi
  parent="$(canonical_path "${path%/*}/")" || return
  name="${path##*/}"
  case "$name" in
    .) printf '%s\n' "$parent" ;;
    ..) parent="${parent%/*}"; printf '%s\n' "${parent:-/}" ;;
    *) printf '%s/%s\n' "${parent%/}" "$name" ;;
  esac
}

reject_symlinks() {
  local path rest part current="" resolved
  path="$(absolute_path "$1")" || return
  rest="${path#/}"
  while [[ -n "$rest" ]]; do
    part="${rest%%/*}"
    if [[ "$rest" == */* ]]; then rest="${rest#*/}"; else rest=""; fi
    case "$part" in
      ''|.) continue ;;
      ..) current="${current%/*}"; continue ;;
    esac
    current="${current}/${part}"
    if [[ -L "$current" ]]; then
      case "${OSTYPE}:${current}" in
        darwin*:/var|darwin*:/tmp|darwin*:/etc)
          resolved="$(realpath "$current")" || return
          [[ "$resolved" == "/private${current}" ]] || die "Unexpected system path alias: $current"
          current="$resolved"
          ;;
        *) die "Refusing symbolic link: $current" ;;
      esac
    fi
  done
}

safe_target() {
  local path
  reject_symlinks "$1"
  path="$(canonical_path "$1")" || return
  [[ "$path" != / ]] || die 'Refusing to manage the filesystem root.'
  printf '%s\n' "$path"
}

contains_path() {
  [[ "$1" == / || "$2" == "$1" || "$2" == "$1/"* ]]
}

require_disjoint() {
  if contains_path "$1" "$2" || contains_path "$2" "$1"; then
    die "Paths overlap: $1 and $2"
  fi
}

check_owned_path() {
  local path="$1" kind="$2" permitted_uid="${3:-0}" uid mode links permissions
  [[ ! -L "$path" ]] || die "Refusing symbolic link: $path"
  [[ -e "$path" ]] || return 0
  if [[ "$kind" == directory ]]; then
    [[ -d "$path" ]] || die "Expected a directory: $path"
  else
    [[ -f "$path" ]] || die "Expected a regular file: $path"
  fi
  [[ "$DRY_RUN" -eq 0 ]] || return 0
  read -r uid mode links < <(stat -f '%u %Lp %l' "$path") || die "Cannot inspect ownership: $path"
  [[ "$uid" == 0 || "$uid" == "$permitted_uid" ]] || die "Unexpected owner for $path (uid $uid)."
  [[ "$mode" =~ ^[0-7]+$ ]] || die "Cannot inspect mode: $path"
  (( (8#$mode & 0022) == 0 )) || die "Refusing group/world-writable path: $path"
  [[ "$kind" == directory || "$links" == 1 ]] || die "Refusing hard-linked file: $path"
  permissions="$(ls -lde "$path")" || die "Cannot inspect permissions: $path"
  [[ "$permissions" != *$'\n'* ]] || die "Refusing a path with an extended ACL: $path"
}

# All existing ancestors must be root-controlled except explicitly named service directories.
check_ancestors() {
  local current="$1" allowed service_uid
  shift
  while [[ "$current" != / ]]; do
    current="${current%/*}"
    current="${current:-/}"
    service_uid=0
    for allowed in "$@"; do
      if [[ "$current" == "$allowed" ]]; then service_uid="${SERVICE_UID:-0}"; break; fi
    done
    check_owned_path "$current" directory "$service_uid"
  done
}

normalize_deployment_paths() {
  APP_DIR="$(safe_target "$APP_DIR")"
  PLIST_DIR="$(safe_target "$PLIST_DIR")"
  BASE_VAR_DIR="$(safe_target "$BASE_VAR_DIR")"
  DATA_DIR="$(safe_target "$DATA_DIR")"
  DB_PATH="$(safe_target "$DB_PATH")"
  VAULT_DIR="$(safe_target "$VAULT_DIR")"
  KEYS_DIR="$(safe_target "$KEYS_DIR")"
  BACKUP_DIR="$(safe_target "$BACKUP_DIR")"
  LOG_DIR="$(safe_target "$LOG_DIR")"
  KEY_FILE="$(safe_target "$KEYS_DIR/master.key")"
  NODE_BIN="$(canonical_path "$NODE_BIN")"
  API_PLIST_DEST="$(safe_target "${PLIST_DIR}/${API_LABEL}.plist")"
  WORKER_PLIST_DEST="$(safe_target "${PLIST_DIR}/${WORKER_LABEL}.plist")"

  local path
  for path in "$DATA_DIR" "$KEYS_DIR" "$VAULT_DIR" "$BACKUP_DIR"; do
    [[ "$path" != "$BASE_VAR_DIR" ]] || die "The state directory cannot be the installation anchor: $path"
    require_disjoint "$APP_DIR" "$path"
    require_disjoint "$LOG_DIR" "$path"
    require_disjoint "$PLIST_DIR" "$path"
  done
  require_disjoint "$APP_DIR" "$DB_PATH"
  require_disjoint "$APP_DIR" "$NODE_BIN"
  require_disjoint "$APP_DIR" "$LOG_DIR"
  require_disjoint "$APP_DIR" "$PLIST_DIR"
  require_disjoint "$LOG_DIR" "$PLIST_DIR"
  require_disjoint "$VAULT_DIR" "$BACKUP_DIR"
  require_disjoint "$DB_PATH" "$KEY_FILE"
  check_ancestors "$APP_DIR"
  check_owned_path "$APP_DIR" directory
  check_ancestors "$PLIST_DIR"
  check_owned_path "$PLIST_DIR" directory
  check_owned_path "$API_PLIST_DEST" file
  check_owned_path "$WORKER_PLIST_DEST" file
}

check_service_paths() {
  check_ancestors "$BASE_VAR_DIR"
  check_owned_path "$BASE_VAR_DIR" directory "${SERVICE_UID:-0}"
  local directory
  for directory in "$DATA_DIR" "$KEYS_DIR" "$BACKUP_DIR" "$VAULT_DIR"; do
    check_ancestors "$directory" "$BASE_VAR_DIR" "$DATA_DIR"
    check_owned_path "$directory" directory "${SERVICE_UID:-0}"
  done
  check_ancestors "$KEY_FILE" "$BASE_VAR_DIR" "$KEYS_DIR" "$DATA_DIR"
  check_owned_path "$KEY_FILE" file "${SERVICE_UID:-0}"
}

check_log_paths() {
  check_ancestors "$LOG_DIR"
  check_owned_path "$LOG_DIR" directory "${SERVICE_UID:-0}"
  local name
  for name in api.stdout api.stderr worker.stdout worker.stderr; do
    check_owned_path "$LOG_DIR/$name.log" file "${SERVICE_UID:-0}"
  done
}

make_root_directory() {
  local path="$1"
  check_ancestors "$path"
  check_owned_path "$path" directory "${SERVICE_UID:-0}"
  if [[ ! -d "$path" ]]; then run_cmd install -d -m 0755 "$path"; fi
  run_cmd chown -h root:wheel "$path"
  check_owned_path "$path" directory
}

prepare_logs() {
  make_root_directory "$LOG_DIR"
  run_cmd chmod 0755 "$LOG_DIR"
  local name path
  for name in api.stdout api.stderr worker.stdout worker.stderr; do
    path="$LOG_DIR/$name.log"
    check_owned_path "$path" file "${SERVICE_UID:-0}"
    if [[ ! -e "$path" ]]; then run_cmd install -m 0640 /dev/null "$path"; fi
    run_cmd chown -h "${SERVICE_USER}:${SERVICE_GROUP}" "$path"
    run_cmd chmod 0640 "$path"
  done
}

check_runtime() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log "Would verify Node >=24.15.0 runtime at $NODE_BIN"
    return
  fi
  check_ancestors "$NODE_BIN"
  check_owned_path "$NODE_BIN" file
  [[ -x "$NODE_BIN" ]] || die "Executable Node binary not found at $NODE_BIN"
  "$NODE_BIN" -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major < 24 || (major === 24 && minor < 15)) process.exit(1); require("node:sqlite");' \
    || die "Node >=24.15.0 with node:sqlite is required at $NODE_BIN"
}

sync_release() {
  local destination="$1"
  run_cmd rsync -a --delete --no-owner --no-group --chmod=go-w \
    --exclude '.git' --exclude 'data' --exclude 'backups' --exclude '.env' \
    "$SOURCE_DIR/src" "$SOURCE_DIR/eval" "$SOURCE_DIR/brand" \
    "$SOURCE_DIR/package.json" "$SOURCE_DIR/package-lock.json" "$destination/"
  if [[ -d "$SOURCE_DIR/node_modules" ]]; then
    run_cmd rsync -a --delete --no-owner --no-group --chmod=go-w "$SOURCE_DIR/node_modules" "$destination/"
  else
    run_cmd env PATH="$(dirname "$NODE_BIN"):${PATH}" npm --prefix "$destination" ci --omit=dev
  fi
  run_cmd chown -hR -P root:wheel "$destination"
}

stage_plist() {
  local template="$1" previous="$2" staged="$3" label="$4"
  "$NODE_BIN" "${SCRIPT_DIR}/render-launchd-plist.mjs" \
    "$template" "$previous" "$staged" "$label" "$SERVICE_USER" "$SERVICE_GROUP" \
    "$APP_DIR" "$NODE_BIN" "$DATA_DIR" "$DB_PATH" "$VAULT_DIR" "$KEY_FILE" "$LOG_DIR" "$BACKUP_DIR"
  chown -h root:wheel "$staged"
  plutil -lint "$staged"
}

stop_service() {
  local label="$1" status pid attempt
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] launchctl bootout system/%s\n' "$label"
    return 0
  fi
  status="$(launchctl print "system/$label" 2>/dev/null)" || return 0
  pid="$(printf '%s\n' "$status" | awk '$1 == "pid" && $2 == "=" && $3 ~ /^[1-9][0-9]*$/ && !found { print $3; found=1 }')"
  launchctl bootout "system/$label" || return
  for ((attempt=0; attempt<30; attempt++)); do
    if ! launchctl print "system/$label" >/dev/null 2>&1 && { [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; }; then
      return 0
    fi
    sleep 1
  done
  printf 'Error: service did not stop: %s\n' "$label" >&2
  return 1
}
