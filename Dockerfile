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
# Bundled Antigravity CLI (agy) for the Center-only Antigravity ACP provider.
# Enabled by default as the startup fallback binary (runtime idle updates are
# managed by Center under <CENTER_DATA_ROOT>/antigravity/cli). Pass
# `--build-arg INSTALL_AGY=false` to omit it, or bind-mount a verified Linux
# host binary read-only at /usr/local/bin/agy with PIBOT_AGY_BIN=/usr/local/bin/agy
# (see compose.host-agy.yaml). URLs and SHA-512 checksums match the official
# Linux manifests (https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_{amd64,arm64}.json).
ARG INSTALL_AGY=true
ARG AGY_VERSION=1.6.1
ARG AGY_AMD64_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/linux-x64/cli_linux_x64.tar.gz
ARG AGY_AMD64_SHA512=30b9f46b8d3574f6b264ea4599d98ef026e32b46e0bcb1605221d8e2796968adf7ab5e5fafefde73719bca5fc3cc481fdc2716061d0463c76961533e3ebcf2c0
ARG AGY_ARM64_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/linux-arm/cli_linux_arm64.tar.gz
ARG AGY_ARM64_SHA512=285b61051acd1d6ff45caf837e7ec8c967fd19ebaae3f9f497f1e1518d90c7eed0cff59a5d210d59f52488655868e405f4fef4cd3d9c9908cd7288edf75cd474
RUN if [ "$INSTALL_AGY" = "true" ]; then \
      arch="$(dpkg --print-architecture)"; \
      case "$arch" in \
        amd64) agy_url="$AGY_AMD64_URL"; agy_sha512="$AGY_AMD64_SHA512" ;; \
        arm64) agy_url="$AGY_ARM64_URL"; agy_sha512="$AGY_ARM64_SHA512" ;; \
        *) echo "Unsupported architecture for INSTALL_AGY: $arch" >&2; exit 1 ;; \
      esac; \
      case "$agy_url" in \
        *"/${AGY_VERSION}-"*) ;; \
        *) echo "AGY_URL does not match pinned AGY_VERSION=${AGY_VERSION}" >&2; exit 1 ;; \
      esac; \
      curl -fsSL --connect-timeout 20 --max-time 300 -o /tmp/agy.tar.gz "$agy_url" \
      && echo "${agy_sha512}  /tmp/agy.tar.gz" | sha512sum -c - \
      && tar -xzf /tmp/agy.tar.gz -C /tmp antigravity \
      && mv /tmp/antigravity /usr/local/bin/agy \
      && chmod 0755 /usr/local/bin/agy \
      && agy_ver="$(AGY_CLI_DISABLE_AUTO_UPDATE=true /usr/local/bin/agy --version | tr -d '\r\n')" \
      && if [ "$agy_ver" != "$AGY_VERSION" ]; then echo "Unexpected agy --version: ${agy_ver} (expected ${AGY_VERSION})" >&2; exit 1; fi \
      && rm -f /tmp/agy.tar.gz; \
    fi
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
USER node
EXPOSE 8080
CMD ["sh", "-c", "[ -x /opt/pibot-mijia/bin/python ] || node /app/scripts/install-mijia.mjs --target /opt/pibot-mijia --background || true; exec node /app/center-server/cli.js"]
