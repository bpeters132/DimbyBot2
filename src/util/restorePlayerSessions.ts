import type { VoiceBasedChannel } from "discord.js"
import type { Player } from "lavalink-client"
import type BotClient from "../lib/BotClient.js"
import type { PlayerSessionData } from "../types/index.js"
import {
    deletePlayerSessionIfUnchanged,
    getPlayerSession,
    listPlayerSessions,
} from "../repositories/playerSessionRepository.js"
import { updateControlMessage } from "../events/handlers/handleControlChannel.js"
import { playerBroadcaster } from "../shared/websocket/PlayerBroadcaster.js"
import { getDiscordErrorCode } from "./discordErrorDetails.js"
import { getGuildSettings } from "./saveControlChannel.js"
import { getLocalPlayerState, isPendingLocalPlay } from "./localPlayer.js"
import { ensurePlayerConnected } from "./musicManager.js"
import {
    guildIdsWithLiveQueue,
    recoverLivePlayersAfterUnresumedNodeConnect,
} from "./recoverLivePlayersAfterNodeConnect.js"
import { startPlaybackIfNeeded } from "./startPlaybackIfNeeded.js"
import {
    cancelPendingPlayerSessionSaveForGuild,
    clearPlayerSessionPreservePriorSnapshot,
    clearPlayerSessionRestoreInProgress,
    markPlayerSessionPreservePriorSnapshot,
    getPlayerSessionClearEpoch,
    markPlayerSessionRestoreInProgress,
    schedulePlayerSessionSave,
} from "./playerSessionPersistence.js"
import { resolvePersistedTracks } from "./playerSessionTracks.js"
import {
    ensurePrefetchWindow,
    queueTrackIdentity,
    spotifyIdentifierFromUri,
} from "./youtubePlaybackWindow.js"
import { isSpotifyCatalogUri, youtubeVideoIdFromUri } from "./youtubeCompanionPlayback.js"
import {
    withGuildPlayerLifecycleReservation,
    withGuildPlayerQueueLock,
} from "./guildPlayerQueueLock.js"
import { countHumanMembers } from "./voiceChannelMembers.js"

/**
 * Live current + upcoming length. Used so restore persist can detect JIT prepare drops.
 */
export function restoredLiveTrackCount(player: {
    queue: { current?: unknown; tracks: { length: number } }
}): number {
    return (player.queue.current ? 1 : 0) + player.queue.tracks.length
}

type QueueIdentityTrack = Parameters<typeof queueTrackIdentity>[0]

type RestoreSkipTrack = {
    info?: {
        uri?: string | null
        isrc?: string | null
        identifier?: string | null
    }
}

/**
 * Identity keys that survive companion remint. Spotify catalog enqueue persists
 * `spotify:track:` / open.spotify.com URIs; prefetch then replaces those slots with
 * YouTube watch URLs while copying ISRC and the Spotify identifier. URI-only matching
 * treats that as a drop and bricks later session saves (preserve-prior).
 */
export function restoreTrackIdentityKeys(track: RestoreSkipTrack): string[] {
    const keys: string[] = []
    const isrc = track.info?.isrc?.trim().toLowerCase()
    if (isrc) keys.push(`isrc:${isrc}`)
    const identifier = track.info?.identifier?.trim()
    if (identifier) keys.push(`id:${identifier.toLowerCase()}`)
    const uri = queueTrackIdentity(track as QueueIdentityTrack)
    if (uri) keys.push(`uri:${uri}`)
    return keys
}

function restoreTracksShareIdentity(left: RestoreSkipTrack, right: RestoreSkipTrack): boolean {
    const rightKeys = new Set(restoreTrackIdentityKeys(right))
    if (rightKeys.size === 0) return false
    return restoreTrackIdentityKeys(left).some((key) => rightKeys.has(key))
}

/**
 * How many restored tracks are still on the live queue, matched by ISRC, catalog
 * identifier, or URI. A concurrent `/play` can replace a dropped restored track and
 * keep the counts equal.
 */
export function retainedRestoredTrackCount(
    restored: readonly RestoreSkipTrack[],
    live: readonly RestoreSkipTrack[]
): number {
    const available = live.filter((track) => restoreTrackIdentityKeys(track).length > 0)
    let retained = 0
    for (const track of restored) {
        const idx = available.findIndex((candidate) => restoreTracksShareIdentity(track, candidate))
        if (idx < 0) continue
        available.splice(idx, 1)
        retained += 1
    }
    return retained
}

/**
 * Whether a successful hydrate may overwrite the persisted session snapshot.
 * Transient resolve failures, JIT playback-window drops (thinned live queue),
 * and a live queue that no longer contains every restored track must keep the
 * prior full snapshot on disk.
 */
export function shouldPersistRestoredPlayerSession(options: {
    transientFailures: number
    storedPlayableCount: number
    liveTrackCount: number
    retainedRestoredCount: number
}): boolean {
    if (options.transientFailures > 0) return false
    if (options.liveTrackCount < options.storedPlayableCount) return false
    if (options.retainedRestoredCount < options.storedPlayableCount) return false
    return true
}

/**
 * After a full restore hydrate, what to do with the DB row / pending saves.
 *
 * When the live queue still has every restored track, the persisted row is already
 * correct — do not schedule a live save. `startPlaybackIfNeeded` emits `trackStart`,
 * which debounces a save while fire-and-forget prefetch can still false-permanent-drop
 * upcoming heads; that save would permanently thin the fuller snapshot (#296 hole).
 * Cancel the pending save instead. When thinned/partial, mark preserve-prior.
 */
export type RestoreHydratePersistAction = "preserve-prior" | "keep-db-cancel-pending"

