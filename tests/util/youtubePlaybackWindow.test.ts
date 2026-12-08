import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Player, Track } from "lavalink-client"
import type {
    CompanionFetch,
    CompanionPlaybackConfig,
} from "../../src/util/youtubeCompanionPlayback.js"
import { skipCurrentTrack } from "../../src/util/skipCurrentTrack.js"
import {
    demoteCompanionResolvedTrack,
    ensureCurrentPlayable,
    ensurePrefetchWindow,
    ensureUpcomingHeadPlayable,
    isCompanionRetryUsed,
    isPermanentYoutubePlaybackFailure,
    isPlaylistLoadType,
    isYoutubePlaybackReady,
    markCompanionRetryUsed,
    PREFETCH_UPCOMING_COUNT,
    queueMetadataTrackFromFields,
    queueTrackIdentity,
    companionRetryApplyMissedFailedTrack,
    retryCompanionPlaybackOnce,
} from "../../src/util/youtubePlaybackWindow.js"
import { isCompanionResolvedTrack } from "../../src/util/youtubeCompanionPlayback.js"
import { setUserMediaAddressLookupForTests } from "../../src/util/userMediaUrl.js"

const publicMediaLookup = async () => ["1.1.1.1"]

const VIDEO_A = "dQw4w9WgXcQ"
const VIDEO_B = "abcdefghijk"
const VIDEO_C = "lmnopqrstuv"
const VIDEO_D = "wxyzABCDEFG"
const COMPANION_ORIGIN = "http://invidious-companion:8282"

