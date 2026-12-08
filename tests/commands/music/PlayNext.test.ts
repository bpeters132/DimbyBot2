import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { setPlayerSessionPersistenceDbForTests } from "../../../src/util/playerSessionPersistence.js"
import {
    createBotClientFake,
    createSlashInteraction,
    messageContents,
    type FakeBotClient,
    type FakeInteractionInput,
} from "../../test-support/commandFakes.js"
import playNext from "../../../src/commands/music/PlayNext.js"
import { setUserMediaAddressLookupForTests } from "../../../src/util/userMediaUrl.js"

const publicMediaLookup = async () => ["1.1.1.1"]

setPlayerSessionPersistenceDbForTests({
    upsertPlayerSession: async () => undefined,
    deletePlayerSession: async () => undefined,
})

function botVoiceGuild(channelId: string | null) {
    return {
        id: "guild-1",
        members: {
            fetchMe: async () => ({
                voice: { channel: channelId ? { id: channelId } : null },
            }),
        },
    } as { id: string }
}

function trackResult(loadType = "track", tracks: unknown[] = [sampleTrack()]) {
    return { loadType, tracks }
}

function sampleTrack() {
    return {
        encoded: "enc-song",
        info: {
            title: "Song",
            uri: "https://example.com/song",
            author: "Artist",
            sourceName: "http",
            identifier: "song",
        },
    }
}

function searchablePlayer(
    search: (query: string) => Promise<unknown>,
    opts: { playing?: boolean } = {}
) {
    return {
        guildId: "guild-1",
        voiceChannelId: "voice-1",
        // Default playing: play-next while a track is active (front-insert only).
        playing: opts.playing ?? true,
        get: () => undefined,
        search,
        queue: {
            tracks: [] as unknown[],
            current: opts.playing === false ? null : sampleTrack(),
            add: async () => undefined,
        },
        play: async () => undefined,
    }
}

function putPlayer(client: FakeBotClient, player: unknown) {
    ;(client.lavalink.players as unknown as Map<string, unknown>).set("guild-1", player)
}

async function executePlayNext(
    input: FakeInteractionInput = {},
    prepare?: (client: FakeBotClient) => void
) {
    const { interaction, calls } = createSlashInteraction({
        ...input,
        options: { query: "song", ...input.options },
    })
    const client = createBotClientFake()
    prepare?.(client)
    await playNext.execute(interaction, client)
    return calls
}

