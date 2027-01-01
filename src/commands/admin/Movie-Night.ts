import {
    ChannelType,
    EmbedBuilder,
    escapeMarkdown,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder,
    type AutocompleteInteraction,
    type ChatInputCommandInteraction,
    type GuildTextBasedChannel,
    type Message,
    type SlashCommandSubcommandBuilder,
} from "discord.js"
import type BotClient from "../../lib/BotClient.js"
import {
    movieNightDb,
    type MovieNight,
    type MovieNightInput,
} from "../../repositories/movieNightRepository.js"
import {
    changeMovieNightTitle,
    controlMovieNightRoom,
    endMovieNightRoom,
    getMovieNightItem,
    getMovieNightRoom,
    movieNightConfig,
    MovieNightError,
    searchMovieNightEpisodes,
    searchMovieNightTitles,
    type MovieNightItem,
} from "../../util/movieNightClient.js"
import {
    errorText,
    hostLinksText,
    movieNightErrorText,
    movieNightTime,
    noticeMessage,
} from "../../util/movieNightMessages.js"
import {
    cancelNight,
    closePostIfOver,
    finishNight,
    openNightNow,
    refreshAnnouncement,
} from "../../util/movieNightScheduler.js"
import { parseEventDateTime } from "../../util/parseEventDateTime.js"
import { TIME_ZONE_CHOICES } from "../../util/timeZoneChoices.js"

const REQUIRED_CHANNEL_PERMS = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
]
const MAX_CHOICES = 25
const MAX_CHOICE_LENGTH = 100
/** Almighty Movie Night's limit for a room name. */
const MAX_NAME_LENGTH = 80
/** Ids from the library search. Anything else was typed by hand. */
const MEDIA_ID_RE = /^[0-9a-f]{32}$/
const EMBED_DESCRIPTION_LIMIT = 4096

/** A problem to show the admin as written. */
class UserError extends Error {}

function clip(text: string, length: number): string {
    return text.length > length ? `${text.slice(0, length - 1)}…` : text
}

function addTitle(sub: SlashCommandSubcommandBuilder, required: boolean) {
    return sub.addStringOption((opt) =>
        opt
            .setName("title")
            .setDescription("Film or show to play. Start typing to search")
            .setRequired(required)
            .setAutocomplete(true)
    )
}

function addEpisode(sub: SlashCommandSubcommandBuilder) {
    return sub.addStringOption((opt) =>
        opt
            .setName("episode")
            .setDescription("Episode, for a show (defaults to the first)")
            .setAutocomplete(true)
    )
}

function addName(sub: SlashCommandSubcommandBuilder) {
    return sub.addStringOption((opt) =>
        opt
            .setName("name")
            .setDescription("Name for the night (defaults to the film)")
            .setMaxLength(MAX_NAME_LENGTH)
    )
}

function addChannel(sub: SlashCommandSubcommandBuilder, description: string) {
    return sub.addChannelOption((opt) =>
        opt
            .setName("channel")
            .setDescription(description)
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    )
}

function addTimeZone(sub: SlashCommandSubcommandBuilder, description: string) {
    return sub.addStringOption((opt) =>
        opt
            .setName("timezone")
            .setDescription(description)
            .addChoices(...TIME_ZONE_CHOICES)
    )
}

function addCohost(sub: SlashCommandSubcommandBuilder) {
    return sub.addUserOption((opt) =>
        opt.setName("cohost").setDescription("Someone else to send the host link to")
    )
}

function nightSubcommand(name: string, description: string) {
    return (sub: SlashCommandSubcommandBuilder) =>
        addNight(sub.setName(name).setDescription(description))
}

function addNight(sub: SlashCommandSubcommandBuilder) {
    return sub.addStringOption((opt) =>
        opt
            .setName("night")
            .setDescription("Which night (not needed when there is only one)")
            .setAutocomplete(true)
    )
}

const CHANNEL_DEFAULT = "Channel to announce in (defaults to the one from setup)"

