# Maintained Moyai Sandbox: ubuntu-dev
# Ubuntu 24.04 developer environment with optional root/sudo and persistent /workspace runtimes.
# Base images are pinned by digest. MOYAI_RUNNER_IMAGE is the published Moyai image
# (built from the repository root Dockerfile); override it to build against another release.
ARG MOYAI_RUNNER_IMAGE=ghcr.io/berriai/moyai:2026.1221.117@sha256:d15d13a5d5cb30354a272b78abea66d201713c4e85e7600448d695320d7a88e6
FROM ${MOYAI_RUNNER_IMAGE} AS moyai-runner

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

ARG TARGETARCH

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

# Node.js (required by the Moyai runner) comes from the runner image so it matches the
# runtime its global packages were installed with. The runner image is Debian-based and its
# Node build only needs an older glibc than Ubuntu 24.04 provides. npm and corepack arrive with
# /usr/local/lib/node_modules below.
COPY --from=moyai-runner /usr/local/bin/node /usr/local/bin/node
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack

# User-space runtime managers (mise + uv) so tools installed during a session live under /workspace
# and survive pod deletion + checkpoint restore. Both are pinned; mise is checked against the
# SHA-256 published in the release's SHASUMS256.txt.
COPY --from=ghcr.io/astral-sh/uv:0.13.15@sha256:9e1afff0fa28872489c48436636abdb8b81f1a7cb4ad2052e73cb28b834f0027 /uv /uvx /usr/local/bin/
ARG MISE_VERSION=v2026.12.14
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "${arch}" in \
      amd64) mise_arch=x64; mise_sha256=84f22ab67d913ff12e98d6275c0a5aa4d11bcfa6cd2e55deda364982575c336a ;; \
      arm64) mise_arch=arm64; mise_sha256=ccb47c46a9e728ab2fb7943219d8ea42ab290084febd5fe090253d1a6484aba7 ;; \
      *) echo "unsupported architecture: ${arch}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL --retry 3 -o /tmp/mise "https://github.com/jdx/mise/releases/download/${MISE_VERSION}/mise-${MISE_VERSION}-linux-${mise_arch}" \
    && echo "${mise_sha256}  /tmp/mise" | sha256sum -c - \
    && install -m 0755 /tmp/mise /usr/local/bin/mise \
    && rm /tmp/mise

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
