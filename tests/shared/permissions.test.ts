import assert from "node:assert/strict"
import { afterEach, describe, it } from "node:test"
import {
    WebPermission,
    invalidatePermissionCache,
    parseEnvBotOwnerId,
    resolveOauthGuildPermissionFallback,
} from "../../src/shared/permissions.js"

type MockVoiceState = { channelId?: string | null }

function mockLavalinkPlayer(voiceChannelId: string | null, guildId = "guild-1") {
    return {
        guildId,
        voiceChannelId,
        playing: false,
        queue: { tracks: [] as unknown[] },
        get: () => undefined,
    }
}

type MockPermissionClient = NonNullable<Parameters<typeof resolveOauthGuildPermissionFallback>[0]>

function mockPermissionClient(opts: {
    guildId: string
    voiceStates?: Map<string, MockVoiceState>
    playerVoiceChannelId?: string | null
}): MockPermissionClient {
    const voiceStates = opts.voiceStates ?? new Map<string, MockVoiceState>()
    return {
        guilds: {
            cache: new Map([
                [
                    opts.guildId,
                    {
                        ownerId: "owner-1",
                        voiceStates: { cache: voiceStates },
                        members: {
                            me: undefined,
                            fetch: async () => null,
                        },
                    },
                ],
            ]),
        },
        lavalink: {
            getPlayer: (guildId: string) => {
                if (guildId !== opts.guildId) return null
                if (opts.playerVoiceChannelId === undefined) return null
                return mockLavalinkPlayer(opts.playerVoiceChannelId, opts.guildId)
            },
        },
    } as unknown as MockPermissionClient
}

function envWithOwner(OWNER_ID?: string): NodeJS.ProcessEnv {
    const env = { ...process.env }
    if (OWNER_ID === undefined) delete env.OWNER_ID
    else env.OWNER_ID = OWNER_ID
    return env
}

afterEach(() => {
    invalidatePermissionCache()
})

describe("parseEnvBotOwnerId", () => {
    it("accepts a snowflake and disables owner privileges when the value is not one", () => {
        assert.equal(parseEnvBotOwnerId(envWithOwner("12345678901234567")), "12345678901234567")
        assert.equal(parseEnvBotOwnerId(envWithOwner("not-a-snowflake")), undefined)
        assert.equal(parseEnvBotOwnerId(envWithOwner(undefined)), undefined)
    })
})

describe("resolveOauthGuildPermissionFallback", () => {
    const guildId = "guild-1"
    const userId = "user-1"

    it("grants playback when the user shares the bot voice channel", () => {
        const client = mockPermissionClient({
            guildId,
            voiceStates: new Map([[userId, { channelId: "vc-1" }]]),
            playerVoiceChannelId: "vc-1",
        })
        const result = resolveOauthGuildPermissionFallback(client, guildId, userId)
        assert.equal(result.inVoiceWithBot, true)
        assert.equal(result.permissions.includes(WebPermission.CONTROL_PLAYBACK), true)
    })

    it("strips playback when the user is in a different voice channel", () => {
        const client = mockPermissionClient({
            guildId,
            voiceStates: new Map([[userId, { channelId: "vc-other" }]]),
            playerVoiceChannelId: "vc-1",
        })
        const result = resolveOauthGuildPermissionFallback(client, guildId, userId)
        assert.equal(result.inVoiceWithBot, false)
        assert.equal(result.permissions.includes(WebPermission.CONTROL_PLAYBACK), false)
    })
})
