# syntax=docker/dockerfile:1.7-labs
# LiteLLM ready to run on Moyai: packages installed, Rust compiled, Postgres and Redis included.
ARG BASE=ghcr.io/berriai/moyai:nightly
# `clean` builds from nothing. The last machine's image name recompiles only what changed since.
ARG START=clean

# Agents inherit these, so a plain `uv run` uses what is already built. UV_NO_SYNC stops it from rebuilding LiteLLM first; litellm-sync does that.
# No debug info: it makes the compiled file 1.8 GB.
FROM ${BASE} AS base
ENV UV_PROJECT_ENVIRONMENT=/opt/litellm/venv VIRTUAL_ENV=/opt/litellm/venv UV_PYTHON_INSTALL_DIR=/opt/litellm/python UV_PYTHON=3.12 \
    UV_CACHE_DIR=/opt/litellm/uv-cache UV_LINK_MODE=copy UV_NO_SYNC=true PRISMA_HOME_DIR=/opt/litellm/prisma SQLX_OFFLINE=true \
    CARGO_HOME=/opt/litellm/cargo RUSTUP_HOME=/opt/litellm/rustup CARGO_TARGET_DIR=/opt/litellm/target CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 \
    PATH=/opt/litellm/venv/bin:/opt/litellm/bin:/opt/litellm/cargo/bin:$PATH

FROM base AS clean
USER root
RUN install -d -o 1001 -g 1001 /opt/litellm /opt/litellm/bin
USER 1001:1001
ENV HOME=/tmp/build
RUN set -e; L=/opt/litellm; mkdir -p $HOME; \
    curl -LsSf https://astral.sh/uv/install.sh | UV_INSTALL_DIR=$L/bin UV_NO_MODIFY_PATH=1 sh; \
    curl -sSf https://sh.rustup.rs | sh -s -- -y -q --profile minimal --default-toolchain none --no-modify-path; \
    curl -LsSf https://github.com/mamba-org/micromamba-releases/releases/latest/download/micromamba-linux-64 -o /tmp/micromamba; chmod +x /tmp/micromamba; \
    MAMBA_ROOT_PREFIX=/tmp/mamba /tmp/micromamba create -y -q -p $L/services -c conda-forge --override-channels postgresql=16 redis-server protobuf; \
    for t in postgres pg_ctl initdb pg_isready psql createdb redis-server redis-cli protoc; do ln -s ../services/bin/$t $L/bin/$t; done
RUN git clone -q --filter=blob:none https://github.com/BerriAI/litellm.git /opt/litellm/source

FROM ${START} AS build
USER root
RUN rm -rf /workspace; install -d -o 1001 -g 1001 /workspace
USER 1001:1001
ENV HOME=/tmp/build
COPY --chown=1001:1001 litellm-sync /opt/litellm/
ARG COMMIT
# Moyai's start commands don't inherit the settings above, so litellm-sync reads them from a file.
RUN set -e; L=/opt/litellm; R=/workspace/repositories/BerriAI/litellm; mkdir -p $HOME; \
    export -p | grep -E '^export (UV_|VIRTUAL_ENV|PRISMA_|SQLX_|CARGO_|RUSTUP_|PATH)' > $L/env; \
    $L/litellm-sync ${COMMIT}; cd $R; python -c "import litellm.proxy.proxy_server"; \
    rm -rf $L/uv-cache $L/source; mv $R $L/source; du -sh $L/*

FROM base
USER root
# Separate layers are compressed and downloaded side by side.
COPY --from=build --chown=1001:1001 /opt/litellm/venv /opt/litellm/venv
COPY --from=build --chown=1001:1001 /opt/litellm/target /opt/litellm/target
COPY --from=build --chown=1001:1001 /opt/litellm/cargo /opt/litellm/cargo
COPY --from=build --chown=1001:1001 --exclude=venv --exclude=target --exclude=cargo /opt/litellm /opt/litellm
RUN ln -s /opt/litellm/litellm-sync /usr/local/bin/litellm-sync
USER 1000:1000
