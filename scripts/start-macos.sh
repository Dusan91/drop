#!/bin/bash
set -u
source "$(dirname "$0")/common.sh"
read_identity
if is_our_process; then
  echo "DROP is already running (PID $PID)."
  exit 0
fi
if [[ -n "$PID" ]] && kill -0 "$PID" 2>/dev/null; then
  echo "PID file refers to a different running process; refusing to replace it: $PID_FILE" >&2
  exit 1
fi
if [[ ! -f "$ROOT/apps/server/dist/index.js" || ! -f "$ROOT/apps/web/dist/index.html" ]]; then
  echo "Production build missing. Run pnpm build first." >&2
  exit 1
fi
if ! command -v node >/dev/null; then
  echo "Node.js not found on PATH." >&2
  exit 1
fi
TOKEN="drop-$(uuidgen)"
cd "$ROOT/apps/server" || exit 1
: > "$LOG_FILE" || exit 1
nohup node --env-file-if-exists=../../.env dist/index.js "$TOKEN" >> "$LOG_FILE" 2>&1 < /dev/null &
PID=$!
printf '%s %s\n' "$PID" "$TOKEN" > "$PID_FILE"
for ((i=0; i<100; i++)); do
  if ! is_our_process; then
    wait "$PID" 2>/dev/null || true
    rm -f "$PID_FILE"
    echo "DROP failed to start. See $LOG_FILE:" >&2
    cat "$LOG_FILE" >&2
    exit 1
  fi
  if grep -q '"msg":"Server listening at ' "$LOG_FILE"; then
    echo "DROP started (PID $PID); log: $LOG_FILE"
    exit 0
  fi
  sleep 0.1
done
echo "DROP startup timed out; see $LOG_FILE. Process remains tracked; use scripts/stop-macos.sh." >&2
exit 1
