# High availability on Kubernetes

Use `application.mode: highAvailability` to keep the Moyai application serving
through one application node failure. This follows the [LiteLLM Gateway HA
model](https://docs.litellm.ai/docs/proxy/deploy/ha/overview). Each replica runs
an API, broker, coordinator, worker and ingress proxy. APIs and brokers can serve
concurrently. One coordinator holds a PostgreSQL advisory lock for background
work. Workers poll the same Temporal queue and retain the existing checks for
completed or uncertain operations. The sandbox provider stays as configured.

## Prerequisites

- Provision an HA PostgreSQL writer endpoint, a resilient Temporal service, and
  durable object storage reachable from each zone. For protected Lambda agents,
  also provide the [guest Temporal and broker routes](lambda-guest.md).
- Provide eligible nodes in at least two zones, labelled `kubernetes.io/hostname`
  and `topology.kubernetes.io/zone`. Size each surviving zone for the workload.
  Budget connections and compute for all four roles per replica plus one surge
  replica during a rollout. Two replicas are the default. A disruption budget
  permits one voluntary eviction, and Services forward only to ready pods.
- Use a load balancer that can reach healthy backends across zones. Clients must
  reconnect after losing a connection to a failed pod. An external action with
  an unknown result may require operator reconciliation before the run continues.

## Install or adopt

1. Install the matching image and chart in the default single-pod mode, using
   external PostgreSQL and Temporal. Complete activation and verify a real chat
   through the public endpoint. For an existing installation, start from its
   fully activated release with the same data destinations. Keep the original
   state volume and a protected backup.
2. Copy the activated `installation.json` into a **dedicated, immutable Secret**
   in the release namespace. The file contains installation keys. Provision it
   with your secret manager or the following pipeline in a shell with `pipefail`
   enabled. Choose a new Secret name for each activated revision. The pipeline
   streams the receipt directly to Kubernetes. Keep its contents out of Helm
   values, logs and version control.

   ```sh
   set -o pipefail
   kubectl -n "$NAMESPACE" exec "deployment/$RELEASE-moyai" -c api -- \
     cat /data/installation.json | \
     kubectl -n "$NAMESPACE" create secret generic "$SNAPSHOT_SECRET" \
       --from-file=installation.json=/dev/stdin --dry-run=client -o json | \
     jq '.immutable = true' | kubectl -n "$NAMESPACE" create -f -
   ```

3. Schedule a maintenance window for adoption. The chart replaces the singleton
   Deployment with `<release>-moyai-ha`. Both Services keep their names and begin
   selecting `app.kubernetes.io/component=moyai-ha`. Allow that label in any
   operator-managed NetworkPolicies before switching. Traffic resumes as the
   new replicas become ready. Upgrade the **same release** with its original installation values, the
   same pinned image and this overlay. Retain its original public and broker
   URLs, installation ID, credentials, database, object prefixes and namespace.

   ```yaml
   application:
     mode: highAvailability
     highAvailability:
       installationSecret: moyai-activated-revision
       replicas: 2
   ```

   Each pod copies the receipt into a private ephemeral volume and checks the
   revision and installation scope. Each replica checks local role health and the shared maintenance
   flag every five seconds while serving. Only the initial single-pod installer creates schemas,
   generates keys, verifies the public broker route and resumes the installation.

## Recovery and maintenance

Verify pods occupy separate nodes and zones, both public and broker Services
have ready endpoints, and exactly one coordinator reports `leader`. In a test
installation, start a chat, remove its serving node, reconnect, submit another
request, and inspect the original run and its effect receipts. Check actual
recovery time against the installation's objective. Qualify database writer,
Temporal, object storage and load-balancer failover independently.

For an image or schema upgrade, schedule a maintenance window. First switch the
same release to `application.mode=singlePod` with `application.suspended=true`,
the current image and the original state volume. Wait for every application pod
to terminate. Then clear `application.suspended` and wait for the single pod to
activate on the current image. Run the installer's `begin-upgrade`, stopped-owner
`apply-upgrade`, and `resume` sequence against the retained state and external
backends. The bundled-Temporal maintenance Job requires its own persistence
configuration. After activation on the target image, create a fresh immutable
Secret before enabling HA again. Retain old receipts only under your backup policy.
