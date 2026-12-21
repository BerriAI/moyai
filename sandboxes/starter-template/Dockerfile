# Custom Moyai Sandbox Plugin Dockerfile
# Extend the maintained Moyai Ubuntu Dev sandbox and add your team's toolchain.
FROM ghcr.io/berriai/moyai-sandbox-ubuntu-dev:latest

USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      openjdk-21-jdk \
      maven \
    && rm -rf /var/lib/apt/lists/*
USER 1000:1000
