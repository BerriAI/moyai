# Deploy and connect Moyai

Choose how users sign in before deploying. Use direct Okta sign-in for SSO, or [LiteLLM sign-in](#5-connect-slack) if you need to install the Slack workspace bot. Direct Okta sign-in does not grant the Moyai admin role that Slack setup requires.

## 1. Set up Okta

1. In Okta, create an **OIDC Web Application** with the **Authorization Code** and **Refresh Token** grants. Set the sign-in redirect URI to `https://moyai.example.com/auth/oidc/callback`, using your Moyai hostname.
2. Use an Okta authorization server that issues access tokens for your LiteLLM gateway. Note its issuer (for example, `https://example.okta.com/oauth2/default`), the app's client ID, and its client secret.
3. In Okta, allow the groups that should sign in to use this app. Configure the authorization server to include a `groups` claim in the access token. Filter it to the groups you want to use as Moyai teams.

## 2. Deploy Moyai with Helm

1. Provision PostgreSQL, install [OpenSandbox](https://github.com/alibaba/OpenSandbox) separately, and provision Temporal for durable turns. The chart does not install any of them. Give Moyai a database user that can create tables, and point it at an existing Temporal namespace.
2. Create the `moyai` namespace and these Kubernetes Secrets in it:

   ```bash
   kubectl create namespace moyai
   ```

   | Secret | Key | Value |
   | --- | --- | --- |
   | `moyai-db` | `DATABASE_URL` | PostgreSQL connection URL |
   | `moyai-session` | `MOYAI_SESSION_SECRET` | Persistent random value of at least 32 characters, for example from `openssl rand -hex 32` |
   | `moyai-okta` | `MOYAI_OIDC_CLIENT_SECRET` | Okta app client secret |
   | `moyai-opensandbox` | `OPENSANDBOX_API_KEY` | OpenSandbox API key, if required |

3. From the root of your Moyai checkout, build and push its image. Replace the registry with one that the Moyai Pod and OpenSandbox workers can pull from, and use your cluster's architecture. You can skip the build if you already have a published image from the same revision.

   ```bash
   MOYAI_IMAGE_REPO=registry.example.com/moyai
   MOYAI_IMAGE_TAG=$(git rev-parse --short HEAD)
   docker build --platform linux/amd64 -t "$MOYAI_IMAGE_REPO:$MOYAI_IMAGE_TAG" .
   docker push "$MOYAI_IMAGE_REPO:$MOYAI_IMAGE_TAG"
   ```

4. Save this as `moyai-values.yaml` and replace the example endpoints, Temporal namespace, client ID, and model. Remove `apiKeyExistingSecret` if OpenSandbox does not require a key.

   ```yaml
   publicUrl: https://moyai.example.com
   database:
     existingSecret: moyai-db
   opensandbox:
     domain: opensandbox-server.opensandbox.svc.cluster.local:8080
     protocol: http
     apiKeyExistingSecret: moyai-opensandbox
   temporal:
     address: temporal-frontend.temporal.svc.cluster.local:7233
     namespace: default
   auth:
     mode: oidc
     oidcIssuer: https://example.okta.com/oauth2/default
     oidcClientId: "<OKTA_CLIENT_ID>"
     oidcClientSecretExistingSecret: moyai-okta
     sessionSecretExistingSecret: moyai-session
   gateway:
     apiBase: https://gateway.example.com
     defaultModel: my-model
   ```

5. Install the chart with that image. The same image runs the Moyai server and sandboxes. Set up HTTPS using your ingress or load balancer to route your public hostname to the `moyai` Service on port `8787` in the `moyai` namespace. Browsers and sandbox runners must both be able to reach that URL.

   ```bash
   helm upgrade --install moyai charts/moyai -n moyai -f moyai-values.yaml \
     --set-string image.repository="$MOYAI_IMAGE_REPO" \
     --set-string image.tag="$MOYAI_IMAGE_TAG"
   kubectl -n moyai rollout status deployment/moyai
   ```

## 3. Connect LiteLLM for models and MCP tools

1. In LiteLLM, [enable JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) for the Okta issuer and audience, then [map the JWT's user and team claims](https://docs.litellm.ai/docs/proxy/jwt_user_team_auth). Moyai forwards the Okta access JWT directly to the gateway and renews it through Okta. You do not need a shared LiteLLM API key.
2. Give the team access to the models and [register and grant access to MCP servers](https://docs.litellm.ai/docs/mcp) in LiteLLM. Use a model the team can access for `gateway.defaultModel`.
3. In Moyai, choose **Sign in with SSO**. Check the model picker in a new chat, then open **Integrations → Connections** to verify the MCP servers. Try a tool in an interactive chat with a harness that supports HTTP MCP. Bot chats and automations do not get these interactive MCP credentials.

## 4. Connect GitHub

1. With direct Okta sign-in, have the person who should own the connection set it up; with LiteLLM sign-in, use a Moyai admin. Open **Integrations → GitHub → Connect GitHub**. Follow GitHub's prompts to create the app, approve its installation in your organization, and choose the repositories it can access.
2. Each user opens **Integrations → GitHub → Connect your GitHub account** and authorizes access. **View repositories** lists repositories allowed by both the app installation and their GitHub account.

See [Connect GitHub](github-access.md) for installation approval and optional OAuth overrides.

## 5. Connect Slack

The two sign-in modes cannot be enabled together. For a new install with LiteLLM sign-in, skip step 1 and the `moyai-okta` Secret.

1. Replace the `auth` block in step 2 with the following. Keep the `gateway` block. Register Moyai's HTTPS URL in the LiteLLM dashboard (the `moyai_url` setting). The gateway must support hosted sign-in and publish `/.well-known/litellm-cli-auth`; Moyai's callback is `/auth/litellm/callback`.

   ```yaml
   auth:
     mode: litellm
     sessionSecretExistingSecret: moyai-session
   ```

2. Sign in with a LiteLLM proxy admin account. Open **Admin → Workspace Integrations → Connect Slack**. Click **Create Slack app**, copy the **Client ID**, **Client Secret**, and **Signing Secret** from Slack's **Basic Information** page into Moyai, then choose **Save and connect** and approve the install. If the app is already configured, just approve the install in Slack.
3. Slack uses OAuth v2 and the HTTP Events API. The app's OAuth redirect ends in `/api/admin/integrations/slack/oauth/callback`; the Events API request URL ends in `/hooks/slack/events`. Both use Moyai's public HTTPS hostname. Slack must be able to POST to the events URL without interactive sign-in. If Slack cannot verify the URL during setup, retry verification in **Event Subscriptions** after saving the app credentials in Moyai.
4. Invite the bot to a channel and @mention it. Follow the account-link prompt if needed, then @mention it again and check for a thread reply.

## 6. Add users and teams

- **Direct Okta sign-in:** Add users in Okta, then assign them to a group with access to the Moyai app. Use the same team ID in the Okta claim and LiteLLM, or configure LiteLLM's alias mapping. Moyai resolves one team per sign-in; if the claim contains multiple groups, it picks the first in alphabetical order. Filter the claim to one Moyai team group per user so both systems resolve the same team.
- **LiteLLM sign-in:** Add users and teams and grant membership in LiteLLM. Users choose their team during gateway sign-in. Set model and MCP permissions in LiteLLM.

Moyai does not currently have a password-based admin setup, an SSO settings page, or a users and teams management page.
