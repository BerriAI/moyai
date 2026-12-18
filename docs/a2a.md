# Expose bots over A2A

Moyai serves each enabled bot as an [A2A](https://a2a-protocol.org) agent, so an agent gateway such as LiteLLM can list it and forward tasks to it.

1. Set `MOYAI_A2A_SECRET` on the Moyai deployment. Outside isolated dev deployments the A2A endpoints refuse requests until it is set, and every request must send `Authorization: Bearer <MOYAI_A2A_SECRET>`.
2. Create a bot and note its id. The agent card is at `GET /a2a/bots/<botId>/.well-known/agent-card.json`.
3. Register the bot on your gateway. For LiteLLM, add it under `agents` in config.yaml (or Agentic → Agents in the Admin UI) with the bot URL and the secret, then grant callers access to the agent:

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
