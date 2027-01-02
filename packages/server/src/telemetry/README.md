# Usage telemetry

Moyai sends LiteLLM one event per deployment per day. It records which LiteLLM products the deployment uses (AI gateway, MCP gateway, skills gateway) and how much it uses them, and how often each page of the web app is opened.

It never sends personal data or content: no prompts, responses, code, file contents, tool inputs or outputs, user names, emails, repository names, MCP server names or skill names.

## What is sent

One `moyai_heartbeat` event, shaped like this:

```json
{
  "deployment_id": "6f1c2b9e-1d4a-4f7e-9a51-2c8d3e0b7a44",
  "moyai_version": "2.0.0",
  "window_hours": 24,
  "turns": 412,
  "uses_ai_gateway": true,
  "uses_mcp_gateway": true,
  "uses_skills_gateway": true,
  "active_sessions": 38,
  "active_users": 11,
  "total_users": 24,
  "pull_requests": 9,
  "automations": 3,
  "bots": 2,
  "harnesses": ["claude", "codex"],
  "page_views_board": 14,
  "page_visitors_board": 3
}
```

- `deployment_id` is a random UUID, created on first start and stored in `app_settings`. It isn't derived from anything about the deployment.
- Each event covers the time since the previous one (`window_hours`, usually about 24), so windows sit back to back with no overlap or gap. A window ends 10 minutes before the send, by the database clock, so turns still committing are counted next time. The first event covers 24 hours. After downtime, or an event that waited to be delivered, the next window just runs longer. Turning telemetry off stops sending. If it's turned back on, the next event covers the time since the last one.
- `turns` counts agent turns submitted in the window, by when they were submitted, so each turn is counted exactly once. This is daily request volume. Moyai sends model calls to its LiteLLM gateway, so `uses_ai_gateway` is `turns > 0`.
- MCP and skills are only yes/no: whether the deployment used them at all that day. The server's gateway relay writes a timestamp to `app_settings` when it forwards a LiteLLM MCP tool call or loads a skill from LiteLLM. Built-in Moyai skills don't count. No tool, server or skill names are stored. Each heartbeat remembers the latest timestamp it reported and only counts later ones, so a use counts in exactly one event.
- `page_views_<page>` and `page_visitors_<page>` cover the whole UTC days in the event's window, from the day it starts up to but not including the day it ends (normally just yesterday), for every page in [`PAGES`](../../../shared/src/pages.ts). The example shows only `board`; unused pages are sent as 0.
  - A view is counted when someone arrives on a page or reloads it. Moving between two sessions isn't a new view. Bot chats count as `session`, and opening Customizations counts as `knowledge` because that is the section it opens on.
  - Visitors are browsers, not accounts. Each browser remembers which pages it opened today and tells the server only "first time today" or not, so someone using two browsers counts twice.
  - The server stores one row of totals per page per day in `page_usage`, with no user, session or browser ID, and deletes the days an event covers once that event is stored for sending. An event that fails to send is retried with the same totals. Nothing is counted while telemetry is off.
- Every other field is a count, a yes/no flag, the version, or a harness ID.
- The counts are exact. They're read from the deployment's own Postgres (`runs`, `users`, `session_pull_requests`, `automations`, `bots`, `app_settings`, `page_usage`).
- [`payload.ts`](payload.ts) is the full list of fields. Nothing outside it is sent.

PostHog sees the IP address of the request and turns it into a country. Moyai doesn't add an IP or location to the event.

## When it is sent

- Nothing is sent in the first 24 hours after install, so admins can turn it off first.
- After that, one event per UTC day. A Postgres advisory lock keeps multiple replicas from sending twice.
- It only runs when Moyai has a database (`DATABASE_URL`) and the admin Settings page (accounts, LiteLLM or proxy sign-in), so every install that sends it can turn it off.
- Claiming a day collects its window and stores the finished event in one transaction. That event is resent every hour until the endpoint accepts it, with the same `uuid` so PostHog keeps one copy, and no new window is collected meanwhile. A failed or interrupted send loses nothing. No database connection is held during the request.

## Where it goes

The event goes to `https://telemetry.litellm.ai/i/v0/e/`, which LiteLLM proxies to PostHog. There is no fallback host. The PostHog project key in [`heartbeat.ts`](heartbeat.ts) can only write events. It's the same public key that docs.litellm.ai uses.

## Turning it off

Admins turn it off under **Settings → Security & privacy → Telemetry**. That page also says when the server can't send at all (no `DATABASE_URL`). The setting is stored in the database and takes effect on the next hourly check.

## Files

| File | Purpose |
| --- | --- |
| `payload.ts` | `GatewayUsage`, `DeploymentActivity`, `PageUsage`, `HeartbeatPayload`: the data that is sent |
| `collector.ts` | Builds a `HeartbeatPayload` from Postgres |
| `heartbeat.ts` | Daily schedule, 24-hour wait, replica lock, send |
| `settings.ts` | The admin on/off setting |
| `usage.ts` | Records MCP and skills gateway use from the relay |
| `pages.ts` | Adds up, reads and prunes the daily page totals |

Moyai's operational OpenTelemetry export lives separately in `../telemetry.ts`. It goes only to the collector each deployment configures, never to LiteLLM.
