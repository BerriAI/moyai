# Deploy and connect Moyai

Deploy the latest Moyai with Helm, then connect Okta, LiteLLM, GitHub, and Slack. Start with one team, test a real coding session and a backup restore, then add more teams.

**Before you start:** Have a Kubernetes cluster with Helm, kubectl, and sandbox node capacity; a DNS name and HTTPS ingress; external PostgreSQL; and a LiteLLM gateway. Have an Okta admin, a GitHub organization owner or app manager, and a Slack app installer available for the integrations you plan to use.

## 1. Deploy Moyai with Helm

Moyai needs its own PostgreSQL database and a user that can create tables. Install Temporal and OpenSandbox as separate Helm releases before installing Moyai.

```mermaid
flowchart LR
  users([Users]) --> ingress[Ingress]
  subgraph cluster[Kubernetes cluster]
    ingress --> moyai[Moyai]
    moyai --> temporal[Temporal]
    moyai --> opensandbox[OpenSandbox]
    opensandbox --> sandboxes[Sandbox Pods]
    moyai <--> sandboxes
  end
  moyai --> postgres[(PostgreSQL)]
  temporal --> postgres
  moyai --> litellm[LiteLLM gateway]
```

### Install with the script

[`scripts/install.sh`](../scripts/install.sh) runs the steps in this section: it creates the Secrets, then installs Temporal, OpenSandbox, and Moyai with the values shown below. It asks before changing the cluster and is safe to run again to upgrade or change settings. It needs `kubectl`, `helm`, `curl`, and `openssl`.

To try Moyai with an in-cluster PostgreSQL and no ingress, then open it with the port-forward the script prints:

```bash
curl -fsSL https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install.sh | bash -s -- --with-postgres
```

The bundled PostgreSQL is one pod with one volume and no backups. For production, create the `moyai`, `temporal`, and `temporal_visibility` databases on your own PostgreSQL and pass the connection details. Secrets come from the environment, not from flags:

```bash
curl -fsSLO https://raw.githubusercontent.com/BerriAI/moyai/main/scripts/install.sh
DATABASE_URL='postgres://moyai:<password>@postgres.example.com:5432/moyai' \
TEMPORAL_DB_PASSWORD='<password>' \
bash install.sh \
  --public-url https://moyai.example.com \
  --temporal-db-addr postgres.example.com:5432 --temporal-db-user temporal \
  --gateway-url https://gateway.example.com --default-model my-model
```

Each part can be placed or skipped on its own:

| To | Pass |
| --- | --- |
| Choose namespaces | `--namespace`, `--temporal-namespace`, `--opensandbox-namespace`, `--sandbox-namespace` |
| Pin versions | `--version`, `--temporal-chart-version`, `--opensandbox-version` |
| Use a Temporal you already run | `--temporal-address HOST:PORT` |
| Use an OpenSandbox you already run | `--opensandbox-domain HOST:PORT` with `OPENSANDBOX_API_KEY` set |
| Install only some parts | `--components temporal,moyai` or `--skip opensandbox` |
| Set replicas | `--replicas 2`, or `--min-replicas` and `--max-replicas` for autoscaling |
| Add your own chart values | `--values FILE` or `--set KEY=VALUE` for Moyai; `--temporal-values FILE`; `--opensandbox-values FILE` |
| Preview without changing anything | `--dry-run` |
| Remove the Helm releases | `--uninstall` |

OpenSandbox installs cluster-wide CRDs, so a cluster holds one install; the script stops if it finds another and asks for `--opensandbox-domain` instead. Run `bash install.sh --help` for every option. The rest of this section shows the same steps by hand.

Once Moyai is running, single sign-on, the LiteLLM gateway, GitHub, and Slack are all connected from **Settings**, as sections 2 to 5 describe. GitHub and Slack call Moyai back on its public URL, so before connecting them on a port-forward install, run the script again with `--public-url` and route that hostname to Moyai.

### Install Temporal

On your PostgreSQL server, create two more databases named `temporal` and `temporal_visibility`, both owned by the Temporal database user. Replace the PostgreSQL address and username below. The chart initializes the schemas and registers a Temporal namespace named `moyai`.

