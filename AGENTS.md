# Repository Guidelines

This repo is **two applications**. Names are in [`GLOSSARY.md`](GLOSSARY.md); load-bearing trade-offs are in [`docs/adr/`](docs/adr/). Docker, host Node, and `dev-env.sh` live in [`README.md`](README.md).

## Two applications

- **Bot** — Discord process (slash commands, playback, Bot API). Entry: [`src/server.ts`](src/server.ts) → `dist/server.js`. Do not extend leftover [`src/index.ts`](src/index.ts).
- **Dashboard** — Next.js UI in nested [`src/web/`](src/web/). Do not call it a portal, control panel, or “web app” as a second name.
- **Contract** — The Dashboard talks to the Bot over HTTP/WebSocket and env-configured URLs. Never import `src/web/` from Bot code. Logic used by both apps goes in [`src/shared/`](src/shared/).
- **Compile graphs** — Root `tsc` uses `rootDir: src` and `exclude: ["src/web"]`. `yarn build:bot` does not emit the Dashboard. Nested `src/web/` plus that exclude is the layout; do not relocate the Dashboard unless a human asks. See [ADR 0007](docs/adr/0007-two-apps-nested-dashboard.md).

## Bot placement (`src/` except `src/web/`)

- `src/commands/`, `src/events/`, `src/deploy/` — Discord surface
- `src/botApi/` — HTTP/WS handlers the Dashboard calls
- `src/repositories/` and [`prisma/`](prisma/) — persistence
- `src/lib/` — Bot runtime services (client, logger, database)
- `src/util/` — Bot helpers
- `src/shared/` — isomorphic logic for both apps (root `tsc` emits `dist/shared/`; Dashboard imports `@/shared/*`)
- `src/workers/` — isolated workers
- `src/types/` — shared command/client types (`Command` uses `SlashCommandData` + `SlashCommandExecute`; `BotClient` is exported for helpers)

## Dashboard placement (`src/web/`)

- `src/web/app/` — routes, layouts, and route-local UI only. No reusable `lib/`, `utils/`, or shared server modules under `app/`.
- `src/web/server/` — Next server-only helpers (`next/headers`, Bot API proxies) **and** all `"use server"` files as `*.actions.ts` (one concern per file or a small related group).
- `src/web/lib/` — helpers that are not Next-server-bound. **Do not add** new `"use server"` modules under `src/web/lib/actions/` (`player.actions.ts` / `playlist.actions.ts` stay until a later move).
- `src/web/components/`, `src/web/hooks/` — UI. Prefer `*.actions.ts` over `fetch("/api/...")` when the work should run on the server with cookies forwarded.
- `app/api/**/route.ts` — thin HTTP contracts; import from `@/server/*` or `@/lib/*`.

## Scripts

Use **Yarn**, not npm (`packageManager` in `package.json`).

- `yarn install` — root Bot dependencies
- `yarn web:install` — Dashboard dependencies (`src/web/`)
- `yarn build:bot` — root `tsc` → `dist/` (Dashboard is not part of this emit)
- `yarn build:web` — Dashboard production build
- `yarn build` — both apps (local/CI full stack)
- `yarn typecheck` — root `tsc --noEmit`, then `tsconfig.tests.json`, then Dashboard `tsc --noEmit`
- `yarn lint` — ESLint (`eslint.config.js`)
- `yarn prettier --check .` / `yarn prettier --write .`
- `yarn test` — `yarn test:bot` then `yarn test:web`
- `yarn start` — compiled Bot (`node dist/server.js`); build the Bot first
- `yarn dev` / `yarn dev:web` — Bot watch + nodemon; Dashboard Next dev server
- `yarn deployGlobal` / `yarn destroyGlobal` / `yarn deployGuild` / `yarn destroyGuild` — slash commands (need `dist/deploy/`; `deployGuild` needs `GUILD_ID`)

Bring-up, Compose, and Node-on-host details: [README.md](README.md).

## Coding style

