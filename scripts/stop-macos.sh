#!/bin/bash
set -u
source "$(dirname "$0")/common.sh"
read_identity
if [[ -z "$PID" ]]; then
  echo "DROP is not running under these scripts."
  exit 0
fi
if ! is_our_process; then
  if kill -0 "$PID" 2>/dev/null; then
    echo "PID $PID belongs to a different process; refusing to stop it. Inspect $PID_FILE." >&2
    exit 1
  fi
  rm -f "$PID_FILE"
  echo "DROP was already stopped."
  exit 0
fi
kill "$PID" || exit 1
for ((i=0; i<100; i++)); do
  if ! is_our_process; then
    rm -f "$PID_FILE"
    echo "DROP stopped."
    exit 0
  fi
  sleep 0.1
done
echo "DROP did not stop within 10 seconds; PID $PID remains tracked." >&2
exit 1
