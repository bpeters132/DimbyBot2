import type { VoiceBasedChannel } from "discord.js"
import type { Player } from "lavalink-client"
import type BotClient from "../lib/BotClient.js"
import { ensurePlayerConnected } from "./musicManager.js"
import { getLocalPlayerState, isPendingLocalPlay } from "./localPlayer.js"
import { startPlaybackIfNeeded } from "./startPlaybackIfNeeded.js"

const NODE_READY_WAIT_MS = 15_000

/** Last Lavalink `ready` payload per node. Cleared on disconnect so reconnect waits again. */
const nodeReadyResumed = new Map<string, boolean>()
const nodeReadyWaiters = new Map<string, Array<(resumed: boolean | null) => void>>()

/**
 * Records a Lavalink `ready` payload. `connect` fires before this, so recovery must
 * wait here: `node.resuming.enabled` defaults to true and is not authoritative yet.
 */
export function noteLavalinkNodeReady(nodeId: string, resumed: boolean): void {
    nodeReadyResumed.set(nodeId, resumed)
    const waiters = nodeReadyWaiters.get(nodeId) ?? []
    nodeReadyWaiters.delete(nodeId)
    for (const waiter of waiters) waiter(resumed)
}

/** Drops the cached ready flag so the next connect cannot reuse a stale resume bit. */
export function noteLavalinkNodeDisconnected(nodeId: string): void {
    nodeReadyResumed.delete(nodeId)
    const waiters = nodeReadyWaiters.get(nodeId) ?? []
    nodeReadyWaiters.delete(nodeId)
    for (const waiter of waiters) waiter(null)
}

/** Test-only: clear ready tracking between cases. */
export function resetLavalinkNodeReadyStateForTests(): void {
    nodeReadyResumed.clear()
    for (const waiters of nodeReadyWaiters.values()) {
        for (const waiter of waiters) waiter(null)
    }
    nodeReadyWaiters.clear()
}

/**
 * Reads a Lavalink websocket payload and returns whether the session resumed.
 * Non-ready payloads return null.
 */
export function readLavalinkReadyResumed(payload: unknown): boolean | null {
    if (typeof payload !== "object" || payload === null) return null
    if (!("op" in payload) || payload.op !== "ready") return null
    return "resumed" in payload && payload.resumed === true
}

async function waitForLavalinkNodeReady(
    nodeId: string,
    timeoutMs = NODE_READY_WAIT_MS
): Promise<boolean | null> {
    const known = nodeReadyResumed.get(nodeId)
    if (known !== undefined) return known
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            const waiters = nodeReadyWaiters.get(nodeId) ?? []
            nodeReadyWaiters.set(
                nodeId,
                waiters.filter((waiter) => waiter !== onReady)
            )
            resolve(null)
        }, timeoutMs)
        const onReady = (resumed: boolean | null) => {
            clearTimeout(timer)
            resolve(resumed)
        }
        const waiters = nodeReadyWaiters.get(nodeId) ?? []
        waiters.push(onReady)
        nodeReadyWaiters.set(nodeId, waiters)
    })
}

function guildHasLocalPlayback(guildId: string): boolean {
    return isPendingLocalPlay(guildId) || getLocalPlayerState(guildId) != null
}

async function fetchVoiceChannel(
    client: BotClient,
    guildId: string,
    voiceChannelId: string
): Promise<VoiceBasedChannel | null> {
    const guild =
        client.guilds.cache.get(guildId) ?? (await client.guilds.fetch(guildId).catch(() => null))
    if (!guild) return null
    const cached = guild.channels.cache.get(voiceChannelId)
    if (cached?.isVoiceBased()) return cached
    const fetched = await guild.channels.fetch(voiceChannelId).catch(() => null)
    if (fetched?.isVoiceBased()) return fetched
    return null
}

/**
 * Guilds whose client player already held a queue when Lavalink connected.
 * Restore hydrates empty guilds on first boot; those new players must not be
 * treated as a reconnect leftover.
 */
export function guildIdsWithLiveQueue(client: BotClient): Set<string> {
    const guildIds = new Set<string>()
    for (const player of client.lavalink.players.values()) {
        if (player.queue.current || player.queue.tracks.length > 0) {
            guildIds.add(player.guildId)
        }
    }
    return guildIds
}

/**
 * After a Lavalink node reconnect that did not resume the previous session, live
 * client players still hold the queue but the server-side player is gone.
 * Restore skips those guilds because the live queue is non-empty, and
 * `player.connected` stays stale-true from the last playerUpdate, so `/play`
 * also skips the voice handshake. Re-join and start the current track.
 *
 * `liveGuildIds` is the snapshot taken before restore. First boot has none, so
 * restore-created players (including paused ones) are left alone.
 *
 * A resumed session still owns playback on Lavalink; leave those players alone.
 */
export async function recoverLivePlayersAfterUnresumedNodeConnect(
    client: BotClient,
    liveGuildIds: ReadonlySet<string>
): Promise<void> {
    if (liveGuildIds.size === 0) return
    const nodes = [...client.lavalink.nodeManager.nodes.values()]
    for (const node of nodes) {
        if (!node.connected) continue
        const resumed = await waitForLavalinkNodeReady(node.id)
        if (resumed !== false) continue

        for (const player of client.lavalink.players.values()) {
            if (player.node?.id !== node.id) continue
            if (!liveGuildIds.has(player.guildId)) continue
            await recoverOneLivePlayer(client, player)
        }
    }
}

async function recoverOneLivePlayer(client: BotClient, player: Player): Promise<void> {
    const guildId = player.guildId
    if (guildHasLocalPlayback(guildId)) return
    if (!player.queue.current && player.queue.tracks.length === 0) return
    if (player.playing) return

    const voiceChannelId = player.voiceChannelId
    if (!voiceChannelId) return

    const voiceChannel = await fetchVoiceChannel(client, guildId, voiceChannelId)
    if (!voiceChannel) {
        client
            .child({ guildId })
            .warn(
                `[playerSession] skip Lavalink reconnect recovery for ${guildId}: voice channel ${voiceChannelId} not found`
            )
        return
    }

    const live = client.lavalink.getPlayer(guildId)
    if (!live || live !== player) return

    const wasPaused = Boolean(player.paused)
    try {
        // New Lavalink session has no player. The last playerUpdate left connected=true.
        player.connected = false
        await ensurePlayerConnected(client, player, voiceChannel)
        const started = await startPlaybackIfNeeded(player, () =>
            client.lavalink.getPlayer(guildId)
        )
        const after = client.lavalink.getPlayer(guildId)
        if (wasPaused && after === player && after.playing) {
            await after.pause()
        }
        if (started === "ok") {
            client
                .child({ guildId })
                .info(`[playerSession] resumed live queue after Lavalink reconnect for ${guildId}`)
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        client
            .child({ guildId })
            .error(`[playerSession] Lavalink reconnect recovery failed for ${guildId}: ${msg}`)
    }
}