const data = new SlashCommandBuilder()
    .setName("movienight")
    .setDescription("Schedule and run watch parties on Almighty Movie Night.")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addSubcommand((sub) => {
        sub.setName("setup").setDescription("Set this server's defaults, or show them.")
        addChannel(sub, "Channel to announce movie nights in")
        addTimeZone(sub, "Time zone for start times")
        return sub.addRoleOption((opt) =>
            opt.setName("mention_role").setDescription("Role to ping when a room opens")
        )
    })
    .addSubcommand((sub) => {
        sub.setName("schedule").setDescription("Schedule a movie night.")
        addTitle(sub, true)
        sub.addStringOption((opt) =>
            opt.setName("date").setDescription("Date as YYYY-MM-DD").setRequired(true)
        )
        sub.addStringOption((opt) =>
            opt.setName("time").setDescription("Time as 24-hour HH:MM").setRequired(true)
        )
        addEpisode(sub)
        addName(sub)
        addChannel(sub, CHANNEL_DEFAULT)
        addTimeZone(sub, "Time zone for the start (defaults to the one from setup)")
        return addCohost(sub)
    })
    .addSubcommand((sub) => {
        sub.setName("open").setDescription("Open a room now, with the film paused.")
        addTitle(sub, false)
        addEpisode(sub)
        addName(sub)
        addChannel(sub, CHANNEL_DEFAULT)
        return addCohost(sub)
    })
    .addSubcommand((sub) =>
        sub.setName("list").setDescription("Show upcoming and open movie nights.")
    )
    .addSubcommand(nightSubcommand("cancel", "Cancel a scheduled movie night."))
    .addSubcommand(nightSubcommand("links", "Show the host link, viewer link, and room code."))
    .addSubcommand(nightSubcommand("play", "Start or resume the film."))
    .addSubcommand(nightSubcommand("pause", "Pause the film."))
    .addSubcommand(nightSubcommand("skip", "Skip to what plays next."))
    .addSubcommand((sub) => {
        sub.setName("change").setDescription("Change the film in an open room.")
        addTitle(sub, true)
        addEpisode(sub)
        return addNight(sub)
    })
    .addSubcommand(nightSubcommand("end", "End the room for everyone."))

type Handler = (
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
) => Promise<unknown>

const handlers: Record<string, Handler> = {
    setup: handleSetup,
    schedule: handleSchedule,
    open: handleOpen,
    list: handleList,
    cancel: handleCancel,
    links: handleLinks,
    play: handleControl,
    pause: handleControl,
    skip: handleControl,
    change: handleChange,
    end: handleEnd,
}

export default {
    data,
    category: "admin",

    async autocomplete(interaction: AutocompleteInteraction, client: BotClient): Promise<void> {
        const { guildId } = interaction
        let choices: { name: string; value: string }[] = []
        if (guildId && movieNightConfig()) {
            try {
                choices = await findChoices(interaction, guildId)
            } catch (error: unknown) {
                client.debug(`[movie-night] Autocomplete failed: ${errorText(error)}`)
            }
        }
        await interaction.respond(
            choices
                .slice(0, MAX_CHOICES)
                .map(({ name, value }) => ({ name: clip(name, MAX_CHOICE_LENGTH), value }))
        )
    },

    async execute(interaction: ChatInputCommandInteraction, client: BotClient): Promise<unknown> {
        const { guildId } = interaction
        if (!guildId || !movieNightConfig()) {
            return interaction.reply({
                content: "Movie nights are not available right now.",
                flags: [MessageFlags.Ephemeral],
            })
        }
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] })
        try {
            return await handlers[interaction.options.getSubcommand()]?.(
                interaction,
                client,
                guildId
            )
        } catch (error: unknown) {
            if (error instanceof UserError) {
                return interaction.editReply({ content: error.message })
            }
            if (error instanceof MovieNightError) {
                client.warn(`[movie-night] Command failed (${error.code}): ${error.message}`)
                return interaction.editReply({ content: movieNightErrorText(error) })
            }
            client.error(`[movie-night] Command failed: ${errorText(error)}`)
            return interaction.editReply({
                content: "An error occurred while processing your request.",
            })
        }
    },
}