function youtubeTrack(videoId: string, title = videoId): Track {
    return {
        encoded: `yt-${videoId}`,
        info: {
            title,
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

function httpReadyTrack(id: string): Track {
    return {
        encoded: `http-${id}`,
        info: {
            title: id,
            author: "Artist",
            uri: `https://soundcloud.com/${id}`,
            duration: 1000,
            isStream: false,
            identifier: id,
            isSeekable: true,
            sourceName: "soundcloud",
            artworkUrl: null,
            isrc: null,
        },
        requester: "user-1",
    } as unknown as Track
}

function companionOkFetch(): CompanionFetch {
    return async (url, init) => {
        if (init?.method === "POST") {
            const body = JSON.parse(String(init.body ?? "{}")) as { videoId?: string }
            const videoId = body.videoId ?? VIDEO_A
            return jsonResponse({
                playabilityStatus: { status: "OK" },
                streamingData: {
                    adaptiveFormats: [{ itag: 251, mimeType: "audio/webm; codecs=opus" }],
                },
            })
        }
        const id = new URL(url).searchParams.get("id") ?? VIDEO_A
        return redirectResponse(`/companion/videoplayback?id=${id}`)
    }
}

function companionUnplayableFetch(): CompanionFetch {
    return async (_url, init) => {
        if (init?.method === "POST") {
            return jsonResponse({
                playabilityStatus: { status: "UNPLAYABLE", reason: "Private video" },
            })
        }
        return new Response("no", { status: 404 })
    }
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    })
}

function redirectResponse(location: string, status = 302): Response {
    return new Response(null, { status, headers: { Location: location } })
}

function configWithFetch(fetchImpl: CompanionFetch): CompanionPlaybackConfig {
    return {
        origin: COMPANION_ORIGIN,
        secretKey: "changemechangeme",
        fetchImpl,
        sleep: async () => undefined,
    }
}

function mockWindowPlayer(
    guildId: string,
    upcoming: Track[],
    current: Track | null = null
): Player {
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
                const flat = insert.flat()
                return tracks.splice(start, deleteCount, ...flat)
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

describe("playlist load type + metadata helpers", () => {
    it("treats playlist and PLAYLIST_LOADED as playlist loads", () => {
        assert.equal(isPlaylistLoadType("playlist"), true)
        assert.equal(isPlaylistLoadType("PLAYLIST_LOADED"), true)
        assert.equal(isPlaylistLoadType("track"), false)
        assert.equal(isPlaylistLoadType("search"), false)
    })

    it("builds Queue metadata from stored fields and denies private hosts", () => {
        const yt = queueMetadataTrackFromFields({
            title: "Rick",
            author: "Astley",
            uri: `https://www.youtube.com/watch?v=${VIDEO_A}`,
            duration: 213000,
        })
        assert.ok(yt)
        assert.equal(yt.info.sourceName, "youtube")
        assert.equal(yt.info.isrc, null)
        assert.equal(isYoutubePlaybackReady(yt), false)
        const withIsrc = queueMetadataTrackFromFields({
            title: "Worth it",
            author: "Outr3ach",
            uri: "https://open.spotify.com/track/4hqIKGKzDVJXCnD80y2fyn",
            duration: 259000,
            isrc: "USRC17600001",
        })
        assert.equal(withIsrc?.info.isrc, "USRC17600001")
        const httpMeta = queueMetadataTrackFromFields({
            title: "File",
            author: "Host",
            uri: "https://example.com/track.mp3",
            duration: 1000,
        })
        assert.ok(httpMeta)
        assert.equal(httpMeta.info.sourceName, "http")
        assert.equal(httpMeta.encoded, "")
        assert.equal(isYoutubePlaybackReady(httpMeta), false)
        assert.equal(isYoutubePlaybackReady(httpReadyTrack("native")), true)
        assert.equal(
            queueMetadataTrackFromFields({
                title: "x",
                author: "y",
                uri: "http://10.0.0.5/a.mp3",
                duration: 1,
            }),
            null
        )
        assert.equal(
            queueMetadataTrackFromFields({
                title: "leaked",
                author: "y",
                uri: "/app/downloads/otherguild_abc_song.wav",
                duration: 1,
            }),
            null
        )
        assert.equal(
            queueMetadataTrackFromFields({
                title: "leaked",
                author: "y",
                uri: "local:/app/downloads/otherguild_abc_song.wav",
                duration: 1,
            }),
            null
        )
    })

    it("classifies companion playability misses as permanent", () => {
        assert.equal(
            isPermanentYoutubePlaybackFailure(
                new Error("invidious-companion cannot play dQw4w9WgXcQ: Private video")
            ),
            true
        )
        assert.equal(
            isPermanentYoutubePlaybackFailure(new Error("No YouTube search result for track")),
            true
        )
        assert.equal(
            isPermanentYoutubePlaybackFailure(
                new Error("Spotify catalog track has no ISRC or title")
            ),
            true
        )
        assert.equal(
            isPermanentYoutubePlaybackFailure(new Error("invidious-companion player failed (503)")),
            false
        )
        assert.equal(isPermanentYoutubePlaybackFailure(new Error("fetch failed")), false)
        assert.equal(
            isPermanentYoutubePlaybackFailure(
                new Error("YouTube search failed for Spotify catalog track abc")
            ),
            false
        )
    })

    it("normalizes queue track identity for case and trailing slashes", () => {
        const a = youtubeTrack(VIDEO_A)
        a.info.uri = `HTTPS://www.YouTube.com/watch?v=${VIDEO_A}/`
        const b = youtubeTrack(VIDEO_A)
        b.info.uri = `https://www.youtube.com/watch?v=${VIDEO_A}`
        assert.equal(queueTrackIdentity(a), queueTrackIdentity(b))
        assert.equal(
            queueTrackIdentity(youtubeTrack(VIDEO_B)),
            `https://www.youtube.com/watch?v=${VIDEO_B}`
        )
    })

    it("builds Queue metadata with Unknown defaults for blank titles", () => {
        const track = queueMetadataTrackFromFields({
            title: "  ",
            author: "",
            uri: "https://open.spotify.com/track/4hqIKGKzDVJXCnD80y2fyn",
            duration: 1000,
        })
        assert.ok(track)
        assert.equal(track.info.title, "Unknown")
        assert.equal(track.info.author, "Unknown")
        assert.equal(track.info.sourceName, "spotify")
        assert.equal(track.info.identifier, "4hqIKGKzDVJXCnD80y2fyn")
        assert.equal(isYoutubePlaybackReady(track), false)
    })
})

describe("ensureCurrentPlayable + prefetch window", () => {
    it("leaves native sources ready without companion", async () => {
        const player = mockWindowPlayer("g1", [httpReadyTrack("a")], httpReadyTrack("now"))
        const result = await ensureCurrentPlayable(
            () => player,
            "g1",
            configWithFetch(companionOkFetch())
        )
        assert.equal(result, "ok")
        assert.equal(isYoutubePlaybackReady(player.queue.current as Track), true)
    })

    it("hydrates HTTP Queue metadata via Lavalink search before play", async () => {
        const meta = queueMetadataTrackFromFields({
            title: "File",
            author: "Host",
            uri: "https://example.com/track.mp3",
            duration: 1000,
            requesterId: "user-restore",
        })
        assert.ok(meta)
        assert.equal(isYoutubePlaybackReady(meta), false)
        const player = mockWindowPlayer("g-http-meta", [], meta)
        const previousFetch = globalThis.fetch
        globalThis.fetch = async () => new Response(null, { status: 200 })
        setUserMediaAddressLookupForTests(publicMediaLookup)
        try {
            const result = await ensureCurrentPlayable(
                () => player,
                "g-http-meta",
                configWithFetch(companionOkFetch())
            )
            assert.equal(result, "ok")
            const current = player.queue.current as Track
            assert.ok(current)
            assert.equal(isYoutubePlaybackReady(current), true)
            assert.ok(typeof current.encoded === "string" && current.encoded.length > 0)
            assert.equal(current.requester, "user-restore")
        } finally {
            setUserMediaAddressLookupForTests(null)
            globalThis.fetch = previousFetch
        }
    })

    it("skips HTTP metadata when Lavalink search returns nothing", async () => {
        const meta = queueMetadataTrackFromFields({
            title: "Missing",
            author: "Host",
            uri: "https://example.com/gone.mp3",
            duration: 1000,
        })
        assert.ok(meta)
        const player = mockWindowPlayer("g-http-miss", [], meta)
        player.search = async () => ({ tracks: [] }) as never
        const previousFetch = globalThis.fetch
        globalThis.fetch = async () => new Response(null, { status: 200 })
        setUserMediaAddressLookupForTests(publicMediaLookup)
        try {
            const result = await ensureCurrentPlayable(
                () => player,
                "g-http-miss",
                configWithFetch(companionOkFetch())
            )
            assert.equal(result, "empty")
            assert.equal(player.queue.current, null)
        } finally {
            setUserMediaAddressLookupForTests(null)
            globalThis.fetch = previousFetch
        }
    })

    it("retries HTTP metadata after a transient redirect preflight failure", async () => {
        const uri = "https://cdn.example/a.mp3"
        const meta = queueMetadataTrackFromFields({
            title: "File",
            author: "Host",
            uri,
            duration: 1000,
        })
        assert.ok(meta)
        const player = mockWindowPlayer("g-preflight-blip", [], meta)
        let searches = 0
        player.search = async (query: string) => {
            searches += 1
            return {
                tracks: [
                    {
                        encoded: "enc-after-retry",
                        info: {
                            title: "File",
                            author: "Host",
                            uri: query,
                            duration: 1000,
                            identifier: "a",
                            sourceName: "http",
                        },
                    },
                ],
            } as never
        }
        const previousFetch = globalThis.fetch
        setUserMediaAddressLookupForTests(publicMediaLookup)
        let attempts = 0
        globalThis.fetch = (async () => {
            attempts += 1
            if (attempts === 1) {
                const err = new Error("The operation was aborted due to timeout")
                err.name = "TimeoutError"
                throw err
            }
            return new Response(null, { status: 200 })
        }) as typeof fetch
        try {
            const first = await ensureCurrentPlayable(
                () => player,
                "g-preflight-blip",
                configWithFetch(companionOkFetch())
            )
            assert.equal(first, "deferred")
            assert.equal(player.queue.current, meta)
            assert.equal(searches, 0)
            const second = await ensureCurrentPlayable(
                () => player,
                "g-preflight-blip",
                configWithFetch(companionOkFetch())
            )
            assert.equal(second, "ok")
            assert.equal(searches, 1)
            assert.equal(isYoutubePlaybackReady(player.queue.current as Track), true)
            assert.equal((player.queue.current as Track).encoded, "enc-after-retry")
        } finally {
            setUserMediaAddressLookupForTests(null)
            globalThis.fetch = previousFetch
        }
    })

    it("keeps dropping HTTP metadata whose redirect hop is a blocked host", async () => {
        const uri = "https://evil.example/start"
        const meta = queueMetadataTrackFromFields({
            title: "Trap",
            author: "Host",
            uri,
            duration: 1000,
        })
        assert.ok(meta)
        const player = mockWindowPlayer("g-preflight-block", [], meta)
        let searches = 0
        const requested: string[] = []
        player.search = async () => {
            searches += 1
            return { tracks: [] } as never
        }
        const previousFetch = globalThis.fetch
        setUserMediaAddressLookupForTests(publicMediaLookup)
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
            const url =
                typeof input === "string"
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url
            requested.push(url)
            return new Response(null, {
                status: 302,
                headers: { location: "http://127.0.0.1/secret" },
            })
        }) as typeof fetch
        try {
            const first = await ensureCurrentPlayable(
                () => player,
                "g-preflight-block",
                configWithFetch(companionOkFetch())
            )
            assert.equal(first, "empty")
            assert.equal(player.queue.current, null)
            assert.equal(searches, 0)
            player.queue.current = meta
            const second = await ensureCurrentPlayable(
                () => player,
                "g-preflight-block",
                configWithFetch(companionOkFetch())
            )
            assert.equal(second, "empty")
            assert.equal(player.queue.current, null)
            assert.equal(searches, 0)
            assert.deepEqual(requested, [uri, uri])
        } finally {
            setUserMediaAddressLookupForTests(null)
            globalThis.fetch = previousFetch
        }
    })

    it("defers Spotify catalog current when Lavalink YouTube search throws", async () => {
        const meta = queueMetadataTrackFromFields({
            title: "Worth it",
            author: "Outr3ach",
            uri: "https://open.spotify.com/track/4hqIKGKzDVJXCnD80y2fyn",
            duration: 259000,
            isrc: "USRC17600001",
        })
        assert.ok(meta)
        const player = mockWindowPlayer("g-spotify-throw", [], meta)
        player.search = async () => {
            throw new Error("ECONNRESET")
        }
        const result = await ensureCurrentPlayable(
            () => player,
            "g-spotify-throw",
            configWithFetch(companionOkFetch())
        )
        assert.equal(result, "deferred")
        assert.equal(player.queue.current, meta)
    })

    it("skips permanently unplayable head items and starts the next playable", async () => {
        const player = mockWindowPlayer(
            "g-skip-head",
            [youtubeTrack(VIDEO_B, "ok")],
            youtubeTrack(VIDEO_A, "bad")
        )
        const fetchImpl: CompanionFetch = async (url, init) => {
            if (init?.method === "POST") {
                const body = JSON.parse(String(init.body ?? "{}")) as { videoId?: string }
                if (body.videoId === VIDEO_A) {
                    return jsonResponse({
                        playabilityStatus: { status: "UNPLAYABLE", reason: "Private video" },
                    })
                }
            }
            return companionOkFetch()(url, init)
        }
        const result = await ensureCurrentPlayable(
            () => player,
            "g-skip-head",
            configWithFetch(fetchImpl)
        )
        assert.equal(result, "ok")
        assert.equal(player.queue.current, null)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_B)
    })

    it("defers when companion fails transiently and keeps Queue metadata", async () => {
        const player = mockWindowPlayer("g-defer", [], youtubeTrack(VIDEO_A))
        const result = await ensureCurrentPlayable(
            () => player,
            "g-defer",
            configWithFetch(async () => {
                throw new Error("fetch failed")
            })
        )
        assert.equal(result, "deferred")
        assert.equal(player.queue.current?.info.identifier, VIDEO_A)
        assert.equal(isCompanionResolvedTrack(player.queue.current as Track), false)
    })

    it("re-prepares when current is replaced during companion resolve", async () => {
        const player = mockWindowPlayer("g-race-current", [], youtubeTrack(VIDEO_A, "first"))
        let sawFirstPlayerPost = false
        const fetchImpl: CompanionFetch = async (url, init) => {
            if (init?.method === "POST") {
                const body = JSON.parse(String(init.body ?? "{}")) as { videoId?: string }
                if (body.videoId === VIDEO_A && !sawFirstPlayerPost) {
                    sawFirstPlayerPost = true
                    // Simulate skip/play-next replacing the head while prepare is in flight.
                    player.queue.current = youtubeTrack(VIDEO_B, "successor")
                }
            }
            return companionOkFetch()(url, init)
        }
        const result = await ensureCurrentPlayable(
            () => player,
            "g-race-current",
            configWithFetch(fetchImpl)
        )
        assert.equal(result, "ok")
        assert.equal(player.queue.current?.info.identifier, VIDEO_B)
        assert.equal(isCompanionResolvedTrack(player.queue.current as Track), true)
        assert.equal(isYoutubePlaybackReady(player.queue.current as Track), true)
    })

    it("prepares current plus the next two upcoming tracks only", async () => {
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
        assert.equal(player.queue.tracks.length, 3)
    })

    it("prepares upcoming[0] when current is empty", async () => {
        const player = mockWindowPlayer("g-empty-cur", [youtubeTrack(VIDEO_A)], null)
        const result = await ensureCurrentPlayable(
            () => player,
            "g-empty-cur",
            configWithFetch(companionOkFetch())
        )
        assert.equal(result, "ok")
        assert.equal(player.queue.current, null)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_A)
    })

    it("skips permanently unplayable upcoming[0] when current is empty", async () => {
        const player = mockWindowPlayer(
            "g-skip-upcoming",
            [youtubeTrack(VIDEO_A, "bad"), youtubeTrack(VIDEO_B, "ok")],
            null
        )
        const fetchImpl: CompanionFetch = async (url, init) => {
            if (init?.method === "POST") {
                const body = JSON.parse(String(init.body ?? "{}")) as { videoId?: string }
                if (body.videoId === VIDEO_A) {
                    return jsonResponse({
                        playabilityStatus: { status: "UNPLAYABLE", reason: "Private video" },
                    })
                }
            }
            return companionOkFetch()(url, init)
        }
        const result = await ensureCurrentPlayable(
            () => player,
            "g-skip-upcoming",
            configWithFetch(fetchImpl)
        )
        assert.equal(result, "ok")
        assert.equal(player.queue.tracks.length, 1)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_B)
    })

    it("returns empty when every upcoming metadata item is permanently unplayable", async () => {
        const player = mockWindowPlayer(
            "g-all-bad",
            [youtubeTrack(VIDEO_A), youtubeTrack(VIDEO_B)],
            null
        )
        const result = await ensureCurrentPlayable(
            () => player,
            "g-all-bad",
            configWithFetch(companionUnplayableFetch())
        )
        assert.equal(result, "empty")
        assert.equal(player.queue.tracks.length, 0)
    })

    it("defers prefetch when an upcoming slot fails transiently", async () => {
        const player = mockWindowPlayer(
            "g-pref-def",
            [youtubeTrack(VIDEO_A)],
            httpReadyTrack("now")
        )
        const result = await ensurePrefetchWindow(
            () => player,
            "g-pref-def",
            configWithFetch(async () => {
                throw new Error("fetch failed")
            })
        )
        assert.equal(result, "deferred")
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), false)
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_A)
    })

    it("returns no_player when the live player is gone", async () => {
        assert.equal(
            await ensureCurrentPlayable(
                () => undefined,
                "g-gone",
                configWithFetch(companionOkFetch())
            ),
            "no_player"
        )
        const wrongGuild = mockWindowPlayer("other", [], youtubeTrack(VIDEO_A))
        assert.equal(
            await ensureCurrentPlayable(
                () => wrongGuild,
                "g-expected",
                configWithFetch(companionOkFetch())
            ),
            "no_player"
        )
    })
})

