# Pin Node 24 + Alpine; apk packages are unpinned so repo updates within the Alpine minor do not break builds.
FROM node:24-alpine3.22 AS deps

WORKDIR /app

COPY docker/ytdlp-requirements.txt /tmp/ytdlp-requirements.txt
# Native build tools (e.g. sodium) + ffmpeg for any runtime checks during build.
RUN apk add --no-cache \
    python3 \
    py3-pip \
    ffmpeg \
    build-base \
    autoconf \
    automake \
    libtool \
    g++ \
    && python3 -m venv /opt/venv \
    && . /opt/venv/bin/activate \
    && pip3 install --no-cache-dir -r /tmp/ytdlp-requirements.txt \
    && ln -sf /opt/venv/bin/yt-dlp /usr/bin/yt-dlp

COPY package.json yarn.lock ./
COPY scripts/postinstall-prisma.mjs scripts/prepare-husky.mjs scripts/
RUN --mount=type=cache,target=/root/.cache/yarn,sharing=locked \
    yarn install --frozen-lockfile

# Schema and the one helper prisma.config.ts imports. A later source edit does not redo this install.
COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts
COPY src/util/prismaDatasourceUrl.ts ./src/util/prismaDatasourceUrl.ts
RUN yarn db:generate \
    && test -f node_modules/.prisma/client/default.js

FROM deps AS build

COPY . .
RUN yarn build:bot

# Runs in parallel with tsc. sodium is a production dependency and still compiles here.
FROM node:24-alpine3.22 AS prod-deps

WORKDIR /app

RUN apk add --no-cache \
    python3 \
    build-base \
    autoconf \
    automake \
    libtool \
    g++

COPY package.json yarn.lock ./
COPY scripts/postinstall-prisma.mjs scripts/prepare-husky.mjs scripts/
RUN --mount=type=cache,target=/root/.cache/yarn,sharing=locked \
    yarn install --production --frozen-lockfile

COPY --from=deps /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=deps /app/node_modules/@prisma/client ./node_modules/@prisma/client

# --- runtime image ---
FROM node:24-alpine3.22

WORKDIR /app

# Runtime: ffmpeg + Python for the copied venv; yt-dlp venv is built in the deps stage.
RUN apk add --no-cache \
    python3 \
    ffmpeg \
    su-exec \
    wget

COPY --from=deps /opt/venv /opt/venv
RUN ln -sf /opt/venv/bin/yt-dlp /usr/bin/yt-dlp

COPY package.json yarn.lock ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=deps /app/prisma ./prisma
COPY --from=deps /app/prisma.config.ts ./prisma.config.ts
# prisma.config.ts imports this compiled helper; `src/` is otherwise omitted from the runtime image.
COPY --from=build /app/dist/util/prismaDatasourceUrl.js ./src/util/prismaDatasourceUrl.js

# Runtime environment (inject via compose/K8s; do not bake secrets into the image):
#   Required for Lavalink: LAVALINK_HOST, LAVALINK_PORT, LAVALINK_PASSWORD, LAVALINK_NODE_ID, LAVALINK_SECURE
#   Bot: BOT_TOKEN, CLIENT_ID, and other vars from .env.example
#   Autoplay (Spotify Web API — same app as Lavalink Spotify plugin):
#     LAVALINK_SPOTIFY_CLIENT_ID, LAVALINK_SPOTIFY_CLIENT_SECRET
#   Optional autoplay overrides: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET
#   MusicBrainz fallback: MUSICBRAINZ_CONTACT or MUSICBRAINZ_CONTACT_URL; MUSICBRAINZ_SIMILAR=off to disable

COPY entrypoint.sh entrypoint.sh
COPY healthcheck.sh healthcheck.sh
# dos2unix only for CRLF normalization; remove before layer commit so it is not a runtime dependency.
RUN apk add --no-cache dos2unix \
    && dos2unix entrypoint.sh healthcheck.sh \
    && chmod +x entrypoint.sh healthcheck.sh \
    && apk del dos2unix \
    && test -f /app/dist/server.js \
    && test -f /app/prisma/schema.prisma \
    && test -d /app/prisma/migrations \
    && test -f /app/prisma.config.ts \
    && test -f /app/src/util/prismaDatasourceUrl.js \
    && test -f /app/node_modules/.prisma/client/default.js \
    && mkdir -p /app/storage \
    && chown -R node:node /app/dist /app/prisma /app/storage \
    && chown node:node /app \
    && chown node:node /app/package.json /app/yarn.lock /app/prisma.config.ts \
        /app/src/util/prismaDatasourceUrl.js \
        /app/entrypoint.sh /app/healthcheck.sh

# Entrypoint runs as root: generate lavaNodesConfig.js, chown /app/storage (and other writable paths), then su-exec node.
USER root

ENTRYPOINT ["/bin/sh", "/app/entrypoint.sh"]

# healthcheck.sh probes GET /health on BOT_API_PORT (Express bot API).
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD /bin/sh /app/healthcheck.sh
