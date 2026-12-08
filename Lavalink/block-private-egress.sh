#!/bin/sh
# Reject Lavalink outbound traffic to private and reserved addresses.
#
# Lavaplayer's HTTP source uses NoRedirectsStrategy, then DefaultAudioPlayerManager
# reloads Location for up to MAXIMUM_LOAD_REDIRECTS (5). That limit is a constant,
# not an application.yml switch. sources.http is only on/off (required for companion
# audio). httpConfig is a forward proxy for HttpAudioSourceManager (Lavalink PR 595),
# not a private-range deny, and it does not cover youtube-plugin or lavasrc clients.
#
# This filter runs in the container network namespace (compose grants NET_ADMIN).
# Public destinations stay open: YouTube, SoundCloud, Discord voice, Maven, direct
# HTTP and icy. Companion exceptions are TCP to the one port Lavalink uses
# (spotify-tokener 8080, cipher URL port, companion URL port). Other ports on
# those addresses are rejected with the rest of the private ranges. Loopback is
# rejected for Java. uid llhealth may open 127.0.0.1/::1 on LAVALINK_PORT so the
# /version healthcheck can run. DNS is port 53 to the resolv.conf nameservers and
# to the IPv4 default gateway. Docker DNATs 127.0.0.11:53 to that gateway before
# filter OUTPUT, so an allow for 127.0.0.11 alone never matches Java's lookups.
# A resolved companion address in loopback, 0.0.0.0/8, or link-local is refused.
set -eu

DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then
    DRY_RUN=1
fi

ipv4_in_cidr() {
    awk -v ip="$1" -v cidr="$2" 'BEGIN {
        n = split(ip, o, ".")
        if (n != 4) exit 1
        ipn = 0
        for (i = 1; i <= 4; i++) {
            if (o[i] !~ /^[0-9]+$/ || o[i] + 0 > 255) exit 1
            ipn = ipn * 256 + (o[i] + 0)
        }
        split(cidr, c, "/")
        m = split(c[1], a, ".")
        if (m != 4) exit 1
        net = 0
        for (i = 1; i <= 4; i++) {
            if (a[i] !~ /^[0-9]+$/ || a[i] + 0 > 255) exit 1
            net = net * 256 + (a[i] + 0)
        }
        bits = c[2] + 0
        if (bits < 0 || bits > 32) exit 1
        if (bits == 0) exit 0
        size = 1
        shift = 32 - bits
        for (i = 0; i < shift; i++) size *= 2
        if (int(ipn / size) == int(net / size)) exit 0
        exit 1
    }'
}

if [ "${1:-}" = "--cidr-check" ]; then
    if ipv4_in_cidr "$2" "$3"; then
        exit 0
    fi
    exit 1
fi

# /proc/net/route stores the gateway little-endian: 010012AC is 172.18.0.1.
hex_le_ipv4() {
    h=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
    case $h in
        [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
        *) return 1 ;;
    esac
    o1=$(printf '%s' "$h" | cut -c 7-8)
    o2=$(printf '%s' "$h" | cut -c 5-6)
    o3=$(printf '%s' "$h" | cut -c 3-4)
    o4=$(printf '%s' "$h" | cut -c 1-2)
    printf '%d.%d.%d.%d\n' "$((0x$o1))" "$((0x$o2))" "$((0x$o3))" "$((0x$o4))"
}

if [ "${1:-}" = "--decode-gateway" ]; then
    hex_le_ipv4 "${2:-}"
    exit $?
fi

is_ipv4() {
    echo "$1" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || return 1
    ipv4_in_cidr "$1" 0.0.0.0/0
}

# True when this address must not be added as a companion exception.
is_disallowed_exception() {
    check_ip=$1
    case $check_ip in
        ::1 | https://example.net/id/garnet) return 0 ;;
        [Ff][Ee][89AaBb][0-9A-Fa-f]:*) return 0 ;;
    esac
    case $check_ip in
        ::ffff:*.*.*.*)
            check_ip=${check_ip#::ffff:}
            ;;
    esac
    if is_ipv4 "$check_ip"; then
        if ipv4_in_cidr "$check_ip" 0.0.0.0/8 \
            || ipv4_in_cidr "$check_ip" 127.0.0.0/8 \
            || ipv4_in_cidr "$check_ip" 169.254.0.0/16; then
            return 0
        fi
    fi
    return 1
}