- TypeScript ESM. Bot local imports use `.js` extensions (NodeNext). Indentation: 4 spaces. Semicolons off; Prettier in `.prettierrc.json` (print width 100, double quotes).
- **TSDoc:** Short `/** … */` summaries on non-obvious exports and non-trivial logic (Discord/Lavalink/security invariants). Use real TypeScript parameter and return types; do not duplicate them with `@param {import('…')}`. Skip noise on obvious getters and wrappers.
- **`strict` is on** in both tsconfigs, including `strictNullChecks`, `noImplicitAny`, and the rest of the strict family (`strictFunctionTypes`, `strictBindCallApply`, `strictPropertyInitialization`, `noImplicitThis`, `useUnknownInCatchVariables`, `alwaysStrict`, `strictBuiltinIteratorReturn`). Do not relax those flags.
- **ESLint** (`eslint.config.js`, both apps) errors on `@typescript-eslint/no-explicit-any`, unsafe assignment, argument, call, member access, and return. `@ts-ignore`, `@ts-expect-error`, and `@ts-nocheck` are errors with no description exception. Implicit `any` is the compiler flag (`noImplicitAny`); the plugin has no separate rule. Do not disable that ban, and do not replace a suppression with `any`. An inline `eslint-disable` of another rule is allowed only on that line, with a reason, and only when a real type fix is not possible — never a file-wide or repo-wide waiver.
- Root `lavaNodesConfig.d.ts` types generated `lavaNodesConfig.js`.

## Testing

Typecheck, lint, Prettier, and tests apply to **both** the Bot and the Dashboard. Static checks are the broad net. A test catches wrong audio, wrong access, or corrupted playback state. [ADR 0009](docs/adr/0009-entry-point-tests-and-commit-gate.md) is the commit gate. [ADR 0012](docs/adr/0012-thin-core-path-tests.md) is which behaviors get a test.

`yarn test` runs before every commit. The Husky `pre-commit` hook blocks the commit, and the CI validate job runs the same script on pull requests and on `main` (image build and push stay on `main` and `workflow_dispatch`). Do not commit when the suite is red, and do not skip the hook.

A new test is required only for a new core-path outcome: a slash command, Discord or Lavalink event, Bot API handler, or Dashboard action whose decision changes playback, who may do it, or saved state that playback or access reads back (playlists, player sessions, the control channel, and the permission snapshot that gates play). One file per behavior. One short case per distinct outcome. Call the real function and the real helpers. Fake only Discord, Lavalink, Prisma, and the network. A helper is tested only when it owns that decision and no entry-point case already asserts it. A pure policy with many inputs is one table. There is no browser or live-Discord end-to-end suite.

A bug fix or security fix on a core path updates the case that would have failed on the old behavior. A refactor that does not change a reply, status, or security decision does not require a test edit. Do not add a test for Upload Alerts, Countdowns, Discord log forward, downloads, display-only commands, or a Dashboard action that only maps a Bot API response.

- Put `*.test.ts` under `tests/`, mirroring the source path (`src/commands/music/Skip.ts` → `tests/commands/music/Skip.test.ts`). Dashboard tests go in `tests/web/`. Shared fakes live in `tests/test-support/`. Do not place tests next to production files.
- Style: Node `node:test` + `tsx` + `node:assert/strict`. Cases stay short. `Skip.test.ts` is the entry-point shape.
- Dashboard tests are decision tests of `server/` and `lib/` helpers that decide access or playback, not a React Testing Library suite unless asked.
- `yarn test:bot` runs `tests/` except `tests/web/`. `yarn test:web` uses the Dashboard tsconfig so `@/*` and `@/shared/*` resolve.

## Pull requests

Keep messages short and descriptive (e.g. `fix lavalink reconnect`). PRs need a clear summary; include config notes and screenshots or logs when behavior changes.

## Configuration and secrets

Local dev needs `.env` and `lavaNodesConfig.js` in the repo root. Use `.env.example` and `lavaNodesConfig.js.example`. Never commit tokens or credentials.

## Tooling

Prefer MCP resources when available; use Context7 for library and framework docs.

After substantive code changes, run:

```bash
yarn typecheck
yarn lint
yarn prettier --check .
yarn test
```