describe("playback window identity races", () => {
    it("does not stamp a resolved current onto a replaced head", async () => {
        const player = mockWindowPlayer("g-race-cur", [], youtubeTrack(VIDEO_A))
        const fetchImpl: CompanionFetch = async (url, init) => {
            // Successor / skip replaced the head while companion prepare was in flight.
            player.queue.current = youtubeTrack(VIDEO_B)
            return companionOkFetch()(url, init)
        }
        const result = await ensureCurrentPlayable(
            () => player,
            "g-race-cur",
            configWithFetch(fetchImpl)
        )
        assert.equal(result, "ok")
        assert.equal(player.queue.current?.info.identifier, VIDEO_B)
        assert.equal(isCompanionResolvedTrack(player.queue.current as Track), true)
    })

    it("does not splice a resolved upcoming onto a replaced slot", async () => {
        const player = mockWindowPlayer("g-race-up", [youtubeTrack(VIDEO_A)], httpReadyTrack("now"))
        const fetchImpl: CompanionFetch = async (url, init) => {
            player.queue.tracks[0] = youtubeTrack(VIDEO_B)
            return companionOkFetch()(url, init)
        }
        const result = await ensureUpcomingHeadPlayable(
            () => player,
            "g-race-up",
            configWithFetch(fetchImpl)
        )
        assert.equal(result, "ok")
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_B)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
    })

    it("does not drop a replaced unplayable head during permanent failure", async () => {
        const player = mockWindowPlayer("g-race-drop", [], youtubeTrack(VIDEO_A))
        const fetchImpl: CompanionFetch = async (url, init) => {
            if (init?.method === "POST") {
                const body = JSON.parse(String(init.body ?? "{}")) as { videoId?: string }
                if (body.videoId === VIDEO_A) {
                    // Concurrent skip/play replaced A with B before the permanent miss applied.
                    player.queue.current = youtubeTrack(VIDEO_B)
                    return jsonResponse({
                        playabilityStatus: { status: "UNPLAYABLE", reason: "Private video" },
                    })
                }
            }
            return companionOkFetch()(url, init)
        }
        const result = await ensureCurrentPlayable(
            () => player,
            "g-race-drop",
            configWithFetch(fetchImpl)
        )
        // Failed prepare for A must not clear successor B; B then prepares successfully.
        assert.equal(result, "ok")
        assert.equal(player.queue.current?.info.identifier, VIDEO_B)
        assert.equal(isCompanionResolvedTrack(player.queue.current as Track), true)
    })
})