export function restoreHydratePersistAction(options: {
    transientFailures: number
    storedPlayableCount: number
    liveTrackCount: number
    retainedRestoredCount: number
}): RestoreHydratePersistAction {
    if (shouldPersistRestoredPlayerSession(options)) return "keep-db-cancel-pending"
    return "preserve-prior"
}

/**
 * Whether a concurrent-enqueue abandon may overwrite the persisted session row.
 *
 * When restore still has playable tracks (or only transient resolve failures), saving the
 * thin live queue permanently drops the fuller snapshot. Only when every stored track failed
 * deterministically is it safe to persist the concurrent live queue as the new session.
 */
export function shouldPersistConcurrentAbandonSession(options: {
    playableCount: number
    transientFailures: number
}): boolean {
    if (options.playableCount > 0) return false
    if (options.transientFailures > 0) return false
    return true
}

/**
 * True when restore must not destroy the live player / delete the session row because
 * another request already enqueued content on the player created for hydrate.
 * `/play` saves are no-ops while restore-in-progress, so destroying here would drop
 * that live queue with no DB copy.
 */
export function shouldAbandonRestoreForConcurrentQueue(player: {
    queue: { current?: unknown; tracks: { length: number } }
}): boolean {
    return Boolean(player.queue.current) || player.queue.tracks.length > 0
}

type RestoreLivePlayer = {
    queue: { current?: unknown; tracks: { length: number } }
}

/**
 * True when restore must not hydrate onto an existing manager player because a concurrent
 * `/play` / Dashboard enqueue already owns a queue. Empty shells (createPlayer before search
 * finished, or a failed search that has not been torn down) must still be hydrated — an
 * existence-only skip leaves the persisted snapshot unapplied.
 */
export function shouldSkipRestoreHydrateForLivePlayer(
    live: RestoreLivePlayer | null | undefined
): boolean {
    return live != null && shouldAbandonRestoreForConcurrentQueue(live)
}

/**
 * When hydrate is skipped because the live player already has queue content, whether to
 * mark preserve-prior so later saves cannot replace the DB row.
 *
 * Concurrent `/play` during a multi-guild restore can leave a thin live queue while the
 * persisted snapshot is still fuller — preserve-prior is required (#240 / #279).
 *
 * A second Lavalink node `connect` (or any reconnect while another node still holds the
 * player) re-runs restore against guilds that already have a complete live queue. Marking
 * preserve-prior in that case bricks `schedulePlayerSessionSave` for the rest of the
 * process lifetime (until idle/`/stop`), so every subsequent enqueue/skip is lost on the
 * next crash. Companion remint of Spotify catalog tracks changes `info.uri` but keeps
 * ISRC/identifier — those must count as retained so a complete reminted queue is not
 * treated as a thin concurrent `/play`. Only preserve when the live queue does not still
 * contain every stored track.
 */
export function shouldMarkPreservePriorAfterSkippingLiveHydrate(options: {
    storedTracks: readonly RestoreSkipTrack[]
    liveTracks: readonly RestoreSkipTrack[]
}): boolean {
    const storedPlayableCount = options.storedTracks.length
    if (storedPlayableCount === 0) return false
    const retained = retainedRestoredTrackCount(options.storedTracks, options.liveTracks)
    return !shouldPersistRestoredPlayerSession({
        transientFailures: 0,
        storedPlayableCount,
        liveTrackCount: options.liveTracks.length,
        retainedRestoredCount: retained,
    })
}

/** Current + upcoming tracks on a live restore player, for skip-hydrate preserve decisions. */
export function liveTracksForRestorePreserveDecision(player: {
    queue: { current?: RestoreSkipTrack | null; tracks: readonly RestoreSkipTrack[] }
}): RestoreSkipTrack[] {
    return [...(player.queue.current ? [player.queue.current] : []), ...player.queue.tracks]
}

/**
 * Stored current + queue from a v1 session snapshot, shaped for
 * {@link retainedRestoredTrackCount} (ISRC / catalog identifier / URI under `info`).
 */
export function storedTracksForRestorePreserveDecision(snapshot: {
    current?: { uri?: string | null; isrc?: string | null } | null
    queue: readonly { uri?: string | null; isrc?: string | null }[]
}): RestoreSkipTrack[] {
    const asIdentityTrack = (track: {
        uri?: string | null
        isrc?: string | null
    }): RestoreSkipTrack => {
        const uri = track.uri?.trim() ?? ""
        const youtubeId = uri ? youtubeVideoIdFromUri(uri) : null
        const identifier = youtubeId
            ? youtubeId
            : uri && isSpotifyCatalogUri(uri)
              ? spotifyIdentifierFromUri(uri)
              : undefined
        const isrc = track.isrc?.trim() || undefined
        return {
            info: {
                uri: track.uri,
                ...(isrc ? { isrc } : {}),
                ...(identifier ? { identifier } : {}),
            },
        }
    }
    return [
        ...(snapshot.current ? [asIdentityTrack(snapshot.current)] : []),
        ...snapshot.queue.map(asIdentityTrack),
    ]
}

/**
 * True when restore must not hydrate or stale-delete because this guild is in a
 * Lavalink → @discordjs/voice local handoff (join in flight) or already playing locally.
 *
 * Local play flushes the session then destroys Lavalink under a suppress lease so a
 * failed join can recover the queue. The slot is empty for up to 30s of Ready wait.
 * A node `connect` restore would `createPlayer` + `ensurePlayerConnected`, steal Discord
 * voice from the local join, and local Ready would skip session clear because live !==
 * the handoff player (`shouldClearSessionAfterLocalHandoffReady`). After Ready, a
 * preserve-prior keep-row (`LocalHandoffReady`) plus a later node reconnect has the
 * same steal while local audio is still playing.
 *
 * Skip the whole session (do not humans===0 stale-delete) and leave the row. Do not
 * mark preserve-prior here — that would block a later `/play` save after local ends.
 */
