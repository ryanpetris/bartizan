FROM node:24-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a
COPY --from=rust:1-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19 /usr/local/cargo /usr/local/cargo
COPY --from=rust:1-bookworm@sha256:2c873f08f668851095c2df73442a1a3097ba696d5a3ad46b05b52b69cf6b2e19 /usr/local/rustup /usr/local/rustup
ENV PATH="/usr/local/cargo/bin:${PATH}" RUSTUP_HOME=/usr/local/rustup
RUN apt-get update && apt-get install -y --no-install-recommends cmake binutils libarchive-tools && rm -rf /var/lib/apt/lists/*
WORKDIR /work
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG BARTIZAN_VERSION
ARG SOURCE_DATE_EPOCH
ENV BARTIZAN_VERSION=$BARTIZAN_VERSION SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH
RUN python3 tools/version.py && npm run ssh -- --release && npx --no-install electron-vite build && mkdir -p build && printf '%s\n' "$BARTIZAN_VERSION" > build/VERSION \
    && npx --no-install electron-builder --linux --x64 --dir --publish never --config.extraMetadata.version="$BARTIZAN_VERSION" \
    && find release/linux-unpacked -exec touch --no-dereference --date="@$SOURCE_DATE_EPOCH" {} + \
    && npx --no-install electron-builder --linux --x64 --prepackaged release/linux-unpacked --publish never --config.extraMetadata.version="$BARTIZAN_VERSION" \
    && python3 tools/check_release_archive.py "release/bartizan-$BARTIZAN_VERSION-linux-x64.tar.gz" "$BARTIZAN_VERSION"
