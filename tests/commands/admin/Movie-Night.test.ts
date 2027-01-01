import assert from "node:assert/strict"
import { afterEach, describe, it, mock } from "node:test"
import type { AutocompleteInteraction } from "discord.js"
import movieNight from "../../../src/commands/admin/Movie-Night.js"
import { movieNightDb, type MovieNight } from "../../../src/repositories/movieNightRepository.js"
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
    it("works in any server, for its own night", async () => {
        useNights({ ...openNight, guildId: "300" })
        useMovieNightApi(() => openRoom)

        assert.ok((await run("300", "links")).includes(HOST_PATH))
    })

    it("refuses everyone when Movie Night is not set up", async () => {
        useNights({ ...openNight })
        const api = useMovieNightApi(() => openRoom)
        delete process.env.MOVIE_NIGHT_BOT_TOKEN

        assert.match(await run(GUILD, "links"), /not available right now/)

        let choices: unknown
        await movieNight.autocomplete(
            {
                guildId: GUILD,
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
    /** Schedules a night. `during` runs while its notice is on its way. */
    async function schedule(during: (night: MovieNight) => void = () => undefined) {
        const night = makeNight({ noticeMessageId: null })
        useNights(night)
        useMovieNightApi(() => openRoom)
        mock.method(movieNightDb, "createNight", async () => ({ ...night }))
        const edits: { id: string; text: string }[] = []
        /** The night's status each time its notice was deleted. */
        const deletedWhile: string[] = []
        const channel = {
            isTextBased: () => true,
            isDMBased: () => false,
            permissionsFor: () => ({ has: () => true }),
            send: async () => {
                during(night)
                return {
                    id: "notice-1",
                    delete: async () => {
                        deletedWhile.push(night.status)
                    },
                }
            },
            messages: {
                edit: async (id: string, message: unknown) => {
                    edits.push({ id, text: JSON.stringify(message) })
                },
            },
        }
        const { interaction, calls } = createSlashInteraction({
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
        return { night, edits, deletedWhile, reply: messageContents(calls).join("\n") }
    }

    it("cancels the night, then removes the notice, when its id cannot be saved", async () => {
        const { deletedWhile, reply } = await schedule(() => {
            mock.method(movieNightDb, "updateNight", async () => {
                throw new Error("database is down")
            })
        })

        assert.deepEqual(deletedWhile, ["cancelled"])
        assert.match(reply, /nothing was scheduled/)
    })

    it("says so when the night opened before it could be cancelled", async () => {
        const { deletedWhile, reply } = await schedule((night) => {
            night.status = "open"
            mock.method(movieNightDb, "updateNight", async () => {
                throw new Error("database is down")
            })
        })

        assert.deepEqual(deletedWhile, ["open"])
        assert.match(reply, /#1\) had already opened/)
    })

    it("removes the unsaved notice and names the night when it cannot be cancelled", async () => {
        const { deletedWhile, reply } = await schedule(() => {
            for (const method of ["updateNight", "moveNight"] as const) {
                mock.method(movieNightDb, method, async () => {
                    throw new Error("database is down")
                })
            }
        })

        assert.deepEqual(deletedWhile, ["scheduled"])
        assert.match(reply, /#1\).*may still open.*\/movienight cancel/)
    })

    it("closes the notice when the night is cancelled while it is posting", async () => {
        const { edits } = await schedule((night) => {
            night.status = "cancelled"
        })

        assert.equal(edits[0]?.id, "notice-1")
        assert.match(edits[0]?.text ?? "", /Cancelled/)
    })

    it("keeps the night when the database cannot be read after the notice is saved", async () => {
        const { night, edits, reply } = await schedule(() => {
            mock.method(movieNightDb, "getNight", async () => {
                throw new Error("database is down")
            })
        })

        assert.deepEqual([night.status, night.noticeMessageId], ["scheduled", "notice-1"])
        assert.equal(edits.length, 0)
        assert.match(reply, /^Scheduled/)
    })
})