export function shouldSkipRestoreForLocalPlayback(options: {
    pendingLocalPlay: boolean
    localPlayerActive: boolean
}): boolean {
    return options.pendingLocalPlay || options.localPlayerActive
}

function guildHasLocalPlayback(guildId: string): boolean {
    return shouldSkipRestoreForLocalPlayback({
        pendingLocalPlay: isPendingLocalPlay(guildId),
        localPlayerActive: getLocalPlayerState(guildId) != null,
    })
}

/**
 * Transient Discord VC fetch defers restore without hydrating. Concurrent `/play` saves are
 * no-ops until restore-in-progress clears; if the live player already has queue content, the
 * next save would replace the fuller snapshot unless preserve-prior is set (same contract as
 * {@link shouldSkipRestoreHydrateForLivePlayer} / #240).
 *
 * Do not mark when nothing concurrent landed — a later `/play` after restore has given up
 * is new user intent and must be allowed to persist.
 */
export function shouldPreservePriorSnapshotAfterRestoreDefer(
    live: RestoreLivePlayer | null | undefined
): boolean {
    return shouldSkipRestoreHydrateForLivePlayer(live)
}

/**
 * Gateway-unavailable guilds are unpatched stubs (`Guild` skips `_patch` when
 * `unavailable` is set). `voiceStates.cache` is empty even when humans are still
 * in the saved VC, so `humans === 0` is not evidence the session is stale.
 *
 * Concrete trigger: `clientReady` fires with the guild still unavailable (READY
 * unavailable list, or discord.js `waitGuildTimeout` of 15s) while Lavalink
 * connect runs restore. REST `channels.fetch` can succeed; the empty voice-state
 * cache then deletes the persisted queue. Same contract as a transient VC fetch:
 * defer, do not delete.
 */
export function shouldDeferRestoreForUnavailableGuild(
    guild: { available?: boolean } | null | undefined
): boolean {
    return guild?.available === false
}

/**
 * After a deferred restore, mark preserve-prior only while the persisted session
 * row is still there and the live player already has a queue. `/stop` deletes
 * the row; the successor queue must be allowed to persist once restore-in-progress
 * clears. A concurrent `/play` leaves the row in place.
 */
export function shouldMarkPreservePriorAfterDeferredRestore(options: {
    sessionRowExists: boolean
    liveHasQueue: boolean
}): boolean {
    return options.sessionRowExists && options.liveHasQueue
}

/**
 * Whether restore may mark preserve-prior after skip / concurrent-abandon / partial
 * hydrate. `/stop` and `/leave` force-clear the row while restore-in-progress; marking
 * without a row sticks after the guard clears and blocks the successor multi-track
 * queue from ever saving (same contract as {@link shouldMarkPreservePriorAfterDeferredRestore}).
 *
 * Unlike the deferred-voice check, live queue content is not required: a JIT-thinned
 * or emptied live player still needs preserve-prior so idle QueueEmpty destroy cannot
 * delete the fuller DB row.
 */
export function shouldMarkPreservePriorIfSessionRowExists(sessionRowExists: boolean): boolean {
    return sessionRowExists
}

/**
 * Marks preserve-prior only while the persisted session row still exists.
 * Read failures fail closed (mark) so a DB blip cannot open a thin-overwrite window.
 * Returns whether preserve-prior was marked.
 */
export async function markPreservePriorIfSessionRowExists(
    guildId: string,
    readSession: (id: string) => Promise<unknown | null> = getPlayerSession
): Promise<boolean> {
    try {
        const row = await readSession(guildId)
        if (!shouldMarkPreservePriorIfSessionRowExists(row != null)) return false
        markPlayerSessionPreservePriorSnapshot(guildId)
        return true
    } catch {
        markPlayerSessionPreservePriorSnapshot(guildId)
        return true
    }
}

export type DeferredSessionLookup =
    | { status: "resolved"; row: unknown | null }
    | { status: "failed" }

export type DeferredRestoreGuardAction = "mark-and-clear" | "clear" | "keep-guard"

/** Attempts before a deferred session read is treated as failed. */
export const DEFERRED_SESSION_READ_ATTEMPTS = 3

/**
 * Whether to drop restore-in-progress after a deferred restore.
 * A failed read is not preserve-prior. If `/stop` or `/leave` already advanced
 * the clear epoch, the successor may save. Otherwise the guard stays so a thin
 * live queue cannot replace the fuller snapshot.
 */
export function deferredRestoreGuardAction(options: {
    lookup: DeferredSessionLookup
    liveHasQueue: boolean
    clearEpochAtStart: number
    clearEpochNow: number
}): DeferredRestoreGuardAction {
    if (options.lookup.status === "failed") {
        if (options.clearEpochNow !== options.clearEpochAtStart) return "clear"
        return "keep-guard"
    }
    if (
        shouldMarkPreservePriorAfterDeferredRestore({
            sessionRowExists: options.lookup.row != null,
            liveHasQueue: options.liveHasQueue,
        })
    ) {
        return "mark-and-clear"
    }
    return "clear"
}

/**
 * Drops restore-in-progress per guild after the batch. A thrown session read
 * cannot skip later guilds. A failed read keeps the guard only when the clear
 * epoch has not moved.
 */
