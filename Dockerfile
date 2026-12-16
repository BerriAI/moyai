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

FROM mirror.gcr.io/library/node:22-slim AS runner
RUN apt-get update && apt-get install -y --no-install-recommends bash git gh curl ca-certificates tar gzip ripgrep jq && rm -rf /var/lib/apt/lists/*
RUN npm install -g @agentclientprotocol/claude-agent-acp@0.117.1 @agentclientprotocol/codex-acp@2.15.0 @anthropic-ai/claude-code@2.1.347 @openai/codex@0.177.4 && ln -sf /usr/local/bin/claude-agent-acp /usr/local/bin/claude-code-acp && npm cache clean --force
WORKDIR /app
RUN mkdir -p /workspace && chown 1000:1000 /workspace
ENV NODE_ENV=production PORT=8788 WORKSPACE_DIR=/workspace HOME=/workspace
COPY --from=builder /app/package.json ./
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/runner/package.json ./packages/runner/
COPY --from=builder /app/packages/runner/dist ./packages/runner/dist
COPY --from=builder /app/node_modules ./node_modules
COPY packages/runner/bin/moyai-runner-entrypoint.sh /usr/local/bin/moyai-runner-entrypoint
RUN chmod +x /usr/local/bin/moyai-runner-entrypoint
USER 1000:1000
EXPOSE 8788
CMD ["node", "packages/runner/dist/index.js"]

# Docker-enabled runner image for fast-sandbox (Firecracker KVM) microVMs.
FROM runner AS runner-docker
USER root
RUN apt-get update && apt-get install -y --no-install-recommends docker.io docker-compose sudo iptables iproute2 uidmap && rm -rf /var/lib/apt/lists/*
RUN groupadd -f docker && usermod -aG docker node \
    && echo "node ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/moyai \
    && chmod 0440 /etc/sudoers.d/moyai
ENV MOYAI_DOCKER_ENABLED=1
CMD ["/usr/local/bin/moyai-runner-entrypoint"]

# The Node SDK is distributed from AgentChat's Rust workspace until its npm release.
# Build its native addon for the server architecture, outside the sandbox image.
FROM mirror.gcr.io/library/rust:1.94-bookworm AS agentchat
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
WORKDIR /sdk
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && curl -fsSL https://codeload.github.com/BerriAI/agentchat/tar.gz/77ae25e24894d7bcdd3d0e9bf707ec83b31a0e9d -o sdk.tar.gz \
    && echo '125ffdef2dbe5fe720bee6e8d93716983fc382995b8323700f6263001229b672  sdk.tar.gz' | sha256sum -c - \
    && tar -xzf sdk.tar.gz --strip-components=1
WORKDIR /sdk/packages/node
RUN npm ci && npm run build && npm run smoke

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
# AgentChat's native TLS client uses the system trust store.
COPY --from=agentchat /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=agentchat /sdk/packages/node/package.json /sdk/LICENSE ./node_modules/@berriai/agentchat/
COPY --from=agentchat /sdk/packages/node/dist ./node_modules/@berriai/agentchat/dist
COPY --from=agentchat /sdk/packages/node/native ./node_modules/@berriai/agentchat/native
USER 1000:1000
EXPOSE 8787
CMD ["node", "packages/server/dist/index.js"]
