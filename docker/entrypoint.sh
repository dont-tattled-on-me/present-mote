#!/usr/bin/env bash
set -e

TSDIR=/var/lib/tailscale   # persistent state (volume)
TSOCK=/var/run/tailscale/tailscaled.sock   # standard default path the CLI uses
mkdir -p "$TSDIR" /var/run/tailscale
# The app user shares group 1001 with the tailscale user, so it can reach the
# tailscaled socket; the socket itself is in the default run location so a plain
# `tailscale <cmd>` (e.g. via `docker compose exec`) works without --socket.
chown root:1001 "$TSDIR"
chmod 2770 "$TSDIR"

run_ts() {
  if [ "$(id -u)" -eq 0 ]; then
    su tailscale -s /bin/bash -c "$*"
  else
    bash -c "$*"
  fi
}

# --- Tailscale (optional; enabled when TAILSCALE_AUTHKEY is set) ---
if [ -n "${TAILSCALE_AUTHKEY:-}" ]; then
  run_ts "/usr/local/bin/tailscaled \
    --statedir=$TSDIR \
    --socket=unix:$TSOCK \
    --tun=userspace-networking \
    --hostname=${TS_HOSTNAME:-pres-controller}" &
  TS_PID=$!
  run_ts "/usr/local/bin/tailscale up \
    --authkey=$TAILSCALE_AUTHKEY \
    --hostname=${TS_HOSTNAME:-pres-controller} \
    --accept-routes"
  i=0
  until IP=$(run_ts "/usr/local/bin/tailscale ip -4" 2>/dev/null) && [ -n "$IP" ]; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then
      echo "tailscale: no IP after 60s; check TAILSCALE_AUTHKEY / tailnet ACLs"
      break
    fi
    sleep 1
  done
  echo "tailscale: joined tailnet as ${TS_HOSTNAME:-pres-controller} ($IP)"
  echo "  open the funnel from the node:  docker compose exec controller tailscale funnel 3000"
fi
# --- Wait for external services (Postgres/Redis) ---
wait_for_tcp() {
  local url="$1"
  local name="$2"
  local host=""
  local port=""

  # Strip protocol: postgres://, redis://, etc.
  url="${url#*://}"
  # Strip credentials if present: user:pass@host:port
  if [[ "$url" == *@* ]]; then
    url="${url#*@}"
  fi
  # Now we have host:port or host:port/db
  host="${url%%:*}"
  port="${url#*:}"
  port="${port%%/*}"

  echo "waiting for $name at $host:$port..."
  local i=0
  until (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then
      echo "$name: not reachable after 60s"
      return 1
    fi
    sleep 1
  done
  exec 3>&-
  echo "$name reachable"
}

if [ -n "${DATABASE_URL:-}" ]; then
  wait_for_tcp "$DATABASE_URL" "postgres" || exit 1
fi

if [ -n "${REDIS_URL:-}" ]; then
  wait_for_tcp "$REDIS_URL" "redis" || exit 1
fi

# --- App (drop to the unprivileged app user unless already non-root) ---

if [ "$(id -u)" -eq 0 ]; then
  chown app:app /app/uploads
  exec su app -s /bin/bash -c "cd /app && exec bun run src/index.ts"
else
  exec bun run --cwd /app src/index.ts
fi
