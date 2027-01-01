import { EmbedBuilder, escapeMarkdown } from "discord.js"
import type { MovieNight } from "../repositories/movieNightRepository.js"
import { MovieNightError, movieNightLink, type MovieNightRoom } from "./movieNightClient.js"

const COLOR = 0x5865f2
const CLOSED_COLOR = 0x2b2d31

/** Discord timestamps show in each reader's own time zone. */
export function movieNightTime(night: MovieNight, style: "F" | "R" = "F"): string {
    return `<t:${Math.floor(night.startsAt.getTime() / 1000)}:${style}>`
}

function filmLine(night: MovieNight): string {
    return night.mediaLabel
        ? `Film: **${escapeMarkdown(night.mediaLabel)}**`
        : "The host will choose the film."
}

function post(night: MovieNight, lines: string[], color = COLOR): EmbedBuilder {
    return new EmbedBuilder()
        .setColor(color)
        .setTitle(escapeMarkdown(night.name))
        .setDescription(lines.join("\n"))
        .setFooter({ text: `Movie night #${night.id}` })
}

/** Posted when a night is scheduled. There is no link until the room opens. */
export function noticeMessage(night: MovieNight) {
    return {
        embeds: [
            post(night, [
                filmLine(night),
                `Starts ${movieNightTime(night)} (${movieNightTime(night, "R")})`,
                "The link will be posted here when the room opens.",
            ]),
        ],
    }
}

/** Posted when the room opens. Only `roleId` can be pinged. */
export function announcementMessage(
    night: MovieNight,
    room: MovieNightRoom,
    roleId: string | null
) {
    return {
        content: roleId ? `<@&${roleId}>` : undefined,
        embeds: [
            post(night, [
                filmLine(night),
                "The room is open. The film starts when a host presses play.",
                "",
                `**Watch:** ${movieNightLink(room.viewerPath)}`,
                `**Code:** \`${room.roomCode}\``,
            ]),
        ],
        allowedMentions: { roles: roleId ? [roleId] : [] },
    }
}

export type ClosedStatus = "ended" | "cancelled" | "failed"

/** Replaces a notice or announcement once it no longer applies. */
export function closedMessage(night: MovieNight, status: ClosedStatus) {
    const line = {
        ended: "This movie night has ended.",
        cancelled: `Cancelled. It was set for ${movieNightTime(night)}.`,
        failed: "This movie night could not be opened.",
    }[status]
    return { content: null, embeds: [post(night, [line], CLOSED_COLOR)] }
}

/** The host link, for a DM or a private reply. Never post this in a channel. */
export function hostLinksText(night: MovieNight, room: MovieNightRoom): string {
    return [
        `**${escapeMarkdown(night.name)}** is open.`,
        `Host link (keep it private, it controls the room): <${movieNightLink(room.hostPath)}>`,
        `Viewer link: <${movieNightLink(room.viewerPath)}>`,
        `Room code: \`${room.roomCode}\``,
    ].join("\n")
}

/** What went wrong, in words for an admin. */
export function movieNightErrorText(error: MovieNightError): string {
    switch (error.code) {
        case "unreachable":
            return "Movie Night did not answer. Try again in a minute."
        case "off":
        case "unauthorized":
        case "rate-limited":
            return "Movie Night refused the bot. Check that both have the same token."
        case "room-cap":
            return "Every Movie Night room is in use. End one first."
        case "media-not-found":
            return "That title is no longer in the library."
        case "room-not-found":
            return "That room has already ended."
        case "nothing-chosen":
            return "No film is loaded. Pick one with `/movienight change`."
        default:
            return error.message
    }
}

/**
 * The text of an error, for logs. Discord errors also carry the message that failed to
 * send, which can hold a host link, so never log those errors whole.
 */
export function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