v4_to_mapped() {
    awk -v ip="$1" 'BEGIN {
        split(ip, o, ".")
        printf "::ffff:%x:%x\n", o[1] * 256 + o[2], o[3] * 256 + o[4]
    }'
}

host_from_url() {
    rest=${1#*://}
    if [ "$rest" = "$1" ] || [ -z "$rest" ]; then
        echo "block-private-egress: not a URL: $1" >&2
        return 1
    fi
    rest=${rest%%/*}
    rest=${rest%%\?*}
    rest=${rest##*@}
    case $rest in
        \[*\])
            rest=${rest#\[}
            rest=${rest%%\]*}
            ;;
        *:*)
            rest=${rest%%:*}
            ;;
    esac
    if [ -z "$rest" ]; then
        echo "block-private-egress: empty host in $1" >&2
        return 1
    fi
    printf '%s\n' "$rest"
}

resolve_host_once() {
    host=$1
    if [ -n "${LAVALINK_EGRESS_STUB_RESOLVE:-}" ]; then
        old_ifs=$IFS
        IFS=','
        # shellcheck disable=SC2086
        set -- $LAVALINK_EGRESS_STUB_RESOLVE
        IFS=$old_ifs
        for pair in "$@"; do
            key=${pair%%=*}
            val=${pair#*=}
            if [ "$key" = "$host" ]; then
                old_ifs=$IFS
                IFS='+'
                # shellcheck disable=SC2086
                set -- $val
                IFS=$old_ifs
                for ip in "$@"; do
                    [ -n "$ip" ] && printf '%s\n' "$ip"
                done
                return 0
            fi
        done
        echo "block-private-egress: no stub address for $host" >&2
        return 1
    fi
    if is_ipv4 "$host"; then
        printf '%s\n' "$host"
        return 0
    fi
    getent ahosts "$host" | awk '{ if ($1 != "") print $1 }' | awk '!seen[$0]++'
}

resolve_host() {
    host=$1
    attempt=0
    while [ "$attempt" -lt 15 ]; do
        ips=$(resolve_host_once "$host" || true)
        if [ -n "$ips" ]; then
            printf '%s\n' "$ips"
            return 0
        fi
        attempt=$((attempt + 1))
        if [ "$DRY_RUN" -eq 1 ]; then
            echo "block-private-egress: could not resolve $host" >&2
            return 1
        fi
        sleep 1
    done
    echo "block-private-egress: could not resolve $host" >&2
    return 1
}

nameservers() {
    if [ -n "${LAVALINK_EGRESS_STUB_NAMESERVERS:-}" ]; then
        old_ifs=$IFS
        IFS=','
        # shellcheck disable=SC2086
        set -- $LAVALINK_EGRESS_STUB_NAMESERVERS
        IFS=$old_ifs
        for ns in "$@"; do
            [ -n "$ns" ] && printf '%s\n' "$ns"
        done
        return 0
    fi
    if [ -r /etc/resolv.conf ]; then
        awk '/^nameserver[ \t]+/ { print $2 }' /etc/resolv.conf
    fi
}

# Post-DNAT target of Docker embedded DNS. Stubbed in dry-run tests so the
# runner's own default route is not written into the rule list.
ipv4_gateways() {
    if [ -n "${LAVALINK_EGRESS_STUB_GATEWAYS+x}" ]; then
        old_ifs=$IFS
        IFS=','
        # shellcheck disable=SC2086
        set -- $LAVALINK_EGRESS_STUB_GATEWAYS
        IFS=$old_ifs
        for gw in "$@"; do
            [ -n "$gw" ] && printf '%s\n' "$gw"
        done
        return 0
    fi
    if [ ! -r /proc/net/route ]; then
        return 0
    fi
    awk 'NR > 1 && $2 == "00000000" && $3 != "00000000" { print $3 }' /proc/net/route |
        while IFS= read -r hex; do
            hex_le_ipv4 "$hex" || true
        done
}

apply() {
    if [ "$DRY_RUN" -eq 1 ]; then
        printf '%s\n' "$*"
        return 0
    fi
    "$@"
}

install_chain() {
    family=$1
    if [ "$DRY_RUN" -eq 1 ]; then
        apply "$family" -N LAVALINK_EGRESS
        apply "$family" -A OUTPUT -j LAVALINK_EGRESS
        return 0
    fi
    if ! "$family" -N LAVALINK_EGRESS 2>/dev/null; then
        "$family" -F LAVALINK_EGRESS
    fi
    while "$family" -D OUTPUT -j LAVALINK_EGRESS 2>/dev/null; do
        :
    done
    "$family" -A OUTPUT -j LAVALINK_EGRESS
}

reject_private_v4() {
    apply iptables -A LAVALINK_EGRESS -d 0.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable
    apply iptables -A LAVALINK_EGRESS -d 10.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable
    apply iptables -A LAVALINK_EGRESS -d 127.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable
    apply iptables -A LAVALINK_EGRESS -d 169.254.0.0/16 -j REJECT --reject-with icmp-port-unreachable
    apply iptables -A LAVALINK_EGRESS -d 172.16.0.0/12 -j REJECT --reject-with icmp-port-unreachable
    apply iptables -A LAVALINK_EGRESS -d 192.168.0.0/16 -j REJECT --reject-with icmp-port-unreachable
    apply iptables -A LAVALINK_EGRESS -d 100.64.0.0/10 -j REJECT --reject-with icmp-port-unreachable
}

reject_private_v6() {
    apply ip6tables -A LAVALINK_EGRESS -d ::1/128 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d fc00::/7 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d fe80::/10 -j REJECT --reject-with icmp6-port-unreachable
    # IPv4-mapped private ranges. Do not drop all of ::ffff:0:0/96; public IPv4
    # via an IPv6 socket must still reach YouTube, SoundCloud, and Discord.
    apply ip6tables -A LAVALINK_EGRESS -d ::ffff:0:0/104 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d ::ffff:a00:0/104 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d ::ffff:7f00:0/104 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d ::ffff:a9fe:0/112 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d ::ffff:ac10:0/108 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d ::ffff:c0a8:0/112 -j REJECT --reject-with icmp6-port-unreachable
    apply ip6tables -A LAVALINK_EGRESS -d ::ffff:6440:0/106 -j REJECT --reject-with icmp6-port-unreachable
}

allow_dns() {
    family=$1
    ns=$2
    apply "$family" -A LAVALINK_EGRESS -d "$ns" -p udp --dport 53 -j ACCEPT
    apply "$family" -A LAVALINK_EGRESS -d "$ns" -p tcp --dport 53 -j ACCEPT
}

allow_tcp() {
    family=$1
    ip=$2
    dport=$3
    apply "$family" -A LAVALINK_EGRESS -d "$ip" -p tcp --dport "$dport" -j ACCEPT
}

# Loopback /version probe identity. Java stays root; only this uid may open
# 127.0.0.1/::1 on LAVALINK_PORT. See healthcheck.sh.
LLHEALTH_USER=llhealth

port_from_url() {
    url=$1
    scheme=${url%%://*}
    rest=${url#*://}
    if [ "$rest" = "$url" ] || [ -z "$rest" ]; then
        echo "block-private-egress: not a URL: $url" >&2
        return 1
    fi
    rest=${rest%%/*}
    rest=${rest%%\?*}
    rest=${rest##*@}
    default_port=80
    case $scheme in
        https | HTTPS) default_port=443 ;;
    esac
    case $rest in
        \[*\])
            after=${rest#*\]}
            case $after in
                :*)
                    printf '%s\n' "${after#:}"
                    ;;
                *)
                    printf '%s\n' "$default_port"
                    ;;
            esac
            ;;
        *:*)
            printf '%s\n' "${rest##*:}"
            ;;
        *)
            printf '%s\n' "$default_port"
            ;;
    esac
}

require_port() {
    dport=$1
    label=$2
    case $dport in
        '' | *[!0-9]*)
            echo "block-private-egress: $label port must be numeric" >&2
            exit 1
            ;;
    esac
    if [ "$dport" -lt 1 ] || [ "$dport" -gt 65535 ]; then
        echo "block-private-egress: $label port out of range" >&2
        exit 1
    fi
}

port=${LAVALINK_PORT:-2333}
case $port in
    '' | *[!0-9]*)
        echo "block-private-egress: LAVALINK_PORT must be numeric" >&2
        exit 1
        ;;
esac
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
    echo "block-private-egress: LAVALINK_PORT out of range" >&2
    exit 1
fi

cipher_url=${LAVALINK_YOUTUBE_CIPHER_URL:-}
if [ -z "$cipher_url" ]; then
    cipher_url=http://yt-cipher:8001
fi
companion_url=${INVIDIOUS_COMPANION_URL:-}
if [ -z "$companion_url" ]; then
    companion_url=http://invidious-companion:8282
fi
# Same default string as customTokenEndpoint in entrypoint.sh.
spotify_token_url=${LAVALINK_SPOTIFY_TOKEN_URL:-http://spotify-tokener:8080/api/token}

cipher_port=$(port_from_url "$cipher_url") || exit 1
companion_port=$(port_from_url "$companion_url") || exit 1
spotify_port=$(port_from_url "$spotify_token_url") || exit 1
require_port "$cipher_port" "yt-cipher"
require_port "$companion_port" "invidious-companion"
require_port "$spotify_port" "spotify-tokener"

# host and the TCP port Lavalink actually uses for that service. Other ports on
# the same address fall through to the private-range REJECT.
endpoints="$(host_from_url "$spotify_token_url") $spotify_port
$(host_from_url "$cipher_url") $cipher_port
$(host_from_url "$companion_url") $companion_port"

v4_allows=""
v6_allows=""
old_ifs=$IFS
IFS='
'
# shellcheck disable=SC2086
set -- $endpoints
IFS=$old_ifs
for endpoint in "$@"; do
    [ -n "$endpoint" ] || continue
    host=${endpoint%% *}
    dport=${endpoint##* }
    ips=$(resolve_host "$host") || exit 1
    for ip in $ips; do
        if is_disallowed_exception "$ip"; then
            echo "block-private-egress: refusing exception for $host -> $ip" >&2
            exit 1
        fi
        if is_ipv4 "$ip"; then
            v4_allows="${v4_allows}${ip} ${dport}
"
            v6_allows="${v6_allows}$(v4_to_mapped "$ip") ${dport}
"
        else
            case $ip in
                *:*)
                    v6_allows="${v6_allows}${ip} ${dport}
"
                    ;;
                *)
                    echo "block-private-egress: unsupported address $ip for $host" >&2
                    exit 1
                    ;;
            esac
        fi
        echo "block-private-egress: allow $host -> ${ip}:${dport}" >&2
    done
done

install_chain iptables
apply iptables -A LAVALINK_EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# Healthcheck-only. Java (root) does not match uid llhealth, so a redirected
# GET to 127.0.0.1:LAVALINK_PORT is rejected with the rest of loopback.
apply iptables -A LAVALINK_EGRESS -m owner --uid-owner "$LLHEALTH_USER" -d 127.0.0.1 -p tcp --dport "$port" -j ACCEPT
for ns in $(nameservers); do
    case $ns in
        *:*) ;;
        *) allow_dns iptables "$ns" ;;
    esac
done
for gw in $(ipv4_gateways); do
    echo "block-private-egress: allow dns -> ${gw}:53" >&2
    allow_dns iptables "$gw"
done
old_ifs=$IFS
IFS='
'
# shellcheck disable=SC2086
set -- $v4_allows
IFS=$old_ifs
for allow in "$@"; do
    [ -n "$allow" ] || continue
    allow_tcp iptables "${allow%% *}" "${allow##* }"
done
reject_private_v4

apply_v6=0
if [ "$DRY_RUN" -eq 1 ] || [ -e /proc/net/if_inet6 ]; then
    apply_v6=1
fi
if [ "$apply_v6" -eq 1 ]; then
    install_chain ip6tables
    apply ip6tables -A LAVALINK_EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    apply ip6tables -A LAVALINK_EGRESS -m owner --uid-owner "$LLHEALTH_USER" -d ::1 -p tcp --dport "$port" -j ACCEPT
    for ns in $(nameservers); do
        case $ns in
            *:*) allow_dns ip6tables "$ns" ;;
        esac
    done
    old_ifs=$IFS
    IFS='
'
    # shellcheck disable=SC2086
    set -- $v6_allows
    IFS=$old_ifs
    for allow in "$@"; do
        [ -n "$allow" ] || continue
        allow_tcp ip6tables "${allow%% *}" "${allow##* }"
    done
    reject_private_v6
fi

echo "block-private-egress: private ranges rejected" >&2
