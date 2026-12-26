# Expose bots over A2A

Moyai serves enabled bots as [A2A](https://a2a-protocol.org) agents. Discovery and task requests require the bot owner's Moyai identity in addition to the A2A secret. Sharing a bot in Moyai does not grant A2A access.

1. Set `MOYAI_A2A_SECRET` on the Moyai deployment. Outside isolated dev deployments the A2A endpoints refuse requests until it is set, and every request must send `Authorization: Bearer <MOYAI_A2A_SECRET>`.
2. Create a bot and note its id. The agent card is at `GET /a2a/bots/<botId>/.well-known/agent-card.json`.
3. Register the bot on your gateway only if requests to Moyai can authenticate as the owner. For example, on a proxy-auth deployment the trusted access proxy must assert the owner's identity. The following LiteLLM stanza configures the URL and A2A secret; it does not supply the owner identity:

```yaml
agents:
  - agent_name: moyai
    agent_card_params:
      name: Moyai
      description: "Moyai coding agent. Send a task with message/send, poll with tasks/get."
      url: "<MOYAI_BASE_URL>/a2a/bots/<botId>"
    litellm_params:
      api_key: os.environ/MOYAI_A2A_SECRET
```

Clients then call `POST <LITELLM_BASE_URL>/a2a/moyai` with a LiteLLM virtual key, or with a JWT when the gateway has [JWT authentication](https://docs.litellm.ai/docs/proxy/token_auth) enabled. LiteLLM authenticates the caller and forwards the JSON-RPC request to Moyai with the shared secret.

The card advertises Moyai's public URL by default. If your gateway cannot reach that URL, set Helm's `a2a.advertisedBaseUrl` (or `MOYAI_A2A_ADVERTISED_BASE_URL` outside Helm) to an HTTP or HTTPS base URL the gateway can reach, such as the Kubernetes service URL. Set the base only, without the `/a2a/bots/<botId>` suffix. Set the gateway's registration URL to a reachable bot URL too: the gateway uses registration for card discovery and the card's advertised URL to send requests. The override does not change Moyai's browser URL.

## Supported methods

- `message/send` starts a background task for the bot from the message's text parts and returns a task whose id is the Moyai session id. Resending the same `messageId` returns the existing task instead of starting a new one. Continuing an existing task (`message.taskId`) is not supported.
- `tasks/get` reports the task state (`submitted`, `working`, `input-required`, `completed`, `failed`, `canceled`). A completed task carries the final assistant message; a failed one carries the error.

Tasks run as the bot's owner and count against the bot's background task limit, like automation and delegation tasks. Streaming (`message/stream`) and push notifications are not supported; poll `tasks/get`.

## Route bot-to-bot delegation through the gateway

By default `delegate_to_bot` between an owner's bots starts the task in-process. An admin can instead route bot-to-bot delegation through a LiteLLM gateway as A2A traffic, so gateway policy — virtual keys, budgets, guardrails and logging — applies to every bot-to-bot task.

Configure it under **Settings → AI Gateway → Bot-to-bot A2A gateway** (or `PUT /api/admin/settings/a2a-gateway` with `{ "url", "agentTemplate", "apiKey" }`, guarded by the `gateway.manage` permission):

- **Gateway base URL**: the LiteLLM gateway, e.g. `https://litellm.example.com`. When empty, delegation stays in-process.
- **Agent name template**: how a target bot id maps to the gateway agent name, default `moyai-{botId}`. Register each bot on the gateway under that name with its Moyai A2A URL (see above).
- **Gateway virtual key**: sent as the `Authorization: Bearer` token to the gateway. Encrypted at rest.

When configured, a delegation from a bot session is sent as `message/send` to `POST <url>/a2a/<agent>`. The message carries a short-lived assertion signed with a key derived from the Moyai deployment's session secret, naming the owner, the target bot, the delegating turn and the message id. The gateway cannot mint or alter the assertion; it authenticates the traffic with its own key and forwards the request to Moyai's A2A endpoint with the shared A2A secret. Moyai verifies the assertion in place of a request identity, runs the same cross-bot admission checks as in-process delegation (same owner, live originating turn, bot concurrency caps), and reports the task result back to the delegating session.

The gateway route requires `MOYAI_SESSION_SECRET` to be set to a random string of at least 32 characters: the assertion is signed with it, so Moyai refuses to save or use a gateway, and rejects incoming assertions, while the deployment runs on the default secret. If the gateway settings or the saved key cannot be read, the delegation fails with an error rather than starting in-process or calling the gateway without a key. If the gateway call itself fails or times out, the task may already have started, so the error returns the `operationKey` it used: retrying in the same turn with that key reaches the same task instead of starting a second one.

Gateway-routed delegations always run as unprivileged background tasks: they never carry the owner's personal tool grants, even when the owner started the delegating turn. Delegation from the owner's own sessions (not a bot session) stays in-process. So does an incognito bot's delegation to itself: incognito bots are never exposed over A2A, and their prompts are not sent to the gateway.
