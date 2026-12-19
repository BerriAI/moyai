# Maintained Moyai Sandbox: ubuntu-dev
# Ubuntu 24.04 developer environment with optional root/sudo and persistent /workspace runtimes.
ARG MOYAI_RUNNER_IMAGE=ghcr.io/berriai/moyai-sandbox:latest
FROM ${MOYAI_RUNNER_IMAGE} AS moyai-runner

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      build-essential \
      ca-certificates \
      curl \
      git \
      gnupg \
      jq \
      openssh-client \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      sudo \
      tar \
      unzip \
      wget \
      zip \
    && rm -rf /var/lib/apt/lists/*

# Node.js 22 LTS (required by the Moyai runner)
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# User-space runtime managers (mise + uv) so tools installed during a session live under /workspace
# and survive pod deletion + checkpoint restore.
RUN curl -fsSL https://mise.run | MISE_INSTALL_PATH=/usr/local/bin/mise sh \
    && curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh

# Copy the Moyai runner and pre-installed agent harnesses (claude-code-acp, codex-acp, claude, codex)
COPY --from=moyai-runner /app /app
COPY --from=moyai-runner /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=moyai-runner /usr/local/bin/claude-agent-acp /usr/local/bin/claude-code-acp /usr/local/bin/codex-acp /usr/local/bin/claude /usr/local/bin/codex /usr/local/bin/
COPY --from=moyai-runner /opt/codex-bundled-models.json /opt/codex-bundled-models.json

# Create non-root developer user (UID 1000) with optional passwordless sudo
RUN id -u 1000 >/dev/null 2>&1 || useradd -m -u 1000 -s /bin/bash moyai \
    && DEV_USER="$(id -nu 1000)" \
    && echo "${DEV_USER} ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/moyai-dev \
    && chmod 0440 /etc/sudoers.d/moyai-dev \
    && mkdir -p /workspace && chown -R 1000:1000 /workspace

ENV HOME=/workspace \
    MOYAI_CODEX_BUILTIN_CATALOG=/opt/codex-bundled-models.json \
    MISE_DATA_DIR=/workspace/.local/share/mise \
    MISE_CACHE_DIR=/workspace/.cache/mise \
    UV_CACHE_DIR=/workspace/.cache/uv \
    PIP_CACHE_DIR=/workspace/.cache/pip \
    NPM_CONFIG_CACHE=/workspace/.cache/npm \
    PATH="/workspace/.local/share/mise/shims:/workspace/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

WORKDIR /workspace
USER 1000:1000

EXPOSE 8080
ENTRYPOINT ["node", "/app/packages/runner/dist/index.js"]
