import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import {
    guildDownloadFilePrefix,
    isResolvedPathInsideDir,
} from "../../src/util/downloadArtifacts.js"
import {
    isBlockedLocalFilesystemMediaQuery,
    isPermittedGuildDownloadPlaybackPath,
    looksLikeLocalFilesystemMediaQuery,
    USER_LOCAL_FILE_QUERY_BLOCKED,
} from "../../src/util/localFilesystemMediaQuery.js"

describe("looksLikeLocalFilesystemMediaQuery", () => {
    it("flags absolute, relative, file:, local:, and downloads/ paths", () => {
        assert.equal(looksLikeLocalFilesystemMediaQuery("/app/downloads/g_x_song.wav"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("local:/etc/passwd"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("LOCAL:/app/downloads/a.wav"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("file:///etc/passwd"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("../.env"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("./downloads/x.wav"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("downloads/other_guild_song.wav"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("C:\\secrets\\token.txt"), true)
        assert.equal(looksLikeLocalFilesystemMediaQuery("~/secret.wav"), true)
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("link:/app/downloads/other_guild_song.wav"),
            true
        )
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("uri:/app/downloads/other_guild_song.wav"),
            true
        )
    })

    it("allows normal song titles and catalog URLs", () => {
        assert.equal(looksLikeLocalFilesystemMediaQuery("never gonna give you up"), false)
        assert.equal(looksLikeLocalFilesystemMediaQuery("AC/DC - Back In Black"), false)
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            false
        )
        assert.equal(looksLikeLocalFilesystemMediaQuery("ytsearch:rick astley"), false)
        assert.equal(looksLikeLocalFilesystemMediaQuery("track with .. in the title"), false)
    })

    it("flags a parent segment that is not a prefix", () => {
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("notdownloads/../downloads/999_abc_song.wav"),
            true
        )
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("local:notdownloads/../downloads/999_abc_song.wav"),
            true
        )
        assert.equal(
            looksLikeLocalFilesystemMediaQuery(
                "link:notdownloads/../downloads/other_guild_song.wav"
            ),
            true
        )
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("foo\\..\\downloads\\other_guild_song.wav"),
            true
        )
        assert.equal(
            looksLikeLocalFilesystemMediaQuery(
                "uri:notdownloads/../downloads/other_guild_song.wav"
            ),
            true
        )
    })

    it("allows http, https, and icy URLs that contain a parent segment", () => {
        const urls = [
            "https://example.com/audio/../track.mp3",
            "http://example.com/audio/../track.mp3",
            "icy://example.com/audio/../track.mp3",
            "HTTPS://example.com/audio/../track.mp3",
            "ICY://radio.example/live/../stream",
        ]
        for (const url of urls) {
            assert.equal(looksLikeLocalFilesystemMediaQuery(url), false)
        }
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("file:///app/notdownloads/../downloads/x.wav"),
            true
        )
        assert.equal(
            looksLikeLocalFilesystemMediaQuery("uri:https://example.com/audio/../track.mp3"),
            true
        )
    })
})