async function findChoices(
    interaction: AutocompleteInteraction,
    guildId: string
): Promise<{ name: string; value: string }[]> {
    const { name, value } = interaction.options.getFocused(true)
    const toChoice = (item: MovieNightItem) => ({ name: item.label, value: item.id })
    if (name === "title") {
        return (await searchMovieNightTitles(value)).map(toChoice)
    }
    if (name === "episode") {
        const title = interaction.options.getString("title") ?? ""
        return MEDIA_ID_RE.test(title)
            ? (await searchMovieNightEpisodes(title, value)).map(toChoice)
            : []
    }
    const nights = await movieNightDb.listForGuild(guildId, [
        interaction.options.getSubcommand() === "cancel" ? "scheduled" : "open",
    ])
    return nights
        .map((night) => ({ name: `#${night.id} ${night.name}`, value: String(night.id) }))
        .filter((choice) => choice.name.toLowerCase().includes(value.toLowerCase()))
}

/** The library item the admin picked, or null when they left the title out. */
async function pickMedia(interaction: ChatInputCommandInteraction): Promise<MovieNightItem | null> {
    const title = interaction.options.getString("title")?.trim()
    const episode = interaction.options.getString("episode")?.trim()
    if (!title) {
        if (episode) throw new UserError("Choose a title for that episode.")
        return null
    }
    const titleId = MEDIA_ID_RE.test(title)
        ? title
        : onlyMatch(await searchMovieNightTitles(title), title)
    if (!episode) return requireItem(titleId)
    return requireItem(
        MEDIA_ID_RE.test(episode)
            ? episode
            : onlyMatch(await searchMovieNightEpisodes(titleId, episode), episode)
    )
}

function onlyMatch(items: MovieNightItem[], typed: string): string {
    const exact = items.filter((item) => item.label.toLowerCase() === typed.toLowerCase())
    const [match, ...others] = exact.length > 0 ? exact : items
    const shown = escapeMarkdown(clip(typed, MAX_CHOICE_LENGTH))
    if (!match) throw new UserError(`Nothing in the library matches **${shown}**.`)
    if (others.length > 0) {
        throw new UserError(`More than one match for **${shown}**. Pick one from the list.`)
    }
    return match.id
}

/** Looks the id up again, because the label includes the show's name and the episode. */
async function requireItem(id: string): Promise<MovieNightItem> {
    const item = await getMovieNightItem(id)
    if (!item) throw new UserError("That title is no longer in the library.")
    return item
}

