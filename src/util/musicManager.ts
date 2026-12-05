import { updateControlMessage } from "../events/handlers/handleControlChannel.js"
import path from "path"
import fs from "fs"
import {
    cancelPendingLocalPlay,
    playLocalFile,
    getLocalPlayerState,
    stopLocalPlayer,
} from "./localPlayer.js"
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType,
    type GuildTextBasedChannel,
    type User,
    type VoiceBasedChannel,
} from "discord.js"
import type { Player, PlayerJson, Track, UnresolvedTrack } from "lavalink-client"
import type BotClient from "../lib/BotClient.js"
import type { LocalFile, QueryPlayResult } from "../types/index.js"
import { downloadMetadataFileBelongsToGuild } from "./downloadMetadataKeys.js"
import { getDownloadMetadataStore } from "./downloadMetadataStore.js"
import { isExpectedPlayerMoveConfirm, isExpectedPlayerUpdateConfirm } from "./livePlayerIdentity.js"
import {
    enqueueMusicManagerTracksAssumingSearchDone,
    resolveLivePlayerAfterReplacementConnectWaits,
    scheduleSaveIfPlayerStillLive,
} from "./musicManagerEnqueue.js"
import { stampRequesterUserIdOnTracks } from "./rrqDisconnect.js"
import { memberMayJoinOccupiedVoice, resolveOccupiedVoiceChannelId } from "./sameVoiceChannel.js"
import { playbackStartLostLivePlayer, startPlaybackIfNeeded } from "./startPlaybackIfNeeded.js"
import { isPlaylistLoadType, schedulePrefetchWindow } from "./youtubePlaybackWindow.js"
import {
    isBlockedLocalFilesystemMediaQuery,
    USER_LOCAL_FILE_QUERY_BLOCKED,
} from "./localFilesystemMediaQuery.js"
import {
    isBlockedUserMediaUrl,
    resolveUserMediaQueryForLavalink,
    searchTracksUseBlockedUserMedia,
    trimmedHttpUrlQuery,
    USER_MEDIA_URL_BLOCKED,
} from "./userMediaUrl.js"
import { isSameLivePlayer } from "./livePlayerIdentity.js"

export { startPlaybackIfNeeded } from "./startPlaybackIfNeeded.js"
export type { PlaybackStartResult } from "./startPlaybackIfNeeded.js"

type SearchAttempt =
    | { source: string; success: true; loadType?: string }
    | { source: string; success: false; error?: string }

type PlayerSearchResult = Awaited<ReturnType<Player["search"]>>
function syntheticTrackResult(track: Track | UnresolvedTrack): PlayerSearchResult {
    return {
        loadType: "TRACK_LOADED",
        tracks: [track],
        playlist: null,
        exception: null,
    } as unknown as PlayerSearchResult
}

export async function ensurePlayerConnected(
    client: BotClient,
    player: Player,
    voiceChannel: VoiceBasedChannel
): Promise<void> {
    if (!player.connected || player.voiceChannelId !== voiceChannel.id) {
        client.debug(
            `[MusicManager] Lavalink player not connected or in wrong channel. Player state: Connected=${player.connected}, Player VC=${player.voiceChannelId}, Target VC=${voiceChannel.id}. Reconnecting/Moving.`
        )
        const previousVoiceChannelId = player.voiceChannelId
        player.voiceChannelId = voiceChannel.id
        const timeoutMs = 10000
        let disposeMoveWait: (() => void) | undefined
        const movePromise = new Promise<void>((resolve, reject) => {
            let timeoutId: ReturnType<typeof setTimeout> | null = null
            const onPlayerMove = (
                movedPlayer: Player,
                _oldChannelId: string | null,
                newChannelId: string | null
            ) => {
                // Identity-gate: a successor's connect/move for the same guild must not
                // complete this wait — that would let a cancelled request continue onto it.
                if (
                    isExpectedPlayerMoveConfirm(movedPlayer, player, newChannelId, voiceChannel.id)
                ) {
                    disposeMoveWait?.()
                    resolve()
                }
            }
            const onPlayerUpdate = (_oldPlayerJson: PlayerJson, updatedPlayer: Player) => {
                if (isExpectedPlayerUpdateConfirm(updatedPlayer, player, voiceChannel.id)) {
                    disposeMoveWait?.()
                    resolve()
                }
            }
            disposeMoveWait = () => {
                if (timeoutId) clearTimeout(timeoutId)
                timeoutId = null
                client.lavalink.off("playerMove", onPlayerMove)
                client.lavalink.off("playerUpdate", onPlayerUpdate)
            }
            timeoutId = setTimeout(() => {
                disposeMoveWait?.()
                reject(new Error("Lavalink player failed to confirm connection."))
            }, timeoutMs)
            client.lavalink.on("playerMove", onPlayerMove)
            client.lavalink.on("playerUpdate", onPlayerUpdate)
        })

        try {
            client.debug(
                `[MusicManager] Lavalink player connect/move call initiated. Waiting for connection.`
            )
            await Promise.all([player.connect(), movePromise])
        } catch (error) {
            disposeMoveWait?.()
            player.voiceChannelId = previousVoiceChannelId
            const msg = error instanceof Error ? error.message : String(error)
            if (msg === "Lavalink player failed to confirm connection.") {
                client.warn(
                    `[MusicManager] Lavalink player failed to confirm connection within ${timeoutMs / 1000}s.`
                )
            }
            throw error
        }
        client.debug(
            `[MusicManager] Lavalink player connect/move call completed. Player VC ${player.voiceChannelId}, Connected=${player.connected}.`
        )
    } else {
        client.debug(
            `[MusicManager] Lavalink player already connected to correct VC ${voiceChannel.id}.`
        )
    }
}

