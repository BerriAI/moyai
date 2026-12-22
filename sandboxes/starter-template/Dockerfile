# Custom Moyai Sandbox Plugin Dockerfile
# Extend the maintained Moyai Ubuntu Dev sandbox and add your team's toolchain.
# Pin your base image by digest so every rebuild starts from the same bytes. Build and publish
# sandboxes/ubuntu-dev from the Moyai repository (or another base that meets the runner contract
# in hooks/verify.sh), then replace the placeholder below or pass
# --build-arg SANDBOX_BASE_IMAGE=<registry>/<image>:<tag>@sha256:<digest>.
# supply-chain-allow: template placeholder; users must replace it with their own image digest before building
ARG SANDBOX_BASE_IMAGE=ghcr.io/your-org/moyai-sandbox-ubuntu-dev:1.0.0@sha256:REPLACE_WITH_BASE_IMAGE_DIGEST
FROM ${SANDBOX_BASE_IMAGE}

USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      openjdk-21-jdk \
      maven \
    && rm -rf /var/lib/apt/lists/*
USER 1000:1000
