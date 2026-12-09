import http from "node:http"
import https from "node:https"
import { lookup as dnsLookup } from "node:dns/promises"
import { BlockList, isIP, type LookupFunction } from "node:net"

/** User-facing copy when a User media URL targets a private or Docker-internal host. */
export const USER_MEDIA_URL_BLOCKED = "That URL isn't allowed."

/**
 * Search-source prefixes that `lavalink-client` (DefaultSources) may strip before the
 * remainder is tested as an HTTP(S) `/loadtracks` identifier. `http` / `https` are
 * omitted: those tokens are the URL scheme, not wrappers to peel.
 *
 * Longest keys first so `ytsearch:` wins over `yt:` (stricter than the client's
 * Object.keys order, which can leave a non-URL remainder for some long forms).
 */
const LAVALINK_SOURCE_PREFIXES = [
    "youtube music",
    "music youtube",
    "apple music",
    "music apple",
    "spotify.com",
    "yandex music",
    "vk music",
    "pandora music",
    "flowery.tts",
    "tidal music",
    "youtubemusic",
    "musicyoutube",
    "ytmsearch",
    "applemusic",
    // Bare `apple` is its own DefaultSources key (`apple` → amsearch). `applemusic`
    // does not cover it: `apple:http://…` does not start with `applemusic:`, and
    // lavalink-client then sends the http remainder as a raw /loadtracks identifier.
    "apple",
    "amsearch",
    "musicapple",
    "soundcloud",
    "scsearch",
    "spsearch",
    "spotifycom",
    "spsuggestion",
    "dzsearch",
    "yandexmusic",
    "ymsearch",
    "vksearch",
    "vkmusic",
    "qbsearch",
    "pdsearch",
    "pandoramusic",
    "flowerytts",
    "bandcamp",
    "bcsearch",
    "phsearch",
    "pornhub",
    "tdsearch",
    "jiosaavn",
    "jssearch",
    "ytsearch",
    "youtube",
    "spotify",
    "deezer",
    "yandex",
    "pandora",
    "flowery",
    "tidal",
    "local",
    "link",
    "uri",
    "speak",
    "sprec",
    "dzisrc",
    "dzrec",
    "ymrec",
    "vkrec",
    "qobuz",
    "qbisrc",
    "qbrec",
    "pdisrc",
    "pdrec",
    "ftts",
    "tdrec",
    "jsrec",
    "ytm",
    "tts",
    "porn",
    "yt",
    "sc",
    "am",
    "sp",
    "dz",
    "vk",
    "qb",
    "pd",
    "bc",
    "td",
    "js",
].sort((a, b) => b.length - a.length)

/**
 * Strip one leading lavalink-client search-source prefix (`yt:`, `link:`, `local:`, …).
 * Returns the remainder, or `null` when no prefix matched.
 */
export function unwrapLavalinkSourcePrefix(query: string): string | null {
    const trimmed = query.trim()
    const lower = trimmed.toLowerCase()
    for (const prefix of LAVALINK_SOURCE_PREFIXES) {
        const token = `${prefix}:`
        if (lower.startsWith(token)) {
            return trimmed.slice(token.length)
        }
    }
    return null
}

/**
 * Lavaplayer `HttpAudioSourceManager.getAsHttpReference` rewrites `icy://` to `http://`
 * before fetching. Treat the alias like HTTP at the user-media boundary so private hosts
 * cannot bypass {@link isBlockedUserMediaUrl} when `defaultSearchPlatform` is `local`
 * (lavalink-client sends the bare identifier with no search prefix).
 */
