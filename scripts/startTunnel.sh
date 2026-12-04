#!/usr/bin/env bash
set -euo pipefail

SSH_TARGET="${1:-${CLASHBOT_SSH_HOST:-}}"
LOCAL_PORT="${LOCAL_PORT:-8080}"
REMOTE_HOST="${REMOTE_HOST:-api.clashofclans.com}"
REMOTE_PORT="${REMOTE_PORT:-443}"
TUNNEL_DURATION_SEC="${TUNNEL_DURATION_SEC:-3600}"

validate_port() {
    local name="$1"
    local value="$2"
    if ! [[ "$value" =~ ^[1-9][0-9]*$ ]] || (( value < 1 || value > 65535 )); then
        echo "$name must be an integer between 1 and 65535, got: '$value'" >&2
        exit 1
    fi
}

if [[ -z "$SSH_TARGET" ]]; then
    echo "Usage: $0 <user@server-ip>" >&2
    echo "   or: CLASHBOT_SSH_HOST=<user@server-ip> $0" >&2
    exit 1
fi

if [[ "$SSH_TARGET" == -* || "$SSH_TARGET" =~ [[:space:]] ]]; then
    echo "Invalid SSH_TARGET: '$SSH_TARGET'" >&2
    exit 1
fi

validate_port "LOCAL_PORT" "$LOCAL_PORT"
validate_port "REMOTE_PORT" "$REMOTE_PORT"

if [[ -z "$REMOTE_HOST" || "$REMOTE_HOST" =~ [[:space:]] ]]; then
    echo "Invalid REMOTE_HOST: '$REMOTE_HOST'" >&2
    exit 1
fi

if ! [[ "$TUNNEL_DURATION_SEC" =~ ^[1-9][0-9]*$ ]]; then
    echo "TUNNEL_DURATION_SEC must be a positive integer, got: '$TUNNEL_DURATION_SEC'" >&2
    exit 1
fi

for cmd in ssh curl; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "Required command not found: $cmd" >&2
        exit 1
    fi
done

echo "Setting up SSH tunnel via $SSH_TARGET (127.0.0.1:$LOCAL_PORT -> $REMOTE_HOST:$REMOTE_PORT)..."

if command -v lsof >/dev/null 2>&1; then
    mapfile -t existing_pids < <(lsof -nP -tiTCP:"$LOCAL_PORT" -sTCP:LISTEN 2>/dev/null | grep -E '^[0-9]+$' || true)
    if (( ${#existing_pids[@]} > 0 )); then
        echo "Existing listener(s) on port $LOCAL_PORT found (PID: ${existing_pids[*]}), stopping..."
        kill "${existing_pids[@]}" 2>/dev/null || true
        sleep 2
    fi
fi

ssh -f \
    -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=30 \
    -o ServerAliveCountMax=3 \
    -L "127.0.0.1:${LOCAL_PORT}:${REMOTE_HOST}:${REMOTE_PORT}" \
    -- "$SSH_TARGET" \
    "echo 'Tunnel active' && sleep ${TUNNEL_DURATION_SEC}"

sleep 2
if curl -k -s --max-time 5 "https://127.0.0.1:${LOCAL_PORT}/v1/" >/dev/null; then
    echo "Tunnel launched successfully on https://localhost:${LOCAL_PORT}/v1"
else
    echo "Tunnel started, but endpoint check did not succeed yet." >&2
    exit 1
fi
