import assert from "node:assert/strict"
import { afterEach, describe, it, mock } from "node:test"
import { movieNightDb, type MovieNight } from "../../src/repositories/movieNightRepository.js"
import type { MovieNightRoom } from "../../src/util/movieNightClient.js"
import {
    finishNight,
    openNightNow,
    refreshAnnouncement,
    resetMovieNightSchedulerForTests,
    sweepMovieNights,
} from "../../src/util/movieNightScheduler.js"
import { createBotClientFake } from "../test-support/commandFakes.js"
import {
    HOST_PATH,
    makeNight,
    openRoom,
    refusal,
    resetMovieNightFakes,
    useMovieNightApi,
    useNights,
} from "../test-support/movieNightFakes.js"

const MINUTE = 60_000

afterEach(() => {
    resetMovieNightFakes()
    resetMovieNightSchedulerForTests()
})

type DiscordOptions = {
    dmsBlocked?: boolean
    /** Runs while a message is on its way, to act as another admin. */
    during?: (what: "dm" | "post" | "edit") => Promise<void> | void
}

function discord(options: DiscordOptions = {}) {
    const dms: { userId: string; text: string }[] = []
    const posts: string[] = []
    const edits: { id: string; text: string }[] = []
    const channel = {
        isTextBased: () => true,
        isDMBased: () => false,
        send: async (message: unknown) => {
            posts.push(JSON.stringify(message))
            await options.during?.("post")
            return { id: `post-${posts.length}` }
        },
        messages: {
            edit: async (id: string, message: unknown) => {
                edits.push({ id, text: JSON.stringify(message) })
                await options.during?.("edit")
            },
        },
    }
    const client = createBotClientFake({
        extra: {
            channels: { fetch: async () => channel },
            users: {
                send: async (userId: string, message: { content: string }) => {
                    if (options.dmsBlocked) throw new Error("Cannot send messages to this user")
                    dms.push({ userId, text: message.content })
                    await options.during?.("dm")
                },
            },
        },
    })
    return { client, dms, posts, edits }
}

function down(): never {
    throw new Error("connect ECONNREFUSED")
}

describe("movie night sweep", () => {
    it("opens a due night once, paused, with the host link only in the DM", async () => {
        const [night] = useNights(makeNight())
        const calls = useMovieNightApi(() => openRoom)
        const { client, dms, posts } = discord()

        await sweepMovieNights(client, MINUTE)
        await sweepMovieNights(client, 2 * MINUTE)

        assert.equal(night?.status, "open")
        const created = calls.filter((call) => call.method === "POST")
        assert.deepEqual(
            created.map((call) => call.body),
            [{ title: "Friday", startPaused: true, ref: "dimbybot:1", mediaId: "film" }]
        )
        assert.equal(dms.length, 1)
        assert.ok(dms[0]?.text.includes(HOST_PATH))
        assert.equal(posts.length, 1)
        assert.ok(posts[0]?.includes("https://movies.test/join#code=ABCD-2345"))
        assert.ok(!posts[0]?.includes(HOST_PATH))
    })

    it("ends the new room when the night was cancelled meanwhile", async () => {
        const [night] = useNights(makeNight())
        const calls = useMovieNightApi(() => {
            if (night?.status === "scheduled") night.status = "cancelled"
            return openRoom
        })
        const { client, dms, posts } = discord()

        await sweepMovieNights(client, MINUTE)

        assert.equal(night?.status, "cancelled")
        assert.equal(calls.at(-1)?.path, "rooms/room-1/end")
        assert.deepEqual([dms.length, posts.length], [0, 0])
    })

    it("keeps trying for 15 minutes, then fails and tells the creator", async () => {
        const [night] = useNights(makeNight())
        useMovieNightApi(() => refusal("room-cap", 409))
        const { client, dms, edits } = discord()

        await sweepMovieNights(client, MINUTE)
        await sweepMovieNights(client, 15 * MINUTE)
        assert.equal(night?.status, "scheduled")
        await sweepMovieNights(client, 16 * MINUTE)

        assert.equal(night?.status, "failed")
        assert.match(dms[0]?.text ?? "", /in use/)
        assert.equal(edits[0]?.id, "notice")
    })

    it("opens up to 30 minutes late, and not after that", async () => {
        const nights = useNights(
            makeNight({ id: 1, startsAt: new Date(0) }),
            makeNight({ id: 2, startsAt: new Date(2 * MINUTE) })
        )
        const calls = useMovieNightApi(() => openRoom)

        await sweepMovieNights(discord().client, 31 * MINUTE)

        assert.deepEqual(
            nights.map((night) => night.status),
            ["failed", "open"]
        )
        assert.equal(calls.filter((call) => call.path === "rooms").length, 1)
    })

    it("opens without the film when it has left the library", async () => {
        const [night] = useNights(makeNight())
        useMovieNightApi((call) => (call.body?.mediaId ? refusal("media-not-found") : openRoom))
        const { client, dms } = discord()

        await sweepMovieNights(client, MINUTE)

        assert.deepEqual([night?.status, night?.mediaId], ["open", null])
        assert.match(dms[0]?.text ?? "", /Choose another/)
    })

    it("pings a host who blocks DMs without posting or logging the host link", async () => {
        useNights(makeNight())
        useMovieNightApi(() => openRoom)
        const { client, posts } = discord({ dmsBlocked: true })

        await sweepMovieNights(client, MINUTE)

        assert.ok(posts.at(-1)?.includes("<@900>"))
        assert.ok(!posts.join().includes(HOST_PATH))
        assert.ok(!JSON.stringify(client.logs).includes(HOST_PATH))
    })

    it("ends a night only when its room is gone", async () => {
        const [night] = useNights(
            makeNight({ status: "open", roomId: "room-1", announcementMessageId: "post" })
        )
        let answer: Parameters<typeof useMovieNightApi>[0] = down
        useMovieNightApi((call) => answer(call))
        const { client, edits } = discord()

        await sweepMovieNights(client, MINUTE)
        answer = () => refusal("off")
        await sweepMovieNights(client, MINUTE)
        assert.equal(night?.status, "open")

        answer = () => refusal("room-not-found")
        await sweepMovieNights(client, MINUTE)
        assert.equal(night?.status, "ended")
        assert.equal(edits[0]?.id, "post")
        assert.ok(!edits[0]?.text.includes("join#"))
    })
})