export function rewriteIcySchemeToHttp(query: string): string {
    const trimmed = query.trim()
    if (!/^icy:\/\//i.test(trimmed)) return trimmed
    return `http://${trimmed.slice(trimmed.indexOf("://") + 3)}`
}

/** True when `query` looks like an HTTP(S) or lavaplayer `icy://` URL (user paste or dashboard play). */
export function isHttpUrlQuery(query: string): boolean {
    return /^(?:https?|icy):\/\//i.test(query.trim())
}

/**
 * Strip lavalink-client direct-link source prefixes (`link:`, `uri:`).
 * Those prefixes make `player.search` send the remainder as a raw `/loadtracks`
 * identifier; SSRF checks must inspect the underlying HTTP(S) URL.
 */
export function unwrapDirectLinkSourcePrefix(query: string): string {
    const trimmed = query.trim()
    const match = /^(?:link|uri):/i.exec(trimmed)
    if (!match) return trimmed
    return trimmed.slice(match[0].length).trim()
}

/**
 * Trimmed HTTP(S) string for Lavalink `player.search`, or `null` when `query` is not an
 * HTTP / icy URL. `icy://` is normalized to `http://` (same rewrite lavaplayer applies).
 */
export function trimmedHttpUrlQuery(query: string): string | null {
    if (!isHttpUrlQuery(query)) return null
    return rewriteIcySchemeToHttp(query)
}

/**
 * True when a User media URL must not be sent to Lavalink: loopback, RFC1918,
 * link-local, Docker DNS names (single-label and `name.network`), DNS-bounce hosts that encode a private
 * IP in the name (e.g. `10.0.0.1.nip.io` or `0a000001.rbndr.us`), or known
 * bounce-service suffixes. Non-URLs (ytsearch text) are allowed.
 *
 * Also rejects `link:` / `uri:` / `yt:` / `sc:` / `local:` / … wrappers that
 * lavalink-client strips before treating the remainder as a raw HTTP identifier,
 * lavaplayer `icy://` aliases that would otherwise skip the `https?://` gate,
 * Docker embedded-DNS names qualified with the compose network
 * (`postgres-db.bot_internal`: moby resolves `name.network`, and Compose names
 * that network `{project}_{network}`),
 * hyphen-encoded IPv4 labels (`10-0-0-1` or `make-10-0-0-1-rr`) used by bounce DNS,
 * IPv6 dash-compressed labels (`0--1` → `::1`, `0--ffff-a00-1` → `::ffff:10.0.0.1`),
 * well-known IMDS hostnames (`metadata.goog`),
 * compact IPv4-mapped labels (`ffff-0a000001` → 10.0.0.1) used by sslip-style bounce DNS,
 * and leading-zero IPv4 literals (`010.0.0.1`, `010.1`, `172.017.0.1`) that WHATWG
 * rewrites to a public address while Java `InetAddress` (Lavaplayer) still connects
 * privately. Short A / A.B / A.B.C forms use the same decimal parse as OpenJDK.
 */
export function isBlockedUserMediaUrl(query: string): boolean {
    const trimmed = query.trim()
    const candidates = [trimmed]
    const unwrappedPrefix = unwrapLavalinkSourcePrefix(trimmed)
    if (unwrappedPrefix != null) candidates.push(unwrappedPrefix)
    const unwrappedLink = unwrapDirectLinkSourcePrefix(trimmed)
    if (unwrappedLink !== trimmed) candidates.push(unwrappedLink)

    for (const candidate of candidates) {
        if (!isHttpUrlQuery(candidate)) continue
        try {
            const httpUrl = rewriteIcySchemeToHttp(candidate)
            const hostname = new URL(httpUrl).hostname
            if (isBlockedUserMediaHost(hostname)) return true
            // WHATWG canonicalizes IPv4 with octal/dword/short forms. Lavalink search
            // still receives the original identifier; Java parses leading-zero octets
            // as decimal (`010.0.0.1` → 10.0.0.1, `010.1` → 10.0.0.1, not 8.0.0.1).
            const rawHost = rawHttpUrlHostname(httpUrl)
            if (rawHost && rawHost !== hostname && isBlockedUserMediaHost(rawHost)) return true
        } catch {
            return true
        }
    }
    return false
}

/**
 * Lavaplayer's HTTP source does not follow redirects inside the HTTP client
 * (`NoRedirectsStrategy`). It returns the `Location` as a new `AudioReference`,
 * and `DefaultAudioPlayerManager` loads that URL (up to 5 hops) with no callback
 * into this deny. A public URL can 302 to `http://127.0.0.1`, `http://postgres-db:5432`,
 * or link-local IMDS after {@link isBlockedUserMediaUrl} already allowed the first hop.
 * Match that hop limit here and hand Lavalink only a URL that did not redirect.
 */
const MAX_USER_MEDIA_REDIRECTS = 5

export type UserMediaRedirectResponse = {
    status: number
    headers: { get(name: string): string | null }
    /** Drop the body so a preflight does not download the media. */
    cancel?: () => Promise<void> | void
}

export type UserMediaRedirectFetch = (
    url: string,
    init: { redirect: "manual"; signal: AbortSignal; pinnedAddress: string }
) => Promise<UserMediaRedirectResponse>

function userMediaHttpCandidates(query: string): string[] {
    const trimmed = query.trim()
    const candidates = [trimmed]
    const unwrappedPrefix = unwrapLavalinkSourcePrefix(trimmed)
    if (unwrappedPrefix != null) candidates.push(unwrappedPrefix.trim())
    const unwrappedLink = unwrapDirectLinkSourcePrefix(trimmed)
    if (unwrappedLink !== trimmed) candidates.push(unwrappedLink.trim())
    const out: string[] = []
    const seen = new Set<string>()
    for (const candidate of candidates) {
        if (!isHttpUrlQuery(candidate)) continue
        const httpUrl = rewriteIcySchemeToHttp(candidate)
        if (seen.has(httpUrl)) continue
        seen.add(httpUrl)
        out.push(httpUrl)
    }
    return out
}

function isUserMediaRedirectStatus(status: number): boolean {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/** Addresses the preflight must not connect to. Includes ranges the hostname denylist omits. */
const NON_PUBLIC_IPS = new BlockList()
NON_PUBLIC_IPS.addSubnet("0.0.0.0", 8, "ipv4")
NON_PUBLIC_IPS.addSubnet("10.0.0.0", 8, "ipv4")
NON_PUBLIC_IPS.addSubnet("100.64.0.0", 10, "ipv4")
NON_PUBLIC_IPS.addSubnet("127.0.0.0", 8, "ipv4")
NON_PUBLIC_IPS.addSubnet("169.254.0.0", 16, "ipv4")
NON_PUBLIC_IPS.addSubnet("172.16.0.0", 12, "ipv4")
NON_PUBLIC_IPS.addSubnet("192.0.0.0", 24, "ipv4")
NON_PUBLIC_IPS.addSubnet("192.0.2.0", 24, "ipv4")
NON_PUBLIC_IPS.addSubnet("192.168.0.0", 16, "ipv4")
NON_PUBLIC_IPS.addSubnet("198.18.0.0", 15, "ipv4")
NON_PUBLIC_IPS.addSubnet("198.51.100.0", 24, "ipv4")
NON_PUBLIC_IPS.addSubnet("203.0.113.0", 24, "ipv4")
NON_PUBLIC_IPS.addSubnet("224.0.0.0", 4, "ipv4")
NON_PUBLIC_IPS.addSubnet("240.0.0.0", 4, "ipv4")
NON_PUBLIC_IPS.addAddress("255.255.255.255", "ipv4")
NON_PUBLIC_IPS.addAddress("::", "ipv6")
NON_PUBLIC_IPS.addAddress("::1", "ipv6")
NON_PUBLIC_IPS.addSubnet("fc00::", 7, "ipv6")
NON_PUBLIC_IPS.addSubnet("fe80::", 10, "ipv6")
NON_PUBLIC_IPS.addSubnet("fec0::", 10, "ipv6")
NON_PUBLIC_IPS.addSubnet("ff00::", 8, "ipv6")
NON_PUBLIC_IPS.addSubnet("2001:db8::", 32, "ipv6")

function unbracketIp(address: string): string {
    const trimmed = address.trim()
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1)
    return trimmed
}

/**
 * True for private, loopback, link-local, CGNAT, unspecified, multicast, documentation,
 * ULA, and IPv4-mapped forms of those IPv4 ranges. Public addresses are false.
 */
export function isNonPublicIpAddress(address: string): boolean {
    const bare = unbracketIp(address)
    const family = isIP(bare)
    if (family === 0) return true
    if (family === 6) {
        const mapped = mappedIpv4FromV6(bare)
        if (mapped != null) return isNonPublicIpAddress(mapped)
    }
    return NON_PUBLIC_IPS.check(bare, family === 4 ? "ipv4" : "ipv6")
}

/** Canonical public address, or null when the address is missing or non-public. */
export function checkedPublicAddress(address: string): string | null {
    const bare = unbracketIp(address)
    const family = isIP(bare)
    if (family === 4) {
        const parts = bare.split(".")
        if (parts.length !== 4) return null
        const rebuilt = parts.map((part) => String(Number(part))).join(".")
        if (isIP(rebuilt) !== 4 || isNonPublicIpAddress(rebuilt)) return null
        return rebuilt
    }
    if (family === 6) {
        let rebuilt: string
        try {
            rebuilt = unbracketIp(new URL(`http://[${bare}]/`).hostname)
        } catch {
            return null
        }
        if (isIP(rebuilt) !== 6 || isNonPublicIpAddress(rebuilt)) return null
        return rebuilt
    }
    return null
}

/**
 * DNS callback that returns only `address`. Node calls this instead of resolving
 * the request hostname again, so the socket uses the address the preflight checked.
 *
 * Since Node 20, `http.request` / `https.request` default `autoSelectFamily` to true
 * and call `lookup` with `{ all: true }`. That form must answer with a one-entry
 * address list. The legacy `(err, address, family)` answer makes the socket throw
 * `Invalid IP address: undefined` before it connects, which fails every media preflight.
 * When `all` is not set, the legacy answer is still required.
 */
export function userMediaPinnedLookup(address: string): LookupFunction {
    const pinned = checkedPublicAddress(address)
    const family = pinned != null && isIP(pinned) === 6 ? 6 : 4
    return (_hostname, options, callback) => {
        const all = typeof options === "object" && options !== null && options.all === true
        if (pinned == null) {
            if (all) {
                callback(new Error("refusing non-public user-media address"), [])
                return
            }
            callback(new Error("refusing non-public user-media address"), "", 4)
            return
        }
        if (all) {
            callback(null, [{ address: pinned, family }])
            return
        }
        callback(null, pinned, family)
    }
}

/** Request options for one preflight hop. Connection target is the pinned address. */
export function userMediaHopRequestOptions(
    target: URL,
    pinnedAddress: string
): https.RequestOptions {
    const pinned = checkedPublicAddress(pinnedAddress)
    if (pinned == null) {
        throw new Error("refusing non-public user-media address")
    }
    const hostname = unbracketIp(target.hostname)
    const secure = target.protocol === "https:"
    const port = target.port !== "" ? Number(target.port) : secure ? 443 : 80
    return {
        protocol: target.protocol,
        hostname,
        servername: hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        lookup: userMediaPinnedLookup(pinned),
        headers: { host: target.host },
        timeout: 8_000,
    }
}

export type UserMediaAddressLookup = (hostname: string) => Promise<readonly string[]>

async function defaultUserMediaAddressLookup(hostname: string): Promise<readonly string[]> {
    try {
        const records = await dnsLookup(hostname, { all: true, verbatim: true })
        return records.map((record) => record.address)
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        throw new UserMediaRedirectUnavailableError(message)
    }
}

let addressLookupOverride: UserMediaAddressLookup | null = null
let redirectFetchOverride: UserMediaRedirectFetch | null = null

/** Tests substitute DNS without touching production callers. Pass null to restore. */
export function setUserMediaAddressLookupForTests(lookup: UserMediaAddressLookup | null): void {
    addressLookupOverride = lookup
}

/** Tests substitute the hop request without opening a socket. Pass null to restore. */
export function setUserMediaRedirectFetchForTests(fetchImpl: UserMediaRedirectFetch | null): void {
    redirectFetchOverride = fetchImpl
}

function activeAddressLookup(explicit?: UserMediaAddressLookup): UserMediaAddressLookup {
    return explicit ?? addressLookupOverride ?? defaultUserMediaAddressLookup
}

async function publicAddressForHop(
    urlString: string,
    lookupFn: UserMediaAddressLookup
): Promise<string | null> {
    let hostname: string
    try {
        hostname = unbracketIp(new URL(urlString).hostname)
    } catch {
        return null
    }
    let addresses: readonly string[]
    if (isIP(hostname) !== 0) {
        addresses = [hostname]
    } else {
        try {
            addresses = await lookupFn(hostname)
        } catch (err: unknown) {
            if (err instanceof UserMediaRedirectUnavailableError) throw err
            const message = err instanceof Error ? err.message : String(err)
            throw new UserMediaRedirectUnavailableError(message)
        }
    }
    if (addresses.length === 0) {
        throw new UserMediaRedirectUnavailableError(`no addresses for ${hostname}`)
    }
    let chosen: string | null = null
    for (const address of addresses) {
        const checked = checkedPublicAddress(address)
        if (checked == null) return null
        if (chosen == null) chosen = checked
    }
    return chosen
}

async function defaultUserMediaRedirectFetch(
    url: string,
    init: { redirect: "manual"; signal: AbortSignal; pinnedAddress: string }
): Promise<UserMediaRedirectResponse> {
    const target = new URL(url)
    const options = userMediaHopRequestOptions(target, init.pinnedAddress)
    const secure = target.protocol === "https:"
    return await new Promise((resolve, reject) => {
        if (init.signal.aborted) {
            const reason: unknown = init.signal.reason as unknown
            reject(reason instanceof Error ? reason : new Error("aborted"))
            return
        }
        const onResponse = (res: http.IncomingMessage) => {
            const cancel = () => {
                res.destroy()
            }
            resolve({
                status: res.statusCode ?? 0,
                headers: {
                    get(name: string) {
                        const value = res.headers[name.toLowerCase()]
                        if (Array.isArray(value)) return value[0] ?? null
                        return value ?? null
                    },
                },
                cancel,
            })
            res.resume()
        }
        const req = secure ? https.request(options, onResponse) : http.request(options, onResponse)
        const onAbort = () => {
            const reason: unknown = init.signal.reason as unknown
            req.destroy(reason instanceof Error ? reason : new Error("aborted"))
        }
        init.signal.addEventListener("abort", onAbort, { once: true })
        req.on("error", (err) => {
            init.signal.removeEventListener("abort", onAbort)
            reject(err)
        })
        req.on("timeout", () => {
            req.destroy(new Error("user-media redirect preflight timed out"))
        })
        req.end()
    })
}

async function followUserMediaRedirects(
    start: string,
    fetchImpl: UserMediaRedirectFetch,
    lookupFn: UserMediaAddressLookup
): Promise<string | null> {
    let current = start
    const seen = new Set<string>()
    for (let hop = 0; hop <= MAX_USER_MEDIA_REDIRECTS; hop++) {
        if (isBlockedUserMediaUrl(current)) return null
        if (seen.has(current)) return null
        seen.add(current)
        const pinnedAddress = await publicAddressForHop(current, lookupFn)
        if (pinnedAddress == null) return null
        let res: UserMediaRedirectResponse
        try {
            res = await fetchImpl(current, {
                redirect: "manual",
                signal: AbortSignal.timeout(8_000),
                pinnedAddress,
            })
        } catch (err: unknown) {
            // Timeout, abort, DNS, and connection reset are not a confirmed private hop.
            // Callers that must retry (playback prepare) opt in; everyone else still fails closed.
            const message = err instanceof Error ? err.message : String(err)
            throw new UserMediaRedirectUnavailableError(message)
        }
        try {
            if (!isUserMediaRedirectStatus(res.status)) return current
            if (hop === MAX_USER_MEDIA_REDIRECTS) return null
            const location = res.headers.get("location")?.trim()
            if (!location) return null
            let next: string
            try {
                next = new URL(location, current).toString()
            } catch {
                return null
            }
            if (!isHttpUrlQuery(next)) return null
            current = rewriteIcySchemeToHttp(next)
        } finally {
            await res.cancel?.()
        }
    }
    return null
}

/**
 * Preflight did not finish (timeout, abort, DNS, connection reset).
 * This is not a hop {@link isBlockedUserMediaUrl} denied.
 */
export class UserMediaRedirectUnavailableError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "UserMediaRedirectUnavailableError"
    }
}

