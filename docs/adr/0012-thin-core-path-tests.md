# Thin decision tests for core paths

ADR 0009 still runs `yarn test` before every commit and in CI, and tests still call the real function with fakes for Discord, Lavalink, Prisma, and the network. This decision narrows which behaviors get a test and how long that test may be. A core path is a slash command, Discord or Lavalink event, Bot API handler, or Dashboard action whose decision changes playback, who may do it, or saved state that playback or access reads back (playlists, player sessions, control channel, and the permission snapshot that gates play). Upload Alerts, Countdowns, Discord log forward, downloads, display-only commands, and forward-only Dashboard actions are outside that obligation. One file covers one behavior. One short case covers one distinct outcome. A pure policy with many inputs is one table. Static typecheck, lint, and Prettier stay the broad net. There is no browser or live-Discord end-to-end suite.

**Considered options**

- Keep a test for every reply, including helpers — rejected; the suite grew to about two thousand cases and re-tested the same decision at several layers.
- Merge every queue test into one area file — rejected; a failure would no longer name the decision.
- Add an end-to-end runner — rejected; it is slow and flaky, and it would not make the fakes more honest.
