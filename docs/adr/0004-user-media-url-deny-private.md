# Deny private and Docker-internal hosts on user media URLs, not companion-only allowlisting

Lavalink `http: true` is required for **Companion stream URL** playback. Allowlisting only the companion origin at `player.search` would reject public YouTube, Spotify, and SoundCloud **User media URLs** (those are YouTube search / catalog lookup, not HTTP-source play). We instead reject loopback, RFC1918, link-local, and Docker-internal hosts at the user query boundary (single-label service names and `name.network` forms such as `postgres-db.bot_internal`, which contain `_`), and we do not apply that check to bot-minted companion streams.

**Considered options**

- Allow only the companion origin — rejected; it would break catalog URL play.
- Leave user URLs unfiltered — rejected; a pasted `http://postgres-db:5432` or `http://postgres-db.bot_internal:5432` could reach the compose network through Lavalink HTTP.
- Allowlist known public music hosts only — rejected for this slice; public HTTP(S) URLs stay valid search input as long as the host is not private or Docker-internal.
- Destination-IP pinning inside Lavaplayer — still no hook. `HttpAudioSourceManager` uses `NoRedirectsStrategy`, then `DefaultAudioPlayerManager` reloads `Location` up to the hardcoded `MAXIMUM_LOAD_REDIRECTS` (5). `sources.http` is only on/off. `httpConfig` (Lavalink PR 595) is a forward proxy for that HTTP source so the node IP is not exposed; it does not deny private ranges, and youtube-plugin / lavasrc do not use it.
- Turning `sources.http` off — rejected; companion stream URLs are HTTP-source playback.
- Bot preflight alone — not sufficient. A public origin can answer the bot’s one GET with a non-redirect and answer Lavalink’s later GET with a redirect to loopback, link-local, or a Compose name. `searchTracksUseBlockedUserMedia` runs only after that GET.

**Lavalink egress (closes the second fetch)**

Lavalink 4.2.2 has no setting to stop that redirect reload. The container instead rejects the connect:

- Compose network `playback` holds Lavalink, `yt-cipher`, `invidious-companion`, and `spotify-tokener`. `dimbybot` joins `playback` and `internal`. `postgres-db` stays on `internal` only, so Lavalink has no route to it.
- `Lavalink/block-private-egress.sh` runs before `java`, with `cap_add: NET_ADMIN` on the Lavalink service only (container network namespace, not host firewall, not privileged mode). It REJECTS outbound to `0.0.0.0/8`, loopback, RFC1918, `169.254.0.0/16`, `100.64.0.0/10`, IPv6 loopback, `fc00::/7`, `fe80::/10`, and the IPv4-mapped forms of those IPv4 ranges. Public destinations stay open (YouTube search, SoundCloud, Discord voice, Maven, direct HTTP and icy, including a public redirect target).
- Exceptions, resolved at start, are TCP only and only the port Lavalink uses: `spotify-tokener` **8080** (`customTokenEndpoint`, overridable with `LAVALINK_SPOTIFY_TOKEN_URL`), the port in `LAVALINK_YOUTUBE_CIPHER_URL` (default **8001**), and the port in `INVIDIOUS_COMPANION_URL` (default **8282**). Any other port on those addresses hits the private-range REJECT. Docker's embedded DNS at 127.0.0.11 is allowed only for original destination port 53. The daemon DNATs that query to a high port on the same address before the filter, so the allow matches the conntrack original port rather than the translated one. Other resolv.conf nameservers are allowed only on port 53. Loopback is rejected for the Java process. The `/version` healthcheck runs `curl` as uid `llhealth`, and only that uid may open `127.0.0.1` or `::1` on `LAVALINK_PORT` (`-m owner`). A resolved exception in loopback, `0.0.0.0/8`, or link-local aborts startup. If the rules cannot be installed, the entrypoint exits and playback does not start.

Deploy copies `docker-compose.yml` as it already does. No host iptables change. After a companion container is recreated and receives a new address, restart Lavalink so the exception list is resolved again (the deploy script already recreates Lavalink). Lavalink still has no pin-IP hook for its own later GET.

**Bot preflight DNS pinning**

The redirect preflight runs in the bot, which is on the `internal` network (Postgres) as well as `playback`. A public-looking name whose A or AAAA record is a private address would otherwise be fetched there. On every hop the bot resolves all A/AAAA records (IP literals are checked directly, with no DNS query). If any address is private, loopback, link-local, CGNAT (`100.64.0.0/10`), unspecified, multicast, documentation, ULA, or an IPv4-mapped form of those, the hop is a confirmed deny. The TCP connection uses `lookup` that returns only the first checked public address, so Node does not resolve the hostname again. The Host header and TLS SNI stay the original hostname, and certificate validation is unchanged. A DNS or connect failure is `UserMediaRedirectUnavailableError` (playback retries). A confirmed non-public address stays a permanent block.
