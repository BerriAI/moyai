ARG PYTHON_IMAGE=public.ecr.aws/docker/library/python:3.13-slim
ARG RUNTIME_STAGE=workspace-runtime
FROM ${PYTHON_IMAGE} AS node-runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils python3 python3-venv && rm -rf /var/lib/apt/lists/*
COPY install-node.sh /opt/moyai/install-node.sh
RUN sh /opt/moyai/install-node.sh
RUN if command -v python >/dev/null; then python -m venv /opt/moyai-python; else python3 -m venv --system-site-packages /opt/moyai-python; fi
ENV PATH="/opt/moyai-python/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

FROM node-runtime AS workspace-runtime
ARG WORKSPACE_USER=root
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep jq util-linux tar attr xvfb openbox xterm xdotool tint2 x11vnc x11-xserver-utils fonts-dejavu-core dbus-x11 at-spi2-core python3-gi gir1.2-atspi-2.0 && rm -rf /var/lib/apt/lists/*
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/moyai-playwright
COPY tools/package.json tools/package-lock.json /opt/moyai/tools/
RUN npm ci --ignore-scripts --prefix /opt/moyai/tools && ln -sf /opt/moyai/tools/node_modules/.bin/ocu /usr/local/bin/ocu
RUN pip install --no-cache-dir uv pytest pillow==12.3.0 websockify==0.13.0 playwright==1.63.0
RUN python -m playwright install --with-deps chromium && \
    python -c "from playwright.sync_api import sync_playwright; import os; p=sync_playwright().start(); os.symlink(p.chromium.executable_path, '/usr/local/bin/chromium')" && \
    rm -rf /var/lib/apt/lists/*
COPY skills /opt/moyai/skills
COPY desktop.py browser_guest.py browser_driver.py ocu_guest.py desktop.version /opt/moyai/
RUN mkdir -p /opt/moyai/desktop-bundles && ln -s .. "/opt/moyai/desktop-bundles/$(cat /opt/moyai/desktop.version)"
RUN groupadd --gid 10001 moyai && useradd --uid 10001 --gid 10001 --create-home --shell /bin/bash moyai && \
    install -d -o ${WORKSPACE_USER} -g ${WORKSPACE_USER} -m 0700 /workspace /var/lib/moyai-runtime /run/moyai
ENV DISPLAY=:99 DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/moyai-native-desktop/dbus XDG_RUNTIME_DIR=/tmp/moyai-xdg NO_AT_BRIDGE=0 GTK_A11Y=always
# podman import carries the filesystem, not OCI image configuration. Export
# only the desktop runtime settings; never inherit the supervisor environment.
RUN python -c "import os; keys='PATH DISPLAY DBUS_SESSION_BUS_ADDRESS XDG_RUNTIME_DIR NO_AT_BRIDGE GTK_A11Y PLAYWRIGHT_BROWSERS_PATH'.split(); print('\n'.join(k+'='+os.environ[k] for k in keys))" > /etc/moyai-desktop.env

FROM node-runtime AS workspace-export
RUN --mount=type=bind,from=workspace-runtime,source=/,target=/mnt/workspace,ro \
    tar --numeric-owner --xattrs --exclude=./proc --exclude=./sys --exclude=./dev \
    --exclude=./run -I 'gzip -1' -cf /workspace.tar.gz -C /mnt/workspace .

FROM node-runtime AS agent-runtime
RUN apt-get update && apt-get install -y --no-install-recommends podman slirp4netns attr && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --gid 10002 agent && useradd --uid 10002 --gid 10002 --create-home --shell /bin/bash agent && \
    printf 'containers:524288:65536\n' >> /etc/subuid && printf 'containers:524288:65536\n' >> /etc/subgid && \
    install -d -m 0700 /workspace /var/lib/moyai-runtime && \
    install -d -o root -g agent -m 0710 /run/moyai
COPY --from=workspace-export /workspace.tar.gz /opt/moyai-workspace.tar.gz
COPY --from=workspace-runtime /etc/moyai-desktop.env /etc/moyai-desktop.env

FROM ${RUNTIME_STAGE}
ARG WORKSPACE_USER
ARG RUNTIME_USER=root
ARG GUEST_PORT=80
COPY checkpoint.py service.py transport.py workspace_runtime.py /opt/moyai-lambda/
COPY workspace.json /etc/moyai-workspace.json
COPY guest-agent /opt/moyai-agent
RUN if [ -s /opt/moyai-agent/requirements.txt ]; then \
        pip install --no-cache-dir --require-hashes -r /opt/moyai-agent/requirements.txt; \
    fi
ENV PYTHONPATH=/opt/moyai-agent
WORKDIR /workspace
ENV PYTHONDONTWRITEBYTECODE=1
ENV MOYAI_GUEST_PORT=${GUEST_PORT}
USER ${RUNTIME_USER}
EXPOSE ${GUEST_PORT}
CMD ["python", "/opt/moyai-lambda/transport.py"]
