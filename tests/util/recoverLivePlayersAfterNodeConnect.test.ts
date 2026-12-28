import assert from "node:assert/strict"
import { afterEach, describe, it } from "node:test"
import type { Track } from "lavalink-client"
import type BotClient from "../../src/lib/BotClient.js"
import {
    guildIdsWithLiveQueue,
    noteLavalinkNodeReady,
    recoverLivePlayersAfterUnresumedNodeConnect,
    resetLavalinkNodeReadyStateForTests,
} from "../../src/util/recoverLivePlayersAfterNodeConnect.js"

type Listener = (...args: unknown[]) => void

function mockTrack(): Track {
    return {
        encoded: "enc",
        info: {
            title: "Song",
            author: "Artist",
            uri: "https://example.com/t",
            duration: 1000,
            isStream: false,
            identifier: "id",
            isSeekable: true,
            sourceName: "http",
            artworkUrl: null,
            isrc: null,
        },
    } as unknown as Track
}

function createHarness(opts?: { playing?: boolean; resumed?: boolean }) {
    const listeners = new Map<string, Listener[]>()
    const player = {
        guildId: "guild-1",
        voiceChannelId: "vc-1",
        connected: true,
        playing: opts?.playing ?? false,
        paused: false,
        node: { id: "main" },
        queue: { current: mockTrack(), tracks: [] as Track[] },
        connectCalls: 0,
        playCalls: 0,
        async connect() {
            player.connectCalls += 1
            player.connected = true
            for (const listener of listeners.get("playerUpdate") ?? []) {
                listener({}, player)
            }
        },
        async play() {
            player.playCalls += 1
            player.playing = true
        },
        async pause() {
            player.paused = true
            player.playing = false
        },
    }

    const voiceChannel = {
        id: "vc-1",
        isVoiceBased: () => true,
    }
    const guild = {
        channels: {
            cache: { get: () => voiceChannel },
            fetch: async () => voiceChannel,
        },
    }
    const client = {
        debug() {},
        warn() {},
        error() {},
        info() {},
        child() {
            return client
        },
        guilds: {
            cache: { get: () => guild },
            fetch: async () => guild,
        },
        lavalink: {
            players: new Map([["guild-1", player]]),
            getPlayer: (guildId: string) => (guildId === "guild-1" ? player : undefined),
            on(event: string, listener: Listener) {
                const list = listeners.get(event) ?? []
                list.push(listener)
                listeners.set(event, list)
            },
            off(event: string, listener: Listener) {
                listeners.set(
                    event,
                    (listeners.get(event) ?? []).filter((entry) => entry !== listener)
                )
            },
            nodeManager: {
                nodes: new Map([["main", { id: "main", connected: true }]]),
            },
        },
    }

    noteLavalinkNodeReady("main", opts?.resumed ?? false)
    return { client: client as unknown as BotClient, player }
}

describe("recoverLivePlayersAfterUnresumedNodeConnect", () => {
    afterEach(() => {
        resetLavalinkNodeReadyStateForTests()
    })

    it("reconnects and plays a live queue after an unresumed Lavalink reconnect", async () => {
        const { client, player } = createHarness({ playing: false, resumed: false })
        await recoverLivePlayersAfterUnresumedNodeConnect(client, guildIdsWithLiveQueue(client))
        assert.equal(player.connectCalls, 1)
        assert.equal(player.playCalls, 1)
        assert.equal(player.playing, true)
    })

    it("leaves a resumed Lavalink session playing on the node", async () => {
        const { client, player } = createHarness({ playing: false, resumed: true })
        await recoverLivePlayersAfterUnresumedNodeConnect(client, guildIdsWithLiveQueue(client))
        assert.equal(player.connectCalls, 0)
        assert.equal(player.playCalls, 0)
    })

    it("does not restart a player that is already playing", async () => {
        const { client, player } = createHarness({ playing: true, resumed: false })
        await recoverLivePlayersAfterUnresumedNodeConnect(client, guildIdsWithLiveQueue(client))
        assert.equal(player.connectCalls, 0)
        assert.equal(player.playCalls, 0)
    })

    it("does not touch a queue that restore created after connect", async () => {
        const { client, player } = createHarness({ playing: false, resumed: false })
        // First boot: no live queue existed when Lavalink connected.
        await recoverLivePlayersAfterUnresumedNodeConnect(client, new Set())
        assert.equal(player.connectCalls, 0)
        assert.equal(player.playCalls, 0)
    })
})
