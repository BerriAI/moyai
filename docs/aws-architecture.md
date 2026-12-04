# AWS deployment architecture and infrastructure choices

Moyai supports EKS-hosted agent computers: each active computer runs as an
isolated Kubernetes Job inside your EKS cluster. **Modal is optional.** It remains
the default for the local quickstart, but a fresh Kubernetes-only installation
does not require Modal credentials or Lambda MicroVM resources.

The [v0.2.1 release](https://github.com/BerriAI/moyai/releases/tag/v0.2.1)
includes a signed Helm chart and an EKS preset that selects this backend and pins
both application and workspace images. That exact release passed live EKS
execution and recovery checks. Its published artifacts use GHCR, and its EKS
qualification used a development model gateway. **An ECR-only distribution path
and AWS-only model routing are still unvalidated.**

Use this guide to choose the infrastructure. Follow the linked installation
guides for deployment commands and prerequisites; this document does not provision
an AWS account or turn an existing installation into an AWS-only deployment.

## AWS-only target architecture

For an installation whose application, agent execution, data and inference stay
on AWS, the target is:

```mermaid
flowchart TB
  Browser[Browser] --> Edge
  Slack[Optional Slack integration] --> Edge
  subgraph AWS["AWS account — target runtime"]
    Edge[Authenticated HTTPS ingress] --> API
    subgraph EKS["EKS cluster"]
      subgraph Trusted["Trusted application namespace"]
        API[API]
        Coordinator[Coordinator]
        Broker[Broker]
        Worker[Worker]
      end
      subgraph Sandboxes["Dedicated sandbox namespace"]
        Jobs["One isolated Kubernetes Job per active computer"]
      end
    end
    DB[(PostgreSQL on AWS)]
    Temporal[Temporal hosted on AWS]
    S3[(Private S3: application objects and checkpoints)]
    State[(Encrypted persistent application state)]
    Gateway[LiteLLM gateway hosted on AWS]
    Bedrock[Amazon Bedrock]
    API --> DB
    Coordinator --> DB
    Coordinator --> Temporal
    Temporal --> Worker
    Worker --> Broker
    Broker --> Gateway
    Gateway --> Bedrock
    Worker --> DB
    Broker --> DB
    Worker -->|Authenticated TLS transport| Jobs
    Worker --> S3
    Jobs -->|Short-lived checkpoint URLs| S3
    API --> State
  end
```

This is a deployment target, not a claim that every box has been qualified
together. PostgreSQL, Temporal, the gateway, ingress and cloud storage must be
provided/configured separately. The Helm chart does not create an EKS cluster,
VPC, RDS instance, S3 bucket, Bedrock access, DNS or ingress controller.

The fresh-install chart puts the API, coordinator, broker and worker containers
in **one application Pod**, with routing and activation containers. Their separate
boxes above show responsibilities, not independently scalable services.
This chart is single-instance. Bundled PostgreSQL and Temporal are persistent
development dependencies; they do not establish an HA installation. Existing
managed fleets have a separate [deployment contract](kubernetes-fleets.md).

Slack and other enabled integrations remain external services. Public package
downloads, registry access and the model route also need explicit treatment if
the requirement includes no non-AWS network traffic. An AWS-hosted computer by
itself does not establish an air-gapped or AWS-only installation.

## Choose each infrastructure component

These are installation settings, not a per-conversation infrastructure picker.
The native runtime accepts `modal`, `kubernetes` and `lambda` computer providers.
Pydantic AI/Harness and Temporal still run the agent on the trusted application
side for all three.

| Component | Current choices and configuration | AWS-only target and limits |
| --- | --- | --- |
| Application hosting | [Docker](../deploy/docker/README.md) standalone/split roles, or the [Helm chart](../charts/moyai/README.md). | EKS for the chart; the separate [EC2 quickstart](../deploy/aws/README.md) uses Docker and Lambda computers. Hosting on EKS alone does not select EKS computers. |
| Agent computer | `SANDBOX_PROVIDER=modal` by default; `lambda` for Lambda MicroVMs; the Helm `kubernetesSandbox.enabled: true` setting generates `SANDBOX_PROVIDER=kubernetes` and installs its access controls. | Select Kubernetes Jobs for computers inside the EKS cluster. Lambda MicroVMs are a separate AWS backend. Modal executes outside the customer's EKS cluster. |
| Application database | `MOYAI_DATABASE_URL` in `databaseSecret`; `postgresql.enabled` selects the chart's bundled development database. | Separately provisioned PostgreSQL on AWS, such as RDS, with verified TLS and the required schema permissions. |
| Workflow service | `temporal.address`, `temporal.namespace` and `temporal.tls` for external Temporal; `temporal.bundled` for the chart's development server. | Temporal hosted on AWS with durable persistence. “External” means external to the chart; it can still be in your AWS environment. Temporal Cloud is another choice, not a requirement. |
| Application objects and computer checkpoints | `OBJECT_STORAGE_*` settings select private S3-compatible storage. Kubernetes checkpoints use that bucket and a dedicated `kubernetesSandbox.checkpointPrefix`. Lambda has separate `LAMBDA_CHECKPOINT_*` settings. | Private S3 with scoped workload permissions. Kubernetes checkpoint storage requires conditional writes, SSE-S3 and SHA-256 checksums; generic S3 compatibility alone is insufficient. Preserve application data, keys and referenced checkpoints together. |
| Private application state | `persistence.storageClass` or `persistence.existingClaim`. | Retained encrypted storage such as EBS for the chart's installation state. A database and S3 bucket do not replace this state volume or its keys. |
| Model inference | `LITELLM_API_BASE`, `LITELLM_API_KEY` and `AGENT_MODEL`; the gateway must expose a compatible Responses API. | AWS-hosted LiteLLM routing to an enabled Bedrock model/profile. This route is configured in the EC2/Lambda quickstart; it still needs qualification with the signed EKS deployment. Setting the sandbox provider does not change inference routing. |
| Network and identity | `publicUrl`, optional `brokerUrl`, ingress settings and existing authentication configuration. | Authenticated HTTPS routes reachable by their intended callers. Cloudflare is an optional integration, not an EKS requirement. Choose AWS-hosted ingress/identity and prove both browser and broker access for the installation. |
| Chart and image distribution | Published chart and both application/workspace images use GHCR. The signed EKS preset pins both image references. | ECR requires a separately qualified mirror and verification/install path. It is not an already-validated switch in the signed release workflow. Account for proxy and any enabled dependency images too. |

Changing the default provider affects new computers. Existing computers and
accepted checkpoints retain their original provider and image. Keep the
credentials and images needed to resume them. Removing Modal from an existing
installation requires dealing with its existing Modal computers; changing one
environment variable does not migrate their files or sessions.

## EKS Jobs and Lambda MicroVMs are separate backends

| | EKS-hosted computer | Lambda MicroVM computer | Modal computer |
| --- | --- | --- | --- |
| Allocation | One Kubernetes Job per active computer in a dedicated namespace | AWS Lambda MicroVM API and a pinned MicroVM image version | Modal sandbox API and the configured Modal app/runtime |
| Selection | `kubernetesSandbox.enabled: true` in Helm | `SANDBOX_PROVIDER=lambda` plus `LAMBDA_*` configuration | `SANDBOX_PROVIDER=modal` or the default |
| Isolation prerequisite | EKS 1.36+ Auto Mode, `isolated-sandbox` RuntimeClass and enforced network policy | MicroVM access in the selected account/region; ordinary Lambda function access is insufficient | Modal account and credentials |
| Recovery | Restore an accepted S3 filesystem checkpoint into a new Job; processes and RAM are not restored | Lambda-specific lifecycle and filesystem checkpoint recovery | Modal-specific snapshot and recovery path |
| Installation guide | [EKS sandbox guide](kubernetes-sandboxes.md) | [Lambda MicroVM guide](aws-lambda-microvms.md) | [Modal runtime guide](modal-runtime.md) |

EKS uses AWS's isolated sandbox RuntimeClass rather than an ordinary shared-kernel
Pod. It does not call the Lambda MicroVM service. These are agent computers with
workspace tools and persistent filesystem recovery; this release does not add a
general-purpose development-container product or a new desktop streaming protocol.

For EKS, check AWS's region availability, provision capacity, enable network-policy enforcement, and prove worker
access to sandbox Pod IPs on TCP 8443 before admitting untrusted tasks. Application
and sandbox namespaces must differ. Sandbox guests receive neither Kubernetes
service-account tokens nor database, model or storage credentials. Checkpoint
access uses short-lived URLs scoped to individual objects. Private S3 endpoints
or package mirrors may require explicit `kubernetesSandbox.extraEgress` rules.
See the [complete prerequisites](kubernetes-sandboxes.md#prerequisites), including
the linked AWS documentation, capacity limits and recovery requirements.

## Install the signed EKS release

Start with the [Helm installation guide](../charts/moyai/README.md#install) and
the [release's signature instructions](https://github.com/BerriAI/moyai/releases/tag/v0.2.1).
Verify the exact chart digest and both image digests using the trusted publisher
identity, OIDC issuer, source SHA and release annotations. These are keyless
Cosign OCI signatures, not Helm PGP `.prov` signatures.

Use the verified local chart archive and its embedded
`moyai/files/eks-values.yaml`. Apply that preset after installation-specific values:

```sh
helm install moyai ./verified/moyai-0.2.1.tgz \
  --namespace moyai \
  -f installation.yaml \
  -f ./verified/eks-values.yaml \
  --wait --timeout 15m
```

Create the application namespace and its `runtimeSecret`/`databaseSecret`
beforehand. Configure storage, database, Temporal, gateway, ingress and persistent
state through the chart guide. Keep credentials in Secrets, not Helm values.
The preset enables Kubernetes computers and pins matching application/workspace
images; it does not configure the other services in the target diagram.

The published preset pins GHCR references and is applied last. An earlier values
file cannot silently turn this into an ECR-only installation. A private mirror
needs preserved digests, signature/referrer artifacts, a trusted verification
path and working node pulls. Copying a chart with `helm pull`/`helm push` alone
does not carry its Cosign signatures. Do not disable verification to change
registries. The sandbox guide's manual image-build example is for separately
managed qualification, not proof of a signed ECR release.

Use the normal maintenance or fleet rollout procedure for populated
installations. An image-changing `helm upgrade` does not migrate application data
or convert existing computers to another provider.

## What has been verified

As recorded for v0.2.1 on December 3, 2026:

- Independent verification passed for the published chart and both image
  signatures, their identities/annotations, hashes and embedded EKS preset.
- That exact signed chart ran on live EKS with a real model. A computer created
  a file and installed a package; a replacement Job restored them, including
  file permissions, an extended attribute, a hardlink and a symlink.
- The same conversation continued after an application restart. All three
  turns saved accepted S3 checkpoints with matching checksums/sizes.
- TLS and token rejection checks passed; the checked provider credentials and
  Kubernetes service-account token were absent from the sandbox.

Qualification used Helm 3.20.0. The initial installation wait timed out while
AWS held a negative DNS cache entry for the new broker hostname. Retrying the
identical chart and values after DNS recovered succeeded; this was not a
first-attempt install pass.

The model used the real development gateway, not the target AWS-only inference
route. ECR mirroring, the AWS-only model route and the complete customer topology
remain to be qualified. Broader application CI also has the incomplete checks
disclosed in the release notes. The release verifies an EKS computer and recovery
path; it does not certify every combination in the component table.

For an AWS-only rollout, qualify the actual model/gateway route, all registry
pulls, network boundaries, durable database/Temporal services and end-to-end
recovery in the intended environment. Keep that acceptance evidence separate
from the v0.2.1 qualification above.
