import { PermissionFlagsBits } from "discord.js"
import type { Player } from "lavalink-client"
import type BotClient from "../../lib/BotClient.js"
import type { ApiErrorPayload } from "../../types/index.js"
import { ensurePlayerConnected } from "../../util/musicManager.js"
import type { PermissionGuardSuccess } from "../../shared/api-auth.js"
import { resolveWebDashboardTextChannelId } from "../webDashboardTextChannel.js"
import { stopLocalPlaybackForLavalinkTakeover } from "../../util/stopLocalForLavalinkTakeover.js"
import { destroyPlayerSuppressingSessionClear } from "../../util/playerSessionPersistence.js"
import {
    acquireGuildPlayerLifecycleReservation,
    tryDestroyOrphanGuildPlayer,
} from "../../util/guildPlayerQueueLock.js"
import { playerHasQueueContent } from "../../util/playlistQueue.js"
import {
    memberMayJoinOccupiedVoice,
    resolveOccupiedVoiceChannelId,
} from "../../util/sameVoiceChannel.js"
import { isMemberFetchNotFound } from "../../util/discordMemberFetchError.js"
import { enqueueSearchTracksAssumingSearchDone } from "./enqueueSearchTracks.js"
import {
    isBlockedLocalFilesystemMediaQuery,
    USER_LOCAL_FILE_QUERY_BLOCKED,
} from "../../util/localFilesystemMediaQuery.js"
import {
    isBlockedUserMediaUrl,
    resolveUserMediaQueryForLavalink,
    searchTracksUseBlockedUserMedia,
    USER_MEDIA_URL_BLOCKED,
} from "../../util/userMediaUrl.js"
import {
    createdPlayerOrphanSlotLooksOccupied,
    isSameLivePlayer,
} from "../../util/livePlayerIdentity.js"
import {
    isLiveSearchEnqueueOnExpectedPlayer,
    mapLivePlayerRaceToHttp,
} from "../livePlayerRaceHttp.js"
import { mapSearchAndEnqueuePreflightFailure } from "../searchAndEnqueuePreflight.js"

export type SearchAndEnqueueGuard = Pick<PermissionGuardSuccess, "session">

export type SearchAndEnqueueFailure = {
    ok: false
    status: number
    error: ApiErrorPayload
}

export type SearchAndEnqueueSuccess = {
    ok: true
    player: Player
    playbackStarted: boolean
    playbackError?: string
}

export type SearchAndEnqueueResult = SearchAndEnqueueSuccess | SearchAndEnqueueFailure

export type SearchAndEnqueueOptions = {
    /** Connect the player to the requester's VC without searching or enqueueing. */
    connectOnly?: boolean
    /**
     * Caller already holds {@link acquireGuildPlayerLifecycleReservation} for this guild.
     * Skip acquire/release so connect + later resolve/enqueue can share one continuous lease
     * (avoids a gap where deferred idle destroy can tear down the player and clear the session).
     */
    externalLifecycleReservation?: boolean
}

/**
 * Shared path for web-driven search → enqueue: resolves guild/member/voice, checks bot voice
 * permissions, (re)creates the Lavalink player, connects, searches, stamps requester ids, and
 * starts playback when needed.
 */
