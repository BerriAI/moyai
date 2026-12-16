# Deploy and connect Moyai

This guide is for platform teams rolling out Moyai v2026.1216.14 across their organization. Start with one team and representative repositories, models, and MCP tools. Measure peak usage through your ingress, test a backup restore, then add teams in waves as each wave meets your capacity and latency targets.

**Before you start:** Have a Kubernetes cluster with Helm, kubectl, and sandbox node capacity; a DNS name and HTTPS ingress; external PostgreSQL; and a LiteLLM gateway. Use an S3-compatible bucket for production checkpoints, and have an Okta admin, a GitHub organization owner or app manager, and a Slack app installer available for the integrations you plan to use.

## 1. Deploy Moyai with Helm

Moyai needs its own PostgreSQL database and a user that can create tables. Install Temporal and OpenSandbox as separate Helm releases before installing Moyai.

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

If you restrict sandbox egress, allow DNS, Moyai's server for callbacks and relays, your checkpoint bucket, GitHub (`github.com` and `api.github.com`) if used, and any package registries or other destinations required by your workflows. Test a clone, a model turn, and checkpoint restore under that policy during the pilot.

### Install Moyai

These steps use [Moyai v2026.1216.14](https://github.com/BerriAI/moyai/releases/tag/v2026.1216.14). Its Helm chart defaults to the matching image, `ghcr.io/berriai/moyai:2026.1216.14`, for both the server and sandbox runners. No Moyai checkout or image build is needed.

1. Create these Kubernetes Secrets in the `moyai` namespace:

   | Secret | Key | Value |
   | --- | --- | --- |
   | `moyai-db` | `DATABASE_URL` | PostgreSQL connection URL |
   | `moyai-session` | `MOYAI_SESSION_SECRET` | Persistent random value of at least 32 characters, for example from `openssl rand -hex 32` |

2. Save this as `moyai-values.yaml` and replace the example public URL, gateway URL, and model. The OpenSandbox and Temporal settings match the releases above.

   ```yaml
   publicUrl: https://moyai.example.com
   database:
     existingSecret: moyai-db
   opensandbox:
     domain: opensandbox-server.opensandbox-system.svc.cluster.local:80
     protocol: http
     apiKeyExistingSecret: moyai-opensandbox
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

3. Install the published chart. Set up HTTPS using your ingress or load balancer to route your public hostname to the `moyai` Service on port `8787` in the `moyai` namespace. Restrict visitor access until you create the first admin.

   ```bash
   helm upgrade --install moyai oci://ghcr.io/berriai/charts/moyai \
     --version 2026.1216.14 -n moyai -f moyai-values.yaml
   kubectl -n moyai rollout status deployment/moyai
   ```

4. Open your Moyai URL. On **Set up Moyai**, enter your name, email, and a password of at least 12 characters, then choose **Create admin account**. The setup screen closes once the first admin exists.

### Size a production deployment

Size for peak concurrent sessions, not the number of developer accounts. For example, if 500 enrolled developers need up to 200 sessions at once, budget for at least 200 live sandboxes and test that many sessions through your ingress before expanding the rollout. This release has not been validated at that scale.

**Moyai.** Add this to `moyai-values.yaml` as a starting point for testing. One server process peaked at about 1.5 CPU cores in a separate controlled-runner test that ramped up to 40 sessions. The memory settings are starting allocations, not benchmark results.

```yaml
replicaCount: 1
resources:
  requests:
    cpu: "2"
    memory: 1Gi
  limits:
    cpu: "4"
    memory: 2Gi
```

Keep one Moyai replica on this release. Each replica runs a Temporal worker and a command relay, and the relay does not claim pending commands exclusively. The chart creates a PodDisruptionBudget with `minAvailable: 1` at one replica, but does not ship an HPA. Use a bucket via `storage.s3Bucket` and `storage.s3Region` for durable checkpoints; the fallback uses pod-local files. Configure your ingress to stream SSE without buffering and to support WebSocket upgrades if you use computer sessions.

**Multi-replica handoff: verified on a development deployment, coming in the next release.** Keep one replica on `2026.1216.14`. Multi-replica operation requires S3-compatible checkpoint storage and upgrading the server and runner images together. With three replicas and four concurrent sessions, requests reached all three pods and 12/12 turns completed with one Temporal signal per turn. After a pod was killed, its admitted turn resumed on another pod and completed exactly once. The test used MinIO for checkpoints; AWS S3 itself was not tested.

**Pending verification:** Moyai horizontal pod autoscaling (HPA).

**Temporal and PostgreSQL.** Use the external PostgreSQL databases above. Set `server.config.persistence.numHistoryShards` at first install (the example uses the chart default of 512); it cannot be changed in place. For Temporal availability, set `server.frontend.replicaCount`, `server.history.replicaCount`, and `server.matching.replicaCount` to 2 and spread their pods across nodes. That is an availability starting point, not a throughput estimate. Moyai does not expose Temporal SDK worker concurrency in this release. Its PostgreSQL pool is fixed at 10 connections per process, with no Helm or environment setting. Budget those 10 connections in PostgreSQL `max_connections`, plus Temporal's persistence pools for every service replica, and room for migrations, monitoring, and administration. Raising `max_connections` does not raise the Moyai pool limit.

Use a PostgreSQL service with automatic failover and point-in-time recovery. Back up the Moyai database and both Temporal databases, and test recovery together with the checkpoint bucket. Temporal replicas do not replace backups or protect against a database outage.

**OpenSandbox.** Plan for one pod per live sandbox. The default `portable-default` blueprint requests 500m CPU and 1 GiB of memory; 200 sandboxes alone need **100 CPU cores and 200 GiB** of schedulable capacity and corresponding quota before overhead. Add headroom for warm and idle sandboxes, system pods, and pod placement. Enable cluster autoscaling for the sandbox nodes, and keep enough capacity ready for the bursts you expect. Adjust per-sandbox requests via `opensandbox.blueprintResources.portable-default.cpu` and `opensandbox.blueprintResources.portable-default.memory` only after measuring your workloads. This release keeps at most two idle sandboxes per blueprint per Moyai process; the warm pool does not reserve capacity for hundreds.

On the development deployment, sandbox provisioning at 12 concurrent sessions hit CPU, memory, or pod quota limits, and one runner was OOMKilled. Verify available sandbox capacity and runner memory headroom before increasing concurrency.

Use the built-in warm pool for quick binds. For predictable startup, pre-pull the exact runner image onto sandbox nodes before they receive work, including new autoscaled nodes. Use node bootstrap or an image-cache DaemonSet. The published chart has no warm-pool sizing or image pre-pull setting. The default portable workspace becomes eligible for checkpoint and release after 15 minutes of inactivity; use Pause to release it sooner.

**Benchmark reference.** On a development build, 50/50 new-session attempts completed across serial runs and two 5-session bursts. Both bursts used cached images but cold sandboxes: p95 bind was about 7 seconds and p95 completion was 13–15 seconds on tool-free prompts. Warm binds typically took about 0.1 seconds. Observed pulls of the 1.38 GB runner image took 46–131 seconds before bind finished. In a separate one-session cold run on a development build, 3/3 turns completed. Server peak usage was 76m CPU and 266 MiB, the sandbox peaked at 275m CPU and 308 MiB, and the server pod held 2–4 PostgreSQL connections. Those samples are not sizing ceilings for real repositories or larger cohorts.

**Six-session cold ramp (development stack).** With one server replica, the warm pool disabled, and checkpoints in PostgreSQL, 6/6 sessions and 18/18 turns passed with no errors, HTTP 429s, HTTP 5xx responses, or stuck turns. These results include rate-limit and Temporal reconciliation fixes and do not validate the pinned release.

**Ten-session cold ramp (development stack).** Using image `moyai-load-d676fb61` and the same settings as the six-session run, 9/10 sessions and 29/30 turns completed within 240 seconds, with no HTTP 429s or 5xx responses. One Codex turn finished about 1.5 seconds after the deadline; it did not get stuck.

| Client-observed latency (p50 / p95) | 6 sessions | 10 sessions |
| --- | ---: | ---: |
| All turns: first SSE event | 27 / 217 ms | 26.2 / 189.9 ms |
| All turns: first assistant delta | 20.8 / 79.1 s | 18.26 / 44.56 s |
| All turns: terminal event | 33.6 / 110.6 s | 38.34 / 86.06 s |
| New sessions: create acknowledgment | 100 / 159 ms | 102.6 / 177.8 ms |
| New sessions: first SSE event | 188 / 217 ms | 140.9 / 191.5 ms |
| New sessions: sandbox ready | 56.9 / 70.9 s | 7.91 / 9.04 s |
| New sessions: first assistant delta | 65.3 / 79.1 s | 15.49 / 18.26 s |
| New sessions: first turn complete | 84.9 / 110.6 s | 43.89 / 53.23 s |

Server peaks were 141m CPU / 290 MiB at six sessions and 244m / 342 MiB at ten. Both fit the published chart's default requests of 250m / 512 MiB, but ten sessions left little CPU headroom. Sandbox peaks were 421m / 380 MiB and 429m / 399 MiB, respectively, against 500m / 1 GiB requests. Moyai held 2–10 established PostgreSQL connections at six sessions and 3–10 at ten, reaching the fixed pool ceiling of 10 in both runs. Pool acquisition waits were not measured; a configurable pool maximum is planned for a later release.

A 47-second pull of the 1.38 GB runner image on an uncached node accounted for part of the 57–71 second readiness at six sessions. With the image cached, cold readiness returned to about 8 seconds at ten sessions. Three Temporal activity retries at six sessions are still under investigation.

**Before onboarding.** Ramp real sessions and viewers together through the production ingress. A live run at 20 sessions with viewers hit the fixed **600 requests/minute per IP** limit and returned HTTP 429; this release has no Helm or environment knob for it. Each SSE subscriber also polls PostgreSQL every 500 ms. Watch 429s, turn queue time, sandbox startup and pending Pods, server CPU and memory, and PostgreSQL reads and connections. Do not onboard hundreds until the target load through your ingress passes with headroom.

**Pending verification:** live load-ramp results at 16 concurrent sessions.

## 2. Connect Okta

1. As the Moyai admin, open **Settings → Single sign-on → Set up SSO** and copy the **Sign-in redirect URI**. It ends in `/auth/oidc/callback`.
2. In Okta, create an **OIDC Web Application** with the **Authorization Code** and **Refresh Token** grants. Paste that redirect URI and assign the users or groups that should sign in.
3. Use an Okta authorization server that issues access tokens for LiteLLM. Include a `groups` claim in the access token and filter it to the groups you want to use as Moyai teams.
4. In Moyai, enter the **Issuer URL** (for example, `https://example.okta.com/oauth2/default`), **Client ID**, and **Client secret**. Leave **Team claim** set to `groups` if that is what Okta sends. Choose **Enable SSO**. In a separate browser session, verify that an assigned user can **Sign in with SSO**. Your admin password still works.

## 3. Connect LiteLLM for models and MCP tools

1. Point `gateway.apiBase` at your LiteLLM gateway. In LiteLLM, [enable JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) for the Okta issuer and audience, then [map the JWT's user and team claims](https://docs.litellm.ai/docs/proxy/jwt_user_team_auth). Moyai forwards the Okta access JWT directly to the gateway and renews it through Okta.
2. Give the team access to the models and [register and grant access to MCP servers](https://docs.litellm.ai/docs/mcp) in LiteLLM. Use a model the team can access for `gateway.defaultModel`.
3. In Moyai, choose **Sign in with SSO**. Check the model picker in a new chat, then open **Integrations → Connections** to verify the MCP servers. Try a tool in an interactive chat with a harness that supports HTTP MCP. Bot chats and automations do not get these interactive MCP credentials.

SSO users do not need a shared gateway key. To give password users access to models and MCP tools, create a Kubernetes Secret with a scoped `LITELLM_API_KEY` and set `gateway.existingSecret` to its name. LiteLLM applies that key's permissions to gateway requests from password users.

## 4. Connect GitHub

1. Use an existing GitHub App or create one in GitHub. In its settings, set the callback URL to your Moyai public URL plus `/api/github/oauth/callback` and the setup URL to your Moyai public URL plus `/api/github/install/callback`. Leave **Request user authorization (OAuth) during installation** unchecked.
2. As a Moyai admin, open **Settings > Organization > GitHub > Configure existing GitHub App**. Enter the app's Client ID, client secret, and private key, then select **Save credentials**. Choose **Install GitHub App** and approve the organization and repositories in GitHub.
3. Each user opens **Settings > GitHub > Connect your GitHub account** and authorizes access. **View repositories** lists repositories allowed by both the app installation and their GitHub account.

See [Connect GitHub for v2026.1216.14](https://github.com/BerriAI/moyai/blob/v2026.1216.14/docs/github-access.md) for app permissions, installation approval, and optional OAuth overrides.

## 5. Connect Slack

1. As a Moyai admin, open **Settings → Slack → Connect Slack**. Click **Create Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
2. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; the Events API request URL ends in `/hooks/slack/events`. Both use Moyai's public HTTPS hostname. Slack must be able to POST to the events URL without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
3. Invite the bot to a channel and @mention it. Follow the account-link prompt if needed, then @mention it again and check for a thread reply.

## 6. Add users and teams

1. Create teams in LiteLLM and grant access to the models and MCP servers they need. Use the same team ID in the Okta claim and LiteLLM, or configure LiteLLM's alias mapping. Moyai picks one team per sign-in, taking the first group in alphabetical order if there are several. Filter the claim to one Moyai team group per user so both systems resolve the same team.
2. Use Okta group assignments for bulk onboarding. Assign the pilot group to the Moyai app first and verify that its users land in the expected team with the right models and MCP tools. Then assign the remaining groups in waves. SSO users appear as members in **Settings → Users** at first sign-in. For an individual password account, choose **Add user** and enter its LiteLLM team ID in **Team**.
3. From **Settings → Users**, admins can change roles, reset passwords for password users, or disable or remove users. Each user can see their team under **Settings → Members**. Change SSO team membership in Okta.
