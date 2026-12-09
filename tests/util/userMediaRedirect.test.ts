import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
    checkedPublicAddress,
    isNonPublicIpAddress,
    resolveUserMediaQueryForLavalink,
    searchTracksUseBlockedUserMedia,
    UserMediaRedirectUnavailableError,
    userMediaHopRequestOptions,
    userMediaPinnedLookup,
    type UserMediaAddressLookup,
    type UserMediaRedirectFetch,
    type UserMediaRedirectResponse,
} from "../../src/util/userMediaUrl.js"

const publicLookup: UserMediaAddressLookup = async () => ["1.1.1.1"]

function resolveWithPublicDns(query: string, fetchImpl: UserMediaRedirectFetch) {
    return resolveUserMediaQueryForLavalink(query, fetchImpl, { lookup: publicLookup })
}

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
        const resolved = await resolveWithPublicDns("never gonna give you up", fetchImpl)
        assert.equal(resolved, "never gonna give you up")
        assert.equal(called, false)
    })

    it("returns a public URL that does not redirect", async () => {
        const fetchImpl = redirectFetch({
            "https://cdn.example/a.mp3": { status: 200 },
        })
        const resolved = await resolveWithPublicDns("https://cdn.example/a.mp3", fetchImpl)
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
        const resolved = await resolveWithPublicDns("https://evil.example/start", fetchImpl)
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
        const resolved = await resolveWithPublicDns("https://evil.example/start", fetchImpl)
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
        const resolved = await resolveWithPublicDns("link:http://evil.example/audio", fetchImpl)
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
        const resolved = await resolveWithPublicDns("https://evil.example/start", fetchImpl)
        assert.equal(resolved, null)
        assert.deepEqual(fetchImpl.requested, ["https://evil.example/start"])
    })

    it("fails closed when the preflight request throws", async () => {
        const fetchImpl: UserMediaRedirectFetch = async () => {
            throw new Error("network down")
        }
        const resolved = await resolveWithPublicDns("https://cdn.example/a.mp3", fetchImpl)
        assert.equal(resolved, null)
    })
})

