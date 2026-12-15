FROM mirror.gcr.io/library/node:22-slim AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/runner/package.json packages/runner/tsconfig.json ./packages/runner/
COPY packages/server/package.json packages/server/tsconfig.json ./packages/server/
COPY packages/web/package.json packages/web/tsconfig.json ./packages/web/
RUN npm ci
COPY packages ./packages
RUN npm run build

FROM mirror.gcr.io/library/node:22-slim AS runner
RUN apt-get update && apt-get install -y --no-install-recommends git curl ca-certificates tar gzip ripgrep && rm -rf /var/lib/apt/lists/*
RUN npm install -g @agentclientprotocol/claude-agent-acp@latest @agentclientprotocol/codex-acp@latest @anthropic-ai/claude-code@latest @openai/codex@latest && ln -sf /usr/local/bin/claude-agent-acp /usr/local/bin/claude-code-acp && npm cache clean --force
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
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/web/dist ./packages/web/dist
COPY --from=builder /app/node_modules ./node_modules
USER 1000:1000
EXPOSE 8787
CMD ["node", "packages/server/dist/index.js"]
