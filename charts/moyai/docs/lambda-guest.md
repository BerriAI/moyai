# Protected Lambda agents in an existing product installation

The split installation runs the API, coordinator, broker and worker in Kubernetes.
For a Lambda chat the worker starts a protected agent in the session's MicroVM.
The broker authorizes model calls and tools against the existing Moyai identity,
gateway and PostgreSQL database. Subsequent turns use the same session computer
while it is available. CPU architecture and Ubuntu workspace root are properties
of the pinned Lambda image, independent of the Kubernetes worker's node selector.

Layer [the example](../examples/lambda-guest.yaml) over the installation's
values. Kubernetes hosts the application; `SANDBOX_PROVIDER: lambda` selects
where its session computers run. Leave `kubernetesSandbox.enabled` false and
omit the EKS workspace preset, which selects Kubernetes Jobs instead. Supply an
immutable protected image version with `ordinary-chat-v1`. Leave
`LAMBDA_EXECUTION_ROLE_ARN` empty. Provision these routes first:

- From the guest to the broker over HTTPS, with the installation's base path.
  The worker appends `/broker/native/guest/v2/...`. Expose only that path on the
  guest network. A guest receives its own broker token; do not give it the
  installation's gateway key or a shared ingress credential.
- From the guest to a separately authenticated Temporal frontend, and from the
  trusted worker to the admin endpoint of that same guest Temporal service.
  The chart's `temporal.*` configures the **product coordinator**. Bundled
  Temporal and remote PostgreSQL can keep serving that role; this chart does
  not create the second Temporal service or configure its JWT authorizer.
- From the VM to its scoped checkpoint objects. A private VPC egress connector
  may need an S3 endpoint. Configure any private broker/Temporal CA using
  `MOYAI_GUEST_BROKER_CA` and `MOYAI_GUEST_TEMPORAL_CA`.

Create the Secret named by `lambdaGuest.supervisorSecret` in the release
namespace, with `MOYAI_GUEST_TEMPORAL_ADMIN_KEY` and
`MOYAI_GUEST_TEMPORAL_SIGNING_KEY`. The Helm-managed worker references those
two keys. Keep them out of `config`, `runtimeSecret`, the image and guest
bootstrap files. Configure the guest Temporal verifier separately with the
matching **public** key. Restart the worker after rotating the Secret.

In `application.mode: externalFleets` the release controller owns the role
Deployments. The chart records the Secret's **name** on the application
ConfigMap as `moyai.ai/lambda-guest-supervisor-secret`; no credential value is
rendered. Use a controller that can bind this immutable Secret to the target
worker and preserve the source fleet's configuration during qualification.
Publish and verify both guest routes before promoting a fleet. Rendering the
shared chart config alone does not update an existing fleet or qualify a release.
