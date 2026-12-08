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
- Temporal can be a service you operate, or the bundled server replicated by this
  release. See [bundled Temporal](#bundled-temporal) below.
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

## Bundled Temporal

One release can run both the application replicas and Temporal. Keep
`temporal.bundled: true` with [remote PostgreSQL persistence](remote-temporal.md)
on the HA writer endpoint, and set `temporal.replicas` to 2 or more:

```yaml
temporal:
  bundled: true
  replicas: 2
  persistence: {}  # as in examples/remote-temporal.yaml
```

Each Temporal pod runs the frontend, history, matching and worker services. The
pods find each other through the shared database and exchange membership and
RPC traffic directly, so a NetworkPolicy for them must allow TCP 6933-6939 and
7233-7239 between Temporal pods. They are spread across nodes and zones like
the application, with their own disruption budget and a rolling update that
keeps every replica serving. The history and visibility data stay in PostgreSQL.
When a node is lost, the surviving servers take over its history shards and task
queues, and the Service stops routing to the lost pod once Kubernetes marks its
node unready.

Each Temporal pod opens its own SQL pools. Budget PostgreSQL connections for
`temporal.replicas` plus one surge pod during a rollout.

## Recovery and maintenance

Verify pods occupy separate nodes and zones, both public and broker Services
have ready endpoints, and exactly one coordinator reports `leader`. In a test
installation, start a chat, remove its serving node, reconnect, submit another
request, and inspect the original run and its effect receipts. Check actual
recovery time against the installation's objective. Qualify database writer,
Temporal, object storage and load-balancer failover independently. For bundled
Temporal, also remove a node hosting a Temporal pod, then read the chat's saved
work and complete a new request while that node is still down.

For an image or schema upgrade, schedule a maintenance window. First switch the
same release to `application.mode=singlePod` with `application.suspended=true`,
the current image and the original state volume. Wait for every application pod
to terminate. Then clear `application.suspended` and wait for the single pod to
activate on the current image. Run the installer's `begin-upgrade`, stopped-owner
`apply-upgrade`, and `resume` sequence against the retained state and external
backends. The bundled-Temporal maintenance Job requires its own persistence
configuration. After activation on the target image, create a fresh immutable
Secret before enabling HA again. Retain old receipts only under your backup policy.