/**
 * Query Lavalink should load for this user string.
 * Non-HTTP text is returned trimmed, with no network I/O.
 * HTTP(S) / `icy://` (including one peeled `link:` / `yt:` / `local:` prefix) is followed
 * manually. Returns null when any hop is private, non-HTTP, a loop, or the hop limit,
 * and by default also when the preflight request fails.
 * The returned URL is the last hop so Lavalink does not request the redirecting URL.
 * `unavailable: "throw"` surfaces {@link UserMediaRedirectUnavailableError} instead of null
 * so a playback retry can tell a blip from a confirmed deny.
 * Each HTTP hop is resolved (every A/AAAA record). A non-public address is null.
 * The preflight connects only through {@link userMediaPinnedLookup} for the checked address.
 */
export async function resolveUserMediaQueryForLavalink(
    query: string,
    fetchImpl: UserMediaRedirectFetch = defaultUserMediaRedirectFetch,
    options?: { unavailable?: "null" | "throw"; lookup?: UserMediaAddressLookup }
): Promise<string | null> {
    const candidates = userMediaHttpCandidates(query)
    if (candidates.length === 0) return query.trim()
    const lookupFn = activeAddressLookup(options?.lookup)
    const hopFetch = redirectFetchOverride ?? fetchImpl
    let resolved: string | null = null
    for (const start of candidates) {
        try {
            resolved = await followUserMediaRedirects(start, hopFetch, lookupFn)
        } catch (err: unknown) {
            if (
                err instanceof UserMediaRedirectUnavailableError &&
                options?.unavailable !== "throw"
            ) {
                return null
            }
            throw err
        }
        if (resolved == null) return null
    }
    return resolved
}

type UserMediaTrackRef = {
    info?: { uri?: string | null; identifier?: string | null } | null
}

/** True when a Lavalink track URI or HTTP identifier points at a denied host. */
export function searchTracksUseBlockedUserMedia(
    tracks: readonly UserMediaTrackRef[] | null | undefined
): boolean {
    if (!tracks) return false
    for (const track of tracks) {
        const uri = track.info?.uri?.trim() ?? ""
        const identifier = track.info?.identifier?.trim() ?? ""
        if (uri && isBlockedUserMediaUrl(uri)) return true
        if (identifier && identifier !== uri && isBlockedUserMediaUrl(identifier)) return true
    }
    return false
}

/**
 * Authority hostname as written in the URL, before WHATWG IPv4 canonicalization.
 * `new URL(...).hostname` rewrites `010.0.0.1` / `010.1` to `8.0.0.1`; this returns
 * the raw host so {@link isBlockedIpv4} can apply Java-style decimal parsing
 * (including 1–3 component forms).
 */