describe("playnext replies", () => {
    it("tells you to use the command in a server", async () => {
        const calls = await executePlayNext({ guild: null })
        assert.deepEqual(messageContents(calls), ["Use this command in a server."])
    })

    it("tells you when your member profile cannot be resolved", async () => {
        const calls = await executePlayNext({ inCachedGuild: false })
        assert.deepEqual(messageContents(calls), [
            "Could not resolve your member profile. Try again.",
        ])
    })

    it("tells you to join a voice channel", async () => {
        const calls = await executePlayNext({ member: { voice: { channel: null } } })
        assert.deepEqual(messageContents(calls), ["Join a voice channel first!"])
    })

    it("rejects a private media URL", async () => {
        const calls = await executePlayNext({
            options: { query: "http://localhost/secret.mp3" },
        })
        assert.deepEqual(messageContents(calls), ["That URL isn't allowed."])
    })

    it("rejects a local filesystem path query", async () => {
        const calls = await executePlayNext({
            options: { query: "local:/app/downloads/999888777666555444_abcd_song.wav" },
        })
        assert.deepEqual(messageContents(calls), ["That local file path isn't allowed."])
    })

    it("tells you when the guild has no player", async () => {
        const calls = await executePlayNext()
        assert.deepEqual(messageContents(calls), ["No player found for this guild."])
    })

    it("denies playnext when you are not in the bot voice channel", async () => {
        const player = searchablePlayer(async () => trackResult())
        const calls = await executePlayNext({ guild: botVoiceGuild("voice-2") }, (client) => {
            putPlayer(client, player)
        })
        assert.deepEqual(messageContents(calls), [
            "You must be in the same voice channel as the bot to use this command.",
        ])
    })

    it("tells you when the player was replaced", async () => {
        const player = searchablePlayer(async () => trackResult())
        const calls = await executePlayNext({ guild: botVoiceGuild("voice-1") }, (client) => {
            let reads = 0
            putPlayer(client, player)
            const lavalink = client.lavalink as unknown as {
                getPlayer: (guildId: string) => unknown
            }
            lavalink.getPlayer = () => {
                reads += 1
                return reads === 1 ? player : { id: "successor" }
            }
        })
        assert.deepEqual(messageContents(calls), ["The player was replaced. Try again."])
    })

    it("tells you when search throws", async () => {
        const player = searchablePlayer(async () => {
            throw new Error("lavalink down")
        })
        const calls = await executePlayNext({ guild: botVoiceGuild("voice-1") }, (client) => {
            putPlayer(client, player)
        })
        assert.deepEqual(messageContents(calls), ["Search failed. Try again in a moment."])
    })

    it("tells you when search returns no tracks", async () => {
        const player = searchablePlayer(async () => trackResult("track", []))
        const calls = await executePlayNext({ guild: botVoiceGuild("voice-1") }, (client) => {
            putPlayer(client, player)
        })
        assert.deepEqual(messageContents(calls), ["No tracks found or an error occurred."])
    })

    it("refuses playlists", async () => {
        const player = searchablePlayer(async () => trackResult("playlist", [sampleTrack()]))
        const calls = await executePlayNext({ guild: botVoiceGuild("voice-1") }, (client) => {
            putPlayer(client, player)
        })
        assert.deepEqual(messageContents(calls), ["Playlists are not supported for this command."])
    })

    it("tells you when the player stops before enqueue", async () => {
        const player = searchablePlayer(async () => trackResult())
        const calls = await executePlayNext({ guild: botVoiceGuild("voice-1") }, (client) => {
            let reads = 0
            putPlayer(client, player)
            const lavalink = client.lavalink as unknown as {
                getPlayer: (guildId: string) => unknown
            }
            lavalink.getPlayer = () => {
                reads += 1
                return reads < 3 ? player : undefined
            }
        })
        assert.deepEqual(messageContents(calls), [
            "The player stopped before the track could be queued. Try again.",
        ])
    })

    it("confirms the track was added to the top of the queue", async () => {
        const player = searchablePlayer(async () => trackResult())
        const calls = await executePlayNext({ guild: botVoiceGuild("voice-1") }, (client) => {
            putPlayer(client, player)
        })
        assert.deepEqual(messageContents(calls), [
            "Added [Song](https://example.com/song) to the top of the queue.",
        ])
    })

    it("searches a non-URL query without a redirect preflight", async () => {
        const queries: string[] = []
        let fetched = false
        const previousFetch = globalThis.fetch
        globalThis.fetch = (async () => {
            fetched = true
            return new Response(null, { status: 200 })
        }) as typeof fetch
        const player = searchablePlayer(async (query: string) => {
            queries.push(query)
            return trackResult()
        })
        try {
            const calls = await executePlayNext(
                {
                    guild: botVoiceGuild("voice-1"),
                    options: { query: "never gonna give you up" },
                },
                (client) => {
                    putPlayer(client, player)
                }
            )
            assert.equal(fetched, false)
            assert.deepEqual(queries, ["never gonna give you up"])
            assert.deepEqual(messageContents(calls), [
                "Added [Song](https://example.com/song) to the top of the queue.",
            ])
        } finally {
            globalThis.fetch = previousFetch
        }
    })

    it("refuses a public URL that redirects to a private host without searching", async () => {
        const cases = [
            {
                start: "https://evil.example/loopback",
                location: "http://127.0.0.1/latest/meta-data/",
            },
            {
                start: "https://evil.example/docker",
                location: "http://postgres-db:5432/",
            },
            {
                start: "https://evil.example/imds",
                location: "http://169.254.169.254/latest/meta-data/",
            },
        ]
        for (const { start, location } of cases) {
            const queries: string[] = []
            const player = searchablePlayer(async (query: string) => {
                queries.push(query)
                return trackResult()
            })
            const fetchMock = installUserMediaFetch({
                [start]: { status: 302, location },
            })
            try {
                const calls = await executePlayNext(
                    { guild: botVoiceGuild("voice-1"), options: { query: start } },
                    (client) => {
                        putPlayer(client, player)
                    }
                )
                assert.deepEqual(queries, [], location)
                assert.deepEqual(fetchMock.requested, [start])
                assert.deepEqual(messageContents(calls), ["That URL isn't allowed."])
            } finally {
                fetchMock.restore()
            }
        }
    })

    it("searches the public URL a redirect resolves to", async () => {
        const queries: string[] = []
        const finalUrl = "https://cdn.example/a.mp3"
        const player = searchablePlayer(async (query: string) => {
            queries.push(query)
            return trackResult("track", [trackWithUri(finalUrl)])
        })
        const fetchMock = installUserMediaFetch({
            "https://evil.example/start": { status: 302, location: finalUrl },
            [finalUrl]: { status: 200 },
        })
        try {
            const calls = await executePlayNext(
                {
                    guild: botVoiceGuild("voice-1"),
                    options: { query: "https://evil.example/start" },
                },
                (client) => {
                    putPlayer(client, player)
                }
            )
            assert.deepEqual(queries, [finalUrl])
            assert.deepEqual(fetchMock.requested, ["https://evil.example/start", finalUrl])
            assert.deepEqual(messageContents(calls), [
                `Added [Song](${finalUrl}) to the top of the queue.`,
            ])
        } finally {
            fetchMock.restore()
        }
    })

    it("refuses a search result whose URI is a blocked user-media URL", async () => {
        const queries: string[] = []
        let added = false
        const mediaUrl = "https://cdn.example/a.mp3"
        const player = searchablePlayer(async (query: string) => {
            queries.push(query)
            return trackResult("track", [trackWithUri("http://127.0.0.1/secret.mp3", "Secret")])
        })
        player.queue.add = async () => {
            added = true
        }
        const fetchMock = installUserMediaFetch({
            [mediaUrl]: { status: 200 },
        })
        try {
            const calls = await executePlayNext(
                { guild: botVoiceGuild("voice-1"), options: { query: mediaUrl } },
                (client) => {
                    putPlayer(client, player)
                }
            )
            assert.deepEqual(queries, [mediaUrl])
            assert.equal(added, false)
            assert.deepEqual(messageContents(calls), ["That URL isn't allowed."])
        } finally {
            fetchMock.restore()
        }
    })
})

function trackWithUri(uri: string, title = "Song") {
    return {
        encoded: "enc-song",
        info: {
            title,
            uri,
            author: "Artist",
            sourceName: "http",
            identifier: uri,
        },
    }
}

function userMediaFetchUrl(input: Parameters<typeof fetch>[0]): string {
    if (typeof input === "string") return input
    if (input instanceof URL) return input.toString()
    return input.url
}

function installUserMediaFetch(routes: Record<string, { status: number; location?: string }>): {
    requested: string[]
    restore: () => void
} {
    const requested: string[] = []
    const previousFetch = globalThis.fetch
    setUserMediaAddressLookupForTests(publicMediaLookup)
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
        const url = userMediaFetchUrl(input)
        requested.push(url)
        const route = routes[url]
        if (!route) {
            throw new Error(`unexpected fetch ${url}`)
        }
        return new Response(null, {
            status: route.status,
            headers: route.location ? { location: route.location } : undefined,
        })
    }) as typeof fetch
    return {
        requested,
        restore() {
            setUserMediaAddressLookupForTests(null)
            globalThis.fetch = previousFetch
        },
    }
}