describe("movie nights that close while the bot is posting", () => {
    it("does not announce a night that ended while its hosts were messaged", async () => {
        const [night] = useNights(makeNight())
        useMovieNightApi(() => openRoom)
        const { client, posts } = discord({
            during: () => {
                if (night) night.status = "ended"
            },
        })

        await sweepMovieNights(client, MINUTE)

        assert.equal(posts.length, 0)
    })

    it("takes down an announcement whose night ended before its id was saved", async () => {
        const [night] = useNights(makeNight())
        useMovieNightApi(() => openRoom)
        const fake = discord({
            during: async (what) => {
                if (what === "post") await finishNight(fake.client, { ...night } as MovieNight)
            },
        })

        await sweepMovieNights(fake.client, MINUTE)

        assert.equal(night?.status, "ended")
        assert.equal(fake.edits.at(-1)?.id, "post-1")
        assert.match(fake.edits.at(-1)?.text ?? "", /has ended/)
    })

    it("closes an announcement posted after the night was read, without reading again", async () => {
        const stale = makeNight({ status: "open", roomId: "room-1" })
        useNights({ ...stale, announcementMessageId: "post" })
        useMovieNightApi(() => openRoom)
        mock.method(movieNightDb, "getNight", async () => {
            throw new Error("database is down")
        })
        const { client, edits } = discord()

        await finishNight(client, stale)

        assert.equal(edits[0]?.id, "post")
    })

    const { room } = openRoom.body as { room: MovieNightRoom }
    const announced = makeNight({
        status: "open",
        roomId: "room-1",
        announcementMessageId: "post",
    })

    it("does not leave a live link when a film change overlaps the end", async () => {
        useNights({ ...announced })
        useMovieNightApi(() => openRoom)
        const { client, edits } = discord()
        let ending: Promise<void> | undefined
        // The night ends after the film change has seen it open, and before its edit.
        mock.method(movieNightDb, "getSettings", async (): Promise<null> => {
            ending = finishNight(client, announced)
            await new Promise((resolve) => setImmediate(resolve))
            return null
        })

        await refreshAnnouncement(client, announced.id, room)
        await ending

        assert.match(edits.at(-1)?.text ?? "", /has ended/)
    })

    it("leaves the post alone when a film change cannot read the night", async () => {
        useNights({ ...announced, status: "ended" })
        useMovieNightApi(() => openRoom)
        mock.method(movieNightDb, "getNight", async () => {
            throw new Error("database is down")
        })
        const { client, edits } = discord()

        await refreshAnnouncement(client, announced.id, room)

        assert.equal(edits.length, 0)
    })

    it("ends the room when the opened night cannot be saved", async () => {
        useNights(makeNight())
        const calls = useMovieNightApi(() => openRoom)
        mock.method(movieNightDb, "moveNight", async () => {
            throw new Error("database is down")
        })

        await assert.rejects(openNightNow(discord().client, 1), /database is down/)

        assert.equal(calls.at(-1)?.path, "rooms/room-1/end")
    })
})
