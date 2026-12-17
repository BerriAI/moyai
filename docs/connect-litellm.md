# Connect LiteLLM

Connect your LiteLLM gateway to give Commit models and MCP tools.

1. As a Commit admin, open **Settings → AI Gateway** and enter your LiteLLM **Gateway URL**. Choose an **Authentication method**, then **Save changes**:
   - **Service account token**: paste a scoped LiteLLM key. Everyone, including password users, uses that key's gateway permissions. Choose **Test saved connection** to check it.
   - **Token exchange**: Commit forwards each user's Okta access JWT to the gateway and renews it through Okta. Set up single sign-on first. In LiteLLM, [enable JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) for the Okta issuer and audience, then [map the JWT's user and team claims](https://docs.litellm.ai/docs/proxy/jwt_user_team_auth). Sign in with SSO to test; password accounts cannot use this method.
2. Give the team access to the models and [register and grant access to MCP servers](https://docs.litellm.ai/docs/mcp) in LiteLLM. Choose a model the team can access under **Settings → Session defaults**, or set `gateway.defaultModel` at install time.
3. Sign in to Commit. Check the model picker in a new chat, then open **Integrations → Connectors** to verify the MCP servers. Try a tool in an interactive chat with a harness that supports HTTP MCP. Bot chats and automations do not get these interactive MCP credentials.

To set the gateway at install time instead, set `gateway.apiBase` (`--gateway-url` with the install script). For a shared key, create a Kubernetes Secret with a scoped `LITELLM_API_KEY` and set `gateway.existingSecret` to its name; the script does this when `LITELLM_API_KEY` is set in its environment.

## Identify Commit requests in LiteLLM

Commit sends `x-litellm-tags: commit` to LiteLLM and adds a harness tag such as `commit-harness:claude-code` on session requests. It sets the gateway-facing User-Agent to `Commit`. In the LiteLLM dashboard, open **Logs** and look for `commit` in the **Tags** column (`request_tags` in the spend log).

Use `gateway.extraRequestTags` in Helm to add a list of deployment tags, such as `["env:product-dev"]`. For deployments without Helm, set `COMMIT_GATEWAY_EXTRA_REQUEST_TAGS` to a comma-separated list. Set `gateway.requestTagsEnabled` to `false` (or `COMMIT_GATEWAY_REQUEST_TAGS_ENABLED=false`) to turn off both the Commit tags and User-Agent override. Keep tags low-cardinality. Commit sends the session ID separately as `x-commit-session-id` so it does not create a spend tag for each session.