export async function releaseDeferredRestoreGuards(args: {
    guildIds: readonly string[]
    deferredGuildIds: ReadonlySet<string>
    readSession: (guildId: string) => Promise<unknown | null>
    liveHasQueue: (guildId: string) => boolean
    clearEpochAtStart: (guildId: string) => number
    clearEpochNow: (guildId: string) => number
    markPreservePrior: (guildId: string) => void
    clearRestoreInProgress: (guildId: string) => void
    onLookupError: (guildId: string, err: unknown) => void
    sessionReadAttempts?: number
}): Promise<void> {
    const attempts = args.sessionReadAttempts ?? DEFERRED_SESSION_READ_ATTEMPTS
    for (const id of args.guildIds) {
        let action: DeferredRestoreGuardAction = "clear"
        try {
            if (!args.deferredGuildIds.has(id)) continue
            const lookup = await readDeferredSessionWithRetry(id, args.readSession, attempts)
            if (lookup.status === "failed") args.onLookupError(id, lookup.error)
            action = deferredRestoreGuardAction({
                lookup:
                    lookup.status === "failed"
                        ? { status: "failed" }
                        : { status: "resolved", row: lookup.row },
                liveHasQueue: args.liveHasQueue(id),
                clearEpochAtStart: args.clearEpochAtStart(id),
                clearEpochNow: args.clearEpochNow(id),
            })
            if (action === "mark-and-clear") args.markPreservePrior(id)
        } finally {
            if (action !== "keep-guard") args.clearRestoreInProgress(id)
        }
    }
}

async function readDeferredSessionWithRetry(
    guildId: string,
    readSession: (guildId: string) => Promise<unknown | null>,
    attempts: number
): Promise<{ status: "resolved"; row: unknown | null } | { status: "failed"; error: unknown }> {
    let lastError: unknown
    const tries = Math.max(1, attempts)
    for (let attempt = 0; attempt < tries; attempt++) {
        try {
            return { status: "resolved", row: await readSession(guildId) }
        } catch (err: unknown) {
            lastError = err
        }
    }
    return { status: "failed", error: lastError }
}

/**
 * Guilds whose DB snapshots must not be overwritten by concurrent `/play` saves until the
 * sequential restore pass finishes — including guilds not yet reached in the loop.
 */
export function guildIdsNeedingRestoreSaveGuard(
    sessions: readonly { guildId: string }[]
): string[] {
    return [...new Set(sessions.map((session) => session.guildId))]
}

/**
 * True when the hydrate Player is still the guild's live manager entry.
 * Intentional `/stop` + `/play` during companion/decode resolve can destroy the
 * restore-created Player and install a successor; mutating the zombie or calling
 * `deletePlayerSession` would corrupt or wipe that live session.
 */
export function isRestoreHydratePlayerStillLive(
    restorePlayer: object,
    livePlayer: object | null | undefined
): boolean {
    return livePlayer != null && livePlayer === restorePlayer
}

/**
 * True when restore may delete the DB row after deciding a session is stale.
 * Concurrent `/play` can upsert a successor session (or create a live player) during
 * voice-channel fetch — never delete by guildId alone.
 */
export function shouldDeleteStaleRestoredSession(args: {
    evaluated: Pick<PlayerSessionData, "voiceChannelId" | "updatedAt">
    latest: Pick<PlayerSessionData, "voiceChannelId" | "updatedAt"> | null
    livePlayerExists: boolean
}): boolean {
    if (args.livePlayerExists) return false
    if (!args.latest) return false
    return (
        args.latest.voiceChannelId === args.evaluated.voiceChannelId &&
        args.latest.updatedAt.getTime() === args.evaluated.updatedAt.getTime()
    )
}

/**
 * Whether restore may hydrate from the in-memory `listPlayerSessions` snapshot.
 *
 * The batch loads every row once, then restores guilds sequentially. `/leave` (and
 * `/stop`) can force-clear a later guild's row while earlier guilds are still
 * resolving. Hydrating that stale list entry rejoins VC and
 * `schedulePlayerSessionSave` resurrects the queue the user just cleared.
 *
 * Clear-epoch advance catches force-clear even if a racy re-read is confused;
 * matching `latest` rejects a replaced or deleted row.
 */
export function shouldHydrateRestoredSessionFromList(args: {
    evaluated: Pick<PlayerSessionData, "voiceChannelId" | "updatedAt">
    latest: Pick<PlayerSessionData, "voiceChannelId" | "updatedAt"> | null
    clearEpochAtStart: number
    clearEpochNow: number
}): boolean {
    if (args.clearEpochNow !== args.clearEpochAtStart) return false
    if (!args.latest) return false
    return (
        args.latest.voiceChannelId === args.evaluated.voiceChannelId &&
        args.latest.updatedAt.getTime() === args.evaluated.updatedAt.getTime()
    )
}

let discordReady = false
let restoreInFlight = false

/** Discord API codes meaning the guild or voice channel no longer exists. */
const STALE_SESSION_DISCORD_CODES = new Set([
    10003, // Unknown Channel
    10004, // Unknown Guild
])

/**
 * True when a Discord API failure means the persisted voice channel/guild is gone
 * (safe to delete the session). Transient/network errors must return false so restore
 * can retry later without wiping the queue snapshot.
 */
export function isStaleSessionDiscordError(error: unknown): boolean {
    const code = getDiscordErrorCode(error)
    return code !== undefined && STALE_SESSION_DISCORD_CODES.has(code)
}

type VoiceChannelFetchResult =
    | { status: "found"; channel: VoiceBasedChannel }
    | { status: "missing" }
    | { status: "transient_error" }

