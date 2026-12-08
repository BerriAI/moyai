# Moyai

Moyai is a shared AI workspace for coding and connected-service tasks. Chat with
an agent, steer its work, answer questions, inspect its computer, and keep the
resulting files and history. Pydantic AI and Harness provide the agent; Temporal
runs durable execution, Modal or AWS Lambda MicroVMs provide its computer, and LiteLLM supplies models.

The application has one Python installation, one lockfile, and one React frontend.
An existing deployment keeps its users, permissions, historical sessions,
credentials and accounting through the shared product services.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/native/home-light.png">
  <img src="docs/assets/native/home.png" width="1280" alt="Moyai's composer with a keyboard-shortcut task ready to send, a model selector, and a widened sidebar of recent and participated sessions.">
</picture>

*The current composer, captured at 2× resolution in light and dark mode. Account,
model, and session data are synthetic; the task is an unsent demo draft.*

## Install

Moyai runs as four roles from one image: the API, coordinator, broker and worker.
Bring PostgreSQL, private S3-compatible storage, a reachable HTTPS origin, a model
gateway with an enabled Responses-capable model, and Modal credentials. Agents
execute in Modal computers; your host runs the Moyai application.

For AWS ARM64 computers, follow the [native Lambda MicroVM setup](docs/aws-lambda-microvms.md).

### Docker

Use the [Docker installation guide](deploy/docker/README.md). It includes a complete
environment example and instructions to obtain a release bundle or build one from
a checkout. From the deployment directory, with the required settings exported:

```sh
sh moyai.sh up
```

Choose the Temporal option before the first startup:

| Setting | Behavior |
| --- | --- |
| `MOYAI_TEMPORAL_MODE=external` | Connect to Temporal Cloud or your existing server using its address, namespace and TLS/API-key settings. |
| `MOYAI_TEMPORAL_MODE=bundled` | Start the included persistent Temporal server and database; setup generates the internal database password. |

The helper configures the installation, checks dependencies, prepares schemas,
retains generated keys, starts the services and waits for activation.
Use `sh moyai.sh password` to retrieve a generated sign-in password and
`sh moyai.sh status` to check readiness. A real file task separately verifies
model and computer access.

Keep the deployment configuration and persistent volumes, and keep credentials
exported for later starts. Existing installations must use the documented
[migration and upgrade procedures](deploy/docker/README.md#maintenance-upgrades).

### Kubernetes

Use the [Helm chart](charts/moyai/README.md).

### Develop from source

**Prerequisites:** Python 3.13, Node.js 22 or newer, Rust 1.88 or newer (to build AgentChat),
[uv](https://docs.astral.sh/uv/getting-started/installation/), and a local PostgreSQL and
S3-compatible store.

```sh
git clone https://github.com/BerriAI/moyai.git
cd moyai
uv sync --frozen
```

`moyai dev` runs every role in one process against those local services, with a
Temporal development server. Export the settings described under
[local rehearsal](docs/pydantic-deployment.md#local-rehearsal), except
`MOYAI_RUNTIME_ROLE` and `MOYAI_PRODUCT_LOCAL_REHEARSAL`, which `moyai dev` sets
itself, then:

```sh
uv run --frozen moyai dev --port 8787
```

Installation builds the UI from source.

## Use and operate

- [Using Moyai](docs/usage.md): chat, files, computer control, connections, Settings,
  Slack, approvals and recovery.
- [GitLab](docs/gitlab.md): selected-project setup, native MR workflows, review
  handling and supported capability boundaries.
- [Swarms](docs/native-swarms.md): persistent teams, shared findings, independent
  member computers, and durable Pause/Resume/time controls on Pydantic AI.
- [Architecture](docs/architecture.md): how requests move through the system and
  which data belongs to each service.
- [Lens tracing](docs/tracing.md): export native runs and join them to gateway
  model calls, with replay-safe context propagation.
- [Full Linux computers](docs/modal-runtime.md): select Modal's VM runtime for
  Chromium/WebRTC and other workloads that need a full Linux kernel.
- [Docker installation](deploy/docker/README.md): self-hosted installation and upgrades.
- Managed deployment workflows and runbooks are maintained in a private repository.
- [Verification](docs/verification.md): tests, packaging and Docker checks.
- [Consolidation scope](docs/consolidation.md): retired code, preserved contracts
  and features that remain deferred.
- [Documentation index](docs/README.md).

## Develop

```sh
uv run --frozen pytest -q tests
uv run --frozen pytest -q native/tests
uv run --frozen --directory native ruff check src tests
uv run --frozen --directory native pyright
npm run typecheck
npm test
npm run test:ui
```

Install Chromium once with `npx playwright install chromium`. PostgreSQL tests
need a disposable local database; see the verification guide. Build frontend changes with `npm run build`. The generated
`native/src/moyai/static` directory is ignored by Git and included by the package build.
The Python image serves those assets without Node.js.