/** The night named in the command, or the only one in that state. Never another server's. */
async function pickNight(
    interaction: ChatInputCommandInteraction,
    guildId: string,
    status: "scheduled" | "open"
): Promise<MovieNight> {
    const nights = await movieNightDb.listForGuild(guildId, [status])
    const typed = interaction.options.getString("night")
    if (typed !== null) {
        const night = nights.find(({ id }) => String(id) === typed.trim().replace(/^#/, ""))
        if (!night) throw new UserError(`There is no ${status} movie night with that number here.`)
        return night
    }
    const [night, ...others] = nights
    if (!night) throw new UserError(`There are no ${status} movie nights in this server.`)
    if (others.length > 0) throw new UserError("There is more than one. Choose it with `night`.")
    return night
}

function requireRoomId(night: MovieNight): string {
    if (!night.roomId) throw new UserError("That movie night has no room.")
    return night.roomId
}

/** Runs something on a night's room, and closes the night when the room turns out to be gone. */
async function withRoom<T>(
    client: BotClient,
    night: MovieNight,
    work: (roomId: string) => Promise<T>
): Promise<T> {
    try {
        return await work(requireRoomId(night))
    } catch (error: unknown) {
        if (error instanceof MovieNightError && error.code === "room-not-found") {
            await finishNight(client, night)
        }
        throw error
    }
}

async function pickChannel(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    fallbackId: string | null
): Promise<GuildTextBasedChannel> {
    const channelId = interaction.options.getChannel("channel")?.id ?? fallbackId
    if (!channelId) {
        throw new UserError("Choose a `channel`, or set a default with `/movienight setup`.")
    }
    const channel = await client.channels.fetch(channelId).catch((): null => null)
    if (!channel?.isTextBased() || channel.isDMBased()) {
        throw new UserError("I can't see that channel. Choose another `channel`.")
    }
    const me = client.user
    if (!me || !channel.permissionsFor(me)?.has(REQUIRED_CHANNEL_PERMS)) {
        throw new UserError(
            `I need View Channel, Send Messages, and Embed Links in <#${channelId}>.`
        )
    }
    return channel
}

function newNight(
    interaction: ChatInputCommandInteraction,
    guildId: string,
    channelId: string,
    media: MovieNightItem | null,
    startsAt: Date
): MovieNightInput {
    const cohost = interaction.options.getUser("cohost")
    if (cohost?.bot) throw new UserError("A bot can't be a co-host.")
    const name = interaction.options.getString("name")?.trim()
    return {
        guildId,
        channelId,
        name: clip(name || media?.label || "Movie night", MAX_NAME_LENGTH),
        mediaId: media?.id ?? null,
        mediaLabel: media?.label ?? null,
        startsAt,
        createdBy: interaction.user.id,
        hostUserIds: [...new Set([interaction.user.id, ...(cohost ? [cohost.id] : [])])],
    }
}

async function handleSetup(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const timeZone = interaction.options.getString("timezone")
    const role = interaction.options.getRole("mention_role")
    if (role?.id === guildId) throw new UserError("Choose a role other than @everyone.")
    const channel = interaction.options.getChannel("channel")
        ? await pickChannel(interaction, client, null)
        : null
    const settings =
        channel || timeZone || role
            ? await movieNightDb.saveSettings(guildId, {
                  ...(channel ? { channelId: channel.id } : {}),
                  ...(timeZone ? { timeZone } : {}),
                  ...(role ? { mentionRoleId: role.id } : {}),
              })
            : await movieNightDb.getSettings(guildId)
    return interaction.editReply({
        content: [
            `Channel: ${settings?.channelId ? `<#${settings.channelId}>` : "not set"}`,
            `Time zone: ${settings?.timeZone ?? "not set"}`,
            `Role to ping: ${settings?.mentionRoleId ? `<@&${settings.mentionRoleId}>` : "none"}`,
        ].join("\n"),
    })
}

async function handleSchedule(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const settings = await movieNightDb.getSettings(guildId)
    const timeZone = interaction.options.getString("timezone") ?? settings?.timeZone
    if (!timeZone) {
        throw new UserError("Choose a `timezone`, or set a default with `/movienight setup`.")
    }
    const start = parseEventDateTime(
        interaction.options.getString("date") ?? "",
        interaction.options.getString("time") ?? "",
        timeZone
    )
    if (start.ok === false) throw new UserError(start.error)
    const startsAt = new Date(start.epochSeconds * 1000)
    if (startsAt.getTime() <= Date.now()) {
        throw new UserError("That time has passed. Use `/movienight open` to open a room now.")
    }
    const channel = await pickChannel(interaction, client, settings?.channelId ?? null)
    const media = await pickMedia(interaction)
    const night = await movieNightDb.createNight(
        newNight(interaction, guildId, channel.id, media, startsAt)
    )
    let notice: Message | undefined
    try {
        notice = await channel.send(noticeMessage(night))
        const saved = await movieNightDb.updateNight(night.id, { noticeMessageId: notice.id })
        await closePostIfOver(client, saved, notice.id)
    } catch (error: unknown) {
        client.warn(`[movie-night] Could not post notice #${night.id}: ${errorText(error)}`)
        const label = `**${escapeMarkdown(night.name)}** (#${night.id})`
        let outcome = "so nothing was scheduled."
        // Cancel first, so the night cannot open while Discord is deleting the notice.
        try {
            if (!(await cancelNight(client, night))) {
                outcome = `but ${label} had already opened or closed. Check \`/movienight list\`.`
            }
        } catch (cancelError: unknown) {
            client.error(
                `[movie-night] Could not cancel #${night.id} after its notice failed: ${errorText(cancelError)}`
            )
            outcome = `and could not cancel ${label}. It may still open on ${movieNightTime(night)}. Before scheduling it again, check \`/movienight list\` and remove it with \`/movienight cancel\`.`
        }
        // Its id was not saved, so nothing else can take it down, even if the cancel failed.
        await notice?.delete().catch((deleteError: unknown) => {
            client.warn(
                `[movie-night] Could not delete notice #${night.id}: ${errorText(deleteError)}`
            )
        })
        throw new UserError(`I could not finish posting in <#${channel.id}>, ${outcome}`)
    }
    return interaction.editReply({
        content: [
            `Scheduled **${escapeMarkdown(night.name)}** (#${night.id}) for ${movieNightTime(night)} in <#${channel.id}>.`,
            "The room opens then with the film paused, and I will send the host link by direct message.",
        ].join("\n"),
    })
}

async function handleOpen(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const settings = await movieNightDb.getSettings(guildId)
    const channel = await pickChannel(interaction, client, settings?.channelId ?? null)
    const media = await pickMedia(interaction)
    const night = await movieNightDb.createNight(
        newNight(interaction, guildId, channel.id, media, new Date())
    )
    const opened = await openNightNow(client, night.id)
    return interaction.editReply({
        content: opened
            ? `Opened **${escapeMarkdown(night.name)}** (#${night.id}) in <#${channel.id}>. The host link is in your direct messages, or use \`/movienight links\`.`
            : "That movie night was cancelled before it opened.",
    })
}

async function handleList(
    interaction: ChatInputCommandInteraction,
    _client: BotClient,
    guildId: string
): Promise<unknown> {
    const nights = await movieNightDb.listForGuild(guildId, ["open", "scheduled"])
    if (nights.length === 0) {
        return interaction.editReply({
            content: "No movie nights. Use `/movienight schedule` to add one.",
        })
    }
    const lines = nights.map((night) => {
        const when = night.status === "open" ? "Open now" : movieNightTime(night)
        return `**#${night.id}** ${escapeMarkdown(night.name)}\n${when} in <#${night.channelId}>`
    })
    const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle("Movie nights")
        .setDescription(clip(lines.join("\n\n"), EMBED_DESCRIPTION_LIMIT))
    return interaction.editReply({ embeds: [embed] })
}

async function handleCancel(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const night = await pickNight(interaction, guildId, "scheduled")
    const cancelled = await cancelNight(client, night)
    return interaction.editReply({
        content: cancelled
            ? `Cancelled **${escapeMarkdown(night.name)}**.`
            : "That movie night has just opened. Use `/movienight end` to end it.",
    })
}

async function handleLinks(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const night = await pickNight(interaction, guildId, "open")
    const room = await withRoom(client, night, getMovieNightRoom)
    return interaction.editReply({ content: hostLinksText(night, room) })
}

async function handleControl(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const night = await pickNight(interaction, guildId, "open")
    const subcommand = interaction.options.getSubcommand()
    const action = subcommand === "skip" ? "next" : subcommand === "pause" ? "pause" : "play"
    const room = await withRoom(client, night, (roomId) => controlMovieNightRoom(roomId, action))
    const title = escapeMarkdown(room.currentTitle)
    const content = !room.playing
        ? `Paused **${title}**.`
        : room.viewerCount === 0
          ? `**${title}** will start when someone joins.`
          : `Playing **${title}**.`
    return interaction.editReply({ content })
}

async function handleChange(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const night = await pickNight(interaction, guildId, "open")
    const media = await pickMedia(interaction)
    if (!media) throw new UserError("Choose a title.")
    const room = await withRoom(client, night, (roomId) => changeMovieNightTitle(roomId, media.id))
    await movieNightDb.updateNight(night.id, { mediaId: media.id, mediaLabel: media.label })
    await refreshAnnouncement(client, night.id, room)
    const label = escapeMarkdown(media.label)
    return interaction.editReply({
        content: room.playing
            ? `Changed the film to **${label}**.`
            : `Changed the film to **${label}**. It is paused.`,
    })
}

async function handleEnd(
    interaction: ChatInputCommandInteraction,
    client: BotClient,
    guildId: string
): Promise<unknown> {
    const night = await pickNight(interaction, guildId, "open")
    await endMovieNightRoom(requireRoomId(night))
    await finishNight(client, night)
    return interaction.editReply({ content: `Ended **${escapeMarkdown(night.name)}**.` })
}
