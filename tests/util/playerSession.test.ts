import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Player, Track } from "lavalink-client"
import { parsePlayerSessionSnapshot } from "../../src/util/playerSessionSnapshotParse.js"
import {
    shouldClearPlayerSessionOnDestroy,
    snapshotFromPlayer,
} from "../../src/util/playerSessionPersistence.js"
import { shouldHydrateRestoredSessionFromList } from "../../src/util/restorePlayerSessions.js"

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
        requester: "user-1",
    } as unknown as Track
}

function mockPlayer(current: Track | null, tracks: Track[] = []): Player {
    return {
        guildId: "guild-1",
        voiceChannelId: "vc-1",
        textChannelId: "text-1",
        volume: 80,
        repeatMode: "off",
        paused: false,
        playing: current != null,
        queue: { current, tracks },
        get: () => undefined,
    } as unknown as Player
}

const storedRow = {
    voiceChannelId: "vc-1",
    updatedAt: new Date("2020-01-01T00:00:00Z"),
}

describe("player session", () => {
    it("snapshots a live queue and refuses an empty player", () => {
        const saved = snapshotFromPlayer(mockPlayer(mockTrack()))
        assert.equal(saved?.current?.title, "Song")
        assert.equal(snapshotFromPlayer(mockPlayer(null)), null)
    })

    it("drops a corrupt snapshot", () => {
        assert.equal(parsePlayerSessionSnapshot(null), null)
        assert.equal(parsePlayerSessionSnapshot({ version: 2 }), null)
    })

    it("does not resurrect a session cleared while restore was in flight", () => {
        assert.equal(
            shouldHydrateRestoredSessionFromList({
                evaluated: storedRow,
                latest: storedRow,
                clearEpochAtStart: 1,
                clearEpochNow: 1,
            }),
            true
        )
        assert.equal(
            shouldHydrateRestoredSessionFromList({
                evaluated: storedRow,
                latest: null,
                clearEpochAtStart: 1,
                clearEpochNow: 2,
            }),
            false
        )
    })

    it("keeps the session across a Discord disconnect and clears on an intentional destroy", () => {
        assert.equal(shouldClearPlayerSessionOnDestroy("Disconnected"), false)
        assert.equal(shouldClearPlayerSessionOnDestroy(undefined), true)
    })
})
