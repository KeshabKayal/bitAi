#!/bin/bash
# Starts the Python agents (localhost only) and the Node API in one container.
# If either process exits, the container exits so the platform restarts it.
set -euo pipefail

cd /app/agents
gunicorn -c gunicorn.conf.py agent_server:app &
AGENTS_PID=$!

# Wait (up to ~60s) for the agent server before accepting traffic
for _ in $(seq 1 60); do
    if python -c "import urllib.request,sys; urllib.request.urlopen('http://127.0.0.1:${AGENT_SERVER_PORT}/health', timeout=1)" 2>/dev/null; then
        break
    fi
    sleep 1
done

cd /app/backend
node dist/index.js &
API_PID=$!

STOPPING=0
trap 'STOPPING=1; kill -TERM "$AGENTS_PID" "$API_PID" 2>/dev/null' TERM INT

set +e
wait -n "$AGENTS_PID" "$API_PID"
set -e
kill -TERM "$AGENTS_PID" "$API_PID" 2>/dev/null || true
wait || true

if [ "$STOPPING" = "1" ]; then
    exit 0
fi
echo "[start.sh] A process exited unexpectedly; exiting so the platform restarts the container" >&2
exit 1
