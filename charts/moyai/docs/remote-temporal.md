# Remote PostgreSQL for bundled Temporal

This procedure supports `application.mode: singlePod` and the bundled Temporal
1.32.1 server with operator-managed PostgreSQL history/visibility schemas. App
PostgreSQL is selected independently through `databaseSecret`. The same
persistence lets [high availability](high-availability.md#bundled-temporal) run
two or more Temporal replicas; install and upgrade through this single-pod
procedure first.
Qualification must cover the actual packaged chart/image, TLS and SQL grants,
both stores, same-backend restart/upgrade, and the real application workflow.
Render tests alone do not establish production readiness.

This procedure does not move an existing installation to another backend, enroll
an unbound legacy receipt, upgrade Temporal/server schemas, or manage external
fleets. Do not turn off external persistence or roll back to a pre-H1 chart.

## Pinned-driver compatibility adjustment

**Design deviation:** the original design allowed every non-NUL database name
within PostgreSQL's 63-byte limit. The pinned Temporal **1.32.1** PostgreSQL plugin
cannot safely represent names containing `%`, `?`, `#`, ASCII controls
(`0x00`–`0x1f`) or DEL (`0x7f`). Helm now rejects those names for **both** databases
before rendering, with a compatibility error that names the field without
echoing its value. Other valid punctuation, leading/trailing spaces and Unicode
remain supported within the byte limit. This is an explicit dependency constraint,
not a YAML-quoting simplification or an upstream fix.

The plugin interpolates `databaseName` into its connection URI. That same value
is the exact `schema_version` lookup key, so percent-encoding it would change
schema identity. The chart preserves the original database name and schema
metadata. It does not fork the server image. Existing databases with rejected
names require a separately qualified upstream fix or an explicit operator-led
migration; changing a chart value alone does not rename a database.

The native template percent-encodes the username (`urlquery`, then `+` to `%20`).
The password Secret supplies **`PGPASSWORD`** directly to the server. Native SQL
`password` stays empty, with no password connection attribute, so lib/pq retains
its environment default verbatim. This preserves leading/trailing spaces, tabs,
newlines, quotes, backslashes, Unicode and literal `+`, `%`, `#`. The plugin's
password URI escaping changes spaces to literal `+`, while its connection
attributes trim boundary whitespace; neither path is safe for these passwords.
The password never enters the Helm-rendered or native-rendered config.

These behaviors come from the pinned
[Temporal URI builder](https://github.com/temporalio/temporal/blob/v1.32.1/common/persistence/sql/sqlplugin/postgresql/session/session.go)
and [lib/pq v1.12.3 parser](https://github.com/lib/pq/blob/v1.12.3/connector.go).
The CPU regression in `charts/tests/temporal_uri` executes the actual Sprig
template and lib/pq parser at those versions, including boundary whitespace and
both store identities. It also records the upstream URI/attribute defects that
make these adaptations necessary. These tests remain supplementary to actual
server SQL authentication, verified TLS, least-privilege grants and app E2E.

## Provision dependencies separately from schema DDL

1. Have the database operator provision two distinct databases, using the
   Temporal **1.32.1** schema files from the pinned `temporal.adminImage`:
   `/etc/temporal/schema/postgresql/v12/temporal/versioned` and
   `/etc/temporal/schema/postgresql/v12/visibility/versioned`. Database/service
   creation and applying those schemas are separate operator operations.
   Do not use the application's schema migrations for Temporal.
2. Grant the runtime role the necessary connection, schema usage and data access
   for both stores. Keep schema ownership/DDL/admin credentials with the operator,
   outside the chart, app Pod and Temporal Pod. Qualify schema compatibility and
   least-privilege grants against the pinned server.
3. Provide a server certificate matching `temporal.persistence.host`. Supply the
   trusted CA through `tls.caSecretRef`; a runtime password through
   `passwordSecretRef`. These Secrets must exist in the release namespace.
   The same host, port and runtime role serve both explicit database names.
   No inline credentials, alternate TLS name, or insecure verification mode is
   supported. IPv6 endpoints are not yet qualified.
4. Configure private-network/CNI restrictions for Temporal gRPC. SQL TLS does not
   encrypt the existing bundled gRPC connection. Demonstrate allowed trusted
   access and denied unauthorized access. The chart does not install a new
   namespace-wide network policy. Permit the `moyai-maintenance` component when
   authoring policies for offline maintenance; keep sandbox isolation intact.
5. Budget PostgreSQL connections for **all** Temporal service/store pools and
   application clients sharing the service. This template retains 20 history and
   10 visibility connections per pool; those numbers are not a process-wide
   limit, and every Temporal replica has its own pools. Size and measure the
   backend accordingly.

For **new, empty databases**, the operator can run the following with the pinned
`temporal.adminImage` tool and schema files. Supply the separate schema-admin
password through a secret-manager-injected `PGPASSWORD` environment variable.
Keep `SQL_PASSWORD` empty, omit `--pw`, and do not add a password connection
attribute: the tool uses the same PostgreSQL plugin and lib/pq environment
fallback as the server. Do not load the password with shell command substitution,
which strips trailing newlines. These credentials never belong in Helm values
or the application/Temporal runtime Pods.

This example deliberately uses the URI-safe role `temporal_schema_admin`.
A schema-admin username containing URI-special characters needs the same
percent escaping as the runtime template, including spaces as `%20`; quoting a
shell argument alone does not provide that escaping. Keep both database names
literal and within the compatibility rules above.

```sh
# PGPASSWORD is already injected privately; do not echo it or enable shell tracing.
export SQL_PLUGIN=postgres12 SQL_HOST=temporal-db.example.internal SQL_PORT=5432
export SQL_USER=temporal_schema_admin SQL_PASSWORD='' SQL_CONNECT_ATTRIBUTES=''
export SQL_TLS=true SQL_TLS_CA_FILE=/run/sql-ca/ca.crt
export SQL_TLS_SERVER_NAME="$SQL_HOST" SQL_TLS_DISABLE_HOST_VERIFICATION=false

SQL_DATABASE='history-special db' temporal-sql-tool setup-schema -v 0.0
SQL_DATABASE='history-special db' temporal-sql-tool update-schema \
  -d /etc/temporal/schema/postgresql/v12/temporal/versioned
SQL_DATABASE='visibility-special db' temporal-sql-tool setup-schema -v 0.0
SQL_DATABASE='visibility-special db' temporal-sql-tool update-schema \
  -d /etc/temporal/schema/postgresql/v12/visibility/versioned
```

Database provisioning precedes these DDL commands; they do not create databases,
grant the runtime role access, or migrate an existing installation.

Start with [the remote overlay](../examples/remote-temporal.yaml). With
`postgresql.enabled: true`, keep the existing database Secret bootstrap keys
(`POSTGRES_PASSWORD`, `MOYAI_DB_PASSWORD`, `TEMPORAL_PASSWORD`), even though the
legacy bundled Temporal databases will be unused. Do not change existing PGDATA
or remove databases as cleanup.

## Fresh staged install

Use a downloaded, immutable release chart with its matching application digest.
The following commands use release `customer`, namespace `moyai-customer`,
`customer.yaml` containing the remote overlay, and the exact local archive
`moyai-release.tgz`. Use the namespace and paths appropriate to the installation.
The `temporal` command below must be the CLI qualified with the pinned release.

```sh
helm install customer ./moyai-release.tgz -n moyai-customer \
  -f customer.yaml --set application.suspended=true
kubectl -n moyai-customer rollout status deployment/customer-moyai-temporal --timeout=300s
# Only when app PostgreSQL is bundled:
kubectl -n moyai-customer rollout status deployment/customer-moyai-postgres --timeout=300s
```

Do **not** add release-wide `--wait` or `--atomic` during staging. With
WaitForFirstConsumer storage, the unused app state PVC can remain Pending until
the app is enabled. Check dependency Deployments and service health explicitly.
An install command returning successfully does not establish application readiness.

Over authorized private access, or a temporary local-only port-forward:

```sh
kubectl -n moyai-customer port-forward service/customer-moyai-temporal 7233:7233
# In a second terminal, after the port-forward is ready:
temporal --address 127.0.0.1:7233 operator cluster health
temporal --address 127.0.0.1:7233 operator namespace create \
  --namespace moyai-customer --retention 72h
```

Choose a dedicated, unused namespace and a retention period satisfying the
customer's requirements; `72h` is an explicit example. Close the port-forward
after provisioning. The server's native schema checks must succeed first; the
chart performs no remote schema DDL.

```sh
helm upgrade customer ./moyai-release.tgz -n moyai-customer \
  -f customer.yaml --set application.suspended=false
kubectl -n moyai-customer rollout status deployment/customer-moyai --timeout=900s
```

`initialize-temporal` binds the described namespace UUID before app provisioning.
It does not create a missing namespace. Existing app activation checks the
public broker route before opening ingress. Sign in and run a real file task;
verify its workflow history/visibility and durable artifact, then repeat after
a same-image Pod restart.

If setup stops after a receipt was prepared, retain the receipt and keys and use
`recover-setup` with the same revision/backend. Suspend the app and terminate any
remaining Pod before offline recovery; never delete state to make setup retry.
A missing namespace or UUID mismatch requires investigating the original backend.

## Same-backend application upgrade

Both source and target must be H1-capable revisions with matching immutable
chart/image pairs. Keep installation scope, SQL endpoints/databases, Temporal
namespace and server/schema version, object prefixes and configuration identity
stable. This is planned maintenance with downtime.

1. Suspend automatic GitOps/image reconciliation for the window. Check source
   readiness and identity; preserve source/target chart, image and configuration
   versions. In the running source app Pod:

   ```sh
   kubectl -n moyai-customer exec deployment/customer-moyai -c api -- \
     /app/.venv/bin/python -m moyai.deployment begin-upgrade \
     --revision "$TARGET_REVISION" --timeout 900 --require-temporal-identity
   ```

   `begin-upgrade` privately captures R0 under its existing lock, before writing
   the upgrade journal or requesting drain. It records
   `upgrade-backups/<intent>/source.json` and its SHA-256 in
   `upgrade.before_image`. Retries reuse this exact before-image; never recapture
   R0 from a later receipt.
2. After the recorded drain, stage the **source** chart with
   `application.suspended=true`. Wait until every old app Pod/owner has terminated.
   Replica count acceptance alone is insufficient; check volume attachment
   handoff. Keep ingress closed.
3. Stop Temporal too while freezing the two stores. Prevent reconciliation from
   recreating it during backup. Create the coordinated recovery set below,
   including R1 after the completed drain and all owner shutdown.
4. Stage the exact target chart with `application.suspended=true`. Restore
   dependency health on the same backend. Dependencies may roll because of
   intentional configuration/metadata changes while the app remains stopped.
5. Render the target chart's native maintenance Job with Helm. It uses the same
   application helpers as the Deployment and needs no extracted script, Python
   environment or source checkout. `helm template` **renders only**; it does not
   check live ownership or prove that owners have stopped:

   ```sh
   umask 077
   helm template customer ./target-chart.tgz -n moyai-customer \
     -f customer.yaml --set application.suspended=true \
     --set maintenance.enabled=true \
     --set maintenance.name=customer-apply-upgrade \
     --set maintenance.operation=apply-upgrade \
     --show-only templates/maintenance.yaml > maintenance.yaml
   # Inspect the image, claim, Secret references and placement before creating.
   kubectl -n moyai-customer create -f maintenance.yaml
   kubectl -n moyai-customer wait --for=condition=complete \
     job/customer-apply-upgrade --timeout=1800s
   ```

   The release archive contains the Job template and shared application helpers
   from the same checkout. The Job inherits image, Secret/config references,
   resources, labels, security context, service account, pull secrets and app
   placement. It mounts the existing private state PVC at `/data` and starts no
   other roles or permission initcontainer. It does not mount ingress.
   Only `recover-setup` retains the canonical Kubernetes API
   token/CA projection when sandbox support is enabled, because setup recovery
   runs provider checks; `apply-upgrade` and `verify-checkpoint` exclude it.
   The Job uses component `moyai-maintenance`
   so app Services cannot select it. Backoff is zero; restart policy is Never.
   `maintenance.deadlineSeconds` defaults to 1800 (allowed range 1–86400).
   There are no Helm hooks or automatic Job cleanup. Pass `maintenance.enabled`
   only to this standalone render command; never persist it in release values
   or enable it in `helm install`/`helm upgrade`. The only supported operations
   are `apply-upgrade`, `recover-setup` and `verify-checkpoint`; all require
   suspended single-Pod mode with bundled Temporal using remote persistence.
   A failed/expired Job is evidence to reconcile, not permission to retry unknown
   DDL. Existing application/DB locks still enforce ownership.
6. Once success is confirmed, delete the maintenance Job and wait for its Pod and
   volume attachment to release. Enable the target app with
   `application.suspended=false`, without release-wide waiting. Check the four
   role health probes **inside the running Pod**, using a bounded wait, e.g.
   `kubectl exec deployment/customer-moyai -c api -- /app/.venv/bin/python -m
   moyai.kubernetes_runtime probe api`, and likewise coordinator, broker, worker.
   Activation is intentionally unready while the upgrade remains pending.
7. Resume **inside the running target app Pod**:

   ```sh
   kubectl -n moyai-customer exec deployment/customer-moyai -c api -- \
     /app/.venv/bin/python -m moyai.deployment resume --require-temporal-identity
   kubectl -n moyai-customer rollout status deployment/customer-moyai --timeout=900s
   ```

   Online health/activation/resume use that Pod's localhost endpoints and ingress
   emptyDir; the offline Job cannot perform them. After an ambiguous upgrade
   resume, reconcile the original persisted intent/generation rather than creating
   another request. Verify old workflow history/visibility, durable state, and a
   new real app task before resuming reconciliation.

The renderer also accepts offline `recover-setup` and `verify-checkpoint`; it
rejects online resume/activate and arbitrary shell commands. It requires rendered
suspension but cannot prove the live Deployment is suspended. Never mount the
private state claim while a running application owner still holds it, including
on storage that permits multiple attachments.

## Coordinated checkpoint and recovery

With all app writers and Temporal stopped, protect:

- R0: the exact source before-image captured by `begin-upgrade`.
- R1: the current upgrading/drained `installation.json`, including original
  intent/generation and before-image reference.
- D: canonical/native/Harness app schemas; both Temporal databases; required
  private state; the installation's referenced objects and configuration/key
  versions. Keep these frozen until the set is complete.

Use private files (0600) and directories (0700), with backups outside Helm values
and logs. A scoped PostgreSQL recipe uses libpq service/credential files and
`pg_dump --format=custom`, selecting **only the installation's app schemas**:

```sh
umask 077
PGSERVICE=app-backup pg_dump --format=custom \
  --schema="$CANONICAL_SCHEMA" --schema="$NATIVE_SCHEMA" --schema="$HARNESS_SCHEMA" \
  --file=app.dump
PGSERVICE=temporal-history-backup pg_dump --format=custom --file=temporal-default.dump
PGSERVICE=temporal-visibility-backup pg_dump --format=custom --file=temporal-visibility.dump
```

The latter two services name dedicated Temporal databases, not the entire shared
PostgreSQL instance. Record immutable backup checksums/versions. Also inventory
and freeze the installation's private files and referenced object versions;
copying a database alone is insufficient. Restore only owned schemas/databases
with the appropriate operator grants (`pg_restore --clean --if-exists` into
those destinations, without `--create` for a shared app database), plus the
recorded files/objects/configuration. Provision required shared extensions and
roles separately. Qualify this recipe on disposable PostgreSQL before relying
on it; operator snapshot systems must satisfy the same scoped invariants.

Create a private JSON manifest using the installer's closed schema:

| Field | Content |
| --- | --- |
| `version` | `1` |
| `operation` | R1's 32-hex upgrade intent |
| `source`, `target` | Each: full 40-hex `revision`, immutable `image`, chart archive `chart` SHA-256 digest, `configuration` version/reference |
| `r0`, `r1` | Each: `path` relative to the manifest directory and raw-file 64-hex `sha256` |
| `data` | Immutable operator references for `app_database`, `temporal_default`, `temporal_visibility`, `objects`, `private_state` |

R0/R1 must differ only by phase and the newly recorded upgrade journal; keys,
scope, schema identity and Temporal UUID must agree. Keep the paired receipts
and manifest under a private checkpoint directory accessible through `/data` for
verification. Preserve the journal's original before-image path.

Before target admission, restore either D+R0 to return to source or D+R1 to retry
the recorded target. Keep reconciliation, app and Temporal stopped while restoring
all D. Restore the exact chosen receipt as private `installation.json`; retain
the other as evidence. Never restore a ready marker.

Stage the **source** chart/image suspended, restore database/Temporal health on
the original backend, and render an offline source-image verification Job:

```sh
umask 077
helm template customer ./source-chart.tgz -n moyai-customer \
  -f customer-source.yaml --set application.suspended=true \
  --set maintenance.enabled=true \
  --set maintenance.name=customer-verify-checkpoint \
  --set maintenance.operation=verify-checkpoint \
  --set-string maintenance.manifest=/data/checkpoints/operation/manifest.json \
  --set maintenance.recipe=source \
  --show-only templates/maintenance.yaml > verify.yaml
# Inspect the source image, claim and references before creating.
kubectl -n moyai-customer create -f verify.yaml
kubectl -n moyai-customer wait --for=condition=complete \
  job/customer-verify-checkpoint --timeout=1800s
```

Use `--set maintenance.recipe=target` for restored D+R1, still with the
**source image**. The manifest must be an absolute file path under `/data`
without parent traversal; `manifest` and `recipe` are only used by this operation.
`customer-source.yaml` must be the recorded source configuration, including its
original Secret references and data destinations.
`verify-checkpoint` checks paired receipt hashes, compatible schemas, namespace
UUID, no owners, and the exact frozen paused drain. It does not call sandbox/model
providers or write object-storage probes, and cannot prove every external object
was restored. Do not replace it with broad dependency `check`.

The guarded verification uses the same 300-second asynchronous deadline as
schema maintenance. Process startup and imports can add time; this is not a
five-minute process-exit guarantee. A timeout does not change the receipts or
resume execution. Keep the application suspended, inspect database/Temporal
health and available resources, and remove the terminated verification Pod
before retrying this read-only check. A failed check does not authorize an
upgrade or restore.

After removing the verification Pod and releasing its volume:

- D+R1: stage the target suspended and run offline `apply-upgrade`, then follow
  target startup/resume above.
- D+R0: start source roles; the durable paused DB still gates admission. Run
  source `resume --require-temporal-identity` **inside the source app Pod**.
  Ordinary source resume has no upgrade-specific saved resume intent. After an
  ambiguous result, let the command terminate and inspect status. Retry manually
  only if exactly the original frozen paused receipt remains. If unpaused,
  execution was admitted: finish forward. Unexpected generation changes fail
  closed; a later upgrade needs a new checkpoint.

No restore-to-source is allowed once target admission may have resumed.
Admission starts when the resume transaction commits, before ingress opens or the
command acknowledges success. A generic Helm rollback does not restore D/R0/R1.
The UUID detects missing/replaced namespaces, not stale same-UUID data or
visibility-only loss; coordinated restore remains mandatory.

## Rotation and failure handling

App checksum inputs are effective nonsecret app config, routing and the generated
policy. Temporal hashes its native/dynamic configuration. PostgreSQL is not
restarted for changed initdb scripts, which do not rerun on populated PGDATA.
Secret contents are never looked up or hashed into Pod annotations.

Never print resolved native configuration or publish raw server errors. URI parse
errors can contain a URL-encoded password even when normal YAML config output
masks it. Diagnostic/evidence sanitizers must redact raw, query-encoded (`+`),
percent-encoded (`%20`) and JSON-escaped credential forms before display or
storage; masking only the original password does not suffice.

For password/CA rotation, enter maintenance, establish replacement grants/trust,
version/update the Secret reference, restart its consumer, and verify both SQL
stores before removing old credentials/trust. Changing a Secret reference changes
the Pod spec; changing a Secret value in place does not guarantee a restart.
Do not assume env credentials or TLS connection pools hot-reload.

| Failure | Required action |
| --- | --- |
| Invalid labels/keys, alias conflict | Correct the named value; preserve fixed selectors and generated topology. |
| Missing Secret/key | Provision the referenced Secret through the secret manager. |
| Wrong CA/hostname | Correct trust and endpoint identity; do not disable verification. |
| Schema/grant error | Have the SQL operator check both pinned schemas and runtime grants; do not add DDL credentials to the chart. |
| Namespace missing/UUID mismatch | Investigate the original enrolled backend; never register a replacement to bypass the check. |
| Pending Pod | Inspect events, eligible nodes, taints, PVC affinity and attachment. |
| Pending activation during upgrade | Wait for role health, then perform the fenced resume inside the app Pod. |
| Migration timeout/unknown outcome | Keep admission closed; reconcile or restore the coordinated checkpoint before retrying. |
