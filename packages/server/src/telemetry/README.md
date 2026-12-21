# Usage telemetry

Moyai sends LiteLLM one event per deployment per day. It records which LiteLLM products the deployment uses (AI gateway, MCP gateway, skills gateway) and how much it uses them.

It never sends personal data or content: no prompts, responses, code, file contents, tool inputs or outputs, user names, emails, repository names, MCP server names or skill names.

## What is sent

One `moyai_heartbeat` event, shaped like this:

```json
{
  "deployment_id": "6f1c2b9e-1d4a-4f7e-9a51-2c8d3e0b7a44",
  "moyai_version": "2.0.0",
  "window_hours": 24,
  "ai_gateway_requests": 412,
  "uses_ai_gateway": true,
  "uses_mcp_gateway": true,
  "uses_skills_gateway": true,
  "active_sessions": 38,
  "active_users": 11,
  "total_users": 24,
  "pull_requests": 9,
  "automations": 3,
  "bots": 2,
  "harnesses": ["claude", "codex"]
}
```

- `deployment_id` is a random UUID, created on first start and stored in `app_settings`. It isn't derived from anything about the deployment.
- MCP and skills are only yes/no: whether the deployment used them at all that day. Moyai doesn't count those calls.
- Every other field is a count, a yes/no flag, the version, or a harness ID.
- The counts are exact. They're read from the deployment's own Postgres (`runs`, `session_events`, `users`, `session_pull_requests`, `automations`, `bots`). For tool calls, Moyai only checks whether any tool name matches the LiteLLM MCP gateway or skill loading.
- [`payload.ts`](payload.ts) is the full list of fields. Nothing outside it is sent.

PostHog sees the IP address of the request and turns it into a country. Moyai doesn't add an IP or location to the event.

## When it is sent

- Nothing is sent in the first 24 hours after install, so admins can turn it off first.
- After that, one event per UTC day. A Postgres advisory lock keeps multiple replicas from sending twice.
- It only runs when Moyai has a database (`DATABASE_URL`).

## Where it goes

The event goes to PostHog through `https://telemetry.litellm.ai/i/v0/e/`. If that route is unavailable, it goes straight to `https://us.i.posthog.com/i/v0/e/`. The PostHog project key in [`heartbeat.ts`](heartbeat.ts) can only write events. It's the same public key that docs.litellm.ai uses.

## Turning it off

Admins turn it off under **Settings → Telemetry**. The setting is stored in the database and takes effect on the next hourly check.

## Files

| File | Purpose |
| --- | --- |
| `payload.ts` | `GatewayUsage`, `DeploymentActivity`, `HeartbeatPayload`: the data that is sent |
| `collector.ts` | Builds a `HeartbeatPayload` from Postgres |
| `heartbeat.ts` | Daily schedule, 24-hour wait, replica lock, send |
| `settings.ts` | The admin on/off setting |

Moyai's operational OpenTelemetry export lives separately in `../telemetry.ts`. It goes only to the collector each deployment configures, never to LiteLLM.
