# Deploy and connect Moyai

## 1. Deploy Moyai with Helm

Use a Kubernetes cluster with Helm and kubectl. Bring your own PostgreSQL. Moyai needs its own database and a user that can create tables. Install Temporal and OpenSandbox as separate Helm releases before installing Moyai.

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

Run these commands once from the root of the Moyai checkout. They install the [OpenSandbox 1.3.1 chart](https://github.com/alibaba/OpenSandbox/blob/release-1.3.1/manifests/HELM-DEPLOYMENT.md) from its release tag and put the same generated API key in both Kubernetes namespaces that need it.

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

**Treat hundreds of concurrent sessions as a load-test target, not a capacity claim for v2026.1216.14.** Preliminary live testing completed 9/9 turns at 3 concurrent coding sessions with no errors. A separate local test with PostgreSQL, Temporal, and a controlled runner completed 228/228 turns across ramps up to 40 sessions. At 40, p95 turn completion was 2.5 seconds and the single Moyai process peaked at about 1.5 CPU cores. That test did not measure live sandbox or server memory usage.

**Moyai.** Add this to `moyai-values.yaml` as a starting point for testing. The CPU request leaves room above the measured local peak; memory is a starting allocation, not a benchmark result.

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

Keep one Moyai replica on this release. Each replica runs a Temporal worker and a command relay, and the relay does not claim pending commands exclusively. The chart creates a PodDisruptionBudget with `minAvailable: 1` at one replica, but does not ship an HPA. Use a bucket via `storage.s3Bucket` and `storage.s3Region` for durable checkpoints; the fallback uses pod-local files. Shared checkpoints alone do not make additional replicas safe. Configure your ingress to stream SSE without buffering and to support WebSocket upgrades if you use computer sessions.

**Temporal and PostgreSQL.** Use the external PostgreSQL databases above. Set `server.config.persistence.numHistoryShards` at first install (the example uses the chart default of 512); it cannot be changed in place. For Temporal availability, set `server.frontend.replicaCount`, `server.history.replicaCount`, and `server.matching.replicaCount` to 2 and spread their pods across nodes. That is an availability starting point, not a throughput estimate. Moyai does not expose Temporal SDK worker concurrency in this release. When setting PostgreSQL `max_connections`, budget 10 connections per Moyai process (its fixed pool maximum), plus Temporal's persistence pools for every service replica, and room for migrations, monitoring, and administration.

**OpenSandbox.** Plan for one pod per live sandbox. The default `portable-default` blueprint requests 500m CPU and 1 GiB of memory; 200 sandboxes alone need **100 CPU cores and 200 GiB** of schedulable capacity and corresponding quota before overhead. Add headroom for warm and idle sandboxes, system pods, and pod placement. Enable cluster autoscaling for the sandbox nodes, and keep enough capacity ready for the bursts you expect. Adjust per-sandbox requests via `opensandbox.blueprintResources.portable-default.cpu` and `opensandbox.blueprintResources.portable-default.memory` only after measuring your workloads. This release keeps at most two idle sandboxes per blueprint per Moyai process; the warm pool does not reserve capacity for hundreds.

**Before onboarding.** Ramp real sessions and viewers together through the production ingress. A live run at 20 sessions with viewers hit the fixed **600 requests/minute per IP** limit and returned HTTP 429; this release has no Helm or environment knob for it. Each SSE subscriber also polls PostgreSQL every 500 ms. Watch 429s, turn queue time, sandbox startup and pending Pods, server CPU and memory, and PostgreSQL reads and connections. Do not onboard hundreds until the target load through your ingress passes with headroom.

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
2. For SSO users, assign them to the Moyai app and their team group in Okta. They appear in **Settings → Users** as members when they first sign in. For a password user, open **Settings → Users → Add user**, enter their details, and use their LiteLLM team ID in **Team**.
3. From **Settings → Users**, admins can change roles, reset passwords for password users, or disable or remove users. Each user can see their team under **Settings → Members**. Change SSO team membership in Okta.
