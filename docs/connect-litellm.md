# Connect LiteLLM

Connect your LiteLLM gateway to give Moyai models and MCP tools.

1. As a Moyai admin, open **Settings → AI Gateway** and enter your LiteLLM **Gateway URL**. Choose an **Authentication method**, then **Save changes**:
   - **Service account token**: paste a scoped LiteLLM key. Everyone, including password users, uses that key's gateway permissions. Choose **Test saved connection** to check it.
   - **Token exchange**: Moyai forwards each user's access JWT from your identity provider to the gateway and renews it. Set up single sign-on first. In LiteLLM, [enable JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) for that provider's issuer and audience, then [map the JWT's user and team claims](https://docs.litellm.ai/docs/proxy/jwt_user_team_auth). For Microsoft Entra ID, use [these settings](connect-entra.md#3-let-litellm-accept-entra-tokens-token-exchange-only). Sign in with SSO to test; password accounts cannot use this method.
2. Give the team access to the models and [register and grant access to MCP servers](https://docs.litellm.ai/docs/mcp) in LiteLLM. Choose a model the team can access under **Settings → Harnesses**, or set `gateway.defaultModel` at install time.
3. Sign in to Moyai. Check the model picker in a new chat, then open the **MCP catalog** at `/connectors` to verify the MCP servers. Try a tool in a chat with a harness that supports HTTP MCP.

Automations use the service model credential for inference. An automation without a bot acts as its creator: it can use the creator's connected MCP tools, Skills Hub skills and image generation while the creator's membership and gateway access are current. See [Automation credentials](automation-credentials.md). To limit an automation to specific tools, choose a bot and select **Settings → Tools → Manual** in that bot's chat. The selection applies to your chats, delegated tasks and automations with that bot, including **Run now**, schedules and webhooks. Clearing the selection disables gateway MCP tools for the bot.

To set the gateway at install time instead, set `gateway.apiBase` (`--gateway-url` with the install script). For a shared key, create a Kubernetes Secret with a scoped `LITELLM_API_KEY` and set `gateway.existingSecret` to its name; the script does this when `LITELLM_API_KEY` is set in its environment.

## Give each run its own agent session

By default a run uses the shared key or the signed-in user's token. With LiteLLM agent sessions, each run gets a short-lived session instead. LiteLLM then limits every model, MCP, and API call to what the agent, the team, and the person are all allowed, and records the call under that person. The token stays on the Moyai server and ends with the run.

1. In LiteLLM, set `general_settings.enable_agent_sessions: true`. Create an agent for Moyai with the models, MCP servers, and services it may use.
2. Create a key for that agent that may start sessions for your teams, with `permissions.start_agent_sessions`. Give the key the same MCP servers as the agent, and no model limit of its own, because Moyai reads both lists with this key.
3. Set `LITELLM_AGENT_KEY` to that key on the Moyai server. Set `LITELLM_AGENT_TEAM` to the LiteLLM team ID for people who have no team in Moyai, such as password users.

LiteLLM finds the person by their verified email, so each person needs a LiteLLM user with that email in the team. A run fails when LiteLLM starts no session. It never falls back to the shared key.

The agent can also call the APIs an admin added as LiteLLM services. It uses their real address, such as `https://api.stripe.com`, with its usual tools and SDKs. The runner takes those calls and sends them through LiteLLM, which adds the key. Every other site is left alone. When a call needs approval, Moyai asks the person in the chat, and only the person the run works for can approve it. When they have not connected their own key, the agent gives them the link.

Services follow the connector tools: a run that gets a person's connectors also gets the services that person may use. That covers chats, automations, the child sessions those start, and bots with all tools. A child session that a bot's chat or automation starts gets neither. A bot whose owner selected its tools under **Settings → Tools → Manual** gets no services, because that list is a limit. An automation has nobody watching, so a call that needs approval waits for its creator to answer in the automation's session. Each try waits 90 seconds, and then the agent goes on with its other steps before it tries again. If nobody answers, it stops after a few tries and says what it did not send. The question closes with the run, so to approve it later, reply in that session and the agent asks again. For scheduled jobs, use a service with a shared key and no approval, or connect your own key first.

The runner does this with a local proxy, which it sets in `HTTPS_PROXY` for the length of the turn, and a certificate for exactly the hosts of that turn's services. If the sandbox already has a proxy of its own, other sites still go through that one. A tool that ignores `HTTPS_PROXY` or brings its own list of certificates goes around the runner, so its call has no key or fails. Stripe's Node and Python SDKs and Python's `aiohttp` are such tools. The agent is told to point them at `$MOYAI_APIS_URL/<service>` instead.

When a service is a Postgres database, the agent gets a local address for it and connects with any Postgres client, without a password. LiteLLM logs in with the account the admin set, and that account decides what the agent can read and change, so give it only the rights it needs. Connections close when the turn ends.

Images and additional models in scripts use the session too, so password users can use them. A script can call the models that both the agent and the person may use, up to 200. This includes making, checking, and downloading videos. LiteLLM sessions do not reach provider pass-through routes, such as fal, so scripts cannot use those.

The Skills Hub and Moyai's own model catalog still use the connection from **Settings → AI Gateway**.

## Identify Moyai requests in LiteLLM

Moyai sends `x-litellm-tags: moyai` to LiteLLM and adds a harness tag such as `moyai-harness:claude-code` and a session tag `moyai-session:<session id>` on session requests. **Settings → Usage** in Moyai links to the LiteLLM usage dashboard pre-filtered to the `moyai` tag, so spend and usage analytics live in the gateway rather than a second dashboard. It sets the gateway-facing User-Agent to `Moyai`. In the LiteLLM dashboard, open **Logs** and look for `moyai` in the **Tags** column (`request_tags` in the spend log).

Use `gateway.extraRequestTags` in Helm to add a list of deployment tags, such as `["env:product-dev"]`. For deployments without Helm, set `MOYAI_GATEWAY_EXTRA_REQUEST_TAGS` to a comma-separated list. Set `gateway.requestTagsEnabled` to `false` (or `MOYAI_GATEWAY_REQUEST_TAGS_ENABLED=false`) to turn off both the Moyai tags and User-Agent override. Keep extra tags low-cardinality. The `moyai-session:<session id>` tag is the one exception: it adds a tag per session so per-session spend stays attributable in the gateway's tag rollups.
