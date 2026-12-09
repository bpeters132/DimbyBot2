import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Player, Track } from "lavalink-client"
import type {
    CompanionFetch,
    CompanionPlaybackConfig,
} from "../../src/util/youtubeCompanionPlayback.js"
import { isCompanionResolvedTrack } from "../../src/util/youtubeCompanionPlayback.js"
import {
    ensurePrefetchWindow,
    PREFETCH_UPCOMING_COUNT,
    queueMetadataTrackFromFields,
} from "../../src/util/youtubePlaybackWindow.js"

const VIDEO_A = "dQw4w9WgXcQ"
const VIDEO_B = "abcdefghijk"
const VIDEO_C = "lmnopqrstuv"
const VIDEO_D = "wxyzABCDEFG"
const COMPANION_ORIGIN = "http://invidious-companion:8282"

function youtubeTrack(videoId: string): Track {
    return {
        encoded: `yt-${videoId}`,
        info: {
            title: videoId,
            author: "Artist",
            uri: `https://www.youtube.com/watch?v=${videoId}`,
            duration: 1000,
            isStream: false,
            identifier: videoId,
            isSeekable: true,
            sourceName: "youtube",
            artworkUrl: null,
            isrc: null,
        },
        requester: "user-1",
    } as unknown as Track
}

function companionOkFetch(): CompanionFetch {
    return async (url, init) => {
        if (init?.method === "POST") {
            return new Response(
                JSON.stringify({
                    playabilityStatus: { status: "OK" },
                    streamingData: {
                        adaptiveFormats: [{ itag: 251, mimeType: "audio/webm; codecs=opus" }],
                    },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            )
        }
        const id = new URL(url).searchParams.get("id") ?? VIDEO_A
        return new Response(null, {
            status: 302,
            headers: { Location: `/companion/videoplayback?id=${id}` },
        })
    }
}

function configWithFetch(fetchImpl: CompanionFetch): CompanionPlaybackConfig {
    return {
        origin: COMPANION_ORIGIN,
        secretKey: "changemechangeme",
        fetchImpl,
        sleep: async () => undefined,
    }
}

function mockWindowPlayer(guildId: string, upcoming: Track[], current: Track | null): Player {
    const tracks = [...upcoming]
    let currentRef = current
    return {
        guildId,
        playing: Boolean(current),
        queue: {
            get current() {
                return currentRef
            },
            set current(value: Track | null) {
                currentRef = value
            },
            tracks,
            add(items: Track | Track[]) {
                const list = Array.isArray(items) ? items : [items]
                tracks.push(...list)
            },
            async splice(start: number, deleteCount: number, ...insert: Track[]) {
                return tracks.splice(start, deleteCount, ...insert.flat())
            },
        },
        search: async (query: string) => {
            const id = (() => {
                try {
                    return new URL(query).searchParams.get("id") ?? "http"
                } catch {
                    return "http"
                }
            })()
            return {
                tracks: [
                    {
                        encoded: `http-enc-${id}`,
                        info: {
                            title: "http",
                            author: "http",
                            uri: query,
                            duration: 1,
                            isStream: false,
                            identifier: id,
                            isSeekable: true,
                            sourceName: "http",
                            artworkUrl: null,
                            isrc: null,
                        },
                    } as unknown as Track,
                ],
            }
        },
        async play() {
            return undefined
        },
    } as unknown as Player
}

describe("youtube playback window", () => {
    it("builds queue metadata and denies a private host", () => {
        const yt = queueMetadataTrackFromFields({
            title: "Rick",
            author: "Astley",
            uri: `https://www.youtube.com/watch?v=${VIDEO_A}`,
            duration: 213000,
        })
        assert.equal(yt?.info.identifier, VIDEO_A)
        assert.equal(
            queueMetadataTrackFromFields({
                title: "x",
                author: "y",
                uri: "http://10.0.0.5/a.mp3",
                duration: 1,
            }),
            null
        )
    })

    it("prepares the current track and the next two upcoming tracks only", async () => {
        assert.equal(PREFETCH_UPCOMING_COUNT, 2)
        const player = mockWindowPlayer(
            "g-window",
            [youtubeTrack(VIDEO_B), youtubeTrack(VIDEO_C), youtubeTrack(VIDEO_D)],
            youtubeTrack(VIDEO_A)
        )
        const result = await ensurePrefetchWindow(
            () => player,
            "g-window",
            configWithFetch(companionOkFetch())
        )
        assert.equal(result, "ok")
        assert.equal(isCompanionResolvedTrack(player.queue.current as Track), true)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[1] as Track), true)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[2] as Track), false)
    })
})
