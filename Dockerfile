# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Base images are pinned by digest; Dependabot proposes digest updates.
FROM mirror.gcr.io/library/node:22-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS node
FROM ghcr.io/astral-sh/uv:0.13.15@sha256:9e1afff0fa28872489c48436636abdb8b81f1a7cb4ad2052e73cb28b834f0027 AS uv

FROM node AS hermes
COPY --from=uv /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git
ENV UV_PYTHON_INSTALL_DIR=/opt/hermes-python UV_PROJECT_ENVIRONMENT=/opt/hermes
RUN curl -fsSL --retry 3 https://codeload.github.com/NousResearch/hermes-agent/tar.gz/refs/tags/v1.0.4 -o /tmp/hermes.tar.gz && \
    echo '58ea134a2a8805555c71f23abbcd95693c4d84e007138a14f2894c5c24d64b5a  /tmp/hermes.tar.gz' | sha256sum -c - && \
    mkdir /opt/hermes-src && tar -xz --strip-components=1 -C /opt/hermes-src -f /tmp/hermes.tar.gz && \
    uv sync --directory /opt/hermes-src --python 3.14 --locked --no-dev --extra acp && \
    mv /opt/hermes/bin/hermes /opt/hermes/bin/hermes-cli && \
    rm /tmp/hermes.tar.gz
COPY packages/runner/hermes-acp-plugin-recovery.patch /tmp/hermes-acp-plugin-recovery.patch
RUN git -C /opt/hermes-src apply /tmp/hermes-acp-plugin-recovery.patch && rm /tmp/hermes-acp-plugin-recovery.patch
COPY --chmod=0755 packages/runner/hermes-launcher.py /opt/hermes/bin/hermes
RUN curl -fsSL --retry 3 --max-time 30 https://models.dev/api.json -o /opt/hermes-src/models-dev-registry.json && \
    /opt/hermes/bin/python -c 'import json; data = json.load(open("/opt/hermes-src/models-dev-registry.json")); assert isinstance(data, dict) and data and all(isinstance(entry.get("models"), dict) for entry in data.values())'
RUN /opt/hermes/bin/python -m compileall -q -j 4 -x '/(tests|docs|scripts|node_modules)/' \
    /opt/hermes/lib /opt/hermes-src

FROM node AS antigravity
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl
# Google Antigravity CLI, pinned to the release the official install.sh manifest
# (antigravity-cli-auto-updater .../manifests/linux_amd64.json) serves. The tarball
# ships a single `antigravity` binary; the installer names it `agy` on PATH.
RUN curl -fsSL --retry 3 https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/linux-x64/cli_linux_x64.tar.gz -o /tmp/antigravity.tar.gz && \
    echo 'f6ad9a71eaedf44327e9923336b5997566d2c42a960871b7dc900b38fd6a8087b37f5d2a69d155ef885292c76de655cd70d0c4c29c9e0f5592bb7f6895125545  /tmp/antigravity.tar.gz' | sha512sum -c - && \
    tar -xz -C /tmp -f /tmp/antigravity.tar.gz antigravity && \
    install -m 0755 /tmp/antigravity /usr/local/bin/agy && \
    rm /tmp/antigravity.tar.gz /tmp/antigravity

FROM node AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/
COPY packages/durable/package.json ./packages/durable/
COPY packages/shared/package.json ./packages/shared/
COPY packages/runner/package.json ./packages/runner/
COPY packages/server/package.json ./packages/server/
COPY packages/web/package.json ./packages/web/
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund --maxsockets=8 --fetch-timeout=60000 \
      -w @moyai/core -w @moyai/durable -w @moyai/shared -w @moyai/runner -w @moyai/server && \
    cd packages/server && \
    binary="$(node -p 'require("@temporalio/core-bridge/common.js").getPrebuiltPath()')" && \
    target="$(dirname "$binary")" && \
    find "$(dirname "$target")" -mindepth 1 -maxdepth 1 -type d ! -path "$target" -exec rm -rf -- {} +

