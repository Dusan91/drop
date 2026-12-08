#!/bin/bash
# Shared by the macOS operation scripts.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
RUN_DIR="$ROOT/.data/run"
PID_FILE="$RUN_DIR/server.pid"
LOG_FILE="$RUN_DIR/server.log"
LOCK_DIR="$RUN_DIR/control.lock"
umask 077
mkdir -p "$RUN_DIR" || exit 1
if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  echo "Another operation is in progress, or $LOCK_DIR is stale. Inspect it before removing it." >&2
  exit 1
fi
trap 'rmdir "$LOCK_DIR" 2>/dev/null' EXIT

read_identity() {
  PID="" TOKEN=""
  if [[ -f "$PID_FILE" ]]; then
    read -r PID TOKEN < "$PID_FILE"
  fi
}

is_our_process() {
  [[ "$PID" =~ ^[0-9]+$ && "$TOKEN" =~ ^drop-[A-F0-9-]+$ ]] || return 1
  local command
  command="$(ps -p "$PID" -o command= 2>/dev/null)" || return 1
  [[ "$command" == *"dist/index.js $TOKEN" ]]
}
