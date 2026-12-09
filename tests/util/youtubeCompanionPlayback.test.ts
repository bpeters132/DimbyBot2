import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { ensureCompanionOriginStreamUrl } from "../../src/util/youtubeCompanionPlayback.js"

const COMPANION_ORIGIN = "http://invidious-companion:8282"

describe("ensureCompanionOriginStreamUrl", () => {
    it("rewrites googlevideo onto companion and refuses any other host", () => {
        const proxied = ensureCompanionOriginStreamUrl(
            "https://rr4---sn-abc.googlevideo.com/videoplayback?expire=1&id=abc",
            COMPANION_ORIGIN
        )
        const parsed = new URL(proxied)
        assert.equal(parsed.origin, COMPANION_ORIGIN)
        assert.equal(parsed.pathname, "/companion/videoplayback")
        assert.equal(parsed.searchParams.get("host"), "rr4---sn-abc.googlevideo.com")
        assert.throws(
            () =>
                ensureCompanionOriginStreamUrl("https://evil.example/audio.mp3", COMPANION_ORIGIN),
            { message: /Refusing to play non-companion HTTP URL/ }
        )
    })
})
