import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    resolveUserMediaQueryForLavalink,
    searchTracksUseBlockedUserMedia,
    type UserMediaRedirectFetch,
    type UserMediaRedirectResponse,
} from "../../src/util/userMediaUrl.js"

type RecordingFetch = UserMediaRedirectFetch & { requested: string[] }

function redirectFetch(
    routes: Record<string, { status: number; location?: string }>
): RecordingFetch {
    const requested: string[] = []
    const fetchImpl = (async (url: string) => {
        requested.push(url)
        const route = routes[url]
        if (!route) {
            throw new Error(`unexpected fetch ${url}`)
        }
        const response: UserMediaRedirectResponse = {
            status: route.status,
            headers: {
                get(name: string) {
                    if (name.toLowerCase() === "location") return route.location ?? null
                    return null
                },
            },
        }
        return response
    }) as unknown as RecordingFetch
    fetchImpl.requested = requested
    return fetchImpl
}

describe("resolveUserMediaQueryForLavalink", () => {
    it("returns non-HTTP text without fetching", async () => {
        let called = false
        const fetchImpl: UserMediaRedirectFetch = async () => {
            called = true
            return { status: 200, headers: { get: () => null } }
        }
        const resolved = await resolveUserMediaQueryForLavalink(
            "never gonna give you up",
            fetchImpl
        )
        assert.equal(resolved, "never gonna give you up")
        assert.equal(called, false)
    })

    it("returns a public URL that does not redirect", async () => {
        const fetchImpl = redirectFetch({
            "https://cdn.example/a.mp3": { status: 200 },
        })
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://cdn.example/a.mp3",
            fetchImpl
        )
        assert.equal(resolved, "https://cdn.example/a.mp3")
        assert.deepEqual(fetchImpl.requested, ["https://cdn.example/a.mp3"])
    })

    it("follows a public redirect and returns the final media URL", async () => {
        const fetchImpl = redirectFetch({
            "https://evil.example/start": {
                status: 302,
                location: "https://cdn.example/a.mp3",
            },
            "https://cdn.example/a.mp3": { status: 200 },
        })
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://evil.example/start",
            fetchImpl
        )
        assert.equal(resolved, "https://cdn.example/a.mp3")
        assert.deepEqual(fetchImpl.requested, [
            "https://evil.example/start",
            "https://cdn.example/a.mp3",
        ])
    })

    it("rejects a public URL that redirects to a loopback host before requesting it", async () => {
        const fetchImpl = redirectFetch({
            "https://evil.example/start": {
                status: 302,
                location: "http://127.0.0.1/latest/meta-data/",
            },
        })
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://evil.example/start",
            fetchImpl
        )
        assert.equal(resolved, null)
        assert.deepEqual(fetchImpl.requested, ["https://evil.example/start"])
    })

    it("rejects a link: prefix whose HTTP target redirects to a Docker hostname", async () => {
        const fetchImpl = redirectFetch({
            "http://evil.example/audio": {
                status: 302,
                location: "http://postgres-db:5432/",
            },
        })
        const resolved = await resolveUserMediaQueryForLavalink(
            "link:http://evil.example/audio",
            fetchImpl
        )
        assert.equal(resolved, null)
        assert.deepEqual(fetchImpl.requested, ["http://evil.example/audio"])
    })

    it("rejects a protocol-relative Location that points at a link-local host", async () => {
        const fetchImpl = redirectFetch({
            "https://evil.example/start": {
                status: 302,
                location: "//169.254.169.254/latest/meta-data/",
            },
        })
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://evil.example/start",
            fetchImpl
        )
        assert.equal(resolved, null)
        assert.deepEqual(fetchImpl.requested, ["https://evil.example/start"])
    })

    it("fails closed when the preflight request throws", async () => {
        const fetchImpl: UserMediaRedirectFetch = async () => {
            throw new Error("network down")
        }
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://cdn.example/a.mp3",
            fetchImpl
        )
        assert.equal(resolved, null)
    })
})

describe("searchTracksUseBlockedUserMedia", () => {
    it("flags a Lavalink track whose URI is a private redirect target", () => {
        assert.equal(
            searchTracksUseBlockedUserMedia([
                {
                    info: {
                        uri: "http://10.0.0.5/secret.mp3",
                        identifier: "http://10.0.0.5/secret.mp3",
                    },
                },
            ]),
            true
        )
        assert.equal(
            searchTracksUseBlockedUserMedia([
                {
                    info: {
                        uri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                        identifier: "dQw4w9WgXcQ",
                    },
                },
            ]),
            false
        )
    })
})
