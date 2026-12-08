#!/bin/sh
set -eu

if [ -z "${LAVALINK_PASSWORD:-}" ]; then
    echo "Lavalink healthcheck: missing LAVALINK_PASSWORD" >&2
    exit 1
fi

# block-private-egress.sh rejects loopback except uid llhealth to LAVALINK_PORT.
# Docker runs this script as root; curl must be that uid or the probe is rejected.
# Java stays root, so a user-steered GET to 127.0.0.1:LAVALINK_PORT does not match.
timeout="${LAVALINK_CURL_TIMEOUT:-5}"
port="${LAVALINK_PORT:-2333}"
export LAVALINK_PASSWORD
probe="curl --fail --silent --connect-timeout 2 --max-time ${timeout} -H \"Authorization: \${LAVALINK_PASSWORD}\" \"http://127.0.0.1:${port}/version\""

if [ "$(id -u)" -eq 0 ] && id llhealth >/dev/null 2>&1; then
    # -m keeps the password in the environment. -s /bin/sh makes -c the shell's flag.
    su -m -s /bin/sh llhealth -c "$probe" >/dev/null
else
    # Image without llhealth (local shell checks). The container entrypoint adds the user.
    # shellcheck disable=SC2086
    curl --fail --silent \
        --connect-timeout 2 \
        --max-time "$timeout" \
        -H "Authorization: ${LAVALINK_PASSWORD}" \
        "http://127.0.0.1:${port}/version" >/dev/null
fi