export async function handleQueryAndPlay(
    client: BotClient,
    guildId: string,
    voiceChannel: VoiceBasedChannel,
    textChannel: GuildTextBasedChannel,
    query: string,
    requester: User,
    player: Player
): Promise<QueryPlayResult> {
    client
        .child({ guildId })
        .debug(`[MusicManager] handleQueryAndPlay called for guild ${guildId}. Query: "${query}"`)
    const queueSize = player?.queue?.tracks?.length ?? 0
    client.debug(
        `[MusicManager] Player state in handleQueryAndPlay: connected=${player?.connected ?? "unknown"}, playing=${player?.playing ?? "unknown"}, position=${player?.position ?? "unknown"}`
    )
    client.debug(`[MusicManager] Player queue in handleQueryAndPlay: size=${queueSize}`)
    let feedbackText = ""
    let success: boolean | undefined
    let trackToAdd: Track | UnresolvedTrack | null = null
    let errorResult: Error | null = null
    let searchResult: PlayerSearchResult | null = null
    let searchError: Error | null = null
    let searchAttempts: SearchAttempt[] = []
    let skipLocalMatch = false
    let previousVoiceChannelIdBeforeEnsure: string | null = null

    try {
        // Cancel an in-flight Play Local Ready wait immediately so concurrent `/play`
        // (or control-channel enqueue) cannot leave @discordjs/voice starting against a
        // Lavalink successor. Active local stop still happens later before enqueue.
        cancelPendingLocalPlay(guildId)

        if (
            player.voiceChannelId &&
            player.voiceChannelId !== voiceChannel.id &&
            player.connected
        ) {
            client
                .child({ guildId })
                .warn(
                    `[MusicManager] Player is in VC ${player.voiceChannelId}, but user ${requester.id} is in VC ${voiceChannel.id} for guild ${guildId}. Attempting to move player.`
                )
        }

        if (isBlockedUserMediaUrl(query)) {
            return {
                success: false,
                feedbackText: USER_MEDIA_URL_BLOCKED,
            }
        }
        // `local:` / `link:` / `uri:` identifiers open host files on the Lavalink container
        // (shared downloads volume). Allow only this guild's download WAVs so /download autoplay
        // still reaches local-file matching.
        if (isBlockedLocalFilesystemMediaQuery(query, { guildId })) {
            return {
                success: false,
                feedbackText: USER_LOCAL_FILE_QUERY_BLOCKED,
            }
        }

        // Pin HTTP redirects before Lavalink. Lavaplayer re-loads Location (up to 5 hops)
        // and would otherwise fetch a private host the first-hop deny already allowed.
        const pinnedQuery = await resolveUserMediaQueryForLavalink(query)
        if (pinnedQuery == null) {
            return {
                success: false,
                feedbackText: USER_MEDIA_URL_BLOCKED,
            }
        }

        const urlQuery = trimmedHttpUrlQuery(pinnedQuery)
        const isUrl = urlQuery != null
        let potentialUrlTrackInfo: Track | UnresolvedTrack | null = null
        let stringForLocalSearch = query
        let localMatchSourceIsUrlTitle = false

        if (isUrl) {
            try {
                client.debug(
                    `[MusicManager] Query is a URL. Probing Lavalink for title: "${urlQuery}"`
                )
                const probeResult = await player.search(urlQuery, requester)
                if (searchTracksUseBlockedUserMedia(probeResult?.tracks)) {
                    return {
                        success: false,
                        feedbackText: USER_MEDIA_URL_BLOCKED,
                    }
                }
                const plt = probeResult?.loadType as string | undefined
                if (
                    probeResult &&
                    (plt === "track" || plt === "TRACK_LOADED") &&
                    probeResult.tracks.length > 0
                ) {
                    potentialUrlTrackInfo = probeResult.tracks[0]
                    stringForLocalSearch = potentialUrlTrackInfo.info.title ?? ""
                    localMatchSourceIsUrlTitle = true
                    client.debug(
                        `[MusicManager] URL Probe Success. Using title for local search: "${stringForLocalSearch}"`
                    )
                } else if (probeResult && isPlaylistLoadType(plt)) {
                    client.debug(
                        `[MusicManager] URL probe returned playlist. Skipping local match and queueing playlist.`
                    )
                    searchResult = probeResult
                    skipLocalMatch = true
                } else {
                    client.debug(
                        `[MusicManager] URL Probe did not yield a usable track title. LoadType: ${probeResult?.loadType}. Will use original URL for Lavalink search if no direct local match.`
                    )
                    stringForLocalSearch = query
                }
            } catch (urlProbeError: unknown) {
                const um =
                    urlProbeError instanceof Error ? urlProbeError.message : String(urlProbeError)
                client.warn(
                    `[MusicManager] Error probing URL "${query}" for title: ${um}. Will use original URL.`
                )
                stringForLocalSearch = query
            }
        } else {
            client.debug(
                `[MusicManager] Query is not a URL. Using original query for local search: "${stringForLocalSearch}"`
            )
            try {
                const searchQuery = query.trim().replace(/\s+/g, " ")
                const preSearchResult = await player.search(searchQuery, requester)
                searchAttempts.push({
                    source: "presearch",
                    success: true,
                    loadType: preSearchResult?.loadType,
                })
                const preLt = preSearchResult?.loadType as string | undefined
                if (preSearchResult && isPlaylistLoadType(preLt)) {
                    client.debug(
                        `[MusicManager] Pre-search returned playlist. Skipping local match and queueing playlist.`
                    )
                    searchResult = preSearchResult
                    skipLocalMatch = true
                } else {
                    searchResult = preSearchResult
                }
            } catch (error: unknown) {
                const em = error instanceof Error ? error.message : String(error)
                searchAttempts.push({ source: "presearch", success: false, error: em })
                client.debug(
                    `[MusicManager] Pre-search failed for query "${query}". Proceeding to local match. Error: ${em}`
                )
            }
        }

        const downloadsDir = path.join(process.cwd(), "downloads")
        let matchingFile: LocalFile | null = null

        if (!skipLocalMatch) {
            let metadata: Record<string, { guildId?: string }> = {}
            let downloadsAccessible = true
            try {
                await fs.promises.access(downloadsDir)
            } catch {
                downloadsAccessible = false
            }

            if (downloadsAccessible) {
                metadata = getDownloadMetadataStore()

                let files: LocalFile[] = []
                try {
                    const entries = await fs.promises.readdir(downloadsDir)
                    files = entries
                        .filter((file) => file.endsWith(".wav"))
                        .filter((file) =>
                            downloadMetadataFileBelongsToGuild(metadata, file, guildId)
                        )
                        .map((f) => ({
                            name: f,
                            path: path.join(downloadsDir, f),
                            title: f.replace(/\.wav$/, "").toLowerCase(),
                        }))
                } catch (error) {
                    client.error(`[MusicManager] Error reading downloads directory:`, error)
                }

                const queryLower = stringForLocalSearch.toLowerCase()
                const queryWords = queryLower.split(/\s+/).filter((word) => word.length > 0)
                if (queryWords.length > 0) {
                    matchingFile =
                        files.find((fileEntry) => {
                            const titleWords = fileEntry.title
                                .split(/\s+/)
                                .filter((word) => word.length > 0)
                            return queryWords.every((qw) =>
                                titleWords.some((tw) => {
                                    if (qw.length < 3) return tw === qw
                                    return tw.includes(qw) || qw.includes(tw)
                                })
                            )
                        }) ?? null
                }
            }
        }

        if (!skipLocalMatch && matchingFile) {
            client.debug(
                `[MusicManager] Found matching local file: "${matchingFile.title}" for search string "${stringForLocalSearch}" (Source was URL title: ${localMatchSourceIsUrlTitle})`
            )

            let confirmationContent = `${requester}, `
            if (localMatchSourceIsUrlTitle && potentialUrlTrackInfo) {
                confirmationContent += `The URL you provided (for track: **${potentialUrlTrackInfo.info.title.substring(0, 80)}${potentialUrlTrackInfo.info.title.length > 80 ? "..." : ""}**) seems to match a local file: **${matchingFile.title}**.`
            } else {
                confirmationContent += `I found a local file matching your query "${query}": **${matchingFile.title}**.`
            }

            const lavalinkPlayerActive =
                player &&
                (player.playing || player.queue.tracks.length > 0 || Boolean(player.queue.current))

            if (lavalinkPlayerActive) {
                confirmationContent += `\n\nChoosing **Play Local File** will **stop the current online music and clear its queue**.`
                confirmationContent += `\nChoosing **Search Online Instead** will ${localMatchSourceIsUrlTitle && potentialUrlTrackInfo ? "play/queue the content from the URL" : `add your query "${query}" to the current online queue`}.`
            } else {
                confirmationContent += `\n\nWould you like to play this local file or ${localMatchSourceIsUrlTitle && potentialUrlTrackInfo ? "play/queue the content from the URL" : `search online for "${query}"`}?`
            }

            const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                    .setCustomId("play_local_confirmed")
                    .setLabel(
                        `Play Local: ${matchingFile.title.substring(0, 60)}${matchingFile.title.length > 60 ? "..." : ""}`
                    )
                    .setStyle(ButtonStyle.Success),
                new ButtonBuilder()
                    .setCustomId("search_online_instead")
                    .setLabel(
                        localMatchSourceIsUrlTitle && potentialUrlTrackInfo
                            ? "Use URL Content"
                            : "Search Online Instead"
                    )
                    .setStyle(ButtonStyle.Secondary)
            )

            const confirmationMessage = await textChannel.send({
                content: confirmationContent,
                components: [row],
            })

            try {
                const buttonInteraction = await confirmationMessage.awaitMessageComponent({
                    filter: (i) =>
                        i.user.id === requester.id &&
                        (i.customId === "play_local_confirmed" ||
                            i.customId === "search_online_instead"),
                    componentType: ComponentType.Button,
                    time: 30000,
                })

                await buttonInteraction.deferUpdate()
                await confirmationMessage
                    .delete()
                    .catch((e: unknown) =>
                        client.warn(
                            `[MusicManager] Failed to delete confirmation message: ${
                                e instanceof Error ? e.message : String(e)
                            }`
                        )
                    )

                if (buttonInteraction.customId === "play_local_confirmed") {
                    client.debug(
                        `[MusicManager] User ${requester.id} confirmed to play local file: ${matchingFile.title}`
                    )
                    const localPlayResult = await playLocalFile(
                        client,
                        player,
                        voiceChannel,
                        textChannel,
                        matchingFile,
                        requester
                    )
                    if (localPlayResult.success) {
                        return { ...localPlayResult, success: true }
                    } else {
                        return {
                            ...localPlayResult,
                            success: false,
                            error: localPlayResult.error || new Error("Local playback failed"),
                        }
                    }
                } else {
                    // "search_online_instead"
                    client.debug(
                        `[MusicManager] User ${requester.id} chose to search online/use URL instead of local file: ${matchingFile.title}`
                    )
                    if (localMatchSourceIsUrlTitle && potentialUrlTrackInfo) {
                        searchResult = syntheticTrackResult(potentialUrlTrackInfo)
                        client.debug(
                            `[MusicManager] Using pre-fetched track info for URL: ${potentialUrlTrackInfo.info.title}`
                        )
                        feedbackText = `${requester}, Proceeding with content from URL: [${potentialUrlTrackInfo.info.title}](${potentialUrlTrackInfo.info.uri})`
                    } else {
                        feedbackText = `${requester}, Understood. Searching online for "${query}"...`
                    }
                }
            } catch (error: unknown) {
                const em = error instanceof Error ? error.message : String(error)
                client.debug(
                    `[MusicManager] No response for local file confirmation. Defaulting to online search/URL. Error: ${em}`
                )
                await confirmationMessage
                    .delete()
                    .catch((e: unknown) =>
                        client.warn(
                            `[MusicManager] Failed to delete confirmation message on timeout: ${
                                e instanceof Error ? e.message : String(e)
                            }`
                        )
                    )
                if (localMatchSourceIsUrlTitle && potentialUrlTrackInfo) {
                    searchResult = syntheticTrackResult(potentialUrlTrackInfo)
                    feedbackText = `${requester}, No selection made. Proceeding with content from URL: [${potentialUrlTrackInfo.info.title}](${potentialUrlTrackInfo.info.uri})`
                    client.debug(
                        `[MusicManager] Timeout. Using pre-fetched track info for URL: ${potentialUrlTrackInfo.info.title}`
                    )
                } else {
                    feedbackText = `${requester}, No selection made. Proceeding to search online for "${query}".`
                }
            }
        }

        const currentLocalPlayerState = getLocalPlayerState(guildId)
        if (currentLocalPlayerState && currentLocalPlayerState.isPlaying) {
            const occupiedVoiceChannelId = resolveOccupiedVoiceChannelId(voiceChannel.guild, player)
            if (!memberMayJoinOccupiedVoice(occupiedVoiceChannelId, voiceChannel.id)) {
                return {
                    success: false,
                    feedbackText: `${requester}, You need to be in the same voice channel as the bot!`,
                    error: new Error("other voice channel during local playback"),
                }
            }
            client
                .child({ guildId })
                .debug(
                    `[MusicManager] Active local player found in guild ${guildId}. Stopping it before Lavalink playback.`
                )
            if (stopLocalPlayer(client, guildId)) {
                client
                    .child({ guildId })
                    .debug(
                        `[MusicManager] Successfully stopped active local player in guild ${guildId}. Pausing for 500ms.`
                    )
                await new Promise((resolve) => setTimeout(resolve, 500))
                client
                    .child({ guildId })
                    .debug(
                        `[MusicManager] Re-validating Lavalink player for guild ${guildId} after stopping local player.`
                    )
                let newPlayerInstance = client.lavalink.getPlayer(guildId)
                if (!newPlayerInstance) {
                    client
                        .child({ guildId })
                        .warn(
                            `[MusicManager] Lavalink player for guild ${guildId} was destroyed or not found. Creating a new one.`
                        )
                    newPlayerInstance = client.lavalink.createPlayer({
                        guildId: guildId,
                        voiceChannelId: voiceChannel.id,
                        textChannelId: textChannel.id,
                        selfDeaf: true,
                        volume: 100,
                    })
                    client.debug(
                        `[MusicManager] New Lavalink player created. Initial State - Connected: ${newPlayerInstance.connected}, VC: ${newPlayerInstance.voiceChannelId}`
                    )
                } else {
                    client.debug(
                        `[MusicManager] Existing Lavalink player found. State - Connected: ${newPlayerInstance.connected}, VC: ${newPlayerInstance.voiceChannelId}. Ensuring target VC.`
                    )
                    previousVoiceChannelIdBeforeEnsure = newPlayerInstance.voiceChannelId
                    newPlayerInstance.textChannelId = textChannel.id
                }
                player = newPlayerInstance
            } else {
                client
                    .child({ guildId })
                    .warn(
                        `[MusicManager] Failed to stop local player in guild ${guildId}. Proceeding with Lavalink with potential conflict.`
                    )
            }
        }

        if (!searchResult) {
            client.debug(`[MusicManager] Performing main Lavalink search for query: "${query}"`)
            const preSearchAttempts = [...searchAttempts]
            const mainSearchAttempts: SearchAttempt[] = []
            searchError = null

            if (!isUrl) {
                try {
                    const searchQuery = query.trim().replace(/\s+/g, " ")
                    searchResult = await player.search(searchQuery, requester)
                    mainSearchAttempts.push({
                        source: "direct",
                        success: true,
                        loadType: searchResult.loadType,
                    })
                    client.debug(
                        `[MusicManager] Direct search (non-URL) completed. Query: "${searchQuery}", LoadType: ${searchResult.loadType}`
                    )
                } catch (error: unknown) {
                    searchError = error instanceof Error ? error : new Error(String(error))
                    const em = searchError.message
                    mainSearchAttempts.push({
                        source: "direct",
                        success: false,
                        error: em,
                    })
                    client.warn(
                        `[MusicManager] Direct search (non-URL) failed for query "${query}". Error: ${em}`
                    )
                }
            } else {
                try {
                    searchResult = await player.search(urlQuery, requester)
                    if (searchTracksUseBlockedUserMedia(searchResult?.tracks)) {
                        return {
                            success: false,
                            feedbackText: USER_MEDIA_URL_BLOCKED,
                        }
                    }
                    mainSearchAttempts.push({
                        source: "direct-url",
                        success: true,
                        loadType: searchResult.loadType,
                    })
                    client.debug(
                        `[MusicManager] Direct search (URL) completed. URL: "${urlQuery}", LoadType: ${searchResult.loadType}`
                    )
                } catch (error: unknown) {
                    searchError = error instanceof Error ? error : new Error(String(error))
                    const em = searchError.message
                    mainSearchAttempts.push({
                        source: "direct-url",
                        success: false,
                        error: em,
                    })
                    client.warn(
                        `[MusicManager] Direct search (URL) failed for URL "${query}". Error: ${em}`
                    )
                }
            }
            searchAttempts = [...preSearchAttempts, ...mainSearchAttempts]
        } else {
            client.debug(
                `[MusicManager] Skipping main Lavalink search as searchResult is already populated. LoadType: ${searchResult.loadType}`
            )
        }

        const loadT = searchResult?.loadType as string | undefined
        if (!searchResult) {
            client.warn(
                `[MusicManager] All Lavalink search attempts failed for query "${query}". Attempts: ${JSON.stringify(searchAttempts)}`
            )
            let errorDetails = "Search attempts:\n"
            searchAttempts.forEach((attempt, index) => {
                errorDetails += `${index + 1}. ${attempt.source}: ${attempt.success ? `Success (${attempt.loadType || ""})` : "Failed"}`
                if (!attempt.success && "error" in attempt && attempt.error)
                    errorDetails += ` (${attempt.error})`
                errorDetails += "\n"
            })
            feedbackText = `${requester}, I couldn't find any playable tracks for "${query}".\n${errorDetails}`
            errorResult = searchError || new Error("All Lavalink search attempts failed")
            return { success: false, feedbackText, error: errorResult }
        }

        client.debug(`[MusicManager] Processing Lavalink search result. LoadType: ${loadT}`)
        switch (loadT) {
            case "LOAD_FAILED":
                client.warn(
                    `[MusicManager] Lavalink search failed for query "${query}". Error: ${searchResult.exception?.message}`
                )
                feedbackText = `${requester}, I couldn't load results for "${query}".\nError: ${searchResult.exception?.message ?? "Unknown error"}\nSource: ${searchResult.tracks?.[0]?.info?.sourceName ?? "Unknown"}`
                errorResult = new Error(searchResult.exception?.message ?? "LOAD_FAILED")
                success = false
                break
            case "NO_MATCHES":
                client.debug(`[MusicManager] No matches found for query "${query}".`)
                feedbackText = `${requester}, I couldn't find any tracks for "${query}".\nTried sources: ${searchAttempts.map((a) => `${a.source} (${a.success ? "Success" : "Failed"})`).join(", ")}`
                success = false
                break
            case "track":
            case "TRACK_LOADED": {
                trackToAdd = searchResult.tracks[0]
                client.debug(
                    `[MusicManager] Loaded single track: ${trackToAdd.info.title}. Will enqueue after connection.`
                )
                success = true
                break
            }
            case "SEARCH_RESULT":
            case "search": {
                trackToAdd = searchResult.tracks[0]
                client.debug(
                    `[MusicManager] Found search result: ${trackToAdd.info.title}. Will enqueue first match after connection.`
                )
                success = true
                break
            }
            case "PLAYLIST_LOADED":
            case "playlist":
                client.debug(
                    `[MusicManager] Loaded playlist: ${searchResult.playlist?.name} (${searchResult.tracks.length} tracks). Will enqueue after connection.`
                )
                trackToAdd = searchResult.tracks[0]
                success = true
                break
            default:
                client.warn(
                    `[MusicManager] Unknown search result loadType: ${loadT} for query "${query}".`
                )
                if (!feedbackText)
                    feedbackText = `${requester}, An unexpected result type (${loadT}) occurred.`
                success = false
                break
        }

        if (!success && !errorResult) {
            errorResult = new Error(`Failed to process search results with LoadType: ${loadT}`)
        }

        client.debug(
            `[MusicManager] Search result handling complete. Success: ${success}, Track added: ${!!trackToAdd}. Feedback: "${feedbackText}"`
        )

        const isPlaylistEnqueue = isPlaylistLoadType(loadT)
        if (success && trackToAdd) {
            client.debug(
                `[MusicManager] Lavalink track [${trackToAdd.info.title}] to be played. Ensuring player is connected, enqueueing, then starting playback.`
            )
            // Lifecycle reservations only defer orphan idle destroy. Intentional /stop, Leave,
            // or control/web stop during search can remove the captured Player from the manager.
            // Refuse successors: existence-only getPlayer() after /stop+/play returns the new
            // session — adopting it would enqueue this request's tracks onto that queue.
            const expectedPlayer = player
            const liveBeforeConnect = client.lavalink.getPlayer(guildId)
            if (!isSameLivePlayer(liveBeforeConnect, expectedPlayer)) {
                feedbackText = `${requester}, The player stopped before the track could be queued. Try again.`
                success = false
                errorResult = new Error("Player destroyed during search")
            } else {
                try {
                    await ensurePlayerConnected(client, expectedPlayer, voiceChannel)
                    // /stop + successor during connect must abort — never follow the new Player.
                    const liveAfterConnect = client.lavalink.getPlayer(guildId)
                    if (!isSameLivePlayer(liveAfterConnect, expectedPlayer)) {
                        feedbackText = `${requester}, The player stopped before the track could be queued. Try again.`
                        success = false
                        errorResult = new Error("Player destroyed during connect")
                    } else {
                        // Replacement connect can lose to /stop the same way the first wait can.
                        // Re-resolve after that wait; reconnect once more if identity changed again.
                        const liveForPlayback = await resolveLivePlayerAfterReplacementConnectWaits(
                            liveBeforeConnect,
                            liveAfterConnect,
                            () => client.lavalink.getPlayer(guildId),
                            (p) => ensurePlayerConnected(client, p, voiceChannel)
                        )
                        // Refuse successors: /stop+/play during the wait must not adopt the new session.
                        if (!isSameLivePlayer(liveForPlayback, expectedPlayer)) {
                            feedbackText = `${requester}, The player stopped before the track could be queued. Try again.`
                            success = false
                            errorResult = new Error("Player destroyed before enqueue")
                        } else {
                            player = expectedPlayer
                            player.voiceChannelId = voiceChannel.id
                            previousVoiceChannelIdBeforeEnsure = null

                            const tracksToEnqueue =
                                isPlaylistEnqueue && searchResult.tracks.length > 0
                                    ? searchResult.tracks
                                    : [trackToAdd]
                            stampRequesterUserIdOnTracks(tracksToEnqueue, requester.id)

                            const enqueued = await enqueueMusicManagerTracksAssumingSearchDone(
                                () => {
                                    const live = client.lavalink.getPlayer(guildId)
                                    return isSameLivePlayer(live, expectedPlayer) ? live : undefined
                                },
                                guildId,
                                {
                                    isPlaylist: isPlaylistEnqueue,
                                    tracks: tracksToEnqueue,
                                    playlistName: searchResult.playlist?.name,
                                },
                                requester.id,
                                expectedPlayer
                            )
                            if (
                                enqueued.status === "no_player" ||
                                (enqueued.status === "ok" &&
                                    !isSameLivePlayer(enqueued.player, expectedPlayer))
                            ) {
                                feedbackText = `${requester}, The player stopped before the track could be queued. Try again.`
                                success = false
                                errorResult = new Error("Player destroyed before enqueue")
                            } else {
                                player = enqueued.player
                                if (!feedbackText) {
                                    feedbackText = enqueued.feedbackText
                                }
                                client
                                    .child({ guildId })
                                    .debug(
                                        `[MusicManager] Enqueued via live player for guild ${guildId}.`
                                    )

                                // Play outside the queue lock so trackError → safeIdlePlayerDestroy cannot
                                // nest on the same non-reentrant guild chain.
                                client.debug(
                                    `[MusicManager] Before play check: player.playing=${player.playing}, player.queue.tracks.length=${player.queue.tracks.length}`
                                )
                                const started = await startPlaybackIfNeeded(player, () =>
                                    client.lavalink.getPlayer(guildId)
                                )
                                if (playbackStartLostLivePlayer(started)) {
                                    feedbackText = `${requester}, The player stopped before the track could be queued. Try again.`
                                    success = false
                                    errorResult = new Error("Player destroyed before play")
                                } else {
                                    schedulePrefetchWindow(
                                        () => client.lavalink.getPlayer(guildId),
                                        guildId
                                    )
                                    scheduleSaveIfPlayerStillLive(
                                        () => client.lavalink.getPlayer(guildId),
                                        player
                                    )
                                    client.debug(
                                        `[MusicManager] Lavalink player started playing [${player.queue.current?.info?.title || "track from queue"}].`
                                    )
                                }
                            }
                        }
                    }
                } catch (playError: unknown) {
                    if (previousVoiceChannelIdBeforeEnsure !== null) {
                        player.voiceChannelId = previousVoiceChannelIdBeforeEnsure
                    }
                    client.error(`[MusicManager] Error starting Lavalink player:`, playError)
                    const originalFeedback = feedbackText
                    const pem = playError instanceof Error ? playError.message : String(playError)
                    const liveForError = client.lavalink.getPlayer(guildId)
                    if (pem.includes("No supported audio streams available")) {
                        feedbackText = `${requester}, I couldn't play [${trackToAdd.info.title}](${trackToAdd.info.uri}) because it has no supported audio streams (age/region lock, private, etc.).`
                        if (
                            isSameLivePlayer(liveForError, expectedPlayer) &&
                            liveForError.queue.tracks.length > 0
                        ) {
                            try {
                                await liveForError.skip()
                            } catch (skipError) {
                                client.error(
                                    `[MusicManager] Error skipping to next track:`,
                                    skipError
                                )
                            }
                            feedbackText += "\n\nSkipping to next track..."
                        }
                    } else {
                        feedbackText = `${requester}, Failed to start playback for [${trackToAdd.info.title}](${trackToAdd.info.uri}). Error: ${pem}`
                    }
                    if (originalFeedback.startsWith("Added")) {
                        feedbackText = `${originalFeedback}\nHowever, ${feedbackText.substring(feedbackText.indexOf(",") + 1).trim()}`
                    }
                    // Never persist a post-destroy zombie or a successor from this request.
                    if (isSameLivePlayer(liveForError, expectedPlayer)) {
                        scheduleSaveIfPlayerStillLive(
                            () => client.lavalink.getPlayer(guildId),
                            liveForError
                        )
                    }
                    success = false
                    errorResult =
                        playError instanceof Error ? playError : new Error(String(playError))
                }
            }
        } else if (!success && !errorResult && trackToAdd) {
            client.debug(
                "[MusicManager] Track was processed by switch, but overall success is false. Not attempting to play."
            )
        }

        if (trackToAdd || isPlaylistLoadType(loadT)) {
            client
                .child({ guildId })
                .debug(`[MusicManager] Triggering control message update for guild ${guildId}.`)
            try {
                await updateControlMessage(client, guildId)
            } catch (error: unknown) {
                const em = error instanceof Error ? error.message : String(error)
                client
                    .child({ guildId })
                    .warn(
                        `[MusicManager] Control message update failed for guild ${guildId}: ${em}`
                    )
            }
        }

        return {
            success: Boolean(success),
            feedbackText,
            error: errorResult ?? undefined,
        }
    } catch (error: unknown) {
        client
            .child({ guildId })
            .error(
                `[MusicManager] Uncaught error in handleQueryAndPlay for guild ${guildId}:`,
                error
            )
        const finalFeedback = feedbackText || `${requester}, An unexpected error occurred.`
        return {
            success: false,
            feedbackText: finalFeedback,
            error: error instanceof Error ? error : new Error(String(error)),
        }
    }
}
