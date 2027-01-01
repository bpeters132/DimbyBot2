import type { MovieNight, MovieNightSettings, MovieNightStatus } from "@prisma/client"
import { getPrismaClient } from "../lib/database.js"
import { normalizeOptionalDiscordSnowflake } from "../shared/discord-snowflake.js"

export type { MovieNight, MovieNightSettings, MovieNightStatus }

export type MovieNightInput = Pick<
    MovieNight,
    | "guildId"
    | "channelId"
    | "name"
    | "mediaId"
    | "mediaLabel"
    | "startsAt"
    | "createdBy"
    | "hostUserIds"
>

type MovieNightChanges = Partial<
    Pick<
        MovieNight,
        "roomId" | "mediaId" | "mediaLabel" | "noticeMessageId" | "announcementMessageId"
    >
>

function snowflake(value: string, field: string): string {
    const id = normalizeOptionalDiscordSnowflake(value)
    if (!id) throw new Error(`Movie night: invalid Discord id for ${field}.`)
    return id
}

/** Movie night storage. One object, so tests can replace single methods. */
export const movieNightDb = {
    async getSettings(guildId: string): Promise<MovieNightSettings | null> {
        return getPrismaClient().movieNightSettings.findUnique({ where: { guildId } })
    },

    /** Changes only the given defaults. */
    async saveSettings(
        guildId: string,
        changes: Partial<Omit<MovieNightSettings, "guildId">>
    ): Promise<MovieNightSettings> {
        const id = snowflake(guildId, "guildId")
        return getPrismaClient().movieNightSettings.upsert({
            where: { guildId: id },
            create: { guildId: id, ...changes },
            update: changes,
        })
    },

    async createNight(input: MovieNightInput): Promise<MovieNight> {
        return getPrismaClient().movieNight.create({
            data: {
                ...input,
                guildId: snowflake(input.guildId, "guildId"),
                channelId: snowflake(input.channelId, "channelId"),
                createdBy: snowflake(input.createdBy, "createdBy"),
                hostUserIds: input.hostUserIds.map((id) => snowflake(id, "hostUserIds")),
            },
        })
    },

    async getNight(id: number): Promise<MovieNight | null> {
        return getPrismaClient().movieNight.findUnique({ where: { id } })
    },

    /** A server's nights in these states, soonest first. */
    async listForGuild(guildId: string, statuses: MovieNightStatus[]): Promise<MovieNight[]> {
        return getPrismaClient().movieNight.findMany({
            where: { guildId, status: { in: statuses } },
            orderBy: { startsAt: "asc" },
        })
    },

    /** Scheduled nights whose time has come. */
    async listDue(now: Date): Promise<MovieNight[]> {
        return getPrismaClient().movieNight.findMany({
            where: { status: "scheduled", startsAt: { lte: now } },
            orderBy: { startsAt: "asc" },
        })
    },

    async listOpen(): Promise<MovieNight[]> {
        return getPrismaClient().movieNight.findMany({ where: { status: "open" } })
    },

    async updateNight(id: number, changes: MovieNightChanges): Promise<void> {
        await getPrismaClient().movieNight.update({ where: { id }, data: changes })
    },

    /**
     * Moves a night from one state to another.
     * @returns false when it was no longer in `from`, so only one caller acts on each change.
     */
    async moveNight(
        id: number,
        from: MovieNightStatus,
        to: MovieNightStatus,
        changes: MovieNightChanges = {}
    ): Promise<boolean> {
        const result = await getPrismaClient().movieNight.updateMany({
            where: { id, status: from },
            data: { ...changes, status: to },
        })
        return result.count > 0
    },
}
