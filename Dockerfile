FROM mirror.gcr.io/library/node:22-slim AS node
FROM node AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/runner/package.json packages/runner/tsconfig.json ./packages/runner/
COPY packages/server/package.json packages/server/tsconfig.json ./packages/server/
COPY packages/web/package.json packages/web/tsconfig.json ./packages/web/
RUN npm ci --maxsockets=8 --fetch-timeout=60000
COPY packages ./packages
RUN npm run build

FROM mirror.gcr.io/library/node:22-slim AS desktop
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates tar gzip ripgrep && rm -rf /var/lib/apt/lists/*
RUN npm install -g @agentclientprotocol/claude-agent-acp@0.117.1 @agentclientprotocol/codex-acp@2.15.0 @anthropic-ai/claude-code@2.1.347 @openai/codex@0.177.4 && ln -sf /usr/local/bin/claude-agent-acp /usr/local/bin/claude-code-acp && npm cache clean --force
# The agent and browser share one headful X display. Start it on demand, never at image build time.
RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb xauth x11-utils x11vnc openbox chromium ffmpeg fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
    dbus-x11 at-spi2-core python3-gi gir1.2-atspi-2.0 python3-pyatspi xdotool xclip mousepad \
    && rm -rf /var/lib/apt/lists/*
RUN npm install -g open-computer-use@1.1.7 && npm cache clean --force
# Do not prompt to save a person's credentials in a shared session.
RUN mkdir -p /etc/chromium/policies/managed && printf '%s\n' \
    '{"PasswordManagerEnabled":false,"AutofillCreditCardEnabled":false,"AutofillAddressEnabled":false}' \
    > /etc/chromium/policies/managed/moyai.json

FROM desktop AS runner
ENV MOYAI_COMPUTER_ENABLED=true
WORKDIR /app
RUN mkdir -p /workspace && chown 1000:1000 /workspace
ENV NODE_ENV=production PORT=8788 WORKSPACE_DIR=/workspace HOME=/workspace
COPY --from=builder /app/package.json ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/runner/package.json ./packages/runner/
COPY --from=builder /app/packages/runner/dist ./packages/runner/dist
COPY --from=builder /app/node_modules ./node_modules
USER 1000:1000
EXPOSE 8788
CMD ["node", "packages/runner/dist/index.js"]

FROM mirror.gcr.io/library/node:22-slim AS server
WORKDIR /app
ENV NODE_ENV=production PORT=8787 MOYAI_STATIC_DIR=/app/packages/web/dist
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/
COPY --from=builder /app/packages/server/node_modules ./packages/server/node_modules
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/web/dist ./packages/web/dist
COPY --from=builder /app/node_modules ./node_modules
USER 1000:1000
EXPOSE 8787
CMD ["node", "packages/server/dist/index.js"]