export async function searchAndEnqueue(
    client: BotClient,
    guildId: string,
    requesterId: string,
    query: string,
    guard: SearchAndEnqueueGuard,
    options?: SearchAndEnqueueOptions
): Promise<SearchAndEnqueueResult> {
    if (!options?.connectOnly && isBlockedUserMediaUrl(query)) {
        return {
            ok: false,
            status: 400,
            error: { error: USER_MEDIA_URL_BLOCKED },
        }
    }
    if (!options?.connectOnly && isBlockedLocalFilesystemMediaQuery(query, { guildId })) {
        return {
            ok: false,
            status: 400,
            error: { error: USER_LOCAL_FILE_QUERY_BLOCKED },
        }
    }
    let playbackQuery = query
    if (!options?.connectOnly) {
        const pinned = await resolveUserMediaQueryForLavalink(query)
        if (pinned == null) {
            return {
                ok: false,
                status: 400,
                error: { error: USER_MEDIA_URL_BLOCKED },
            }
        }
        playbackQuery = pinned
    }
    const guild = client.guilds.cache.get(guildId)
    if (!guild) {
        return mapSearchAndEnqueuePreflightFailure("guild_missing")
    }

    let member = null
    try {
        member = await guild.members.fetch(requesterId)
    } catch (error: unknown) {
        if (!isMemberFetchNotFound(error)) {
            console.error("[searchAndEnqueue] requester member fetch failed", {
                guildId,
                requesterId,
                error,
            })
            return mapSearchAndEnqueuePreflightFailure("member_fetch_transient")
        }
    }
    const voiceChannel = member?.voice?.channel
    if (!voiceChannel) {
        return mapSearchAndEnqueuePreflightFailure("not_in_voice")
    }

    const textChannelId = await resolveWebDashboardTextChannelId(guild, voiceChannel)

    const botUser = client.user
    if (!botUser) {
        return mapSearchAndEnqueuePreflightFailure("bot_not_ready")
    }
    const joinPerms = voiceChannel.permissionsFor(botUser)
    if (!joinPerms) {
        return mapSearchAndEnqueuePreflightFailure("join_perms_unknown")
    }
    if (!joinPerms.has(PermissionFlagsBits.Connect) || !joinPerms.has(PermissionFlagsBits.Speak)) {
        return mapSearchAndEnqueuePreflightFailure("join_perms_denied")
    }

    // Refuse takeover while bot occupies another VC (incl. local playback with no Lavalink player).
    {
        const existingPlayer = client.lavalink.getPlayer(guildId)
        const occupiedVoiceChannelId = resolveOccupiedVoiceChannelId(guild, existingPlayer)
        if (!memberMayJoinOccupiedVoice(occupiedVoiceChannelId, voiceChannel.id)) {
            return mapSearchAndEnqueuePreflightFailure("occupied_voice_mismatch")
        }
    }

    // Discord `/play` (handleQueryAndPlay) stops local before Lavalink; Dashboard must too.
    // Without this, createPlayer + ensurePlayerConnected steals voice while @discordjs/voice
    // still plays (dual playback). Also cancel an in-flight local Ready wait so handoff
    // cannot resume audio after this enqueue owns the slot.
    await stopLocalPlaybackForLavalinkTakeover(client, guildId)

    // Reserve before createPlayer so concurrent orphan/idle destroy cannot tear down a
    // freshly created player in the window between create and the old post-create acquire.
    // playlistPlay may pass externalLifecycleReservation so connect + resolve share one lease.
    const ownLifecycleReservation = options?.externalLifecycleReservation
        ? null
        : await acquireGuildPlayerLifecycleReservation(guildId)
    try {
        let player = client.lavalink.getPlayer(guildId)
        let createdHere = false
        if (!player) {
            try {
                player = await client.lavalink.createPlayer({
                    guildId,
                    voiceChannelId: voiceChannel.id,
                    textChannelId,
                    selfDeaf: true,
                    volume: 100,
                })
                createdHere = true
            } catch (err: unknown) {
                const message = err instanceof Error ? err.message : String(err)
                console.error("[searchAndEnqueue] createPlayer failed", {
                    guildId,
                    requesterId,
                    err,
                })
                return {
                    ok: false,
                    status: 503,
                    error: { error: "Could not create the player.", details: message },
                }
            }
        }

        if (textChannelId) {
            player.textChannelId = textChannelId
        }

        const cleanupCreatedPlayer = async (): Promise<void> => {
            if (!createdHere) return
            // Destroy now if idle; if other requests still reserve the player, defer until count is 0.
            // Identity-gate destroy: never tear down a successor installed by /stop+/play.
            const createdPlayer = player
            await tryDestroyOrphanGuildPlayer(guildId, {
                hasQueueContent: () =>
                    createdPlayerOrphanSlotLooksOccupied(
                        client.lavalink.getPlayer(guildId),
                        createdPlayer,
                        playerHasQueueContent
                    ),
                destroyPlayer: async () => {
                    const live = client.lavalink.getPlayer(guildId)
                    if (!isSameLivePlayer(live, createdPlayer)) return
                    await destroyPlayerSuppressingSessionClear(guildId, () =>
                        client.lavalink.destroyPlayer(guildId)
                    )
                },
                // Keep this pending entry if alone/queueEnd later defers a naked destroy.
                suppressSessionClear: true,
            })
        }

        if (!createdHere) {
            let refreshedMemberEarly = null
            try {
                refreshedMemberEarly = await guild.members.fetch(requesterId)
            } catch (error: unknown) {
                if (!isMemberFetchNotFound(error)) {
                    console.error(
                        "[searchAndEnqueue] requester member refresh failed (existing player)",
                        {
                            guildId,
                            requesterId,
                            error,
                        }
                    )
                    return mapSearchAndEnqueuePreflightFailure("member_fetch_transient")
                }
            }
            const refreshedVoiceEarly = refreshedMemberEarly?.voice?.channel
            if (!refreshedVoiceEarly || refreshedVoiceEarly.id !== voiceChannel.id) {
                return mapSearchAndEnqueuePreflightFailure("not_in_voice")
            }
        }

        try {
            await ensurePlayerConnected(client, player, voiceChannel)
            if (!isSameLivePlayer(client.lavalink.getPlayer(guildId), player)) {
                await cleanupCreatedPlayer()
                return { ok: false, ...mapLivePlayerRaceToHttp("track") }
            }
            if (createdHere) {
                let refreshedMember = null
                try {
                    refreshedMember = await guild.members.fetch(requesterId)
                } catch (error: unknown) {
                    if (!isMemberFetchNotFound(error)) {
                        console.error("[searchAndEnqueue] requester member refresh failed", {
                            guildId,
                            requesterId,
                            error,
                        })
                        await cleanupCreatedPlayer()
                        return mapSearchAndEnqueuePreflightFailure("member_fetch_transient")
                    }
                }
                const refreshedVoiceChannel = refreshedMember?.voice?.channel
                if (!refreshedVoiceChannel || refreshedVoiceChannel.id !== voiceChannel.id) {
                    await cleanupCreatedPlayer()
                    return mapSearchAndEnqueuePreflightFailure("not_in_voice")
                }
            }
        } catch (err: unknown) {
            await cleanupCreatedPlayer()
            const message = err instanceof Error ? err.message : "Voice connection failed."
            return {
                ok: false,
                status: 503,
                error: {
                    error: "Could not connect the player to your voice channel.",
                    details: message,
                },
            }
        }

        if (options?.connectOnly) {
            if (!isSameLivePlayer(client.lavalink.getPlayer(guildId), player)) {
                await cleanupCreatedPlayer()
                return { ok: false, ...mapLivePlayerRaceToHttp("track") }
            }
            return { ok: true, player, playbackStarted: false }
        }

        const requesterName =
            member?.user.globalName ??
            member?.user.username ??
            guard.session.user?.name ??
            "web-user"
        let searchResult
        try {
            searchResult = await player.search(playbackQuery, {
                requester: {
                    id: requesterId,
                    username: requesterName,
                },
            })
        } catch (err: unknown) {
            await cleanupCreatedPlayer()
            console.error("[searchAndEnqueue] player.search failed", { guildId, requesterId, err })
            return {
                ok: false,
                status: 503,
                error: { error: "Search failed.", details: "Internal server error." },
            }
        }

        if (!searchResult.tracks.length) {
            await cleanupCreatedPlayer()
            return {
                ok: false,
                status: 404,
                error: { error: "No matches found." },
            }
        }
        if (searchTracksUseBlockedUserMedia(searchResult.tracks)) {
            await cleanupCreatedPlayer()
            return {
                ok: false,
                status: 400,
                error: { error: USER_MEDIA_URL_BLOCKED },
            }
        }

        // Same Player that searched must still own the guild slot — a successor from /stop+/play
        // during search must not receive this request's tracks (existence-only getPlayer is unsafe).
        if (!isSameLivePlayer(client.lavalink.getPlayer(guildId), player)) {
            return { ok: false, ...mapLivePlayerRaceToHttp("track") }
        }

        // Re-resolve under the lock: /stop, Leave, control stop, or web stop can destroy
        // during search despite the lifecycle reservation (reservations only defer orphan
        // idle teardown). Enqueueing onto the captured Player would mutate a zombie still
        // holding in-memory tracks and schedulePlayerSessionSave would resurrect the session.
        // getLivePlayer returns undefined for a successor so companion-resolve races cannot
        // pollute the new session (existence-only getPlayer is unsafe after long awaits).
        const searchPlayer = player
        let enqueued
        try {
            enqueued = await enqueueSearchTracksAssumingSearchDone(
                () => {
                    const live = client.lavalink.getPlayer(guildId)
                    return isSameLivePlayer(live, searchPlayer) ? live : undefined
                },
                guildId,
                searchResult,
                requesterId
            )
        } catch (err: unknown) {
            await cleanupCreatedPlayer()
            const message = err instanceof Error ? err.message : "YouTube playback resolve failed."
            client
                .child({ guildId })
                .error("[searchAndEnqueue] companion resolve failed", { guildId, requesterId })
            return {
                ok: false,
                status: 503,
                error: { error: "Could not resolve YouTube playback.", details: message },
            }
        }
        if (!isLiveSearchEnqueueOnExpectedPlayer(enqueued, searchPlayer)) {
            return { ok: false, ...mapLivePlayerRaceToHttp("track") }
        }
        return {
            ok: true,
            player: enqueued.player,
            playbackStarted: enqueued.playbackStarted,
            playbackError: enqueued.playbackError,
        }
    } finally {
        ownLifecycleReservation?.release()
    }
}
