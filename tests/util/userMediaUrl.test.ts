import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    isBlockedUserMediaUrl,
    resolveUserMediaQueryForLavalink,
    type UserMediaAddressLookup,
    type UserMediaRedirectFetch,
    type UserMediaRedirectResponse,
} from "../../src/util/userMediaUrl.js"

const publicLookup: UserMediaAddressLookup = async () => ["1.1.1.1"]

/** One row of the private-address deny. `blocked` is the decision. */
const denyRows: Array<[string, boolean]> = [
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", false],
    ["never gonna give you up", false],
    ["http://8.8.8.8/", false],
    ["http://127.0.0.1/", true],
    ["http://10.0.0.5/", true],
    ["http://169.254.169.254/latest/meta-data/", true],
    ["http://010.0.0.1/", true],
    ["http://010.1/", true],
    ["http://postgres-db:5432/", true],
    ["link:http://127.0.0.1/", true],
    ["icy://127.0.0.1/stream", true],
    ["http://[", true],
]

function redirectFetch(
    routes: Record<string, { status: number; location?: string }>
): UserMediaRedirectFetch {
    return async (url: string) => {
        const route = routes[url]
        if (!route) throw new Error(`unexpected fetch ${url}`)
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
    }
}

describe("isBlockedUserMediaUrl", () => {
    it("denies private, loopback, link-local, and wrapped hosts", () => {
        for (const [query, blocked] of denyRows) {
            assert.equal(isBlockedUserMediaUrl(query), blocked, query)
        }
    })
})

describe("resolveUserMediaQueryForLavalink", () => {
    it("rejects a public URL that redirects to loopback before requesting it", async () => {
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://evil.example/start",
            redirectFetch({
                "https://evil.example/start": {
                    status: 302,
                    location: "http://127.0.0.1/latest/meta-data/",
                },
            }),
            { lookup: publicLookup }
        )
        assert.equal(resolved, null)
    })
})