```bash
TEMPORAL_DB_ADDR=postgres.example.com:5432
TEMPORAL_DB_USER=temporal
kubectl create namespace temporal
read -rsp 'Temporal database password: ' TEMPORAL_DB_PASSWORD; printf '\n'
printf '%s' "$TEMPORAL_DB_PASSWORD" | kubectl -n temporal create secret generic temporal-db --from-file=password=/dev/stdin
unset TEMPORAL_DB_PASSWORD

helm upgrade --install temporal temporal --repo https://temporalio.github.io/helm-charts \
  --version 1.9.0 -n temporal --wait --timeout 10m -f - <<EOF
server:
  config:
    persistence:
      numHistoryShards: 512
      datastores:
        default:
          sql: &postgres
            pluginName: postgres12
            driverName: postgres12
            databaseName: temporal
            connectAddr: "$TEMPORAL_DB_ADDR"
            connectProtocol: tcp
            user: "$TEMPORAL_DB_USER"
            existingSecret: temporal-db
            manageSchema: true
        visibility:
          sql:
            <<: *postgres
            databaseName: temporal_visibility
    namespaces:
      create: true
      namespace:
        - name: moyai
          retention: 3d
EOF
```

Moyai connects to `temporal-frontend.temporal.svc.cluster.local:7233` in the Temporal namespace `moyai`. Keep the frontend on a trusted network; Moyai connects over plain gRPC. If your PostgreSQL requires TLS, configure it in [both Temporal datastores](https://github.com/temporalio/helm-charts/blob/temporal-1.9.0/charts/temporal/values.yaml).

### Install OpenSandbox

Run these commands once from your working directory. They install the [OpenSandbox 1.3.1 chart](https://github.com/alibaba/OpenSandbox/blob/release-1.3.1/manifests/HELM-DEPLOYMENT.md) from its release tag and put the same generated API key in both Kubernetes namespaces that need it.

```bash
git clone --depth 1 --branch release-1.3.1 https://github.com/alibaba/OpenSandbox.git ../opensandbox-v1.3.1
helm dependency build ../opensandbox-v1.3.1/manifests/charts/opensandbox

kubectl create namespace opensandbox-system
kubectl create namespace opensandbox
kubectl create namespace moyai
OPENSANDBOX_API_KEY=$(openssl rand -hex 32)
printf '%s' "$OPENSANDBOX_API_KEY" | kubectl -n opensandbox-system create secret generic opensandbox-api-key --from-file=OPENSANDBOX_API_KEY=/dev/stdin
printf '%s' "$OPENSANDBOX_API_KEY" | kubectl -n moyai create secret generic moyai-opensandbox --from-file=OPENSANDBOX_API_KEY=/dev/stdin
unset OPENSANDBOX_API_KEY

helm upgrade --install opensandbox ../opensandbox-v1.3.1/manifests/charts/opensandbox \
  -n opensandbox-system --wait --timeout 10m -f - <<'EOF'
base:
  fastSandbox:
    namespaces:
      createSystem: false
opensandbox-server:
  server:
    env:
      - name: OPENSANDBOX_SERVER_API_KEY
        valueFrom:
          secretKeyRef:
            name: opensandbox-api-key
            key: OPENSANDBOX_API_KEY
EOF
```

Moyai uses `opensandbox-server.opensandbox-system.svc.cluster.local:80` over HTTP. Use the default Kubernetes runtime and keep the OpenSandbox service internal. Moyai must be able to reach runner Pods in `opensandbox` on TCP port `8788`; runners must be able to reach Moyai's Service. The Moyai and sandbox Pods both need access to `ghcr.io` to pull the published image.

If you restrict sandbox egress, allow DNS, Moyai's server for callbacks and relays, your checkpoint bucket if you use S3, GitHub (`github.com` and `api.github.com`) if used, and any package registries required by your workflows. Test a clone, a model turn, and checkpoint restore under that policy.

### Install Moyai

Install the latest Moyai chart from the OCI registry. Leave the image settings alone so the server and sandbox runners use the image selected by the chart.

1. Create these Kubernetes Secrets in the `moyai` namespace:

   | Secret | Key | Value |
   | --- | --- | --- |
   | `moyai-db` | `DATABASE_URL` | PostgreSQL connection URL |
   | `moyai-session` | `MOYAI_SESSION_SECRET` | Persistent random value of at least 32 characters, for example from `openssl rand -hex 32` |

2. Save this as `moyai-values.yaml` and replace the example public URL, gateway URL, and model. This example uses shared PostgreSQL checkpoints and starts with two server replicas. Provide at least two eligible server nodes and the Kubernetes resource metrics API (typically Metrics Server) for autoscaling.

   ```yaml
   publicUrl: https://moyai.example.com
   autoscaling:
     enabled: true
     minReplicas: 2
     maxReplicas: 5
   database:
     existingSecret: moyai-db
     poolMax: 10
   storage:
     backend: postgres
   opensandbox:
     domain: opensandbox-server.opensandbox-system.svc.cluster.local:80
     protocol: http
     apiKeyExistingSecret: moyai-opensandbox
     warmPoolMin: 2
     warmPoolMax: 10
   sandboxImagePrepull:
     enabled: true
   temporal:
     address: temporal-frontend.temporal.svc.cluster.local:7233
     namespace: moyai
   auth:
     mode: accounts
     sessionSecretExistingSecret: moyai-session
   gateway:
     apiBase: https://gateway.example.com
     defaultModel: my-model
   ```

3. Install the chart. Set up HTTPS using your ingress or load balancer to route your public hostname to the `moyai` Service on port `8787` in the `moyai` namespace. Stream SSE without buffering and allow WebSocket upgrades if you use computer sessions. Restrict visitor access until you create the first admin.

   ```bash
   helm upgrade --install moyai oci://ghcr.io/berriai/charts/moyai \
     -n moyai -f moyai-values.yaml
   kubectl -n moyai rollout status deployment/moyai
   ```

4. Open your Moyai URL. On **Set up Moyai**, enter your name, email, and a password of at least 12 characters, then choose **Create admin account**. The setup screen closes once the first admin exists.

### Size a production deployment

Size for peak concurrent sessions, not account count. If 500 developers need up to 200 sessions at once, plan for at least 200 live sandboxes. Ramp real sessions and viewers through your ingress before expanding. Watch HTTP 429s, turn queue time, sandbox startup, and CPU, memory, and database usage.

**Moyai replicas.** Start with the two to five replicas in the example. The HPA scales on CPU and memory utilization relative to the pod's resource requests. Tune `resources.requests` and `autoscaling.maxReplicas` from your pilot. For a fixed replica count, set `autoscaling.enabled: false` and `replicaCount: 2`. Replicas share the same Temporal task queue and PostgreSQL database. Moyai uses PostgreSQL notifications and shares event reads among viewers of the same session on each replica.

**Checkpoints and upgrades.** Use `storage.backend: postgres` as above, or set `storage.backend: s3`, `storage.s3Bucket`, and `storage.s3Region` with credentials available to the Moyai server. For an S3-compatible service, set `storage.s3Endpoint` and make the endpoint reachable from the runners. Both shared backends support rolling updates. The chart keeps the old pod serving until its replacement is ready. If you tune rollout timing, `rollout.terminationGracePeriodSeconds` must cover `rollout.preStopSeconds`, `rollout.drainSeconds`, and 10 seconds for cleanup. Keep server and runner images on the same release. Do not use `storage.backend: local` with multiple replicas. Before changing backends, copy and verify existing checkpoint archives under the same keys; Moyai does not move them automatically.

**PostgreSQL and Temporal.** Budget up to `database.poolMax` main connections per Moyai replica (default 10, minimum 2) plus up to five more per replica if you store checkpoints in PostgreSQL. Leave room for Temporal, migrations, and operations. With OpenTelemetry enabled, watch `moyai.postgres.pool.waiting` before raising the pool limit; `moyai.postgres.pool.connections` shows idle and in-use connections per pool. Use PostgreSQL with failover and point-in-time recovery, and test restores of the Moyai and both Temporal databases plus any checkpoint bucket. For Temporal availability, start with `server.frontend.replicaCount`, `server.history.replicaCount`, and `server.matching.replicaCount` set to 2 and spread their pods across nodes.

**Sandboxes.** Each default portable sandbox requests 500m CPU and 4 GiB of memory. Two hundred need **100 CPU cores and 800 GiB** before warm sandboxes and system overhead. Enable node autoscaling, check cluster and namespace quotas, and tune requests and limits for new sandboxes under `opensandbox.blueprintResources.portable-default.cpu` and `opensandbox.blueprintResources.portable-default.memory`.

The shared warm pool targets 2–10 idle sandboxes by default. Tune `opensandbox.warmPoolMin` and `opensandbox.warmPoolMax` within the supported 0–10 range, or set both to 0 to disable prewarming. The example enables the runner image pre-pull DaemonSet. If you use a dedicated sandbox node pool, set `sandboxImagePrepull.nodeSelector` and, if needed, `sandboxImagePrepull.tolerations` to match it. Pre-pull helps on nodes it can reach before work arrives; keep warm sandboxes ready for bursts.

**Request limits.** Each authenticated user gets 120 turn submissions, 1,200 event-stream requests, and 2,400 other API requests per minute. Unauthenticated requests default to 600 per minute per IP, with lower limits on some sign-in routes.

#### Measured sizing examples

| Test | Sessions completed | Turns completed | Turn completion p95 | Server peak per pod | Sandbox peak per pod |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 cold, one replica | 1/1 | 3/3 | 196 s | 76m CPU / 266 MiB | 275m CPU / 308 MiB |
| 6 cold, one replica | 6/6 | 18/18 | 110.6 s | 141m CPU / 290 MiB | 421m CPU / 380 MiB |
| 10 cold, one replica | 9/10 | 29/30 | 86.06 s | 244m CPU / 342 MiB | 429m CPU / 399 MiB |
| 16 cold, one replica | 15/16 | 47/48 | 126.20 s | 330m CPU / 362 MiB | 415m CPU / 403 MiB |
| 10 warm, one replica | 10/10 | 30/30 | 54.20 s | 221m CPU / 288 MiB | 496m CPU / 319 MiB |
| 16, two replicas | 16/16 | 48/48 | 68.51 s | 175m CPU / 260 MiB | 438m CPU / 473 MiB |

Each of the two cold runs with a miss had one Codex turn complete after the 240-second cutoff. No run in the table returned HTTP 429 or 5xx. In the two-replica run, 7/16 first allocations hit leftover warm sandboxes and 30 turns streamed through a different replica from the worker. A separate three-replica test with MinIO completed 12/12 turns, including an admitted turn that finished exactly once on another pod after the first pod was killed. PostgreSQL pool samples found no waiters in the warm and two-replica runs.

Warm sandbox readiness was 0.96 seconds at p95, versus 9.04 seconds for the ten-session cold run with the image cached. A digest-pinned pre-pull DaemonSet cut image pulls from about 46 seconds to 8–15 seconds or a cache hit on nodes it reached. During node scale-out, allocations raced the DaemonSet: readiness was 54–78 seconds without pre-pull and 68–71 seconds with it.

A real coding turn running TypeScript and Vite builds concurrently ran out of memory at 1 GiB and finished in 527 seconds at 2 GiB. It reached the 2 GiB cgroup limit including reclaimable cache; anonymous memory fell to about 234 MiB after the tools exited. Use the 4 GiB default as a starting point and measure your builds; the 2 GiB run does not establish a fleet-wide minimum.

## 2. Connect Okta

1. As the Moyai admin, open **Settings → Single sign-on → Set up SSO** and copy the **Sign-in redirect URI**. It ends in `/auth/oidc/callback`.
2. In Okta, create an **OIDC Web Application** with the **Authorization Code** and **Refresh Token** grants. Paste that redirect URI and assign the users or groups that should sign in.
3. Use an Okta authorization server that issues access tokens for LiteLLM. Include the `groups` claim in the ID and access tokens, filtered to the groups you want to use as Moyai teams.
4. In Moyai, enter the **Issuer URL** (for example, `https://example.okta.com/oauth2/default`), **Client ID**, and **Client secret**. Leave **Team claim** set to `groups` if that is what Okta sends. Choose **Enable SSO**, then open Moyai in a separate browser session and verify that it redirects you to Okta. For password sign-in, open `/?local`.

To configure SSO at install time instead, register `https://moyai.example.com/auth/oidc/callback` with your actual Moyai host and create a Secret named `moyai-okta` in the `moyai` namespace with key `MOYAI_SSO_CLIENT_SECRET`. Replace the example's `auth` block with this one and set the issuer and client ID:

```yaml
auth:
  mode: accounts
  sessionSecretExistingSecret: moyai-session
  sso:
    issuer: https://example.okta.com/oauth2/default
    clientId: "<OKTA_CLIENT_ID>"
    clientSecretExistingSecret: moyai-okta
```

Moyai applies these settings on startup when the Helm settings change. On a fresh install with SSO configured, the first person to sign in becomes admin. Assign only that person in Okta until they sign in.

## 3. Connect LiteLLM for models and MCP tools

1. As a Moyai admin, open **Settings → AI Gateway** and enter your LiteLLM **Gateway URL**. Choose an **Authentication method**, then **Save changes**:
   - **Service account token**: paste a scoped LiteLLM key. Everyone, including password users, uses that key's gateway permissions. Choose **Test saved connection** to check it.
   - **Token exchange**: Moyai forwards each user's Okta access JWT to the gateway and renews it through Okta. Set up single sign-on first. In LiteLLM, [enable JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) for the Okta issuer and audience, then [map the JWT's user and team claims](https://docs.litellm.ai/docs/proxy/jwt_user_team_auth). Sign in with SSO to test; password accounts cannot use this method.
2. Give the team access to the models and [register and grant access to MCP servers](https://docs.litellm.ai/docs/mcp) in LiteLLM. Choose a model the team can access under **Settings → Session defaults**, or set `gateway.defaultModel` at install time.
3. Sign in to Moyai. Check the model picker in a new chat, then open **Integrations → Connectors** to verify the MCP servers. Try a tool in an interactive chat with a harness that supports HTTP MCP. Bot chats and automations do not get these interactive MCP credentials.

To set the gateway at install time instead, set `gateway.apiBase` (`--gateway-url` with the install script). For a shared key, create a Kubernetes Secret with a scoped `LITELLM_API_KEY` and set `gateway.existingSecret` to its name; the script does this when `LITELLM_API_KEY` is set in its environment.

## 4. Connect GitHub

1. Use an existing GitHub App or create one in GitHub. In its settings, set the callback URL to your Moyai public URL plus `/api/github/oauth/callback` and the setup URL to your Moyai public URL plus `/api/github/install/callback`. Leave **Request user authorization (OAuth) during installation** unchecked.
2. As a Moyai admin, open **Settings > Organization > GitHub > Configure existing GitHub App**. Enter the app's Client ID, client secret, and private key, then select **Save credentials**. Choose **Connect GitHub** and approve the organization and repositories in GitHub.
3. Each user opens **Settings > GitHub**, chooses **Link account**, and authorizes access. **View repositories** lists repositories allowed by both the app installation and their GitHub account.

See [Connect GitHub](github-access.md) for app permissions, installation approval, and optional OAuth overrides.

## 5. Connect Slack

1. As a Moyai admin, open **Settings → Slack → Connect Slack**. Click **Create a preconfigured Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; the Events API request URL ends in `/hooks/slack/events`. Both use Moyai's public HTTPS hostname. Slack must be able to POST to the events URL without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. Invite the bot to a channel and @mention it. Follow the account-link prompt if needed, then @mention it again and check for a thread reply.

## 6. Add users and teams

1. Create teams in LiteLLM and grant access to the models and MCP servers they need. Use the same team ID in the Okta claim and LiteLLM, or configure LiteLLM's alias mapping. Moyai picks one team per sign-in, taking the first group in alphabetical order if there are several. Filter the claim to one Moyai team group per user so both systems resolve the same team.
2. Use Okta group assignments for bulk onboarding. Assign the pilot group to the Moyai app first and verify that its users land in the expected team with the right models and MCP tools. Then assign the remaining groups in waves. SSO users appear as members in **Settings → Users** at first sign-in. For an individual password account, choose **Add user** and enter its LiteLLM team ID in **Team**.
3. From **Settings → Users**, admins can change roles, reset passwords for password users, or disable or remove users. Each user can see their team under **Settings → Team members**. Change SSO team membership in Okta.
