#!/bin/sh
set -eu

if [ -z "${LAVALINK_PASSWORD:-}" ]; then
    echo "Lavalink healthcheck: missing LAVALINK_PASSWORD" >&2
    exit 1
fi

# 127.0.0.1 is otherwise rejected by block-private-egress.sh. That script allows
# TCP to LAVALINK_PORT only, so this probe can run and user redirects to other
# loopback ports cannot.
curl --fail --silent \
    --connect-timeout 2 \
    --max-time "${LAVALINK_CURL_TIMEOUT:-5}" \
    -H "Authorization: ${LAVALINK_PASSWORD}" \
    "http://127.0.0.1:${LAVALINK_PORT:-2333}/version" >/dev/null