export function rawHttpUrlHostname(url: string): string | null {
    const rewritten = rewriteIcySchemeToHttp(url.trim())
    const match = /^(?:https?):\/\/([^/?#]+)/i.exec(rewritten)
    if (!match) return null
    let authority = match[1]!
    const at = authority.lastIndexOf("@")
    if (at !== -1) authority = authority.slice(at + 1)
    if (authority.startsWith("[")) {
        const end = authority.indexOf("]")
        if (end === -1) return null
        return authority.slice(0, end + 1)
    }
    const colon = authority.lastIndexOf(":")
    if (colon !== -1 && /^\d*$/.test(authority.slice(colon + 1))) {
        authority = authority.slice(0, colon)
    }
    return authority || null
}

/**
 * Public DNS services that resolve `{ip}.service` (or the bare apex / a wildcard) to
 * that IP / loopback. Hostname-string denylists alone miss these; Lavalink `http:true`
 * would still fetch the private destination. Full resolve-and-pin is out of scope
 * (ADR 0004). `lndo.site` is Lando's public `*.lndo.site` → 127.0.0.1 zone (apex is a
 * public site). `backname.io` IPv4 hyphen/dot forms are also caught by generic IP
 * embed checks; the suffix still covers IPv6 dash labels. `ddev.site` is DDEV's public
 * `*.ddev.site` → 127.0.0.1 zone. `docksal.site` wildcards resolve to 192.168.64.100
 * (apex is a public site). `docker.amazee.io` is Lagoon/Pygmy's loopback zone (do not
 * deny `amazee.io`). `lagoon.cloud` wildcards resolve to 192.168.10.11.
 */
const DNS_BOUNCE_SUFFIXES = [
    "nip.io",
    "sslip.io",
    "xip.io",
    "localtest.me",
    "localtest.org",
    "localtest.dev",
    "lvh.me",
    "vcap.me",
    "traefik.me",
    "localho.st",
    "lacolhost.com",
    "localh.st",
    "1u.ms",
    "local.gd",
    "localhost.direct",
    "lcl.host",
    "plex.direct",
    "yoogle.com",
    "localhost.tv",
    "localhst.dev",
    "qip.sh",
    "localhst.co.uk",
    "local.sisteminha.com",
    "fbi.com",
    "mouse-potato.com",
    "nar0.com",
    "127001.it",
    "domaincontrol.com",
    "anyip.dev",
    "localhost.cloud",
    "localh.net",
    "rbndr.us",
    "lndo.site",
    "backname.io",
    "ddev.site",
    "docksal.site",
    "docker.amazee.io",
    "lagoon.cloud",
    // BrowserStack Local: documented localhost alias (apex → 127.0.0.1 on public DNS).
    "bs-local.com",
    // backloop.dev: public wildcard loopback. Apex is a public website
    // (suffix-deny tradeoff like localhost.tv).
    "backloop.dev",
    // Public wildcard loopback (apex has no A record today; suffix still covers it).
    "devlocal.me",
    "lhst.net",
    // Sibling public wildcard loopback zones, distinct from denied `devlocal.me`.
    // `devlocal.dev` / `devlocal.io` / `devlocal.us` / `devlocal.site`: apex + wildcards
    // → 127.0.0.1. `devlocal.net` wildcards → 127.0.0.1; apex/www are public parking
    // (suffix-deny tradeoff like localhost.tv).
    "devlocal.net",
    "devlocal.dev",
    "devlocal.io",
    "devlocal.us",
    "devlocal.site",
    // localdev.xyz: public wildcard loopback (apex/www/foo → 127.0.0.1). Distinct from
    // denied localdev.me and remaining sibling zones of the reserved `devlocal.*` names.
    "localdev.xyz",
    // localh.online: public wildcard loopback. Distinct from denied localh.net / localh.st.
    "localh.online",
    // lvh.app: public wildcard loopback sibling of denied lvh.me.
    "lvh.app",
    // Charles Proxy documented localhost alias. Apex + unlabeled wildcards
    // (`foo` / `ssl` / nested `bar.foo`) → 127.0.0.1. Do not deny charlesproxy.com
    // (public Cloudflare site).
    "localhost.charlesproxy.com",
    // Charles short-domain apex localhost alias (chls.pro itself is public).
    "localhost.chls.pro",
    // Proxyman / Requestly documented localhost aliases (apex → 127.0.0.1;
    // unlabeled wildcards empty today; suffix still covers them). Do not deny
    // proxyman.io / requestly.io (public sites).
    "localhost.proxyman.io",
    "localhost.requestly.io",
    // Sibling of denied localhost.tv: apex localhost.tv.com → 127.0.0.1 (wildcards empty).
    "localhost.tv.com",
    // Proxyman .com localhost alias (distinct from localhost.proxyman.io). Do not deny proxyman.com.
    "localhost.proxyman.com",
    // Sibling of localdev.xyz: public wildcard loopback under .tech.
    "localdev.tech",
    // Yaak API client localhost alias (apex → 127.0.0.1). Do not deny public yaak.app.
    "localhost.yaak.app",
    // Bruno API client localhost alias (apex → 127.0.0.1). Do not deny public usebruno.com.
    "localhost.usebruno.com",
    // Sibling of localdev.xyz / localdev.tech: public wildcard RFC1918 (10.0.64.4).
    "localdev.cc",
    // Sibling public wildcard loopback of localdev.xyz / localdev.tech / localdev.cc.
    "localdev.space",
    // HTTP Toolkit documented localhost alias (apex httptoolkit.tech is public).
    "local.httptoolkit.tech",
    // LocalStack documented localhost alias (apex/docs localstack.cloud are public).
    "localhost.localstack.cloud",
    // Remaining localdev.* sibling public wildcard loopback of open PRs
    // #313/#320/#323/#325 (`localdev.xyz` / `.tech` / `.cc` / `.space`).
    "localdev.pw",
    // Apex has no A today; unlabeled wildcards www/foo/app → 127.0.0.1.
    "localdev.top",
    "localdev.pl",
    // Apex is public Cloudflare; unlabeled wildcards www/foo/app → 127.0.0.1
    // (suffix-deny tradeoff like localhost.tv).
    "localdev.hu",
    // Apex/www are public GitHub Pages; unlabeled wildcards foo/app → 127.0.0.1
    // (suffix-deny tradeoff like docksal.site).
    "localdev.it",
    // Apex has no A today; unlabeled wildcards www/foo/app → 127.0.0.1.
    "localdev.co.uk",
    // Sibling of denied localtest.me / localtest.org / localtest.dev.
    "localtest.top",
    // Apex-only RFC1918 sink (172.31.254.1); wildcards empty today.
    "localdev.name",
    // Fastly unused localhost alias (apex → 127.0.0.1). Do not deny public fastly.net.
    "localhost.fastly.net",
    // WireMock Cloud localhost alias (apex → 127.0.0.1). Do not deny public wiremock.io.
    "localhost.wiremock.io",
    // Katalon catch-all under localhost.katalon.com → RFC1918 10.50.x. Do not deny public katalon.com.
    "localhost.katalon.com",
    // Public wildcard RFC1918 (apex/www/foo/app/api/admin → 192.168.10.3).
    "islocal.dev",
    // Sibling of denied localh.net / localh.st: unlabeled wildcards → 192.168.0.1.
    "localh.de",
    // Sibling of denied vcap.me: public wildcard loopback.
    "vcap.cc",
    // Apex-only public DNS loopback (wildcards empty today; suffix still covers them).
    "localhost.sg",
    // Sibling of denied localtest.me / .org / .dev: public wildcard loopback.
    "localtest.cz",
    // Sibling of denied devlocal.me: apex/www → 127.0.0.1 (unlabeled foo/app empty today).
    "devlocal.nl",
    // Sibling of denied 127001.it: apex-only loopback (wildcards empty today).
    "127001.info",
    // Sibling of denied 127001.it: apex-only RFC1918 192.168.2.14 (wildcards empty).
    "127001.cz",
    // Sibling of denied 127001.it: unlabeled wildcards → 127.0.0.1/::1 (apex empty).
    "127001.in",
    // Sibling of denied docksal.site: unlabeled wildcards → 192.168.64.100
    // (apex is public Cloudflare; suffix-deny tradeoff like docksal.site).
    "docksal.dev",
    // Sibling of islocal.dev: public wildcard RFC1918 192.168.0.3.
    "islocal.eu",
    // Sibling of islocal.dev: public wildcard RFC1918 10.11.11.107 (TCP :80/:443 open).
    "islocal.nl",
    // Sibling of denied lvh.me: public wildcard loopback.
    "lvh.sh",
    // Sibling of localhost.sg: public wildcard loopback (apex + unlabeled names).
    "localhost.tw",
    // Sibling of localhost.sg: unlabeled wildcards → 127.0.0.1 (apex empty).
    "localhost.so",
    // Internet Archive unused localhost alias (apex + wildcards → 127.0.0.1).
    // Do not deny public archive.org.
    "localhost.archive.org",
    // New Relic unused localhost alias (apex + wildcards → 127.0.0.1).
    // Do not deny public newrelic.com.
    "localhost.newrelic.com",
    // LambdaTest localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public lambdatest.com.
    "localhost.lambdatest.com",
    // Ruby on Rails unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public rubyonrails.org.
    "localhost.rubyonrails.org",
    // First-level unlabeled wildcards → 127.0.0.1. Apex is public parking on
    // 8.8.8.8 (suffix-deny tradeoff like localhost.tv).
    "local.cl",
    // Slovak public wildcard loopback (apex has no A; www/foo/app → 127.0.0.1).
    "host.sk",
    // Sibling of denied anyip.dev: unlabeled wildcards (and apex) → 127.0.0.1.
    // app/api are public Azure (suffix-deny tradeoff like docksal.site).
    "anyip.cc",
    // HostGator unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public hostgator.com.
    "localhost.hostgator.com",
    // DreamHost unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public dreamhost.com.
    "localhost.dreamhost.com",
    // Unused localhost.host.net alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public host.net.
    "localhost.host.net",
    // Unused localhost.host.co.in alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public host.co.in.
    "localhost.host.co.in",
    // Unused localhost.host.ca alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public host.ca.
    "localhost.host.ca",
    // Unused localhost.host.jp alias (apex → 127.0.0.1; wildcards empty).
    "localhost.host.jp",
    // Entire zone (apex + wildcards) → 127.0.53.53 loopback, same class as fbi.com.
    "corp.com",
    // Apex + www → 172.16.210.97 RFC1918 (unlabeled wildcards empty). ns1/ns2 are
    // public nameservers (suffix-deny tradeoff like domaincontrol.com).
    "host.in",
    // Sibling of denied 127001.it / 127001.info: apex → 127.0.0.1 (wildcards empty).
    "127001.lt",
    // Sibling of denied corp.com: apex + first-level unlabeled wildcards → 127.0.0.1.
    // Nested bar.foo.corp.co is public parking (suffix-deny tradeoff like local.cl).
    "corp.co",
    // Sibling of denied corp.com: unlabeled wildcards including nested bar.foo → 127.0.0.1
    // (apex has no A; suffix still covers it).
    "corp.xyz",
    // Documented public wildcard loopback (apex + unlabeled wildcards including nested).
    "localfabriek.nl",
    // Documented HSTS-preloaded localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public qinlili.bid.
    "local.qinlili.bid",
    // A2 Hosting unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public a2hosting.com.
    "localhost.a2hosting.com",
    // AMD unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public amd.com.
    "localhost.amd.com",
    // Gandi unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public gandi.net.
    "localhost.gandi.net",
    // HostGator India unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Sibling of denied localhost.hostgator.com. Do not deny public hostgator.in.
    "localhost.hostgator.in",
    // PHP unused localhost alias (apex → 127.0.0.1; wildcards empty).
    // Do not deny public php.net.
    "localhost.php.net",
    // Unused vendor `localhost.` aliases: public DNS A 127.0.0.1 on the apex only.
    // Deny the full `localhost.<parent>` label so public parent zones stay allowed
    // (pair.com, mail.ru, a2hosting.net, gandi.fr, hostgator.com.br, …).
    "localhost.pair.com",
    "localhost.pairnic.com",
    "localhost.pairnetworks.com",
    "localhost.a2hosting.net",
    "localhost.a2hosting.org",
    "localhost.a2hosting.co",
    "localhost.a2webhosting.com",
    "localhost.mail.ru",
    "localhost.rambler.ru",
    "localhost.justhost.ru",
    "localhost.masterhost.ru",
    "localhost.mchost.ru",
    "localhost.nic.ru",
    "localhost.rbc.ru",
    "localhost.gandi.fr",
    "localhost.online.net",
    "localhost.hostgator.com.br",
    "localhost.fatcow.com",
    "localhost.arvixe.com",
    // Unused vendor `localhost.` aliases: public DNS A 127.0.0.1 (or RFC1918 for
    // hopto.org) on the apex. Deny the full `localhost.<parent>` label so public
    // parent zones stay allowed (123-reg.co.uk, pair.org, no-ip.com, …).
    "localhost.123-reg.co.uk",
    "localhost.123-reg.com",
    "localhost.free.fr",
    "localhost.online.fr",
    "localhost.pair.org",
    "localhost.pair.net",
    "localhost.pairnic.net",
    "localhost.amd.net",
    "localhost.no-ip.org",
    "localhost.no-ip.com",
    "localhost.hopto.org",
    "localhost.zapto.org",
    "localhost.sytes.net",
    "localhost.servehttp.com",
    "localhost.mybluehost.me",
    "localhost.websitewelcome.com",
    "localhost.afraid.org",
    "localhost.siteground.net",
    "localhost.siteground.org",
    "localhost.a2webhosting.net",
    "localhost.infomaniak.ch",
    "localhost.inmotionhosting.net",
    "localhost.namecheaphosting.com",
    "localhost.hostgator.org",
    "localhost.donuts.domains",
    "localhost.pir.org",
    // Remaining No-IP unused localhost aliases after denied localhost.no-ip.com /
    // no-ip.org / zapto.org / sytes.net / servehttp.com / hopto.org. Apex → 127.0.0.1
    // except ddnsgeek → 192.168.0.167 RFC1918. Do not deny public parent zones.
    "localhost.serveftp.com",
    "localhost.serveftp.net",
    "localhost.servegame.com",
    "localhost.myftp.org",
    "localhost.myftp.biz",
    "localhost.myvnc.com",
    "localhost.redirectme.net",
    "localhost.homelinux.org",
    "localhost.homelinux.net",
    "localhost.homeip.net",
    "localhost.dynalias.com",
    "localhost.dynalias.net",
    "localhost.dynalias.org",
    "localhost.no-ip.info",
    "localhost.ddnsgeek.com",
    // Unused vendor localhost aliases → 127.0.0.1. www.localhost.lflink.com is a
    // public A (suffix-deny tradeoff like localhost.tv). Do not deny public parents.
    "localhost.freedns.com",
    "localhost.lflink.com",
    // SiteGround siblings of denied localhost.siteground.net / .org
    "localhost.siteground.eu",
    "localhost.siteground.us",
    // Remaining unused localhost aliases after prior No-IP/vendor batches. Apex →
    // 127.0.0.1 on public DNS (localhost.127001.ch also ::1). Do not deny public
    // parent zones (127001.com / hostnet.nl / whm.com / dedibox.fr / ols.com / …).
    "localhost.127001.ch",
    "localhost.127001.com",
    "localhost.127001.net",
    "localhost.127001.dk",
    "localhost.homeunix.com",
    "localhost.hostnet.nl",
    "localhost.noip.org",
    "localhost.serveftp.org",
    "localhost.servemp3.com",
    "localhost.webhop.biz",
    "localhost.webhop.info",
    "localhost.webhop.net",
    "localhost.whm.com",
    "localhost.dedibox.fr",
    "localhost.ols.com",
    // Remaining unused No-IP / YDNS localhost aliases (apex → 127.0.0.1 on public DNS).
    // Do not deny public parents (dnsalias.com / .net / .org, mine.nu, ydns.eu / ydns.org).
    "localhost.dnsalias.com",
    "localhost.dnsalias.net",
    "localhost.dnsalias.org",
    "localhost.mine.nu",
    "localhost.ydns.eu",
    "localhost.ydns.org",
    // Remaining unused localhost aliases (apex → 127.0.0.1 on public DNS).
    // Do not deny public parents (homeftp.org, sprinthost.ru, lacnic.net,
    // apache.com, haproxy.com). Do not deny public localhost.lu / .ro / .be
    // (only the nested localhost.localhost.* labels bounce).
    "localhost.homeftp.org",
    "localhost.sprinthost.ru",
    "localhost.lacnic.net",
    "localhost.apache.com",
    "localhost.haproxy.com",
    "localhost.sm",
    "localhost.localhost.lu",
    "localhost.localhost.ro",
    "localhost.localhost.be",
    // Remaining unused localhost aliases after #12/#17–#49. Deny only the
    // `localhost.*` label (or nested `*.localhost.kasserver.com`) so public
    // parent sites stay allowed. FreeDNS unused aliases also have AAAA ::1.
    "localhost.mooo.com",
    "localhost.strangled.net",
    "localhost.ignorelist.com",
    "localhost.crabdance.com",
    "localhost.jumpingcrab.com",
    "localhost.twilightparadox.com",
    "localhost.us.to",
    "localhost.soon.it",
    "localhost.undo.it",
    "localhost.freebsd.org",
    "localhost.netbsd.org",
    "localhost.dragonflybsd.org",
    "localhost.sun.com",
    "localhost.ox.ac.uk",
    "localhost.imperial.ac.uk",
    "localhost.opencart.com",
    "localhost.panasonic.com",
    "localhost.micron.com",
    "localhost.gskill.com",
    "localhost.webhostingpad.com",
    "localhost.fatcow.net",
    "localhost.wiredtree.com",
    "localhost.softlayer.com",
    "localhost.kasserver.com",
    "localhost.csail.mit.edu",
    "localhost.usenix.org",
    // Remaining unused localhost aliases after #12/#17–#50. Do not deny public parents
    // (`doesntexist.com`, `ftp.sh`, `mine.bz`, `wiki.gd`, `x10host.com`, `root.sx`,
    // `ed.ac.uk`, `cornell.edu`, `columbia.edu`, `autodesk.com`, `ea.com`, `ubisoft.com`,
    // `lua.org`, `cnn.com`, `nytimes.com`, `citibank.com`, `nih.gov`, `who.int`,
    // `creativecommons.org`). `h4ck.me` apex is empty today.
    "localhost.doesntexist.com",
    "localhost.doesntexist.org",
    "localhost.ftp.sh",
    "localhost.h4ck.me",
    "localhost.mine.bz",
    "localhost.wiki.gd",
    "localhost.x10host.com",
    "localhost.root.sx",
    "localhost.ed.ac.uk",
    "localhost.cornell.edu",
    "localhost.columbia.edu",
    "localhost.autodesk.com",
    "localhost.ea.com",
    "localhost.ubisoft.com",
    "localhost.lua.org",
    "localhost.cnn.com",
    "localhost.nytimes.com",
    "localhost.citibank.com",
    "localhost.nih.gov",
    "localhost.who.int",
    "localhost.creativecommons.org",
    // ix.tc: dedicated loopback apex (wildcards empty on public DNS).
    "ix.tc",
    // Remaining unused localhost.<parent> aliases after #12/#17–#51 (apex → 127.0.0.1
    // on Cloudflare+Google DoH unless noted). Do not deny public parents.
    // RFC1918 siteLocal: localhost.umd.edu → 10.182.100.148 (TCP :80/:443 CONNECTED),
    // localhost.qut.edu.au → 172.17.161.60, localhost.warnerbros.com → 172.17.19.116.
    "localhost.3m.com",
    "localhost.adelaide.edu.au",
    "localhost.adelphi.edu",
    "localhost.albany.edu",
    "localhost.american.edu",
    "localhost.ansys.com",
    "localhost.anu.edu.au",
    "localhost.ap.org",
    "localhost.arxiv.org",
    "localhost.asml.com",
    "localhost.astrazeneca.com",
    "localhost.auburn.edu",
    "localhost.auckland.ac.nz",
    "localhost.bath.ac.uk",
    "localhost.birmingham.ac.uk",
    "localhost.bloomberg.com",
    "localhost.boeing.com",
    "localhost.bristol.ac.uk",
    "localhost.britishairways.com",
    "localhost.buffalo.edu",
    "localhost.canterbury.ac.nz",
    "localhost.cardiff.ac.uk",
    "localhost.cargill.com",
    "localhost.cbc.ca",
    "localhost.chalmers.se",
    "localhost.chevron.com",
    "localhost.cityu.edu.hk",
    "localhost.clemson.edu",
    "localhost.cofc.edu",
    "localhost.colostate.edu",
    "localhost.concordia.ca",
    "localhost.cooper.edu",
    "localhost.corriere.it",
    "localhost.csulb.edu",
    "localhost.cuny.edu",
    "localhost.daiichisankyo.com",
    "localhost.dartmouth.edu",
    "localhost.deloitte.com",
    "localhost.delta.com",
    "localhost.disney.com",
    "localhost.easyjet.com",
    "localhost.ethz.ch",
    "localhost.experian.com",
    "localhost.fastretailing.com",
    "localhost.fordham.edu",
    "localhost.fsu.edu",
    "localhost.fu-berlin.de",
    "localhost.gao.gov",
    "localhost.georgetown.edu",
    "localhost.gov.za",
    "localhost.gu.se",
    "localhost.gwu.edu",
    "localhost.hawaii.edu",
    "localhost.hyatt.com",
    "localhost.inria.fr",
    "localhost.intuit.com",
    "localhost.jpmorganchase.com",
    "localhost.kddi.com",
    "localhost.kennesaw.edu",
    "localhost.kenyon.edu",
    "localhost.kering.com",
    "localhost.ki.se",
    "localhost.korea.ac.kr",
    "localhost.ksu.edu",
    "localhost.latimes.com",
    "localhost.leeds.ac.uk",
    "localhost.lehigh.edu",
    "localhost.lilly.com",
    "localhost.lsu.edu",
    "localhost.lu.se",
    "localhost.marquette.edu",
    "localhost.mcdonalds.com",
    "localhost.mckinsey.com",
    "localhost.mcmaster.ca",
    "localhost.memphis.edu",
    "localhost.merck.com",
    "localhost.miami.edu",
    "localhost.morganstanley.com",
    "localhost.msstate.edu",
    "localhost.msu.edu",
    "localhost.mtu.edu",
    "localhost.northeastern.edu",
    "localhost.northropgrumman.com",
    "localhost.northwestern.edu",
    "localhost.nottingham.ac.uk",
    "localhost.npr.org",
    "localhost.ntnu.no",
    "localhost.nus.edu.sg",
    "localhost.oberlin.edu",
    "localhost.oecd.org",
    "localhost.okstate.edu",
    "localhost.openlibrary.org",
    "localhost.oregonstate.edu",
    "localhost.osdi.org",
    "localhost.osu.edu",
    "localhost.owu.edu",
    "localhost.oxy.edu",
    "localhost.pepperdine.edu",
    "localhost.pfizer.com",
    "localhost.pizzahut.com",
    "localhost.polito.it",
    "localhost.pratt.edu",
    "localhost.qatarairways.com",
    "localhost.qut.edu.au",
    "localhost.redcross.org",
    "localhost.rmit.edu.au",
    "localhost.royalmail.com",
    "localhost.rpi.edu",
    "localhost.rutgers.edu",
    "localhost.sc.edu",
    "localhost.sdsu.edu",
    "localhost.sdu.dk",
    "localhost.sfsu.edu",
    "localhost.sfu.ca",
    "localhost.sharp.com",
    "localhost.sheffield.ac.uk",
    "localhost.sjsu.edu",
    "localhost.skidmore.edu",
    "localhost.southampton.ac.uk",
    "localhost.suny.edu",
    "localhost.syracuse.edu",
    "localhost.tecnico.ulisboa.pt",
    "localhost.telegraph.co.uk",
    "localhost.telstra.com.au",
    "localhost.time.com",
    "localhost.trulia.com",
    "localhost.ua.edu",
    "localhost.ub.edu",
    "localhost.uc3m.es",
    "localhost.ucd.ie",
    "localhost.ucdavis.edu",
    "localhost.uci.edu",
    "localhost.ucla.edu",
    "localhost.ucsb.edu",
    "localhost.ucsc.edu",
    "localhost.ucsd.edu",
    "localhost.uh.edu",
    "localhost.uib.no",
    "localhost.uibk.ac.at",
    "localhost.uio.no",
    "localhost.uiowa.edu",
    "localhost.uit.no",
    "localhost.umassd.edu",
    "localhost.umd.edu",
    "localhost.unesco.org",
    "localhost.unh.edu",
    "localhost.uni-freiburg.de",
    "localhost.unibo.it",
    "localhost.unige.ch",
    "localhost.unlv.edu",
    "localhost.unm.edu",
    "localhost.usc.edu",
    "localhost.ust.hk",
    "localhost.utdallas.edu",
    "localhost.uts.edu.au",
    "localhost.uu.se",
    "localhost.uv.es",
    "localhost.uvm.edu",
    "localhost.uw.edu",
    "localhost.uwa.edu.au",
    "localhost.uwaterloo.ca",
    "localhost.vanguard.com",
    "localhost.vt.edu",
    "localhost.walgreens.com",
    "localhost.warnerbros.com",
    "localhost.washington.edu",
    "localhost.wiley.com",
    "localhost.williams.edu",
    "localhost.wmich.edu",
    "localhost.zeit.de",
    // Remaining unused localhost.<parent> aliases after #12/#17–#52 (apex → 127.0.0.1
    // on Cloudflare+Google DoH; Java InetAddress loopback=true). localhost.utexas.edu
    // also has unlabeled wildcards www/foo/app/api/admin → 127.0.0.1. Do not deny
    // public parents (bu.edu, utexas.edu, upenn.edu, uchicago.edu, njit.edu, …).
    // Distinct from open #365 (localhost.osu.edu / #52 batch) — ohio-state.edu is the
    // hyphenated sibling; soton.ac.uk is distinct from #365 southampton.ac.uk.
    // www/foo.localhost.conncoll.edu is public docker (suffix-deny tradeoff like docksal.site).
    "localhost.beloit.edu",
    "localhost.bgsu.edu",
    "localhost.bu.edu",
    "localhost.chapman.edu",
    "localhost.conncoll.edu",
    "localhost.cpp.edu",
    "localhost.cwru.edu",
    "localhost.duq.edu",
    "localhost.edinburgh.ac.uk",
    "localhost.ewu.edu",
    "localhost.fiu.edu",
    "localhost.furman.edu",
    "localhost.gw.edu",
    "localhost.hmc.edu",
    "localhost.humboldt.edu",
    "localhost.iupui.edu",
    "localhost.jmu.edu",
    "localhost.latrobe.edu.au",
    "localhost.lawrence.edu",
    "localhost.louisville.edu",
    "localhost.loyola.edu",
    "localhost.mq.edu.au",
    "localhost.mst.edu",
    "localhost.niu.edu",
    "localhost.njit.edu",
    "localhost.ohio-state.edu",
    "localhost.rit.edu",
    "localhost.sonoma.edu",
    "localhost.soton.ac.uk",
    "localhost.towson.edu",
    "localhost.uchicago.edu",
    "localhost.udel.edu",
    "localhost.uic.edu",
    "localhost.uidaho.edu",
    "localhost.umbc.edu",
    "localhost.umkc.edu",
    "localhost.umsl.edu",
    "localhost.unf.edu",
    "localhost.upenn.edu",
    "localhost.utexas.edu",
    "localhost.uva.edu",
    "localhost.uwo.ca",
    "localhost.wesleyan.edu",
    // Remaining unused localhost.<parent> aliases after #12/#17–#53 (apex → 127.0.0.1
    // on Cloudflare+Google DoH; Java InetAddress loopback=true). Do not deny public
    // parents (navy.mil / www.navy.mil, bham.ac.uk, gla.ac.uk, virginia.edu, …).
    // Distinct from open #365/#368: bham.ac.uk vs birmingham.ac.uk, gla.ac.uk vs
    // glasgow.ac.uk, liv.ac.uk vs liverpool.ac.uk, ntu.ac.uk vs ntu.edu.sg.
    // localhost.lib.virginia.edu is nested — do not deny lib.virginia.edu.
    "localhost.acadiau.ca",
    "localhost.aut.ac.nz",
    "localhost.bgu.ac.il",
    "localhost.bham.ac.uk",
    "localhost.bowiestate.edu",
    "localhost.brookes.ac.uk",
    "localhost.brunel.ac.uk",
    "localhost.city.ac.uk",
    "localhost.cqu.edu.au",
    "localhost.essex.ac.uk",
    "localhost.gla.ac.uk",
    "localhost.hull.ac.uk",
    "localhost.jcu.edu.au",
    "localhost.kent.ac.uk",
    "localhost.le.ac.uk",
    "localhost.lib.virginia.edu",
    "localhost.liv.ac.uk",
    "localhost.navy.mil",
    "localhost.northumbria.ac.uk",
    "localhost.nps.edu",
    "localhost.ntu.ac.uk",
    "localhost.pittstate.edu",
    "localhost.polyu.edu.hk",
    "localhost.rhul.ac.uk",
    "localhost.salford.ac.uk",
    "localhost.stir.ac.uk",
    "localhost.strath.ac.uk",
    "localhost.sussex.ac.uk",
    "localhost.swan.ac.uk",
    "localhost.swansea.ac.uk",
    "localhost.swin.edu.au",
    "localhost.tau.ac.il",
    "localhost.ufrgs.br",
    "localhost.usm.edu",
    "localhost.utas.edu.au",
    "localhost.vu.edu.au",
    // Remaining unused localhost.<parent> aliases after #12/#17–#54 (apex → 127.0.0.1
    // on Cloudflare+Google DoH; Java InetAddress loopback=true; anglia → 127.0.0.2;
    // hkbu.edu.hk → 192.168.254.254 RFC1918 siteLocal). Do not deny public parents.
    // Distinct from denied short forms / siblings: oxfordbrookes.ac.uk vs brookes.ac.uk,
    // shef.ac.uk vs sheffield.ac.uk, neu.edu vs northeastern.edu, jcu.edu vs jcu.edu.au,
    // trinitysaintdavid.ac.uk vs uwtsd.ac.uk, mu.edu vs marquette.edu,
    // hw.ac.uk (Heriot-Watt) vs denied UK batch.
    "localhost.acu.edu.au",
    "localhost.anglia.ac.uk",
    "localhost.beds.ac.uk",
    "localhost.bolton.ac.uk",
    "localhost.bond.edu.au",
    "localhost.brocku.ca",
    "localhost.csbsju.edu",
    "localhost.css.edu",
    "localhost.csu.edu",
    "localhost.csus.edu",
    "localhost.csusb.edu",
    "localhost.cwu.edu",
    "localhost.dod.mil",
    "localhost.doe.gov",
    "localhost.energy.gov",
    "localhost.eou.edu",
    "localhost.flinders.edu.au",
    "localhost.gac.edu",
    "localhost.glyndwr.ac.uk",
    "localhost.hec.ca",
    "localhost.heidelberg.edu",
    "localhost.hkbu.edu.hk",
    "localhost.house.gov",
    "localhost.hw.ac.uk",
    "localhost.jcu.edu",
    "localhost.laurentian.ca",
    "localhost.ln.edu.hk",
    "localhost.msun.edu",
    "localhost.mu.edu",
    "localhost.murdoch.edu.au",
    "localhost.neu.edu",
    "localhost.nmt.edu",
    "localhost.openu.ac.il",
    "localhost.oxfordbrookes.ac.uk",
    "localhost.pentagon.mil",
    "localhost.plu.edu",
    "localhost.polymtl.ca",
    "localhost.ripon.edu",
    "localhost.sdstate.edu",
    "localhost.shawnee.edu",
    "localhost.shef.ac.uk",
    "localhost.shu.ac.uk",
    "localhost.smu.ca",
    "localhost.snow.edu",
    "localhost.solent.ac.uk",
    "localhost.sou.edu",
    "localhost.spu.edu",
    "localhost.suu.edu",
    "localhost.trinitysaintdavid.ac.uk",
    "localhost.ubishops.ca",
    "localhost.uccs.edu",
    "localhost.ufv.ca",
    "localhost.uhi.ac.uk",
    "localhost.uindy.edu",
    "localhost.ulster.ac.uk",
    "localhost.unbc.ca",
    "localhost.uqac.ca",
    "localhost.uqtr.ca",
    "localhost.usherbrooke.ca",
    "localhost.usp.ac.fj",
    "localhost.uwindsor.ca",
    "localhost.uwplatt.edu",
    "localhost.uwtsd.ac.uk",
    "localhost.westminstercollege.edu",
    "localhost.willamette.edu",
    "localhost.winona.edu",
    "localhost.wlu.ca",
    "localhost.wlv.ac.uk",
] as const

/** Public hostnames that always resolve to link-local IMDS (169.254.169.254), not IP-in-name. */
const IMDS_HOSTS = ["metadata.goog", "metadata.google.internal"] as const

function isBlockedUserMediaHost(hostname: string): boolean {
    const host = hostname
        .replace(/^\[|\]$/g, "")
        .toLowerCase()
        .replace(/\.+$/, "")
    if (host === "localhost" || host.endsWith(".localhost")) return true
    if (isBlockedIpLiteral(host)) return true
    if (!host.includes(".") && !host.includes(":")) return true
    // Compose network names are `{project}_{network}` (`bot_internal` when deploy
    // runs from /home/bot). Docker embedded DNS resolves both `postgres-db` and
    // `postgres-db.bot_internal` (moby Sandbox.ResolveName). The qualified form has
    // a dot, so the single-label check misses it. `_` is not a public hostname
    // character; WHATWG also decodes `%5F` before this check.
    if (host.includes("_")) return true
    if (isImdsHost(host)) return true
    if (isDnsBounceHost(host)) return true
    if (hostnameEmbedsBlockedIpv4(host)) return true
    if (hostnameEmbedsBlockedHexIpv4(host)) return true
    if (hostnameEmbedsBlockedDashIpv6(host)) return true
    if (hostnameEmbedsBlockedMappedHexIpv4(host)) return true
    return false
}

function isImdsHost(host: string): boolean {
    for (const name of IMDS_HOSTS) {
        if (host === name || host.endsWith(`.${name}`)) return true
    }
    return false
}

function isDnsBounceHost(host: string): boolean {
    for (const suffix of DNS_BOUNCE_SUFFIXES) {
        if (host === suffix || host.endsWith(`.${suffix}`)) return true
    }
    return false
}

/**
 * Hostnames that encode a blocked IPv4 without using a literal / known bounce suffix:
 * - `10.0.0.1.evil.example` — four consecutive decimal labels
 * - `10-0-0-1.evil.example` — one label of four hyphen-separated octets (sslip/traefik dash form)
 * - `make-10-0-0-1-rr.1u.ms` — four consecutive hyphen octets inside a longer label
 */
function hostnameEmbedsBlockedIpv4(host: string): boolean {
    const labels = host.split(".")
    for (let i = 0; i + 3 < labels.length; i++) {
        const candidate = `${labels[i]}.${labels[i + 1]}.${labels[i + 2]}.${labels[i + 3]}`
        if (isBlockedIpv4(candidate)) return true
    }
    for (const label of labels) {
        const parts = label.split("-")
        for (let i = 0; i + 3 < parts.length; i++) {
            const candidate = `${parts[i]}.${parts[i + 1]}.${parts[i + 2]}.${parts[i + 3]}`
            if (isBlockedIpv4(candidate)) return true
        }
    }
    return false
}

/**
 * sslip/backname IPv6 dash form: `--` is `::` and remaining `-` are `:`.
 * `0--1` → `::1`; `0--ffff-a00-1` → `::ffff:10.0.0.1`. IPv4 hyphen octets
 * (`10-0-0-1`) have no `--` and stay on {@link hostnameEmbedsBlockedIpv4}.
 */
function hostnameEmbedsBlockedDashIpv6(host: string): boolean {
    const labels = host.split(".")
    for (const label of labels) {
        if (!label.includes("--")) continue
        const rebuilt = label.replaceAll("--", "::").replaceAll("-", ":")
        try {
            const canonical = new URL(`http://[${rebuilt}]/`).hostname.replace(/^\[|\]$/g, "")
            if (isBlockedIpLiteral(canonical)) return true
        } catch {
            continue
        }
    }
    return false
}

/**
 * sslip-style compact IPv4-mapped label: `ffff-` plus 8 hex digits
 * (`ffff-0a000001` → 10.0.0.1). Not four decimal hyphen-octets and not a
 * standalone 8-char hex DNS label, so the other embed checks miss it.
 */
function hostnameEmbedsBlockedMappedHexIpv4(host: string): boolean {
    const labels = host.split(".")
    for (const label of labels) {
        const parts = label.split("-")
        for (let i = 0; i + 1 < parts.length; i++) {
            if (parts[i]!.toLowerCase() !== "ffff") continue
            const hex = parts[i + 1]!
            if (!/^[0-9a-f]{8}$/i.test(hex)) continue
            const n = Number.parseInt(hex, 16)
            if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) continue
            const ip = `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`
            if (isBlockedIpv4(ip)) return true
        }
    }
    return false
}

/**
 * `0a000001.evil.example` / `7f000001.c0a80001.rbndr.us` style: an 8-char hex label
 * that decodes to a blocked IPv4 (taviso rbndr and similar encoders).
 */
function hostnameEmbedsBlockedHexIpv4(host: string): boolean {
    const labels = host.split(".")
    for (const label of labels) {
        if (!/^[0-9a-f]{8}$/i.test(label)) continue
        const n = Number.parseInt(label, 16)
        if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) continue
        const ip = `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`
        if (isBlockedIpv4(ip)) return true
    }
    return false
}

