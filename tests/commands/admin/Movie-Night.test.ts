import assert from "node:assert/strict"
import { afterEach, describe, it, mock } from "node:test"
import type { AutocompleteInteraction } from "discord.js"
import movieNight from "../../../src/commands/admin/Movie-Night.js"
import { movieNightDb } from "../../../src/repositories/movieNightRepository.js"
import {
    createBotClientFake,
    createSlashInteraction,
    messageContents,
} from "../../test-support/commandFakes.js"
import {
    GUILD,
    HOST_PATH,
    makeNight,
    openRoom,
    resetMovieNightFakes,
    useMovieNightApi,
    useNights,
} from "../../test-support/movieNightFakes.js"

afterEach(resetMovieNightFakes)

const openNight = makeNight({ status: "open", roomId: "room-1", announcementMessageId: null })

async function run(guildId: string, subcommand: string, options: Record<string, unknown> = {}) {
    const { interaction, calls } = createSlashInteraction({
        guild: { id: guildId },
        subcommand,
        options,
    })
    await movieNight.execute(interaction, createBotClientFake())
    return messageContents(calls).join("\n")
}

describe("/movienight access", () => {
    it("refuses a server that is not on the list", async () => {
        useNights({ ...openNight, guildId: "300" })
        const api = useMovieNightApi(() => openRoom)

        assert.match(await run("300", "links"), /not available in this server/)

        let choices: unknown
        await movieNight.autocomplete(
            {
                guildId: "300",
                options: { getFocused: () => ({ name: "title", value: "heat" }) },
                respond: async (given: unknown) => {
                    choices = given
                },
            } as unknown as AutocompleteInteraction,
            createBotClientFake()
        )
        assert.deepEqual(choices, [])
        assert.equal(api.length, 0)
    })

    it("refuses every server when the list is empty", async () => {
        useNights({ ...openNight })
        const api = useMovieNightApi(() => openRoom)
        process.env.MOVIE_NIGHT_GUILD_IDS = ""

        assert.match(await run(GUILD, "links"), /not available in this server/)
        assert.equal(api.length, 0)
    })

    it("does not reach another server's night", async () => {
        const [night] = useNights({ ...openNight })
        const api = useMovieNightApi(() => openRoom)

        for (const subcommand of ["links", "play", "pause", "skip", "end"]) {
            assert.match(await run("200", subcommand, { night: "1" }), /no open movie night/)
        }
        assert.equal(api.length, 0)
        assert.equal(night?.status, "open")
    })

    it("shows the host link and controls the room for the night's own server", async () => {
        const [night] = useNights({ ...openNight })
        const api = useMovieNightApi(() => openRoom)

        assert.ok((await run(GUILD, "links")).includes(HOST_PATH))
        await run(GUILD, "skip")
        await run(GUILD, "end", { night: "1" })
        assert.deepEqual(
            api.map((call) => `${call.method} ${call.path}`),
            ["GET rooms/room-1", "POST rooms/room-1/next", "POST rooms/room-1/end"]
        )
        assert.equal(night?.status, "ended")
    })
})

describe("/movienight schedule", () => {
    it("closes the notice when the night is cancelled while it is posting", async () => {
        const night = makeNight({ noticeMessageId: null })
        useNights(night)
        useMovieNightApi(() => openRoom)
        mock.method(movieNightDb, "createNight", async () => ({ ...night }))
        const edits: { id: string; text: string }[] = []
        const channel = {
            isTextBased: () => true,
            isDMBased: () => false,
            permissionsFor: () => ({ has: () => true }),
            send: async () => {
                night.status = "cancelled"
                return { id: "notice-1" }
            },
            messages: {
                edit: async (id: string, message: unknown) => {
                    edits.push({ id, text: JSON.stringify(message) })
                },
            },
        }
        const { interaction } = createSlashInteraction({
            guild: { id: GUILD },
            subcommand: "schedule",
            options: { date: "2099-01-01", time: "20:00" },
        })

        await movieNight.execute(
            interaction,
            createBotClientFake({
                extra: { user: { id: "1" }, channels: { fetch: async () => channel } },
            })
        )

        assert.equal(edits[0]?.id, "notice-1")
        assert.match(edits[0]?.text ?? "", /Cancelled/)
    })
})
