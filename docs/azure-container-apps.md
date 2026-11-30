# Native Pydantic + Temporal on Azure Container Apps Sandboxes

For a new Azure installation, start with the [Terraform quickstart](../deploy/azure/README.md). It provisions a VNet-isolated Azure Container Apps control plane, a `Microsoft.App/sandboxGroups` microVM boundary, private PostgreSQL Flexible Server, and keyless Azure Blob Storage, connecting directly to an Azure-hosted LiteLLM gateway.

`SANDBOX_PROVIDER=azure` selects **Azure Container Apps Sandboxes** (`Microsoft.App/SandboxGroups`) for new native computers. Pydantic AI Harness and Temporal continue to own model calls, tool orchestration, and durable workflow state on the trusted worker. Each guest runs inside a hardware-isolated Hyper-V microVM with sub-second startup, native memory suspend/resume, VNet integration, and verified snapshots. Modal remains the default; existing workspace references retain their original provider.

## Configuration

Configure the worker and API with Entra ID (`DefaultAzureCredential` / User-Assigned Managed Identity):

```dotenv
SANDBOX_PROVIDER=azure
AZURE_SUBSCRIPTION_ID=00000000-0000-0000-0000-000000000000
AZURE_RESOURCE_GROUP=rg-moyai-eastus2
AZURE_LOCATION=eastus2
AZURE_SANDBOX_GROUP=sbg-moyai
# Recommended: pinned bootable DiskImage built with scripts/azure_sandbox_image.py
AZURE_SANDBOX_DISK_ID=
# Fallback public image name when AZURE_SANDBOX_DISK_ID is unset
AZURE_SANDBOX_DISK=ubuntu
AZURE_SANDBOX_CPU=2000m
AZURE_SANDBOX_MEMORY=4096Mi
# Optional VNet connection name attached to the SandboxGroup
AZURE_SANDBOX_VNET_CONNECTION=vnet-moyai
# Optional User-Assigned Managed Identity client ID on the worker/API host
AZURE_CLIENT_ID=
# Optional custom data-plane endpoint override
AZURE_SANDBOX_ENDPOINT=

# Optional 100% native Azure Blob Storage for artifacts & Temporal payload offloading
MOYAI_ARTIFACT_PROVIDER=azure
OBJECT_STORAGE_PROVIDER=azure
AZURE_STORAGE_ACCOUNT_URL=https://stmoyai.blob.core.windows.net
MOYAI_ARTIFACT_BUCKET=moyai-native
OBJECT_STORAGE_BUCKET=moyai-product
```

## Security & Identity Boundary

1. **Zero Cloud or Model Credentials in the Guest:** `DefaultAzureCredential` runs exclusively on the trusted API/worker hosts. Neither Entra ID tokens nor LiteLLM keys are injected into agent microVMs.
2. **Scoped Data-Plane RBAC:** Grant the worker identity `Container Apps SandboxGroup Data Owner` (`c24cf47c-5077-412d-a19c-45202126392c`) at the `SandboxGroup` resource scope.
3. **Separate Registry Identity:** Attach a dedicated User-Assigned Managed Identity with `AcrPull` to the `SandboxGroup` itself so Azure can convert custom ACR images into `DiskImage` artifacts without exposing registry credentials to running sandboxes.
4. **Zero Inbound Guest Ports:** Command execution, file transfers, headless browser automation (`browser_open`, `browser_read`, `browser_action`), and desktop screenshots/actions (`desktop_read`, `desktop_action`) travel strictly over the authenticated ACA Sandbox data plane (`SandboxGroupClient` / `SandboxClient`). No public or VNet inbound ports need to be opened on guest microVMs. Interactive live noVNC WebSocket streaming remains Modal-only, matching the AWS Lambda MicroVM security posture.

## Building Custom Guest DiskImages

To enable the full coding toolchain (Node.js 22, Python 3.13, `uv`, `git`, `ripgrep`, `jq`) alongside headless Chromium, Playwright, Xvfb, and Openbox for `browser_*` and `desktop_*` tools:

```sh
# Stage clean untrusted build context
uv run python scripts/azure_sandbox_image.py --context-dir .data/azure-guest-context

# Build and push to your Azure Container Registry
docker build -t myacr.azurecr.io/moyai-guest:v1 .data/azure-guest-context
docker push myacr.azurecr.io/moyai-guest:v1

# Register as a bootable microVM DiskImage in your SandboxGroup
uv run python scripts/azure_sandbox_image.py --register \
  --subscription-id "$AZURE_SUBSCRIPTION_ID" \
  --resource-group "$AZURE_RESOURCE_GROUP" \
  --location "$AZURE_LOCATION" \
  --sandbox-group "$AZURE_SANDBOX_GROUP" \
  --base-image "myacr.azurecr.io/moyai-guest:v1" \
  --managed-identity-resource-id "/subscriptions/.../userAssignedIdentities/id-moyai-sandbox-group"
```

Set `AZURE_SANDBOX_DISK_ID` to the returned `disk_id`.

## Lifecycle, Suspend/Resume & Durable Snapshots

- **Idempotent Launch:** `AzureControl.create()` tags sandboxes with a deterministic `moyai-launch` label and reconciles `list_sandboxes` before launching, preventing duplicate orphan microVMs if a worker loses a create response.
- **Active Keepalive & Memory Auto-Suspend:** Sandboxes configure `auto_suspend_mode="Memory"` using `MOYAI_COMPUTER_IDLE_TIMEOUT` (capped at 8 hours). While a turn is admitted (`running` or `saving`), Temporal keepalive probes keep the microVM awake even during long model reasoning calls. Once idle, ACA suspends the microVM to zero compute cost.
- **Verified Turn Snapshots:** At settled turn boundaries (and interrupted failure checkpoints), `AzureVM.checkpoint()` creates and verifies a group-scoped ACA Sandbox snapshot (`azure:snapshot:<location>:<sandbox_group>:<snapshot_id>`). If a sandbox later stops or is deleted, `workspace_recovery.py` boots a fresh microVM from that verified snapshot without replaying uncertain commands.
