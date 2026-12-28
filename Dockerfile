# syntax=docker/dockerfile:1
FROM node:26.13.0-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY assets/ assets/
COPY center-contract/ center-contract/
COPY host-core/ host-core/
COPY web/ web/
COPY desktop/web/src/ desktop/web/src/
COPY center-web/ center-web/
RUN npm ci --prefix center-web && npm run --prefix center-web build
COPY center-server/ center-server/
RUN npm ci --prefix center-server --omit=dev
RUN npm ci --prefix host-core --omit=dev
COPY plugins/ plugins/
COPY preset-skills/ preset-skills/
COPY scripts/prepare-builtin-plugins.mjs scripts/prepare-builtin-plugins.mjs
RUN node scripts/prepare-builtin-plugins.mjs

FROM node:26.13.0-bookworm
LABEL org.opencontainers.image.source="https://github.com/FireSpoonYZ/PiBot"
# Bot learning runs Python only in the Center. Bookworm provides Python 3.11
# for center-server/learning-engine/vendor/. Set PIBOT_LEARNING_PYTHON to
# select an interpreter explicitly; the default is python3.
# python3-venv is also included for the isolated Mi Home runtime.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
# Official Bitwarden CLI for the Vaultwarden adapter
# (center-server/vaultwarden-client.js): pinned version, pure-JS package with no
# native optional deps so amd64 and arm64 builds work identically. Installed
# into its own prefix; center-server/host-core lockfiles stay untouched.
# The adapter spawns it only on the container loopback via `bw serve`.
ARG BW_CLI_VERSION=2026.10.1
RUN mkdir -p /opt/bitwarden-cli && cd /opt/bitwarden-cli \
    && npm init -y >/dev/null \
    && npm install --omit=dev --ignore-scripts --no-audit --no-fund --save-exact "@bitwarden/cli@${BW_CLI_VERSION}" \
    && ln -s /opt/bitwarden-cli/node_modules/.bin/bw /usr/local/bin/bw
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/center-contract/ ./center-contract/
COPY --from=build --chown=node:node /app/center-server/ ./center-server/
COPY --from=build --chown=node:node /app/center-web/dist/ ./center-web/dist/
COPY --from=build --chown=node:node /app/host-core/ ./host-core/
COPY --from=build --chown=node:node /app/build/builtin-plugins/ ./build/builtin-plugins/
COPY --chown=node:node LICENSE THIRD_PARTY_NOTICES.md ./
COPY --chown=node:node licenses/ ./licenses/
COPY --chown=node:node plugins/ ./plugins/
RUN mkdir -p /data && chown node:node /data
# Stand-alone Mi Home stdio runtime placed last so switching INSTALL_MIJIA keeps
# earlier app and CLI layers cached. Local builds pre-install pinned wheels into
# read-only /opt/pibot-mijia; public builds pass INSTALL_MIJIA=false and install
# on first start into a private node-owned /opt/pibot-mijia.
ARG INSTALL_MIJIA=true
COPY --chmod=0755 scripts/install-mijia.mjs /app/scripts/install-mijia.mjs
RUN if [ "$INSTALL_MIJIA" = "true" ]; then \
      node /app/scripts/install-mijia.mjs --target /opt/pibot-mijia --requirements /app/center-server/mijia/requirements.txt; \
    else \
      mkdir -p /opt/pibot-mijia && chown node:node /opt/pibot-mijia && chmod 0700 /opt/pibot-mijia; \
    fi
# Antigravity CLI (agy) is never bundled in this image; mount a verified Linux
# host binary read-only at /usr/local/bin/agy only when enabling Antigravity.
# Default startup pins PIBOT_AGY_BIN, disables auto-update/legacy cache, and
# marks AGY unavailable unless a valid read-only mount is present.
COPY --chmod=0755 scripts/center-docker-start.sh /app/scripts/center-docker-start.sh
ENV PIBOT_AGY_BIN=/usr/local/bin/agy \
    PIBOT_AGY_AUTO_UPDATE=false
USER node
EXPOSE 8080
CMD ["/app/scripts/center-docker-start.sh"]