describe("user-media DNS pinning", () => {
    it("rejects a public name that resolves to a private address before connecting", async () => {
        let fetched = false
        const fetchImpl: UserMediaRedirectFetch = async () => {
            fetched = true
            return { status: 200, headers: { get: () => null } }
        }
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://public.example/a.mp3",
            fetchImpl,
            { lookup: async () => ["10.0.0.5", "1.1.1.1"] }
        )
        assert.equal(resolved, null)
        assert.equal(fetched, false)
    })

    it("rejects a later hop whose name resolves to a private address", async () => {
        const fetchImpl = redirectFetch({
            "https://evil.example/start": {
                status: 302,
                location: "https://cdn.example/a.mp3",
            },
        })
        const lookup: UserMediaAddressLookup = async (hostname) => {
            if (hostname === "evil.example") return ["1.1.1.1"]
            return ["192.168.1.9"]
        }
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://evil.example/start",
            fetchImpl,
            { lookup }
        )
        assert.equal(resolved, null)
        assert.deepEqual(fetchImpl.requested, ["https://evil.example/start"])
    })

    it("passes only the validated address to the hop connection", async () => {
        const seen: string[] = []
        const fetchImpl: UserMediaRedirectFetch = async (_url, init) => {
            seen.push(init.pinnedAddress)
            const lookup = userMediaPinnedLookup(init.pinnedAddress)
            const address = await new Promise<string>((resolve, reject) => {
                lookup("not-looked-up.example", {}, (err, found) => {
                    if (err) reject(err)
                    else resolve(String(found))
                })
            })
            assert.equal(address, "1.1.1.1")
            const options = userMediaHopRequestOptions(
                new URL("https://cdn.example/a.mp3"),
                init.pinnedAddress
            )
            assert.equal(options.hostname, "cdn.example")
            assert.equal(options.servername, "cdn.example")
            assert.equal((options.headers as { host?: string }).host, "cdn.example")
            return { status: 200, headers: { get: () => null } }
        }
        const resolved = await resolveUserMediaQueryForLavalink(
            "https://cdn.example/a.mp3",
            fetchImpl,
            { lookup: async () => ["1.1.1.1", "2606:4700:4700::1111"] }
        )
        assert.equal(resolved, "https://cdn.example/a.mp3")
        assert.deepEqual(seen, ["1.1.1.1"])
    })

    it("answers Node's all:true lookup with one pinned address", async () => {
        const lookup = userMediaPinnedLookup("1.1.1.1")
        const listed = await new Promise<unknown>((resolve, reject) => {
            lookup("cdn.example", { all: true }, (err, found) => {
                if (err) reject(err)
                else resolve(found)
            })
        })
        assert.deepEqual(listed, [{ address: "1.1.1.1", family: 4 }])

        const single = await new Promise<{ address: unknown; family: unknown }>(
            (resolve, reject) => {
                lookup("cdn.example", { all: false }, (err, found, foundFamily) => {
                    if (err) reject(err)
                    else resolve({ address: found, family: foundFamily })
                })
            }
        )
        assert.deepEqual(single, { address: "1.1.1.1", family: 4 })

        const v6 = await new Promise<unknown>((resolve, reject) => {
            userMediaPinnedLookup("2001:4860:4860::8888")(
                "cdn.example",
                { all: true },
                (err, found) => {
                    if (err) reject(err)
                    else resolve(found)
                }
            )
        })
        assert.deepEqual(v6, [{ address: "2001:4860:4860::8888", family: 6 }])
    })

    it("rejects IPv6 ULA, link-local, and IPv4-mapped private answers", async () => {
        for (const address of ["fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:a00:1"]) {
            let fetched = false
            const resolved = await resolveUserMediaQueryForLavalink(
                "https://cdn.example/a.mp3",
                async () => {
                    fetched = true
                    return { status: 200, headers: { get: () => null } }
                },
                { lookup: async () => [address] }
            )
            assert.equal(resolved, null, address)
            assert.equal(fetched, false, address)
        }
        const v6 = checkedPublicAddress("2001:4860:4860::8888")
        assert.equal(v6, "2001:4860:4860::8888")
        assert.equal(isNonPublicIpAddress(v6 ?? ""), false)
        const mapped = checkedPublicAddress("::ffff:8.8.8.8")
        assert.equal(mapped == null || isNonPublicIpAddress(mapped), mapped == null || false)
        assert.equal(isNonPublicIpAddress("::ffff:8.8.8.8"), false)
        assert.equal(isNonPublicIpAddress("8.8.8.8"), false)
        assert.equal(isNonPublicIpAddress("100.64.0.1"), true)
        assert.equal(isNonPublicIpAddress("224.0.0.1"), true)
        assert.equal(isNonPublicIpAddress("0.0.0.0"), true)
        assert.equal(isNonPublicIpAddress("255.255.255.255"), true)
        assert.equal(isNonPublicIpAddress("::"), true)
        assert.equal(isNonPublicIpAddress("ff02::1"), true)
    })

    it("raises UserMediaRedirectUnavailableError for a transient DNS failure", async () => {
        await assert.rejects(
            () =>
                resolveUserMediaQueryForLavalink(
                    "https://cdn.example/a.mp3",
                    async () => ({ status: 200, headers: { get: () => null } }),
                    {
                        unavailable: "throw",
                        lookup: async () => {
                            throw new Error("EAI_AGAIN getaddrinfo")
                        },
                    }
                ),
            (err: unknown) => err instanceof UserMediaRedirectUnavailableError
        )
        const closed = await resolveUserMediaQueryForLavalink(
            "https://cdn.example/a.mp3",
            async () => ({ status: 200, headers: { get: () => null } }),
            {
                lookup: async () => {
                    throw new Error("queryA ETIMEOUT")
                },
            }
        )
        assert.equal(closed, null)
    })

    it("checks an IP-literal host without calling DNS", async () => {
        let lookedUp = false
        const resolved = await resolveUserMediaQueryForLavalink(
            "http://203.0.113.9/a.mp3",
            async () => ({ status: 200, headers: { get: () => null } }),
            {
                lookup: async () => {
                    lookedUp = true
                    return ["1.1.1.1"]
                },
            }
        )
        assert.equal(resolved, null)
        assert.equal(lookedUp, false)
        assert.equal(isNonPublicIpAddress("203.0.113.9"), true)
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
