# Azure Container Apps Sandboxes (preview)

Use an existing Azure Container Apps **Sandbox Group** instead of OpenSandbox for `portable-default`. Each allocation starts a private disk image. The server opens authenticated TCP tunnels through the [Azure data-plane SDK](https://www.npmjs.com/package/@azure/containerapps-sandbox); no inbound runner port or Azure credentials in the guest are needed. Moyai uses its usual `/workspace` checkpoints, not Azure VM snapshots. PostgreSQL checkpoint storage works without S3.

## Before enabling

1. Use a dedicated sandbox group in a region supporting the SDK's `2026-09-01-preview` API. Give only the server identity **Container Apps SandboxGroup Data Owner** on this group. Configure `DefaultAzureCredential` on every server/worker replica, for example with AKS Workload Identity. Keep the service account and Azure identity out of the runner image.
2. Import the Linux `moyai` image from the same release as the server into the group's disk images. Use a pinned registry digest. With an authenticated `SandboxGroupClient`, the SDK call is `await group.diskImages.create({ source: { kind: "registry", imageUrl: "<registry>/<image>@sha256:<digest>" } })`. For a private registry configure registry authentication on the import. Wait for provisioning and copy the resulting **ID**, not the image name or OCI URL. Preserve the image's non-root user, agent isolation helper and writable `/workspace`. Moyai overrides the server command with the Node runner.
3. Allow the server to reach the group's regional `properties.managementEndpoint` over HTTPS/WSS. Configure guest DNS and egress for the gateway, repositories and the HTTPS Moyai URL used for checkpoints, tools and attachments. Cluster-only `.svc` addresses usually won't resolve from ACA. Use a sandbox group VNet connection for private destinations. Restrict guest network access independently of Kubernetes policies.
4. Drain existing sessions and checkpoint them before changing providers. Do not run mixed providers against the same bindings. Create a Kubernetes Secret with an Ed25519 private PEM under `private.pem` for runner binding. Only the public key is passed to the VM.

## Helm values

Merge with the [production deployment](deploy.md) values. Leave `opensandbox.domain`, `opensandbox.staticEndpoints` and `opensandbox.readyReserve` unset. Install the chart directly rather than provisioning an OpenSandbox service.

```yaml
publicUrl: https://moyai.example.com
serviceAccount:
  annotations:
    azure.workload.identity/client-id: "<federated-client-id>"
podLabels:
  azure.workload.identity/use: "true"
runnerBind:
  existingSecret: moyai-runner-signing
  secretKey: private.pem
azureSandbox:
  enabled: true
  endpoint: https://management.<region>.azuredevcompute.io
  subscriptionId: "<subscription-uuid>"
  resourceGroup: my-resource-group
  group: my-sandbox-group
  diskImageId: "<private-disk-image-id>"
  vnetConnection: my-connection # optional
  internalUrl: https://moyai.internal.example.com
```

Without Helm, set `MOYAI_AZURE_SANDBOX_ENDPOINT` to opt in, plus `AZURE_SUBSCRIPTION_ID`, `MOYAI_AZURE_RESOURCE_GROUP`, `MOYAI_AZURE_SANDBOX_GROUP`, `MOYAI_AZURE_DISK_IMAGE_ID`, `MOYAI_INTERNAL_URL`, `MOYAI_PUBLIC_URL` and `MOYAI_RUNNER_BIND_PRIVATE_KEY`. `MOYAI_AZURE_VNET_CONNECTION` is optional.

## Verify before rollout

With the server environment above and dev dependencies installed, run `npm run typecheck -w @moyai/server` and then `MOYAI_TEST_LIVE_AZURE_SANDBOX=true node --import tsx --test --test-name-pattern="live Azure runner" packages/server/src/runtime/azure-sandbox.test.ts`. This opts into creating one billable VM, checking runner identity and requesting deletion. Check the group for leftover resources if interrupted.

Start two sessions, write a different file to each `/workspace`, confirm isolation, and continue one session through a different server replica. Checkpoint and release it, verify Azure removed the VM, then resume and check the file. Verify the other session is unaffected. If allocation fails, check the group role, disk image, regional API version, resource quota and WebSocket access.

This version cold-starts VMs. **Settings → Session execution** shows the Azure sandbox with its CPU, memory, idle timeout, prepare commands and lifecycle defaults. Kubernetes pools, images and plugins are hidden; saved ones are ignored and kept for a switch back to OpenSandbox. Kubernetes plugins, pool overrides, warm reserves and direct sandbox-to-sandbox ACP URLs aren't supported. Use orchestration messages instead. Moyai releases idle VMs; Azure also deletes them **24 hours after creation, even if active** as an orphan cleanup limit. Checkpoint before that limit or uncheckpointed work may be lost. Drain before rollback, then disable `azureSandbox.enabled` and restore the previous provider configuration.
