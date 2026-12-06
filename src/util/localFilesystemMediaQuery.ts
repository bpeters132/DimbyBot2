import path from "node:path"
import { guildDownloadFilePrefix, isResolvedPathInsideDir } from "./downloadArtifacts.js"
import { unwrapLavalinkSourcePrefix } from "./userMediaUrl.js"

/** User-facing copy when a query would open a host path via Lavalink `local`. */
export const USER_LOCAL_FILE_QUERY_BLOCKED = "That local file path isn't allowed."

/**
 * Candidates to inspect: the raw query plus one peeled `local:` / search-source prefix
 * (lavalink-client strips those before LocalAudioSourceManager sees the identifier).
 */
function filesystemQueryCandidates(query: string): string[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const out = [trimmed]
    const unwrapped = unwrapLavalinkSourcePrefix(trimmed)
    if (unwrapped != null) {
        const rest = unwrapped.trim()
        if (rest && rest !== trimmed) out.push(rest)
    }
    return out
}

/**
 * `http://`, `https://`, and lavaplayer `icy://` are fetched as URLs. A `..` segment in
 * those paths is URL normalization, not a Java `File` open of the downloads volume.
 * `file:` and `uri:` are not web schemes and stay subject to the parent-segment check.
 */
function isWebMediaUrl(candidate: string): boolean {
    return /^(?:https?|icy):\/\//i.test(candidate)
}

/**
 * One `decodeURIComponent` pass so a `%2e%2e` segment is rejected here.
 * Invalid escapes stay as written. Java `File` does not percent-decode the identifier
 * lavalink-client sends (`%` is encoded as `%25`), so this is fail-closed, not a second decode.
 */
function decodePathSegmentSource(candidate: string): string {
    if (!/%[0-9A-Fa-f]{2}/.test(candidate)) return candidate
    try {
        return decodeURIComponent(candidate)
    } catch {
        return candidate
    }
}

/**
 * Java `File` resolves a `..` segment anywhere in a relative identifier
 * (`notdownloads/../downloads/other_guild.wav` is the shared volume).
 * A leading `../` check does not see that form. Song titles such as "AC/DC" have no such segment.
 * Web URLs are excluded; see {@link isWebMediaUrl}.
 */
function hasParentPathSegment(candidate: string): boolean {
    if (isWebMediaUrl(candidate)) return false
    return decodePathSegmentSource(candidate)
        .split(/[/\\]/)
        .some((part) => part === "..")
}

/**
 * True when `query` looks like a host filesystem path that Lavalink would open.
 * `local:` sends the remainder as a `/loadtracks` identifier with no search prefix.
 * `link:` / `uri:` send the remainder as a raw identifier (a path is then loaded locally).
 * Compose mounts the shared downloads volume at `/app/downloads` on Lavalink, so another
 * guild's `{guildId}_*.wav` is readable if the identifier is that path.
 *
 * Song titles (including those with `/`, e.g. "AC/DC") are not matches.
 */
export function looksLikeLocalFilesystemMediaQuery(query: string): boolean {
    for (const candidate of filesystemQueryCandidates(query)) {
        if (/^file:/i.test(candidate)) return true
        if (candidate.startsWith("/")) return true
        if (/^[A-Za-z]:[\\/]/.test(candidate)) return true
        if (
            candidate.startsWith("./") ||
            candidate.startsWith("../") ||
            candidate.startsWith(".\\") ||
            candidate.startsWith("..\\")
        ) {
            return true
        }
        if (hasParentPathSegment(candidate)) return true
        if (candidate.startsWith("~/")) return true
        // Compose mounts the shared volume at `/app/downloads`; relative to Lavalink cwd.
        if (/^downloads[/\\]/i.test(candidate)) return true
    }
    return false
}

/**
 * Resolves the path portion of a filesystem-looking query (strips `local:` / `file://`).
 * Returns null when the query is not path-shaped.
 */
export function localFilesystemPathFromQuery(query: string): string | null {
    if (!looksLikeLocalFilesystemMediaQuery(query)) return null
    for (const candidate of filesystemQueryCandidates(query)) {
        if (/^file:/i.test(candidate)) {
            try {
                const u = new URL(candidate)
                if (u.protocol.toLowerCase() === "file:") {
                    // URL pathname is percent-decoded; Windows file URLs keep a leading `/`.
                    return decodeURIComponent(u.pathname)
                }
            } catch {
                return null
            }
        }
        if (
            candidate.startsWith("/") ||
            /^[A-Za-z]:[\\/]/.test(candidate) ||
            candidate.startsWith("./") ||
            candidate.startsWith("../") ||
            candidate.startsWith(".\\") ||
            candidate.startsWith("..\\") ||
            candidate.startsWith("~/") ||
            hasParentPathSegment(candidate) ||
            /^downloads[/\\]/i.test(candidate)
        ) {
            return candidate
        }
    }
    return null
}

export type PermittedGuildDownloadPathOptions = {
    /** Override downloads directory (tests). Defaults to `{cwd}/downloads`. */
    downloadsDir?: string
}

/**
 * True when `query` is an absolute path to this guild's download WAV under the shared
 * downloads directory (bot cwd `downloads/` ≡ Lavalink `/app/downloads` in Compose).
 * Used so `/download` autoplay can still `player.search` its own verified output path.
 */
export function isPermittedGuildDownloadPlaybackPath(
    guildId: string,
    query: string,
    options?: PermittedGuildDownloadPathOptions
): boolean {
    const filePath = localFilesystemPathFromQuery(query)
    if (!filePath) return false
    // Relative / home / file: forms are never trusted for autoplay allowlisting.
    if (!filePath.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(filePath)) return false

    const downloadsDir = options?.downloadsDir ?? path.join(process.cwd(), "downloads")
    if (!isResolvedPathInsideDir(downloadsDir, filePath)) return false

    const base = path.basename(filePath)
    if (!base.startsWith(guildDownloadFilePrefix(guildId))) return false
    if (!/\.wav$/i.test(base)) return false
    return true
}

/**
 * Block path-like play/search queries unless they are this guild's verified download WAV.
 * When `guildId` is omitted (playlist save / URI metadata), every filesystem-looking query
 * is blocked — playlists must not store host paths.
 */
export function isBlockedLocalFilesystemMediaQuery(
    query: string,
    options?: { guildId?: string; downloadsDir?: string }
): boolean {
    if (!looksLikeLocalFilesystemMediaQuery(query)) return false
    if (
        options?.guildId &&
        isPermittedGuildDownloadPlaybackPath(options.guildId, query, {
            downloadsDir: options.downloadsDir,
        })
    ) {
        return false
    }
    return true
}
