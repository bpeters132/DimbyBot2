import type { GuildTextBasedChannel } from "discord.js"
import type BotClient from "../lib/BotClient.js"
import { movieNightDb, type MovieNight } from "../repositories/movieNightRepository.js"
import { createGuildAsyncChain } from "./guildAsyncChain.js"
import {
    createMovieNightRoom,
    endMovieNightRoom,
    getMovieNightRoom,
    movieNightConfig,
    MovieNightError,
    type MovieNightRoom,
} from "./movieNightClient.js"
import {
    announcementMessage,
    closedMessage,
    errorText,
    hostLinksText,
    movieNightErrorText,
    type ClosedStatus,
} from "./movieNightMessages.js"

const SWEEP_MS = 30 * 1000
/** How long to keep trying when Movie Night is down or full. */
const RETRY_MS = 15 * 60 * 1000
/** How late a night may still open after the bot was offline. */
const LATE_MS = 30 * 60 * 1000

/** Runs sweeps and `/movienight open` one at a time, so a night cannot be opened twice. */
let chain: Promise<unknown> = Promise.resolve()
let sweeping = false
/** When each night first failed to open. */
const failingSince = new Map<number, number>()
/** Nights this process has tried to announce. One try each, so a failure cannot repeat pings. */
const announceTried = new Set<number>()
/** Per night, so a film change cannot put the link back after the closing edit. */
const withPostLock = createGuildAsyncChain()

/** Test-only: forget failures and announcements from earlier sweeps. */
export function resetMovieNightSchedulerForTests(): void {
    chain = Promise.resolve()
    sweeping = false
    failingSince.clear()
    announceTried.clear()
}

function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = chain.then(work)
    chain = run.catch(() => undefined)
    return run
}

/** Opens due nights and closes finished ones, now and every 30 seconds. */
export function startMovieNightScheduler(client: BotClient): void {
    const sweep = (): void => {
        sweepMovieNights(client).catch((error: unknown) =>
            client.error(`[movie-night] Sweep failed: ${errorText(error)}`)
        )
    }
    sweep()
    setInterval(sweep, SWEEP_MS)
}

export async function sweepMovieNights(client: BotClient, now = Date.now()): Promise<void> {
    if (sweeping || !movieNightConfig()) return
    sweeping = true
    try {
        await inTurn(async () => {
            await openDueNights(client, now)
            await checkOpenNights(client)
        })
    } finally {
        sweeping = false
    }
}

async function openDueNights(client: BotClient, now: number): Promise<void> {
    for (const night of await movieNightDb.listDue(new Date(now))) {
        try {
            await openDueNight(client, night, now)
        } catch (error: unknown) {
            client.warn(`[movie-night] Could not open #${night.id}: ${errorText(error)}`)
        }
    }
}

async function openDueNight(client: BotClient, night: MovieNight, now: number): Promise<void> {
    const since = failingSince.get(night.id)
    if (since === undefined && now - night.startsAt.getTime() > LATE_MS) {
        return failNight(client, night, "I was offline at the start time.")
    }
    try {
        await openNight(client, night)
        failingSince.delete(night.id)
    } catch (error: unknown) {
        if (!(error instanceof MovieNightError)) throw error
        client.warn(`[movie-night] #${night.id} did not open (${error.code}): ${error.message}`)
        failingSince.set(night.id, since ?? now)
        if (now - (since ?? now) >= RETRY_MS) {
            await failNight(client, night, movieNightErrorText(error))
        }
    }
}

async function failNight(client: BotClient, night: MovieNight, reason: string): Promise<void> {
    failingSince.delete(night.id)
    if (!(await closeNight(client, night, "scheduled", "failed"))) return
    await sendDm(client, night.createdBy, `**${night.name}** could not be opened. ${reason}`)
}

/**
 * Opens one night right away, for `/movienight open`.
 * @returns false when it was cancelled first. Throws {@link MovieNightError} when no room opened.
 */
