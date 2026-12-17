export const ORCHESTRATION_SKILL_NAME = "moyai-orchestration"

export const ORCHESTRATION_SKILL_DESCRIPTION =
  "Manage child sessions, bots, and direct sandbox-to-sandbox ACP communication within your session’s permissions."

export const ORCHESTRATION_SKILL_CONTENT = `# Moyai Agent Orchestration

Every session can coordinate work within its permissions. Bot sessions manage their own descendants.

## Tools (\`orchestration\` MCP server)

- \`create_session\`: Spawn a child session with its own sandbox. Inherits your harness, blueprint, and model by default. Bot children also follow the bot’s instructions and automatically report the result of their first task to the parent. Pass \`prompt\` to start its first turn immediately.
- \`list_sessions\`: List sessions in your scope (\`scope: "children" | "descendants" | "all"\`).
- \`get_session\`: Inspect a session's status, active run, children, and sandbox-to-sandbox \`acp\` endpoint (\`url\`, \`eventsUrl\`, \`token\`) when its sandbox is active.
- \`send_message\`: Send instructions to another session. When the target is actively running a turn, \`steerIfRunning: true\` (default) injects the message mid-turn; otherwise it starts a new turn.
- \`read_session\`: Read bounded conversation messages (\`limit\`, \`beforeSeq\`) from a session in your scope.
- \`interrupt_session\`: Stop an active turn in another session.
- \`delete_session\`: Remove an idle session you no longer need.
- \`list_bots\` / \`delegate_to_bot\`: Discover enabled bots and delegate background tasks whose results report back to your session.

## Recommended workflow

1. **Delegate cleanly**: Call \`create_session\` with a self-contained \`prompt\` (each child has its own isolated sandbox, so include repo/branch/goal details).
2. **Monitor and steer**: Use \`get_session\` or \`read_session\` to check progress when needed. When a bot task is running, you can end your turn and resume automatically on completion. If a running child goes off-track or needs updated requirements, call \`send_message\` to steer it live mid-turn.
3. **Use bots for specialized background work**: Call \`list_bots\` to find configured bots, then \`delegate_to_bot\` with a clear brief.
4. **Direct sandbox-to-sandbox ACP (optional)**: When \`get_session\` returns an \`acp\` object, you can call \`POST <acp.url>\` with \`Authorization: Bearer <acp.token>\` and JSON-RPC 2.0 methods \`initialize\`, \`session/status\`, \`session/steer\`, or \`session/cancel\`, or stream live turn events from \`GET <acp.eventsUrl>\`. Never log or print the bearer token.
`
