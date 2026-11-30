# Terraform Quickstart: Moyai on Azure Container Apps + ACA Sandboxes

This Terraform stack provisions a private, single-cloud Azure installation of Moyai where both the **trusted control plane** (API + Temporal Worker) and the **untrusted agent computers** (`Microsoft.App/sandboxGroups` hardware-isolated microVMs) run inside the same corporate VNet.

## Architecture Provisioned

- **VNet & Delegated Subnets** (`network.tf`):
  - `snet-aca-control` (`Microsoft.App/environments`) — internal ACA Consumption environment for Moyai API and Worker.
  - `snet-aca-sandboxes` (`Microsoft.App/sandboxGroups`) — hardware-isolated Hyper-V microVMs with native VNet reachability (`vnetConnections`).
  - `snet-postgres` (`Microsoft.DBforPostgreSQL/flexibleServers`) — private PostgreSQL 16 Flexible Server.
  - `snet-private-endpoints` — Private Endpoint + Private DNS for Azure Blob Storage.
- **Zero Shared Keys & Least-Privilege Entra ID RBAC** (`identity.tf`, `storage.tf`):
  - Storage Account disables `shared_access_key_enabled` and `public_network_access_enabled`.
  - Dedicated `id-<name>-worker` User-Assigned Managed Identity receives `Container Apps SandboxGroup Data Owner` strictly on `sbg-<name>`, `Storage Blob Data Contributor` on the Storage Account, and `AcrPull` on ACR.
  - Dedicated `id-<name>-sandbox-group` User-Assigned Managed Identity receives only `AcrPull` so the SandboxGroup can convert custom guest OCI images into bootable microVM `DiskImage` resources without granting any cloud permissions inside agent microVMs.

## Deployment Steps

### 1. Provision Infrastructure
```sh
cd deploy/azure
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars with your subscription_id, LiteLLM URL/key, and Temporal endpoint
terraform init
terraform apply
```

### 2. Build & Register the Custom Moyai Guest DiskImage
Stage the clean untrusted guest context (Node 22, Python 3.13, Git, ripgrep, Playwright/Chromium, Xvfb, and Moyai desktop/browser helpers), push to ACR, and register as a bootable `DiskImage`:

```sh
# 1. Stage the untrusted guest context from the repository root
uv run python scripts/azure_sandbox_image.py --context-dir .data/azure-guest-context

# 2. Build & push to your private ACR
ACR=$(terraform -chdir=deploy/azure output -raw acr_login_server)
az acr build --registry "${ACR%%.*}" --image moyai-guest:v1 .data/azure-guest-context

# 3. Convert the OCI image into a bootable ACA Sandbox DiskImage
uv run python scripts/azure_sandbox_image.py --register \
  --subscription-id "<YOUR_SUBSCRIPTION_ID>" \
  --resource-group "$(terraform -chdir=deploy/azure output -raw resource_group_name)" \
  --location "eastus2" \
  --sandbox-group "$(terraform -chdir=deploy/azure output -raw sandbox_group_name)" \
  --base-image "${ACR}/moyai-guest:v1" \
  --managed-identity-resource-id "$(terraform -chdir=deploy/azure output -raw sandbox_group_identity_id)"
```

Copy the returned `disk_id` into `sandbox_disk_id` in `terraform.tfvars` and re-run `terraform apply`.