export function openNightNow(client: BotClient, id: number): Promise<boolean> {
    return inTurn(async () => {
        const night = await movieNightDb.getNight(id)
        // A sweep may have opened it while this waited.
        if (night?.status !== "scheduled") return night?.status === "open"
        try {
            return await openNight(client, night)
        } catch (error: unknown) {
            await movieNightDb.moveNight(id, "scheduled", "failed")
            throw error
        }
    })
}

async function openNight(client: BotClient, scheduled: MovieNight): Promise<boolean> {
    const { room, filmMissing } = await createRoom(scheduled)
    const changes = {
        roomId: room.roomId,
        ...(filmMissing ? { mediaId: null, mediaLabel: null } : {}),
    }
    const opened = await movieNightDb
        .moveNight(scheduled.id, "scheduled", "open", changes)
        .catch(async (error: unknown) => {
            // Nothing would know about the room, so it would hold its place until it timed out.
            await endMovieNightRoom(room.roomId)
            throw error
        })
    if (!opened) {
        // Cancelled while the room was being made.
        await endMovieNightRoom(room.roomId)
        return false
    }
    const night: MovieNight = { ...scheduled, ...changes, status: "open" }
    const next = filmMissing
        ? "The film you picked is no longer in the library. Choose another in the room."
        : night.mediaId
          ? "The film is loaded and paused. Press play when everyone is ready."
          : "Choose a film in the room to start."
    const blocked: string[] = []
    for (const userId of night.hostUserIds) {
        if (!(await sendDm(client, userId, `${hostLinksText(night, room)}\n${next}`))) {
            blocked.push(userId)
        }
    }
    await announce(client, night, room)
    if (blocked.length > 0) await pingBlockedHosts(client, night, blocked)
    return true
}

async function createRoom(
    night: MovieNight
): Promise<{ room: MovieNightRoom; filmMissing: boolean }> {
    const request = { title: night.name, startPaused: true, ref: `dimbybot:${night.id}` }
    if (!night.mediaId) return { room: await createMovieNightRoom(request), filmMissing: false }
    try {
        const room = await createMovieNightRoom({ ...request, mediaId: night.mediaId })
        return { room, filmMissing: false }
    } catch (error: unknown) {
        if (!(error instanceof MovieNightError) || error.code !== "media-not-found") throw error
        return { room: await createMovieNightRoom(request), filmMissing: true }
    }
}

async function announce(client: BotClient, night: MovieNight, room: MovieNightRoom): Promise<void> {
    announceTried.add(night.id)
    try {
        const settings = await movieNightDb.getSettings(night.guildId)
        const channel = await fetchChannel(client, night.channelId)
        // It may have ended while the hosts were being messaged.
        if ((await movieNightDb.getNight(night.id))?.status !== "open") return
        const message = await channel.send(
            announcementMessage(night, room, settings?.mentionRoleId ?? null)
        )
        const saved = await movieNightDb.updateNight(night.id, {
            announcementMessageId: message.id,
        })
        await closePostIfOver(client, saved, message.id)
    } catch (error: unknown) {
        client.warn(`[movie-night] Could not announce #${night.id}: ${errorText(error)}`)
        await sendDm(
            client,
            night.createdBy,
            `I could not finish posting **${night.name}** in <#${night.channelId}>. If the viewer link is not there, get it with \`/movienight links\`.`
        )
    }
}

/** Asks hosts who block DMs to fetch the link themselves. It must not be posted here. */
async function pingBlockedHosts(
    client: BotClient,
    night: MovieNight,
    userIds: string[]
): Promise<void> {
    try {
        const channel = await fetchChannel(client, night.channelId)
        await channel.send({
            content: `${userIds.map((id) => `<@${id}>`).join(" ")} I could not send you a direct message. Run \`/movienight links\` for your host link, or ask an admin to.`,
            allowedMentions: { users: userIds },
        })
    } catch (error: unknown) {
        client.warn(`[movie-night] Could not ping hosts of #${night.id}: ${errorText(error)}`)
    }
}

