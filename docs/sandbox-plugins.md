# Sandbox Plugins

Moyai supports **Sandbox Plugins** so you can give each team and bot its own isolated execution environment — choosing the OS image, root/non-root permissions, Kubernetes node pool / `runtimeClassName` (such as `gvisor`), network egress allowlist, and automatic pod cleanup policy.

A Sandbox Plugin is a plain Git repository with a single required file: **`sandbox.yaml`**.

---

## Built-in maintained templates

Moyai ships four maintained templates out of the box:

| ID | Description | Privileges | Default cleanup |
| --- | --- | --- | --- |
| `ubuntu-dev` | Developer sandbox with GitHub Actions-style tooling and persistent runtimes in `/workspace` | Non-root user with passwordless `sudo` | Idle timeout |
| `ubuntu-restricted` | Locked-down Ubuntu 24.04 sandbox for sensitive teams (e.g. finance) | Non-root, no `sudo`, no privilege escalation | Delete pod after each turn |
| `desktop` | Browser & UI testing sandbox with Chromium + Xvfb computer-use support | Non-root | Idle timeout |
| `minimal` | Lightweight sandbox for fast scripting and cold starts | Non-root | Idle timeout |

The built-in templates are config-only: they differ in privileges, network policy, and cleanup behavior, not in image. In a standard deployment every built-in template runs the main `ghcr.io/berriai/moyai` image (the same image as the server, published by [moyai-releaser](https://github.com/BerriAI/moyai-releaser)). Override it with the `MOYAI_SANDBOX_IMAGE` environment variable (Helm: `opensandbox.sandboxImage`).

---

## Creating your own Sandbox Plugin (Git repo)

Start from `sandboxes/starter-template/` or create a new Git repository with this structure:

```text
my-sandbox-plugin/
├── sandbox.yaml                     # Required manifest
├── Dockerfile                       # Optional — only if building a custom image
├── hooks/verify.sh                  # Optional — CI check for the runner contract
└── .github/workflows/publish.yml    # Optional — builds & pushes your image
```

### Option A: Config-only plugin (no Dockerfile)

If you only need to lock down privileges, assign a K8s node pool / `gvisor` runtime, restrict egress, or enable `after_turn` cleanup on top of a maintained template, a single `sandbox.yaml` is all you need:

```yaml
apiVersion: moyai.ai/v1
kind: SandboxPlugin
id: finance-restricted
name: Finance (Non-Root)
description: Locked-down Ubuntu sandbox without root or external egress.
version: 1.0.0
extends: ubuntu-restricted

security:
  runAsRoot: false
  allowSudo: false
  allowPrivilegeEscalation: false

placement:
  runtimeClassName: gvisor
  nodePool: finance-sandboxes
  nodeSelector:
    workload: finance

network:
  mode: restricted
  egressAllowlist:
    - internal-api.corp.local

lifecycle:
  cleanupMode: after_turn
  warmPoolMin: 0
  warmPoolMax: 0
```

`network` says what the sandbox may reach:

| `mode` | The sandbox reaches |
| --- | --- |
| `default` | What `opensandbox.network` in the Helm values says. Without that, everything |
| `restricted` | Moyai, LiteLLM, the checkpoint store, and `egressAllowlist`. This replaces the deployment's rules |
| `airgapped` | Nothing |

An `egressAllowlist` entry is a host such as `repo.maven.apache.org`, a pattern such as `*.example.com`, a CIDR, or one of these names:

| Name | Hosts |
| --- | --- |
| `github` | `github.com`, `api.github.com`, `codeload.github.com`, `*.githubusercontent.com` |
| `npm` | `registry.npmjs.org` |
| `pypi` | `pypi.org`, `files.pythonhosted.org` |

An allowed host can still receive data. For example, an agent that reaches `github.com` can push to any repository it has a login for.

`allowSudo: false` is enforced twice, so it holds on bring-your-own images: `allowPrivilegeEscalation` is forced to `false` on the pod (`no_new_privs`, so setuid `sudo` cannot elevate), and the Moyai runner strips any passwordless `sudo` grant baked into the image at startup, refusing to start if `sudo` can still elevate afterward.

For a private image, set `image.imagePullSecret` to the name of a Kubernetes image pull secret that already exists in the sandbox namespace. Moyai forwards the name to the OpenSandbox provisioner as the `moyai.imagePullSecret` extension; the credential itself never passes through Moyai.

### Option B: Custom image extending a maintained Moyai sandbox

Add a 6-line `Dockerfile` to bake in language toolchains or internal CLIs:

```dockerfile
FROM ghcr.io/berriai/moyai:nightly

USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
      openjdk-21-jdk \
      maven \
    && rm -rf /var/lib/apt/lists/*
USER 1000:1000
```

Then set `image: ghcr.io/your-org/moyai-sandbox-java-dev:1.0.0` in `sandbox.yaml`.

### Option C: Bring your own base image (e.g. GitHub Actions runner)

If you already maintain an internal Ubuntu / GitHub Actions runner image, layer the Moyai runner into it:

```dockerfile
FROM registry.internal.corp/gha-runner:ubuntu-24.04

# Copy the Moyai runner runtime (requires Node.js 22+ in the base image)
COPY --from=ghcr.io/berriai/moyai:nightly /app /app

ENV HOME=/workspace
WORKDIR /workspace
EXPOSE 8080
ENTRYPOINT ["node", "/app/packages/runner/dist/index.js"]
```

**Moyai Runner Contract** (required for any custom image):
1. Node.js 22+ on `PATH`.
2. `/app/packages/runner/dist/index.js` copied from `ghcr.io/berriai/moyai`.
3. Writable `/workspace` directory owned by the container's runtime UID.
4. `ENTRYPOINT ["node", "/app/packages/runner/dist/index.js"]` (or set `image.entrypoint` in `sandbox.yaml`), listening on `$PORT` (default `8080`).

---

## Automatic pod cleanup + persisting installed packages across turns

Set `lifecycle.cleanupMode: after_turn` to checkpoint `/workspace` and delete the sandbox pod immediately after every turn completes.

Because Moyai checkpoints `/workspace` (not the root filesystem `/usr`), packages installed via `apt` during a session will not survive pod recreation. For runtimes that must persist across turns within a session (for example, installing Java or Python packages in turn 1 and using them in turn 2):

- **Pre-bake common toolchains** in your plugin's `Dockerfile` (Option B), or
- **Install into `/workspace`**. Anything under `/workspace` is included in the session checkpoint and restored on the next turn — for example `python3 -m venv /workspace/.venv` (the image ships `python3`, `pip`, and `node`). Tool managers such as `mise` and `uv` are not pre-installed, but if you install them into `/workspace` they persist too: the built-in templates already set `MISE_DATA_DIR=/workspace/.local/share/mise`, `UV_CACHE_DIR=/workspace/.cache/uv`, and put `/workspace/.local/share/mise/shims:/workspace/.local/bin` on `PATH`.

---

## Installing and assigning a Sandbox Plugin

### In the Moyai UI

1. Go to **Settings → Organization → Sandboxes** (admin only).
2. Click **Install from Git**, enter your repository URL (e.g. `https://github.com/your-org/moyai-sandbox-java` or `github:your-org/moyai-sandbox-java`), and optional branch/tag/commit SHA and subpath.
3. Click **Test** on the installed plugin to verify a sandbox boots and passes readiness checks.
4. Go to **Bots → New bot** (or edit an existing bot) and select your plugin in the **Sandbox** dropdown.

### Via REST API

```bash
# List available sandbox plugins
curl -s http://localhost:4000/api/sandboxes

# Install a plugin from a Git repository (admin only)
curl -s -X POST http://localhost:4000/api/admin/sandboxes/install \
  -H "content-type: application/json" \
  -d '{
    "repoUrl": "https://github.com/your-org/moyai-sandbox-java",
    "gitRef": "main"
  }'

# Sync latest sandbox.yaml from Git (admin only)
curl -s -X POST http://localhost:4000/api/admin/sandboxes/custom-java-dev/sync

# Dry-run test the plugin (allocates, checks readiness, releases)
curl -s -X POST http://localhost:4000/api/admin/sandboxes/custom-java-dev/test

# Assign the plugin to a bot
curl -s -X POST http://localhost:4000/api/bots \
  -H "content-type: application/json" \
  -d '{
    "name": "Java Backend Bot",
    "blueprintId": "custom-java-dev"
  }'
```