describe("isPermittedGuildDownloadPlaybackPath / isBlockedLocalFilesystemMediaQuery", () => {
    it("permits only this guild's WAV under downloadsDir", () => {
        const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dimby-dl-"))
        try {
            const guildId = "111222333444555666"
            const otherGuild = "999888777666555444"
            const ownName = `${guildDownloadFilePrefix(guildId)}abcd1234efgh5678_Song Title.wav`
            const otherName = `${guildDownloadFilePrefix(otherGuild)}abcd1234efgh5678_Song Title.wav`
            const ownPath = path.join(downloadsDir, ownName)
            const otherPath = path.join(downloadsDir, otherName)
            fs.writeFileSync(ownPath, "x")
            fs.writeFileSync(otherPath, "x")

            assert.equal(
                isPermittedGuildDownloadPlaybackPath(guildId, ownPath, { downloadsDir }),
                true
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(ownPath, { guildId, downloadsDir }),
                false
            )
            assert.equal(
                isPermittedGuildDownloadPlaybackPath(guildId, otherPath, { downloadsDir }),
                false
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(otherPath, { guildId, downloadsDir }),
                true
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(`/etc/passwd`, { guildId, downloadsDir }),
                true
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(`local:${otherPath}`, {
                    guildId,
                    downloadsDir,
                }),
                true
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(`link:${otherPath}`, {
                    guildId,
                    downloadsDir,
                }),
                true
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(`uri:${otherPath}`, {
                    guildId,
                    downloadsDir,
                }),
                true
            )
            // Without guildId (playlist save), every path is blocked.
            assert.equal(isBlockedLocalFilesystemMediaQuery(ownPath), true)
            assert.equal(typeof USER_LOCAL_FILE_QUERY_BLOCKED, "string")
        } finally {
            fs.rmSync(downloadsDir, { recursive: true, force: true })
        }
    })

    it("rejects relative downloads/ forms even when guildId is set", () => {
        assert.equal(
            isBlockedLocalFilesystemMediaQuery("downloads/111_abc_song.wav", {
                guildId: "111222333444555666",
            }),
            true
        )
    })

    it("blocks a mid-path parent segment that resolves onto another guild's download", () => {
        const guildId = "111222333444555666"
        const otherGuild = "999888777666555444"
        const otherName = `${guildDownloadFilePrefix(otherGuild)}abcd1234efgh5678_Song Title.wav`
        const traversal = `notdownloads/../downloads/${otherName}`
        assert.equal(isBlockedLocalFilesystemMediaQuery(traversal, { guildId }), true)
        assert.equal(isBlockedLocalFilesystemMediaQuery(`local:${traversal}`, { guildId }), true)
        assert.equal(isBlockedLocalFilesystemMediaQuery(`uri:${traversal}`, { guildId }), true)
        assert.equal(isPermittedGuildDownloadPlaybackPath(guildId, traversal), false)
    })

    it("does not block http, https, or icy URLs that contain a parent segment", () => {
        const guildId = "111222333444555666"
        const urls = [
            "https://example.com/audio/../track.mp3",
            "http://example.com/audio/../track.mp3",
            "icy://example.com/audio/../track.mp3",
            "HTTPS://cdn.example/a/../b.mp3",
        ]
        for (const url of urls) {
            assert.equal(isBlockedLocalFilesystemMediaQuery(url, { guildId }), false)
        }
        assert.equal(
            isBlockedLocalFilesystemMediaQuery("file:///app/notdownloads/../downloads/x.wav", {
                guildId,
            }),
            true
        )
        assert.equal(
            isBlockedLocalFilesystemMediaQuery("uri:https://example.com/audio/../track.mp3", {
                guildId,
            }),
            true
        )
        assert.equal(
            isBlockedLocalFilesystemMediaQuery("notdownloads/../downloads/999_abc_song.wav", {
                guildId,
            }),
            true
        )
    })

    it("blocks a percent-encoded parent segment", () => {
        const guildId = "111222333444555666"
        const otherGuild = "999888777666555444"
        const otherName = `${guildDownloadFilePrefix(otherGuild)}abcd1234efgh5678_Song Title.wav`
        const encoded = `notdownloads/%2e%2e/downloads/${otherName}`
        assert.equal(looksLikeLocalFilesystemMediaQuery(encoded), true)
        assert.equal(isBlockedLocalFilesystemMediaQuery(encoded, { guildId }), true)
        assert.equal(isPermittedGuildDownloadPlaybackPath(guildId, encoded), false)
    })

    it("blocks an absolute path that walks .. onto another guild download", () => {
        const parent = fs.mkdtempSync(path.join(os.tmpdir(), "dimby-dl-"))
        const downloadsDir = path.join(parent, "downloads")
        fs.mkdirSync(downloadsDir)
        try {
            const guildId = "111222333444555666"
            const otherGuild = "999888777666555444"
            const otherName = `${guildDownloadFilePrefix(otherGuild)}abcd1234efgh5678_Song Title.wav`
            const viaParent = path.join(downloadsDir, "..", "downloads", otherName)
            assert.equal(isResolvedPathInsideDir(downloadsDir, viaParent), true)
            assert.equal(
                isPermittedGuildDownloadPlaybackPath(guildId, viaParent, { downloadsDir }),
                false
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(viaParent, { guildId, downloadsDir }),
                true
            )
        } finally {
            fs.rmSync(parent, { recursive: true, force: true })
        }
    })

    it("blocks an absolute downloads-evil sibling and does not treat it as downloads/", () => {
        const parent = fs.mkdtempSync(path.join(os.tmpdir(), "dimby-dl-"))
        const downloadsDir = path.join(parent, "downloads")
        const siblingDir = path.join(parent, "downloads-evil")
        fs.mkdirSync(downloadsDir)
        fs.mkdirSync(siblingDir)
        try {
            const guildId = "111222333444555666"
            const otherGuild = "999888777666555444"
            const otherName = `${guildDownloadFilePrefix(otherGuild)}abcd1234efgh5678_Song Title.wav`
            const sibling = path.join(siblingDir, otherName)
            fs.writeFileSync(sibling, "x")

            assert.equal(isResolvedPathInsideDir(downloadsDir, sibling), false)
            assert.equal(
                isPermittedGuildDownloadPlaybackPath(guildId, sibling, { downloadsDir }),
                false
            )
            assert.equal(
                isBlockedLocalFilesystemMediaQuery(sibling, { guildId, downloadsDir }),
                true
            )
            // Relative form: the downloads matcher requires a separator, so this is not the volume.
            assert.equal(looksLikeLocalFilesystemMediaQuery("downloads-evil/secret.wav"), false)
            assert.equal(
                isBlockedLocalFilesystemMediaQuery("downloads-evil/secret.wav", { guildId }),
                false
            )
            assert.equal(looksLikeLocalFilesystemMediaQuery("downloads/secret.wav"), true)
        } finally {
            fs.rmSync(parent, { recursive: true, force: true })
        }
    })
})
