# Deploy the commit SHA, cache layers separately

Main builds the Bot, Dashboard, and Lavalink images in parallel on `ubuntu-latest` and reuses unchanged layers from per-image GHCR `:buildcache` tags. Production compose pulls and starts only `:<commit sha>`. `:latest` is still pushed and is never written into the deploy host `.env`. `:buildcache` is not a deploy tag. The Lavalink plugin volume is deleted on every deploy because Lavalink downloads plugins when the container starts, not from the image. Pull requests run `tests.yml`. A push to `main` runs that same validation once inside the deploy workflow, then builds.

## Considered options

Rebuilding with `--no-cache` was rejected: unchanged Yarn and Alpine layers were the slow part, and a content-addressed cache still rebuilds a layer when its inputs change. Skipping an image whose paths did not change was rejected because production pulls this commit's SHA for all three images, so a skipped push would leave a tag missing. Larger runners and a remote builder were left for later. The serial job and one shared Actions cache were the clock. Builds stay on `ubuntu-latest`.