/** Called from `clientReady` so restore waits for Discord before touching guild channels. */
export function markDiscordReadyForPlayerRestore(): void {
    discordReady = true
}

/** Attempts restore after Lavalink node connect; re-runs on reconnect for guilds without live players. */
export async function tryRestorePlayerSessionsOnLavalinkConnect(client: BotClient): Promise<void> {
    if (!discordReady || restoreInFlight) return
    restoreInFlight = true
    try {
        // Snapshot before restore: first boot has no live queues, reconnect does.
        const liveGuildIds = guildIdsWithLiveQueue(client)
        await restorePlayerSessions(client)
        // Restore skips guilds whose client player still holds a queue. After an
        // unresumed Lavalink reconnect that queue is only in memory — start it again.
        await recoverLivePlayersAfterUnresumedNodeConnect(client, liveGuildIds)
    } finally {
        restoreInFlight = false
    }
}

async function fetchVoiceChannel(
    client: BotClient,
    guildId: string,
    voiceChannelId: string
): Promise<VoiceChannelFetchResult> {
    let guild = client.guilds.cache.get(guildId)
    if (!guild) {
        try {
            guild = await client.guilds.fetch(guildId)
        } catch (err: unknown) {
            if (isStaleSessionDiscordError(err)) return { status: "missing" }
            return { status: "transient_error" }
        }
    }
    if (!guild) return { status: "missing" }

    const cached = guild.channels.cache.get(voiceChannelId)
    if (cached?.isVoiceBased()) return { status: "found", channel: cached }

    try {
        const fetched = await guild.channels.fetch(voiceChannelId)
        if (fetched?.isVoiceBased()) return { status: "found", channel: fetched }
        return { status: "missing" }
    } catch (err: unknown) {
        if (isStaleSessionDiscordError(err)) return { status: "missing" }
        return { status: "transient_error" }
    }
}

/** Deletes the evaluated session only when no live player exists and the DB row is unchanged. */
async function deleteStaleSessionIfUnchanged(
    client: BotClient,
    session: PlayerSessionData
): Promise<void> {
    await withGuildPlayerQueueLock(session.guildId, async () => {
        const latest = await getPlayerSession(session.guildId)
        if (
            !shouldDeleteStaleRestoredSession({
                evaluated: session,
                latest,
                livePlayerExists: Boolean(client.lavalink.getPlayer(session.guildId)),
            })
        ) {
            client
                .child({ guildId: session.guildId })
                .debug(
                    `[playerSession] skip stale delete for ${session.guildId}: live player or successor session present`
                )
            return
        }
        await deletePlayerSessionIfUnchanged(session)
    })
}

async function safeDeleteStaleSession(
    client: BotClient,
    session: PlayerSessionData
): Promise<void> {
    try {
        await deleteStaleSessionIfUnchanged(client, session)
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        client
            .child({ guildId: session.guildId })
            .info(`[playerSession] stale session delete failed for ${session.guildId}: ${msg}`)
    }
}

function resolveTextChannelId(session: PlayerSessionData): string | null {
    if (session.textChannelId) return session.textChannelId
    const settings = getGuildSettings()[session.guildId]
    return settings?.controlChannelId ?? null
}

