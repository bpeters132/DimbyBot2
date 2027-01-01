import { mock } from "node:test"
import { movieNightDb, type MovieNight } from "../../src/repositories/movieNightRepository.js"

export const GUILD = "100"
export const HOST_PATH = "/join#host-secret"

const ENV = {
    MOVIE_NIGHT_PUBLIC_URL: "https://movies.test",
    MOVIE_NIGHT_BOT_TOKEN: "test-token",
    MOVIE_NIGHT_GUILD_IDS: `${GUILD}, 200`,
}

export function makeNight(changes: Partial<MovieNight> = {}): MovieNight {
    return {
        id: 1,
        guildId: GUILD,
        channelId: "500",
        name: "Friday",
        mediaId: "film",
        mediaLabel: "Heat (1995)",
        startsAt: new Date(0),
        createdBy: "900",
        hostUserIds: ["900"],
        status: "scheduled",
        roomId: null,
        noticeMessageId: "notice",
        announcementMessageId: null,
        createdAt: new Date(0),
        ...changes,
    }
}

/** Replaces the database with these rows. Undo with `mock.restoreAll()`. */
export function useNights(...nights: MovieNight[]): MovieNight[] {
    const find = (id: number) => nights.find((night) => night.id === id)
    mock.method(movieNightDb, "getSettings", async (guildId: string) => ({
        guildId,
        channelId: "500",
        timeZone: "UTC",
        mentionRoleId: "700",
    }))
    // Copies, like the real rows: a caller must not see later changes.
    mock.method(movieNightDb, "getNight", async (id: number) => {
        const night = find(id)
        return night ? { ...night } : null
    })
    mock.method(movieNightDb, "listForGuild", async (guildId: string, statuses: string[]) =>
        nights
            .filter((night) => night.guildId === guildId && statuses.includes(night.status))
            .map((night) => ({ ...night }))
    )
    mock.method(movieNightDb, "listDue", async (now: Date) =>
        nights
            .filter((night) => night.status === "scheduled" && night.startsAt <= now)
            .map((night) => ({ ...night }))
    )
    mock.method(movieNightDb, "listOpen", async () =>
        nights.filter((night) => night.status === "open").map((night) => ({ ...night }))
    )
    mock.method(movieNightDb, "updateNight", async (id: number, changes: Partial<MovieNight>) => {
        Object.assign(find(id) ?? {}, changes)
    })
    mock.method(
        movieNightDb,
        "moveNight",
        async (
            id: number,
            from: string,
            to: MovieNight["status"],
            changes: Partial<MovieNight> = {}
        ) => {
            const night = find(id)
            if (night?.status !== from) return false
            Object.assign(night, changes, { status: to })
            return true
        }
    )
    return nights
}

export type ApiCall = { method: string; path: string; body: Record<string, unknown> | null }
type ApiReply = { status: number; body: unknown }

export const openRoom: ApiReply = {
    status: 200,
    body: {
        room: {
            roomId: "room-1",
            name: "Friday",
            currentTitle: "Heat (1995)",
            awaitingSelection: false,
            playing: false,
            viewerCount: 0,
            viewerPath: "/join#code=ABCD-2345",
            hostPath: HOST_PATH,
            roomCode: "ABCD-2345",
        },
    },
}

export function refusal(code: string, status = 404): ApiReply {
    return { status, body: { code, error: code } }
}

/** Answers for Almighty Movie Night. Throw from `answer` to act as if it is down. */
export function useMovieNightApi(answer: (call: ApiCall) => ApiReply): ApiCall[] {
    Object.assign(process.env, ENV)
    const calls: ApiCall[] = []
    mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
        const call: ApiCall = {
            method: init.method ?? "GET",
            path: url.pathname.replace("/api/bot/", ""),
            body:
                typeof init.body === "string"
                    ? (JSON.parse(init.body) as Record<string, unknown>)
                    : null,
        }
        calls.push(call)
        const reply = answer(call)
        return Response.json(reply.body, { status: reply.status })
    })
    return calls
}

export function resetMovieNightFakes(): void {
    mock.restoreAll()
    for (const key of Object.keys(ENV)) delete process.env[key]
}