describe("skip upcoming + companion retry", () => {
    it("resolves upcoming head before skip", async () => {
        const player = mockWindowPlayer("g-skip", [youtubeTrack(VIDEO_A)])
        const result = await ensureUpcomingHeadPlayable(
            () => player,
            "g-skip",
            configWithFetch(companionOkFetch())
        )
        assert.equal(result, "ok")
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
    })

    it("re-prepares upcoming[0] when shuffle replaces it during resolve", async () => {
        const player = mockWindowPlayer("g-race-upcoming", [
            youtubeTrack(VIDEO_A, "first"),
            youtubeTrack(VIDEO_B, "second"),
        ])
        let sawFirstPlayerPost = false
        const fetchImpl: CompanionFetch = async (url, init) => {
            if (init?.method === "POST") {
                const body = JSON.parse(String(init.body ?? "{}")) as { videoId?: string }
                if (body.videoId === VIDEO_A && !sawFirstPlayerPost) {
                    sawFirstPlayerPost = true
                    // Shuffle moved a different unresolved track into upcoming[0].
                    await player.queue.splice(0, 1)
                }
            }
            return companionOkFetch()(url, init)
        }
        const result = await ensureUpcomingHeadPlayable(
            () => player,
            "g-race-upcoming",
            configWithFetch(fetchImpl)
        )
        assert.equal(result, "ok")
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_B)
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
    })

    it("skipCurrentTrack prepares a YouTube metadata head before skip()", async () => {
        const skipCalls: number[] = []
        const player = mockWindowPlayer("g-skip-gate", [youtubeTrack(VIDEO_A)])
        const skipPlayer = {
            ...player,
            skip: async () => {
                skipCalls.push(1)
            },
        }
        await skipCurrentTrack(skipPlayer, configWithFetch(companionOkFetch()))
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
        assert.deepEqual(skipCalls, [1])
    })

    it("refills the prefetch window after upcoming tracks are reordered", async () => {
        const player = mockWindowPlayer(
            "g-shuffle",
            [youtubeTrack(VIDEO_B), youtubeTrack(VIDEO_C), youtubeTrack(VIDEO_D)],
            youtubeTrack(VIDEO_A)
        )
        const config = configWithFetch(companionOkFetch())
        const first = await ensurePrefetchWindow(() => player, "g-shuffle", config)
        assert.equal(first, "ok")
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[2] as Track), false)

        const [moved] = player.queue.tracks.splice(2, 1)
        player.queue.tracks.unshift(moved as Track)

        const afterShuffle = await ensurePrefetchWindow(() => player, "g-shuffle", config)
        assert.equal(afterShuffle, "ok")
        assert.equal(isCompanionResolvedTrack(player.queue.tracks[0] as Track), true)
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_D)
    })

    it("retries a companion HTTP track once then skips", async () => {
        const current = youtubeTrack(VIDEO_A)
        ;(current as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
        }
        const player = mockWindowPlayer("g-retry", [], current)
        const first = await retryCompanionPlaybackOnce(
            () => player,
            "g-retry",
            current,
            configWithFetch(companionOkFetch())
        )
        assert.equal(first, "retried")
        assert.equal(isCompanionRetryUsed(current), true)

        const second = await retryCompanionPlaybackOnce(
            () => player,
            "g-retry",
            current,
            configWithFetch(companionOkFetch())
        )
        assert.equal(second, "skip")
        assert.equal(isCompanionResolvedTrack(current), false)
        assert.equal(current.encoded, "")
        assert.equal(isYoutubePlaybackReady(current), false)
    })

    it("demotes a dead companion track so skip cannot treat it as ready", () => {
        const track = youtubeTrack(VIDEO_A)
        ;(track as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
            companionErrorRetryUsed: true,
        }
        track.encoded = "http-stale"
        demoteCompanionResolvedTrack(track)
        assert.equal(isCompanionResolvedTrack(track), false)
        assert.equal(isCompanionRetryUsed(track), true)
        assert.equal(track.encoded, "")
        assert.equal(isYoutubePlaybackReady(track), false)
    })

    it("returns moved when remint throws after the live track advanced", async () => {
        const failed = youtubeTrack(VIDEO_A)
        ;(failed as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
        }
        const next = youtubeTrack(VIDEO_B)
        const player = mockWindowPlayer("g-retry-throw-moved", [], failed)
        const result = await retryCompanionPlaybackOnce(
            () => player,
            "g-retry-throw-moved",
            failed,
            configWithFetch(async () => {
                player.queue.current = next
                throw new Error("companion down")
            })
        )
        assert.equal(result, "moved")
        assert.equal(player.queue.current, next)
        assert.equal(isCompanionRetryUsed(failed), true)
    })

    it("demotes on a failed remint so queue-repeat cannot skip-loop the same HTTP item", async () => {
        const current = youtubeTrack(VIDEO_A)
        ;(current as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
        }
        current.encoded = "http-dead"
        const player = mockWindowPlayer("g-retry-fail", [], current)
        const result = await retryCompanionPlaybackOnce(
            () => player,
            "g-retry-fail",
            current,
            configWithFetch(async () => {
                throw new Error("companion down")
            })
        )
        assert.equal(result, "skip")
        assert.equal(isCompanionRetryUsed(current), true)
        assert.equal(isCompanionResolvedTrack(current), false)
        assert.equal(current.encoded, "")
        assert.equal(isYoutubePlaybackReady(current), false)
    })

    it("defers skip when a demoted upcoming track cannot remint", async () => {
        const upcoming = youtubeTrack(VIDEO_A)
        ;(upcoming as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
            companionErrorRetryUsed: true,
        }
        upcoming.encoded = "http-dead"
        demoteCompanionResolvedTrack(upcoming)
        const skipCalls: number[] = []
        const player = mockWindowPlayer("g-skip-demote", [upcoming])
        const skipPlayer = {
            ...player,
            skip: async () => {
                skipCalls.push(1)
            },
        }
        const result = await skipCurrentTrack(
            skipPlayer,
            configWithFetch(async () => {
                throw new Error("companion down")
            })
        )
        assert.equal(result, "deferred")
        assert.deepEqual(skipCalls, [])
        assert.equal(player.queue.tracks[0]?.info.identifier, VIDEO_A)
    })

    it("does not remint-apply or play() a same-URI successor during companion retry", async () => {
        const current = youtubeTrack(VIDEO_A)
        ;(current as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
        }
        const original = mockWindowPlayer("g-retry-same-uri", [], current)
        const successorCurrent = youtubeTrack(VIDEO_A)
        const successor = mockWindowPlayer("g-retry-same-uri", [], successorCurrent)
        let originalPlays = 0
        let successorPlays = 0
        ;(original as { play: () => Promise<void> }).play = async () => {
            originalPlays += 1
        }
        ;(successor as { play: () => Promise<void> }).play = async () => {
            successorPlays += 1
        }
        let live: Player | undefined = original
        const innerFetch = companionOkFetch()
        const result = await retryCompanionPlaybackOnce(
            () => live,
            "g-retry-same-uri",
            current,
            configWithFetch(async (url, init) => {
                live = successor
                return innerFetch(url, init)
            })
        )
        assert.equal(result, "skip")
        assert.equal(originalPlays, 0)
        assert.equal(successorPlays, 0)
        assert.equal(successor.queue.current, successorCurrent)
        assert.equal(isCompanionResolvedTrack(successorCurrent), false)
    })

    it("does not play() a successor after remint applies to a replaced player", async () => {
        const current = youtubeTrack(VIDEO_A)
        ;(current as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
        }
        const original = mockWindowPlayer("g-retry-replaced", [], current)
        const successor = mockWindowPlayer("g-retry-replaced", [], youtubeTrack(VIDEO_B))
        let originalPlays = 0
        let successorPlays = 0
        ;(original as { play: () => Promise<void> }).play = async () => {
            originalPlays += 1
        }
        ;(successor as { play: () => Promise<void> }).play = async () => {
            successorPlays += 1
        }
        let lookups = 0
        const result = await retryCompanionPlaybackOnce(
            () => {
                lookups += 1
                // snapshot + lock apply still see the original; the post-apply play() lookup
                // must not drive the successor (`Player.play` is guild-keyed).
                return lookups >= 3 ? successor : original
            },
            "g-retry-replaced",
            current,
            configWithFetch(companionOkFetch())
        )
        assert.equal(result, "skip")
        assert.equal(originalPlays, 0)
        assert.equal(successorPlays, 0)
        assert.equal(successor.queue.current?.info.identifier, VIDEO_B)
        assert.equal(isCompanionResolvedTrack(successor.queue.current as Track), false)
    })

    it("returns moved when live current no longer matches the failed track", async () => {
        const failed = youtubeTrack(VIDEO_A)
        ;(failed as { userData?: Record<string, unknown> }).userData = {
            invidiousCompanionResolved: true,
        }
        const next = youtubeTrack(VIDEO_B)
        const player = mockWindowPlayer("g-retry-mismatch", [], next)
        let plays = 0
        ;(player as { play: () => Promise<void> }).play = async () => {
            plays += 1
        }
        const result = await retryCompanionPlaybackOnce(
            () => player,
            "g-retry-mismatch",
            failed,
            configWithFetch(companionOkFetch())
        )
        assert.equal(result, "moved")
        assert.equal(plays, 0)
        assert.equal(isCompanionRetryUsed(failed), true)
        assert.equal(player.queue.current, next)
        assert.equal(player.queue.current?.info.identifier, VIDEO_B)
        assert.equal(isCompanionResolvedTrack(player.queue.current as Track), false)
    })

    it("classifies remint apply miss as moved only when the same player already advanced", () => {
        assert.equal(
            companionRetryApplyMissedFailedTrack({
                sameLivePlayer: true,
                currentIdentity: "https://youtu.be/b",
                failedIdentity: "https://youtu.be/a",
            }),
            "moved"
        )
        assert.equal(
            companionRetryApplyMissedFailedTrack({
                sameLivePlayer: true,
                currentIdentity: "https://youtu.be/a",
                failedIdentity: "https://youtu.be/a",
            }),
            "skip"
        )
        assert.equal(
            companionRetryApplyMissedFailedTrack({
                sameLivePlayer: true,
                currentIdentity: null,
                failedIdentity: "https://youtu.be/a",
            }),
            "skip"
        )
        assert.equal(
            companionRetryApplyMissedFailedTrack({
                sameLivePlayer: false,
                currentIdentity: "https://youtu.be/b",
                failedIdentity: "https://youtu.be/a",
            }),
            "skip"
        )
    })

    it("marks retry used without affecting a fresh track", () => {
        const track = youtubeTrack(VIDEO_A)
        assert.equal(isCompanionRetryUsed(track), false)
        markCompanionRetryUsed(track)
        assert.equal(isCompanionRetryUsed(track), true)
    })
})