async function restoreSingleSession(
    client: BotClient,
    session: PlayerSessionData,
    clearEpochAtStart = 0
): Promise<"completed" | "deferred"> {
    const { guildId, voiceChannelId, snapshot } = session

    if (guildHasLocalPlayback(guildId)) {
        client
            .child({ guildId })
            .debug(`[playerSession] restore skipped for ${guildId}: local playback in progress`)
        return "completed"
    }

    const existingBeforeRestore = client.lavalink.getPlayer(guildId)
    if (existingBeforeRestore && shouldSkipRestoreHydrateForLivePlayer(existingBeforeRestore)) {
        // Concurrent thin `/play` during multi-guild restore must keep the fuller DB row
        // (#240 / #279). A complete live queue (e.g. second node connect while this guild
        // is already playing) must not mark preserve-prior — that bricks all later saves.
        // Also do not mark when `/stop`/`/leave` already force-cleared the row — that would
        // stick after restore-in-progress clears and block the successor queue save.
        if (
            shouldMarkPreservePriorAfterSkippingLiveHydrate({
                storedTracks: storedTracksForRestorePreserveDecision(snapshot),
                liveTracks: liveTracksForRestorePreserveDecision(existingBeforeRestore),
            })
        ) {
            await markPreservePriorIfSessionRowExists(guildId)
        }
        client
            .child({ guildId })
            .debug(
                `[playerSession] restore skipped for ${guildId}: live player already has queue content`
            )
        return "completed"
    }

    // Cheap bail when `/leave`/`/stop` already force-cleared while this guild waited
    // behind earlier restores. Re-checked under the reservation before createPlayer.
    {
        const latestBeforeFetch = await getPlayerSession(guildId)
        if (
            !shouldHydrateRestoredSessionFromList({
                evaluated: session,
                latest: latestBeforeFetch,
                clearEpochAtStart,
                clearEpochNow: getPlayerSessionClearEpoch(guildId),
            })
        ) {
            client
                .child({ guildId })
                .debug(
                    `[playerSession] restore skipped for ${guildId}: session cleared or replaced before hydrate`
                )
            return "completed"
        }
    }

    const voiceResult = await fetchVoiceChannel(client, guildId, voiceChannelId)
    if (voiceResult.status === "transient_error") {
        client
            .child({ guildId })
            .warn(
                `[playerSession] restore deferred for ${guildId}: transient Discord error fetching voice channel ${voiceChannelId}`
            )
        // Do not mark preserve-prior here. `/stop` can delete the session row while
        // this fetch is in flight, and a successor `/play` can fill the live queue
        // before we return. An early mark would stick after the batch finally sees
        // no row and skips its own mark, blocking successor saves. The finally applies
        // shouldMarkPreservePriorAfterDeferredRestore before restore-in-progress clears.
        return "deferred"
    }
    // Local handoff can start during the voice fetch await. Do not stale-delete the
    // flushed snapshot or createPlayer into the empty slot (would steal Discord voice).
    if (guildHasLocalPlayback(guildId)) {
        client
            .child({ guildId })
            .debug(`[playerSession] restore skipped for ${guildId}: local playback in progress`)
        return "completed"
    }
    if (voiceResult.status === "missing") {
        client
            .child({ guildId })
            .info(
                `[playerSession] stale session removed for ${guildId}: voice channel ${voiceChannelId} not found`
            )
        await safeDeleteStaleSession(client, session)
        return "completed"
    }
    const voiceChannel = voiceResult.channel

    const humans = countHumanMembers(voiceChannel)
    if (humans === 0 && shouldDeferRestoreForUnavailableGuild(voiceChannel.guild)) {
        client
            .child({ guildId })
            .warn(
                `[playerSession] restore deferred for ${guildId}: guild unavailable (voice state cache is not authoritative)`
            )
        return "deferred"
    }
    if (humans === 0) {
        client
            .child({ guildId })
            .info(
                `[playerSession] stale session removed for ${guildId}: no humans in VC ${voiceChannelId}`
            )
        await safeDeleteStaleSession(client, session)
        return "completed"
    }

    const tracksToRestore = [...(snapshot.current ? [snapshot.current] : []), ...snapshot.queue]
    if (tracksToRestore.length === 0) {
        await safeDeleteStaleSession(client, session)
        return "completed"
    }

    const textChannelId = resolveTextChannelId(session)
    markPlayerSessionRestoreInProgress(guildId)

    let playerToPersist: Player | null = null
    /** Restore-created Player; used for identity gates after destroy/successor races. */
    let restorePlayer: Player | null = null
    try {
        await withGuildPlayerLifecycleReservation(guildId, async () => {
            if (guildHasLocalPlayback(guildId)) {
                client
                    .child({ guildId })
                    .debug(
                        `[playerSession] restore skipped for ${guildId}: local playback in progress`
                    )
                return
            }
            // Re-check under the reservation: a concurrent create may have won the race.
            const liveBeforeCreate = client.lavalink.getPlayer(guildId)
            if (liveBeforeCreate && shouldSkipRestoreHydrateForLivePlayer(liveBeforeCreate)) {
                if (
                    shouldMarkPreservePriorAfterSkippingLiveHydrate({
                        storedTracks: storedTracksForRestorePreserveDecision(snapshot),
                        liveTracks: liveTracksForRestorePreserveDecision(liveBeforeCreate),
                    })
                ) {
                    await markPreservePriorIfSessionRowExists(guildId)
                }
                client
                    .child({ guildId })
                    .debug(
                        `[playerSession] restore skipped for ${guildId}: player appeared before hydrate`
                    )
                return
            }

            // `/leave` can force-clear during voice fetch / humans check while this
            // guild still has only the stale list snapshot in memory.
            const latestBeforeCreate = await getPlayerSession(guildId)
            if (
                !shouldHydrateRestoredSessionFromList({
                    evaluated: session,
                    latest: latestBeforeCreate,
                    clearEpochAtStart,
                    clearEpochNow: getPlayerSessionClearEpoch(guildId),
                })
            ) {
                client
                    .child({ guildId })
                    .debug(
                        `[playerSession] restore skipped for ${guildId}: session cleared or replaced before createPlayer`
                    )
                return
            }

            const player =
                liveBeforeCreate ??
                (await client.lavalink.createPlayer({
                    guildId,
                    voiceChannelId,
                    textChannelId: textChannelId ?? undefined,
                    selfDeaf: true,
                    volume: snapshot.volume,
                }))
            restorePlayer = player

            await ensurePlayerConnected(client, player, voiceChannel)

            const { resolved, failed, transientFailures } = await resolvePersistedTracks(
                player,
                tracksToRestore
            )
            const playable = resolved
            const failedTotal = failed
            const transientTotal = transientFailures
            if (failedTotal > 0) {
                client.warn(
                    `[playerSession] restore for ${guildId}: ${failedTotal}/${tracksToRestore.length} tracks failed to resolve` +
                        (transientTotal > 0 ? ` (${transientTotal} transient)` : "")
                )
            }
            if (playable.length === 0) {
                // Concurrent /play (or web enqueue) may have filled this player while we resolved.
                // Saves are blocked during restore-in-progress — destroying would drop that queue.
                // Serialize check + destroy under the guild queue lock so an enqueue cannot land
                // between shouldAbandonRestoreForConcurrentQueue and player.destroy().
                // Also identity-gate: /stop+/play during resolve installs a successor — never
                // destroy/delete against the zombie restore Player (would wipe the new session).
                const zeroResolve = await withGuildPlayerQueueLock(guildId, async () => {
                    const live = client.lavalink.getPlayer(guildId)
                    if (!isRestoreHydratePlayerStillLive(player, live)) {
                        return "successor" as const
                    }
                    if (shouldAbandonRestoreForConcurrentQueue(player)) {
                        return "concurrent" as const
                    }
                    await player.destroy()
                    return "destroyed" as const
                })
                if (zeroResolve === "successor") {
                    client
                        .child({ guildId })
                        .warn(
                            `[playerSession] restore for ${guildId}: no tracks resolved but live player changed; leaving successor alone`
                        )
                    return
                }
                if (zeroResolve === "concurrent") {
                    client
                        .child({ guildId })
                        .warn(
                            `[playerSession] restore for ${guildId}: no tracks resolved but live queue has content; keeping player`
                        )
                    if (
                        shouldPersistConcurrentAbandonSession({
                            playableCount: 0,
                            transientFailures: transientTotal,
                        })
                    ) {
                        // Deterministic resolve miss: prior snapshot was unrecoverable; keep live queue.
                        clearPlayerSessionPreservePriorSnapshot(guildId)
                        playerToPersist = player
                    } else {
                        // Transient failures + concurrent enqueue must not wipe the fuller DB row.
                        await markPreservePriorIfSessionRowExists(guildId)
                    }
                    return
                }
                // Lavalink/source blips that throw during decode/search must not wipe the snapshot.
                // Deterministic no-match (search returned nothing usable) still deletes.
                if (transientTotal > 0) {
                    client
                        .child({ guildId })
                        .warn(
                            `[playerSession] restore for ${guildId}: no tracks resolved due to transient failures; preserving session`
                        )
                    return
                }
                client
                    .child({ guildId })
                    .warn(
                        `[playerSession] restore for ${guildId}: no tracks resolved; destroying player`
                    )
                await deletePlayerSessionIfUnchanged(session)
                return
            }

            const hydrated = await withGuildPlayerQueueLock(guildId, async () => {
                const live = client.lavalink.getPlayer(guildId)
                // Successor owns the guild — do not queue.add / save on the zombie restore Player.
                if (!isRestoreHydratePlayerStillLive(player, live)) {
                    return "successor" as const
                }
                // User won the race on this same player: keep their queue instead of appending.
                if (shouldAbandonRestoreForConcurrentQueue(player)) {
                    return "concurrent" as const
                }
                await player.queue.add(playable)
                return "hydrated" as const
            })

            if (hydrated === "successor") {
                client
                    .child({ guildId })
                    .warn(
                        `[playerSession] restore for ${guildId}: skipped hydrate; live player changed during resolve`
                    )
                return
            }

            if (hydrated === "concurrent") {
                client
                    .child({ guildId })
                    .warn(
                        `[playerSession] restore for ${guildId}: skipped hydrate; concurrent queue content present`
                    )
                // Keep the prior full snapshot: schedulePlayerSessionSave of the thin concurrent
                // queue would permanently drop the restored session from the DB. Skip the mark
                // when `/stop`/`/leave` already cleared the row so the successor may save.
                await markPreservePriorIfSessionRowExists(guildId)
                scheduleControlMessageUpdate(client, guildId)
                playerBroadcaster.broadcastPlayerEvent(guildId, player, "queueUpdate")
                return
            }

            // Re-check after releasing the queue lock: /stop may have replaced the player.
            if (!isRestoreHydratePlayerStillLive(player, client.lavalink.getPlayer(guildId))) {
                client
                    .child({ guildId })
                    .warn(
                        `[playerSession] restore for ${guildId}: live player changed after hydrate; skipping playback setup`
                    )
                return
            }

            if (snapshot.repeatMode !== "off") {
                await player.setRepeatMode(snapshot.repeatMode)
            }
            player.set("autoplay", snapshot.autoplay)
            player.set("rrqEnabled", snapshot.rrqEnabled)

            await startPlaybackIfNeeded(player, () => client.lavalink.getPlayer(guildId))
            // Await prefetch so upcoming false-permanent drops are visible before the
            // persist decision. Fire-and-forget raced the post-restore debounced save (#296 hole).
            await ensurePrefetchWindow(() => client.lavalink.getPlayer(guildId), guildId)
            // trackStart during play() may have scheduled its own prefetch; settle once more.
            await ensurePrefetchWindow(() => client.lavalink.getPlayer(guildId), guildId)
            if (
                snapshot.paused &&
                player.playing &&
                isRestoreHydratePlayerStillLive(player, client.lavalink.getPlayer(guildId))
            ) {
                await player.pause()
            }

            if (!isRestoreHydratePlayerStillLive(player, client.lavalink.getPlayer(guildId))) {
                client
                    .child({ guildId })
                    .warn(
                        `[playerSession] restore for ${guildId}: live player changed during playback setup; not persisting restore player`
                    )
                return
            }

            client
                .child({ guildId })
                .info(
                    `[playerSession] restored player for guild ${guildId} (${playable.length} tracks, humans=${humans})`
                )

            scheduleControlMessageUpdate(client, guildId)
            playerBroadcaster.broadcastPlayerEvent(guildId, player, "queueUpdate")
            // Do not schedulePlayerSessionSave after a full hydrate: the DB row already
            // matches. trackStart debounced a save during play(); cancel it so a late
            // prefetch drop cannot thin the fuller snapshot. Mark preserve *before*
            // clearPlayerSessionRestoreInProgress when thinned so idle clear cannot wipe.
            const liveTracks = [
                ...(player.queue.current ? [player.queue.current] : []),
                ...player.queue.tracks,
            ]
            const liveCount = liveTracks.length
            const retained = retainedRestoredTrackCount(playable, liveTracks)
            const persistAction = restoreHydratePersistAction({
                transientFailures: transientTotal,
                storedPlayableCount: playable.length,
                liveTrackCount: liveCount,
                retainedRestoredCount: retained,
            })
            if (persistAction === "keep-db-cancel-pending") {
                clearPlayerSessionPreservePriorSnapshot(guildId)
                cancelPendingPlayerSessionSaveForGuild(guildId)
            } else {
                // Row may already be gone after `/stop`/`/leave` during playback setup.
                await markPreservePriorIfSessionRowExists(guildId)
                const dropped = Math.max(0, playable.length - liveCount)
                const missing = Math.max(0, playable.length - retained)
                client.warn(
                    `[playerSession] restore for ${guildId}: skipping session save` +
                        (transientTotal > 0
                            ? ` after ${transientTotal} transient failure(s)`
                            : missing > 0
                              ? ` after ${missing} restored track(s) left the live queue`
                              : ` after JIT prepare dropped ${dropped} track(s)`) +
                        "; preserving prior snapshot"
                )
            }
        })
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        client
            .child({ guildId })
            .error(`[playerSession] restore failed for guild ${guildId}: ${msg}`)
        // Compare against the restore-created Player. getPlayer alone is not enough: a
        // successor would look like a live orphan and must not be destroyed here.
        const liveNow = client.lavalink.getPlayer(guildId)
        if (restorePlayer && liveNow && isRestoreHydratePlayerStillLive(restorePlayer, liveNow)) {
            const hydratePlayer = restorePlayer
            const abandoned = await withGuildPlayerQueueLock(guildId, async () => {
                const live = client.lavalink.getPlayer(guildId)
                if (!isRestoreHydratePlayerStillLive(hydratePlayer, live)) {
                    return "successor" as const
                }
                if (shouldAbandonRestoreForConcurrentQueue(liveNow)) return "concurrent" as const
                await liveNow.destroy().catch(() => undefined)
                return "destroyed" as const
            })
            if (abandoned === "concurrent") {
                client
                    .child({ guildId })
                    .warn(
                        `[playerSession] restore for ${guildId}: error after concurrent enqueue; keeping player`
                    )
                // Failed restore must not overwrite the prior snapshot with a concurrent thin queue.
                await markPreservePriorIfSessionRowExists(guildId)
            }
            playerToPersist = null
        } else {
            if (liveNow && restorePlayer && liveNow !== restorePlayer) {
                client
                    .child({ guildId })
                    .warn(
                        `[playerSession] restore for ${guildId}: error after live player changed; leaving successor alone`
                    )
            }
            playerToPersist = null
        }
        // Transient failures (Lavalink/Discord blips) must not wipe the persisted snapshot.
    } finally {
        clearPlayerSessionRestoreInProgress(guildId)
    }

    if (playerToPersist) {
        // Final identity + clear-epoch gates: never persist a zombie after /stop+/play,
        // and never resurrect a row `/leave` force-cleared during playback setup.
        if (
            getPlayerSessionClearEpoch(guildId) === clearEpochAtStart &&
            isRestoreHydratePlayerStillLive(playerToPersist, client.lavalink.getPlayer(guildId))
        ) {
            schedulePlayerSessionSave(playerToPersist)
        }
    }
    return "completed"
}