FROM node AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages ./packages
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund --maxsockets=8 --fetch-timeout=60000 && \
    npm run build && \
    rm -rf node_modules packages/*/node_modules

# Agent CLIs install from the committed lockfile in tools/agent-clis without
# running install scripts. Only the two packages that place their native binary
# from a locked platform package run theirs, with no network access. The tree
# is built in its own stage because npm ci would first empty the target
# node_modules, which in the global prefix also holds npm itself.
FROM node AS agent-clis
WORKDIR /opt/agent-clis
COPY tools/agent-clis/package.json tools/agent-clis/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --ignore-scripts --no-audit --no-fund
RUN --network=none npm rebuild @anthropic-ai/claude-code @opencode/cli

FROM node AS sandbox-tools
ARG TARGETARCH
COPY packages/runner/claude-acp-0.118.0.patch packages/runner/src/claude-acp-prepared-mcp.mjs /opt/moyai/
# codex-acp 2.16.1 constructs the Codex turn sandbox policy from explicit
# sandbox_workspace_write configuration; the runner relies on that to enable
# workspace-write network access inside the OpenSandbox boundary (acp-bridge
# sets CODEX_CONFIG). 2.16.0 ignored it in favor of a hardcoded denial.
# The CLIs keep the global layout: packages under /usr/local/lib/node_modules
# and their commands linked from /usr/local/bin.
RUN --mount=type=bind,from=agent-clis,source=/opt/agent-clis/node_modules,target=/tmp/agent-clis \
    apt-get update && apt-get install -y --no-install-recommends ca-certificates patch && \
    cp -a /tmp/agent-clis/. /usr/local/lib/node_modules/ && \
    for bin in claude-agent-acp codex-acp claude codex copilot opencode opencode2 \
        ocu open-computer-use open-computer-use-mcp open-codex-computer-use-mcp pi pi-acp; do \
      target="$(readlink "/usr/local/lib/node_modules/.bin/$bin")" && [ -n "$target" ] && \
      ln -s "../lib/node_modules/${target#../}" "/usr/local/bin/$bin" || exit 1; \
    done && \
    rm -rf /usr/local/lib/node_modules/.bin /usr/local/lib/node_modules/.package-lock.json && \
    tools=/usr/local/lib/node_modules && \
    adapter="$tools/@agentclientprotocol/claude-agent-acp" && \
    patch -d "$adapter" -p1 --forward --fuzz=0 < /opt/moyai/claude-acp-0.118.0.patch && \
    cp /opt/moyai/claude-acp-prepared-mcp.mjs "$adapter/dist/v1/moyai-prepared-mcp.mjs" && \
    ln -sf /usr/local/bin/claude-agent-acp /usr/local/bin/claude-code-acp && \
    # OpenCode's postinstall materializes the selected executable in bin/opencode.exe. \
    rm -rf "$tools/@opencode"/cli-linux-* "$tools/@opencode/cli/node_modules/@opencode"/cli-linux-* \
        "$tools/open-computer-use/dist/Open Computer Use.app" "$tools/open-computer-use/dist/windows" && \
    find "$tools/open-computer-use/dist/linux" -mindepth 1 -maxdepth 1 -type d ! -name "$TARGETARCH" -exec rm -rf -- {} + && \
    rm -rf /var/lib/apt/lists/*
RUN codex debug models --bundled > /opt/codex-bundled-models.json
ENV MOYAI_CODEX_BUILTIN_CATALOG=/opt/codex-bundled-models.json
# OpenCode may only use the Moyai gateway. The runner injects a config that
# defines one gateway provider (moyai) with exactly the selected model; this
# system-level policy keeps every other provider - including OpenCode's own
# free tier - out of the catalog even when a caller supplies its own config.
# Statements from broader configuration win, so a repository's opencode.json
# cannot re-allow what this file denies.
RUN mkdir -p /etc/opencode && printf '%s\n' \
  '{"$schema":"https://opencode.ai/config.json","policies":[' \
  '{"action":"provider.use","resource":"*","effect":"deny"},' \
  '{"action":"provider.use","resource":"moyai","effect":"allow"}]}' \
  > /etc/opencode/opencode.json

FROM sandbox-tools AS moyai-base
COPY --from=hermes /opt/hermes-python /opt/hermes-python
COPY --from=hermes /opt/hermes /opt/hermes
COPY --from=hermes /opt/hermes-src /opt/hermes-src
COPY --from=antigravity /usr/local/bin/agy /usr/local/bin/agy
ENV PATH="/opt/hermes/bin:${PATH}"
# The agent and browser share one headful X display. Start it on demand, never at image build time.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean && \
    apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      git gh jq curl ca-certificates tar gzip zstd unzip rsync ripgrep \
      openssh-client build-essential python3-pip python3-venv \
      xvfb xauth x11-utils x11-xserver-utils x11vnc openbox chromium ffmpeg \
      fonts-liberation fonts-noto-color-emoji fonts-noto-cjk \
      dbus-x11 at-spi2-core python3-gi gir1.2-atspi-2.0 python3-pyatspi \
      xdotool xclip mousepad xterm xfonts-base xdg-utils
# The window manager runs as the runner. The agent and the subscription CLI can
# send input to its desktop, so it must never start a program for them.
RUN printf '%s\n' '<openbox_menu xmlns="http://openbox.org/"><menu id="root-menu" label="Moyai"/></openbox_menu>' \
      > /etc/xdg/openbox/menu.xml && \
    perl -0pi -e 's{<keybind key="[^"]*">\s*<action name="Execute">.*?</keybind>}{}gs' /etc/xdg/openbox/rc.xml && \
    ! grep -q Execute /etc/xdg/openbox/rc.xml /etc/xdg/openbox/menu.xml
# Do not prompt to save a person's credentials in a shared session.
RUN mkdir -p /etc/chromium/policies/managed && printf '%s\n' \
    '{"PasswordManagerEnabled":false,"AutofillCreditCardEnabled":false,"AutofillAddressEnabled":false}' \
    > /etc/chromium/policies/managed/moyai.json

# The agent drives this browser, so it never runs as the runner.
RUN printf '%s\n' '#!/bin/sh' 'exec /usr/local/bin/moyai-agent-isolation browser exec /usr/bin/chromium "$@"' \
      > /usr/local/bin/moyai-agent-chromium && chmod 755 /usr/local/bin/moyai-agent-chromium

WORKDIR /app
COPY packages/runner/agent-isolation.c /tmp/agent-isolation.c
RUN groupadd -g 1001 moyai-agent && useradd -u 1001 -g 1001 -m moyai-agent && \
    groupadd -g 1002 moyai-subscription && useradd -u 1002 -g 1002 -m moyai-subscription && \
    groupadd -g 1003 moyai-browser && useradd -u 1003 -g 1003 -m moyai-browser && \
    chmod 0700 /home/moyai-agent /home/moyai-subscription && chmod 0711 /home/moyai-browser && mkdir -p /workspace && chown 1000:1000 /workspace && chmod 2775 /workspace && \
    cc -std=c11 -O2 -Wall -Wextra -Werror /tmp/agent-isolation.c -o /usr/local/bin/moyai-agent-isolation && \
    chown 0:1000 /usr/local/bin/moyai-agent-isolation && chmod 4750 /usr/local/bin/moyai-agent-isolation && \
    rm /tmp/agent-isolation.c
ENV MOYAI_ISOLATE_HARNESS=true
COPY packages/runner/src/computer/terminal.py /usr/local/lib/moyai-terminal.py
ENV MOYAI_STATIC_DIR=/app/packages/web/dist MOYAI_COMPUTER_ENABLED=true
COPY --from=prod-deps /app/package.json /app/package-lock.json ./
COPY --from=prod-deps /app/packages/core/package.json ./packages/core/
COPY --from=prod-deps /app/packages/durable/package.json ./packages/durable/
COPY --from=prod-deps /app/packages/shared/package.json ./packages/shared/
COPY --from=prod-deps /app/packages/runner/package.json ./packages/runner/
COPY --from=prod-deps /app/packages/server/package.json ./packages/server/
COPY --from=prod-deps /app/packages/server/node_modules ./packages/server/node_modules
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/packages/durable/dist ./packages/durable/dist
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/runner/dist ./packages/runner/dist
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/web/dist ./packages/web/dist

FROM moyai-base AS moyai-test
RUN --network=none opencode --version && COPILOT_AUTO_UPDATE=false copilot --version && open-computer-use --version
RUN --network=none --mount=type=bind,source=packages/runner/test/hermes-plugin-recovery.py,target=/tmp/hermes-plugin-recovery.py \
    /opt/hermes/bin/python /tmp/hermes-plugin-recovery.py
RUN --network=none python3 -m venv /tmp/venv-smoke && \
    /tmp/venv-smoke/bin/python3 -m pip --version && \
    rm -rf /tmp/venv-smoke
RUN --network=none cd packages/server && node -e 'require("@temporalio/worker")'
RUN --network=none --mount=type=bind,source=packages/runner/test/agent-isolation.py,target=/tmp/agent-isolation.py \
    python3 /tmp/agent-isolation.py && rm /workspace/child.pid

FROM moyai-base AS moyai
USER 1000:1000
EXPOSE 8787 8788
CMD ["env", "NODE_ENV=production", "node", "/app/packages/server/dist/index.js"]
