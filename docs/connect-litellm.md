# Connect LiteLLM

Connect your LiteLLM gateway to give Moyai models and MCP tools.

1. As a Moyai admin, open **Settings → AI Gateway** and enter your LiteLLM **Gateway URL**. Choose an **Authentication method**, then **Save changes**:
   - **Service account token**: paste a scoped LiteLLM key. Everyone, including password users, uses that key's gateway permissions. Choose **Test saved connection** to check it.
   - **Token exchange**: Moyai forwards each user's Okta access JWT to the gateway and renews it through Okta. Set up single sign-on first. In LiteLLM, [enable JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) for the Okta issuer and audience, then [map the JWT's user and team claims](https://docs.litellm.ai/docs/proxy/jwt_user_team_auth). Sign in with SSO to test; password accounts cannot use this method.
2. Give the team access to the models and [register and grant access to MCP servers](https://docs.litellm.ai/docs/mcp) in LiteLLM. Choose a model the team can access under **Settings → Session defaults**, or set `gateway.defaultModel` at install time.
3. Sign in to Moyai. Check the model picker in a new chat, then open **Integrations → Connectors** to verify the MCP servers. Try a tool in a chat with a harness that supports HTTP MCP.

Automations run with the owner's gateway access. The default agent can use the owner's connected MCP tools. To limit an automation to specific tools, set its `mcpAccess` when creating or updating it (for example through the `create_automation` orchestration tool): a per-server selection narrows the runs to those exact tools, and an empty selection disables gateway MCP tools for that automation. An automation can also pin Skills Hub skills with `skills`; the named skills are pinned when saved and preloaded on each run. Choosing a bot additionally caps the automation at that bot's **Settings → Tools** selection, which applies to your chats, delegated tasks and automations with that bot, including **Run now**, schedules and webhooks. Clearing the bot's selection disables gateway MCP tools for the bot.

To set the gateway at install time instead, set `gateway.apiBase` (`--gateway-url` with the install script). For a shared key, create a Kubernetes Secret with a scoped `LITELLM_API_KEY` and set `gateway.existingSecret` to its name; the script does this when `LITELLM_API_KEY` is set in its environment.

## Identify Moyai requests in LiteLLM

Moyai sends `x-litellm-tags: moyai` to LiteLLM and adds a harness tag such as `moyai-harness:claude-code` on session requests. It sets the gateway-facing User-Agent to `Moyai`. In the LiteLLM dashboard, open **Logs** and look for `moyai` in the **Tags** column (`request_tags` in the spend log).

Use `gateway.extraRequestTags` in Helm to add a list of deployment tags, such as `["env:product-dev"]`. For deployments without Helm, set `MOYAI_GATEWAY_EXTRA_REQUEST_TAGS` to a comma-separated list. Set `gateway.requestTagsEnabled` to `false` (or `MOYAI_GATEWAY_REQUEST_TAGS_ENABLED=false`) to turn off both the Moyai tags and User-Agent override. Keep tags low-cardinality. Moyai sends the session ID separately as `x-moyai-session-id` so it does not create a spend tag for each session.