function scheduleControlMessageUpdate(client: BotClient, guildId: string): void {
    void updateControlMessage(client, guildId).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        client
            .child({ guildId })
            .error(`[playerSession] updateControlMessage failed for ${guildId}: ${msg}`)
    })
}

/** Loads all persisted sessions and restores players when humans remain in the saved VC. */
export async function restorePlayerSessions(client: BotClient): Promise<boolean> {
    let sessions: PlayerSessionData[]
    try {
        sessions = await listPlayerSessions()
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        client.error(`[playerSession] failed to list sessions: ${msg}`)
        return false
    }

    if (sessions.length === 0) {
        client.debug("[playerSession] no persisted sessions to restore")
        return true
    }

    client.info(`[playerSession] attempting restore for ${sessions.length} persisted session(s)`)
    // Mark every guild before the sequential loop. restore-in-progress is otherwise set
    // only after voice fetch inside restoreSingleSession, so a concurrent /play on a
    // later guild can persist a thin live queue over the fuller snapshot (#240 hole).
    const restoreGuildIds = guildIdsNeedingRestoreSaveGuard(sessions)
    const clearEpochAtStart = new Map<string, number>()
    for (const id of restoreGuildIds) {
        markPlayerSessionRestoreInProgress(id)
        clearEpochAtStart.set(id, getPlayerSessionClearEpoch(id))
    }
    const deferredGuildIds: string[] = []
    try {
        for (const session of sessions) {
            const result = await restoreSingleSession(
                client,
                session,
                clearEpochAtStart.get(session.guildId) ?? 0
            )
            if (result === "deferred") deferredGuildIds.push(session.guildId)
        }
        return true
    } finally {
        // `/play` can land after a transient defer but while later guilds are still
        // restoring (outer restore-in-progress still blocks saves). Re-check live
        // queues before dropping that guard so a thin session cannot overwrite the
        // fuller snapshot. `/stop` deletes that row first; do not mark preserve-prior
        // then, or the successor queue cannot be saved after this guard clears.
        const deferred = new Set(deferredGuildIds)
        await releaseDeferredRestoreGuards({
            guildIds: restoreGuildIds,
            deferredGuildIds: deferred,
            readSession: (id) => getPlayerSession(id),
            liveHasQueue: (id) =>
                shouldPreservePriorSnapshotAfterRestoreDefer(client.lavalink.getPlayer(id)),
            clearEpochAtStart: (id) => clearEpochAtStart.get(id) ?? 0,
            clearEpochNow: getPlayerSessionClearEpoch,
            markPreservePrior: markPlayerSessionPreservePriorSnapshot,
            clearRestoreInProgress: clearPlayerSessionRestoreInProgress,
            onLookupError: (id, err) => {
                const msg = err instanceof Error ? err.message : String(err)
                client.error(`[playerSession] restore session lookup failed for ${id}: ${msg}`)
            },
        })
    }
}
