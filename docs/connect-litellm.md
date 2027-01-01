# Connect LiteLLM

Connect your LiteLLM gateway to give Moyai models and MCP tools.

1. As a Moyai admin, open **Settings → AI Gateway** and enter your LiteLLM **Gateway URL**. Choose an **Authentication method**, then **Save changes**:
   - **Service account token**: paste a scoped LiteLLM key. Everyone, including password users, uses that key's gateway permissions. Choose **Test saved connection** to check it.
   - **Token exchange**: Moyai forwards each user's access JWT from your identity provider to the gateway and renews it. Set up single sign-on first. In LiteLLM, [enable JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) for that provider's issuer and audience, then [map the JWT's user and team claims](https://docs.litellm.ai/docs/proxy/jwt_user_team_auth). For Microsoft Entra ID, use [these settings](connect-entra.md#3-let-litellm-accept-entra-tokens-token-exchange-only). Sign in with SSO to test; password accounts cannot use this method.
2. Give the team access to the models and [register and grant access to MCP servers](https://docs.litellm.ai/docs/mcp) in LiteLLM. Choose a model the team can access under **Settings → Harnesses**, or set `gateway.defaultModel` at install time.
3. Sign in to Moyai. Check the model picker in a new chat, then open the **MCP catalog** at `/connectors` to verify the MCP servers. Try a tool in a chat with a harness that supports HTTP MCP. To expose Moyai itself as an MCP server on the gateway, see [Use Moyai from Claude](mcp.md).

Automations use the service model credential for inference. An automation without a bot acts as its creator: it can use the creator's connected MCP tools, Skills Hub skills and image generation while the creator's membership and gateway access are current. See [Automation credentials](automation-credentials.md). To limit an automation to specific tools, choose a bot and select **Settings → Tools → Manual** in that bot's chat. The selection applies to your chats, delegated tasks and automations with that bot, including **Run now**, schedules and webhooks. Clearing the selection disables gateway MCP tools for the bot.

To set the gateway at install time instead, set `gateway.apiBase` (`--gateway-url` with the install script). For a shared key, create a Kubernetes Secret with a scoped `LITELLM_API_KEY` and set `gateway.existingSecret` to its name; the script does this when `LITELLM_API_KEY` is set in its environment.

## Identify Moyai requests in LiteLLM

Moyai sends `x-litellm-tags: moyai` to LiteLLM and adds a harness tag such as `moyai-harness:claude-code` and a session tag `moyai-session:<session id>` on session requests. **Settings → Usage** in Moyai reads per-session spend for these tags from LiteLLM's daily tag activity (`/tag/daily/activity/aggregated`) and also links to the LiteLLM usage dashboard pre-filtered to the `moyai` tag. It sets the gateway-facing User-Agent to `Moyai`. In the LiteLLM dashboard, open **Logs** and look for `moyai` in the **Tags** column (`request_tags` in the spend log).

The same page ranks MCP servers and skills by use. **MCPs** counts the tool calls sessions made, grouped by server, from the tool calls Moyai already stores for each session. **Skills** counts Skills Hub loads, which Moyai records by skill name when a session loads one, so it starts from the release that added it and leaves out built-in skills. Both follow the page's date range, scope, team and harness filters.

Use `gateway.extraRequestTags` in Helm to add a list of deployment tags, such as `["env:product-dev"]`. For deployments without Helm, set `MOYAI_GATEWAY_EXTRA_REQUEST_TAGS` to a comma-separated list. Set `gateway.requestTagsEnabled` to `false` (or `MOYAI_GATEWAY_REQUEST_TAGS_ENABLED=false`) to turn off both the Moyai tags and User-Agent override. Keep extra tags low-cardinality. The `moyai-session:<session id>` tag is the one exception: it adds a tag per session so usage analytics can read per-session spend from the daily tag rollups.