function isBlockedIpLiteral(host: string): boolean {
    if (isBlockedIpv4(host)) return true
    if (!host.includes(":")) return false
    if (host === "::" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true
    const firstHextet = Number.parseInt(host.split(":", 1)[0] ?? "", 16)
    if (Number.isInteger(firstHextet) && (firstHextet & 0xffc0) === 0xfe80) return true
    if (Number.isInteger(firstHextet) && (firstHextet & 0xfe00) === 0xfc00) return true
    const mapped = mappedIpv4FromV6(host)
    return mapped != null && isBlockedIpv4(mapped)
}

function mappedIpv4FromV6(host: string): string | null {
    const lower = host.toLowerCase()
    const prefix = "::ffff:"
    if (!lower.startsWith(prefix)) return null
    const rest = lower.slice(prefix.length)
    if (rest.includes(".")) return rest
    const hextets = rest.split(":")
    if (hextets.length !== 2) return null
    const hi = Number.parseInt(hextets[0]!, 16)
    const lo = Number.parseInt(hextets[1]!, 16)
    if (!Number.isInteger(hi) || !Number.isInteger(lo)) return null
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
}

/**
 * OpenJDK `IPAddressUtil.textToNumericFormatV4`: decimal digits only, 1–4 dotted
 * components. Last component fills the remaining 8/16/24/32 bits. Leading zeros
 * are decimal (`010` → 10), unlike WHATWG octal (`010` → 8).
 */
function javaDecimalIpv4Octets(host: string): [number, number, number, number] | null {
    const len = host.length
    if (len === 0 || len > 15) return null
    const res = [0, 0, 0, 0]
    let tmpValue = 0
    let currByte = 0
    let newOctet = true
    for (let i = 0; i < len; i++) {
        const c = host.charCodeAt(i)
        if (c === 46) {
            if (newOctet || tmpValue < 0 || tmpValue > 0xff || currByte === 3) return null
            res[currByte++] = tmpValue & 0xff
            tmpValue = 0
            newOctet = true
            continue
        }
        const digit = c >= 48 && c <= 57 ? c - 48 : -1
        if (digit < 0) return null
        tmpValue = tmpValue * 10 + digit
        newOctet = false
    }
    // Java uses a long left-shift; `1 << 32` is 1 in JS, so use exponentiation.
    if (newOctet || tmpValue < 0 || tmpValue >= 2 ** ((4 - currByte) * 8)) return null
    if (currByte === 0) res[0] = (tmpValue >>> 24) & 0xff
    if (currByte <= 1) res[1] = (tmpValue >>> 16) & 0xff
    if (currByte <= 2) res[2] = (tmpValue >>> 8) & 0xff
    res[3] = tmpValue & 0xff
    return res as [number, number, number, number]
}

function isBlockedIpv4(host: string): boolean {
    const octets = javaDecimalIpv4Octets(host)
    if (!octets) return false
    const a = octets[0]
    const b = octets[1]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    return false
}
