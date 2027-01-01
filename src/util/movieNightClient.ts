import { isValidHttpUrl } from "../shared/http-url.js"

/** Discord drops an autocomplete answer after 3 seconds. */
const SEARCH_TIMEOUT_MS = 2_500
/** Opening a room starts a media router, which can take a few seconds. */
const ROOM_TIMEOUT_MS = 20_000

/** A title or episode in the Almighty Movie Night library. */
export type MovieNightItem = { id: string; label: string; series: boolean }

/** An open room. `hostPath` gives control of it, so never post or log it. */
export type MovieNightRoom = {
    roomId: string
    name: string
    currentTitle: string
    awaitingSelection: boolean
    playing: boolean
    viewerCount: number
    viewerPath: string
    hostPath: string
    roomCode: string
}

export type MovieNightRoomRequest = {
    title: string
    mediaId?: string
    startPaused: boolean
    /** Repeating a ref while its room is open returns that room instead of a second one. */
    ref: string
}

/**
 * `code` is Almighty Movie Night's own error code, or `unreachable` when it gave no usable
 * answer. Only `room-not-found` means a room has ended.
 */
export class MovieNightError extends Error {
    constructor(
        readonly code: string,
        message: string
    ) {
        super(message)
        this.name = "MovieNightError"
    }
}

type MovieNightConfig = { publicUrl: string; apiUrl: string; token: string }

/** Null when the integration is not set up. */
export function movieNightConfig(): MovieNightConfig | null {
    const publicUrl = process.env.MOVIE_NIGHT_PUBLIC_URL?.trim() ?? ""
    const apiUrl = process.env.MOVIE_NIGHT_API_URL?.trim() || publicUrl
    const token = process.env.MOVIE_NIGHT_BOT_TOKEN?.trim() ?? ""
    if (!token || !isValidHttpUrl(publicUrl) || !isValidHttpUrl(apiUrl)) return null
    return { publicUrl, apiUrl, token }
}

/** Whether a server may use movie nights. An empty list allows none. */
export function isMovieNightGuild(guildId: string): boolean {
    const allowed = (process.env.MOVIE_NIGHT_GUILD_IDS ?? "").split(",").map((id) => id.trim())
    return movieNightConfig() !== null && allowed.includes(guildId)
}

/** Turns a path from the API into a link people can open. */
export function movieNightLink(path: string): string {
    const config = movieNightConfig()
    if (!config) throw new MovieNightError("unreachable", "Movie Night is not set up.")
    return new URL(path, config.publicUrl).toString()
}

async function request(
    method: "GET" | "POST",
    path: string,
    options: { body?: unknown; timeoutMs?: number } = {}
): Promise<Record<string, unknown>> {
    const config = movieNightConfig()
    if (!config) throw new MovieNightError("unreachable", "Movie Night is not set up.")
    let status: number
    let reply: unknown
    try {
        const response = await fetch(new URL(`/api/bot/${path}`, config.apiUrl), {
            method,
            headers: {
                authorization: `Bearer ${config.token}`,
                "content-type": "application/json",
            },
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
            // A redirect could send the token somewhere else.
            redirect: "error",
            signal: AbortSignal.timeout(options.timeoutMs ?? ROOM_TIMEOUT_MS),
        })
        status = response.status
        reply = await response.json()
    } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new MovieNightError("unreachable", `Movie Night did not answer: ${reason}`)
    }
    const record =
        typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>) : {}
    if (status === 200) return record
    throw new MovieNightError(
        typeof record.code === "string" ? record.code : "unreachable",
        typeof record.error === "string" ? record.error : `Movie Night answered ${status}.`
    )
}

function readItems(reply: Record<string, unknown>): MovieNightItem[] {
    return Array.isArray(reply.items) ? (reply.items as MovieNightItem[]) : []
}

function readRoom(reply: Record<string, unknown>): MovieNightRoom {
    if (typeof reply.room !== "object" || reply.room === null) {
        throw new MovieNightError("unreachable", "Movie Night sent an answer without a room.")
    }
    return reply.room as MovieNightRoom
}

function roomPath(roomId: string, action = ""): string {
    return `rooms/${encodeURIComponent(roomId)}${action}`
}

export async function searchMovieNightTitles(query: string): Promise<MovieNightItem[]> {
    const params = new URLSearchParams({ q: query })
    return readItems(await request("GET", `library?${params}`, { timeoutMs: SEARCH_TIMEOUT_MS }))
}

export async function searchMovieNightEpisodes(
    titleId: string,
    query: string
): Promise<MovieNightItem[]> {
    const params = new URLSearchParams({ id: titleId, q: query })
    return readItems(
        await request("GET", `library/episodes?${params}`, { timeoutMs: SEARCH_TIMEOUT_MS })
    )
}

/** What an id would play, named in full. Null when it has left the library. */
export async function getMovieNightItem(id: string): Promise<MovieNightItem | null> {
    try {
        return readItems(await request("GET", `library?${new URLSearchParams({ id })}`))[0] ?? null
    } catch (error: unknown) {
        if (error instanceof MovieNightError && error.code === "media-not-found") return null
        throw error
    }
}

export async function createMovieNightRoom(body: MovieNightRoomRequest): Promise<MovieNightRoom> {
    return readRoom(await request("POST", "rooms", { body }))
}

export async function getMovieNightRoom(roomId: string): Promise<MovieNightRoom> {
    return readRoom(await request("GET", roomPath(roomId)))
}

export async function controlMovieNightRoom(
    roomId: string,
    action: "play" | "pause" | "next"
): Promise<MovieNightRoom> {
    return readRoom(await request("POST", roomPath(roomId, `/${action}`), { body: {} }))
}

export async function changeMovieNightTitle(
    roomId: string,
    mediaId: string
): Promise<MovieNightRoom> {
    return readRoom(await request("POST", roomPath(roomId, "/title"), { body: { mediaId } }))
}

/** Ending a room that is already gone counts as done. */
export async function endMovieNightRoom(roomId: string): Promise<void> {
    try {
        await request("POST", roomPath(roomId, "/end"), { body: {} })
    } catch (error: unknown) {
        if (error instanceof MovieNightError && error.code === "room-not-found") return
        throw error
    }
}