async function checkOpenNights(client: BotClient): Promise<void> {
    for (const night of await movieNightDb.listOpen()) {
        if (!night.roomId) continue
        try {
            const room = await getMovieNightRoom(night.roomId)
            // The bot stopped after opening the room, before it could post.
            if (!night.announcementMessageId && !announceTried.has(night.id)) {
                await announce(client, night, room)
            }
        } catch (error: unknown) {
            if (error instanceof MovieNightError && error.code === "room-not-found") {
                await finishNight(client, night)
                continue
            }
            client.debug(`[movie-night] Could not check #${night.id}: ${errorText(error)}`)
            // The others would only time out too.
            if (error instanceof MovieNightError) return
        }
    }
}

/** Marks a night ended and takes its link down. */
export async function finishNight(client: BotClient, night: MovieNight): Promise<void> {
    await closeNight(client, night, "open", "ended")
}

/** @returns false when the night had already opened or closed. */
export function cancelNight(client: BotClient, night: MovieNight): Promise<boolean> {
    return closeNight(client, night, "scheduled", "cancelled")
}

/** @returns false when the night was no longer in `from`. */
async function closeNight(
    client: BotClient,
    night: MovieNight,
    from: "scheduled" | "open",
    to: ClosedStatus
): Promise<boolean> {
    // Use the row this returns, because the post may have gone up since `night` was read. A separate
    // read could fail after the change, and nothing looks at a closed night again.
    const closed = await movieNightDb.moveNight(night.id, from, to)
    if (!closed) return false
    const messageId = from === "open" ? closed.announcementMessageId : closed.noticeMessageId
    await withPostLock(String(night.id), () =>
        editPost(client, closed, messageId, closedMessage(closed, to))
    )
    return true
}

/**
 * Takes down a post that went up while its night was closing. Pass the night as returned by saving
 * the message id: {@link closeNight} gets the id from its own save, so one of the two sees both.
 */
export async function closePostIfOver(
    client: BotClient,
    night: MovieNight,
    messageId: string | null
): Promise<void> {
    if (night.status === "scheduled" || night.status === "open") return
    await editPost(client, night, messageId, closedMessage(night, night.status))
}

/**
 * Shows a changed film in the announcement. Call it after saving the film. A failure is only
 * logged, because the film has already changed.
 */
export async function refreshAnnouncement(
    client: BotClient,
    nightId: number,
    room: MovieNightRoom
): Promise<void> {
    try {
        await withPostLock(String(nightId), async () => {
            // If it ends after this read, the closing edit waits for this one and lands last.
            const night = await movieNightDb.getNight(nightId)
            if (night?.status !== "open") return
            const settings = await movieNightDb.getSettings(night.guildId)
            const message = announcementMessage(night, room, settings?.mentionRoleId ?? null)
            await editPost(client, night, night.announcementMessageId, message)
        })
    } catch (error: unknown) {
        client.warn(`[movie-night] Could not refresh the post for #${nightId}: ${errorText(error)}`)
    }
}

async function editPost(
    client: BotClient,
    night: MovieNight,
    messageId: string | null,
    message: ReturnType<typeof closedMessage> | ReturnType<typeof announcementMessage>
): Promise<void> {
    if (!messageId) return
    try {
        const channel = await fetchChannel(client, night.channelId)
        await channel.messages.edit(messageId, message)
    } catch (error: unknown) {
        client.warn(`[movie-night] Could not edit the post for #${night.id}: ${errorText(error)}`)
    }
}

async function fetchChannel(client: BotClient, channelId: string): Promise<GuildTextBasedChannel> {
    const channel = await client.channels.fetch(channelId)
    if (!channel?.isTextBased() || channel.isDMBased()) {
        throw new Error(`Channel ${channelId} is not a text channel in a server.`)
    }
    return channel
}

/** @returns false when the message could not be delivered. */
async function sendDm(client: BotClient, userId: string, content: string): Promise<boolean> {
    try {
        await client.users.send(userId, { content, allowedMentions: { parse: [] } })
        return true
    } catch (error: unknown) {
        client.info(`[movie-night] Could not message user ${userId}: ${errorText(error)}`)
        return false
    }
}
