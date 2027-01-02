# Use Moyai from Claude Code and Claude Desktop

Moyai serves an MCP endpoint at `<MOYAI_PUBLIC_URL>/api/mcp` (Streamable HTTP). A person signs in with their own Moyai account through OAuth 2.0 authorization code with PKCE, and every tool then acts as that person: their sessions, their automations, their permissions. Start work from Claude, close the laptop, and read the result later.

## Tools

| Tool | What it does |
| --- | --- |
| `create_session` | Starts an agent on a task in its own sandbox. Returns the session ID and URL at once, before the work finishes. Pass `operationKey` when retrying so only one session starts. |
| `get_session` | Status, latest turn, failure reason, final reply once the turn ends, and pending approvals. Poll this, waiting at least 30 seconds between checks. |
| `search_sessions`, `read_session` | Find sessions by title or conversation text and read their transcripts. |
| `send_message` | Follow up on, or steer, a session. Pass `operationKey` when retrying so the message arrives once. |
| `set_session_model` | Change a session's model, harness or both. |
| `list_models` | The harnesses and models the person may choose. |
| `list_automations`, `create_automation`, `update_automation` | Manage the person's automations. Update `enabled` to pause or resume. Webhook tokens are never returned. |

Rules the tools keep:

- **Permissions.** Writes replay through the same web routes the app uses, so roles, harness policy and rate limits apply. A disabled account, a changed password or a removed approval ends access on the next call. A move to another team pauses the approval: it is refused while the person is on that team and works again if they move back, the same as a LiteLLM sign-in issued for a team. To disconnect someone for good, remove the approval or change their password. A role change applies on the next call.
- **Approvals.** A tool approval stays with the person. `get_session` lists `pendingApprovals` and the session URL, and nothing in this server can decide one.
- **Incognito.** Incognito sessions and bots are invisible here, as they are to any agent acting for a person.
- **Other people.** A session that belongs to someone else reads as `not_found_or_inaccessible`, exactly like one that does not exist.
- **No recursion.** A Moyai agent has its own session tools and is refused here. Moyai hides and blocks `moyai-` tools on its MCP relay, refuses a model request whose inline MCP tool is addressed to `litellm_proxy` without a server or to `…/mcp/moyai`, in any session, and this server refuses any request that carries Moyai's `x-moyai-session-id` header. That last check is the lock: it holds however the gateway was told to reach this server, by ID or access group included. It depends on `extra_headers` in the registration, because the gateway only passes the header on when it is listed there. Never remove that line.

## Connect through the LiteLLM gateway (recommended)

The gateway holds each user's Moyai approval and forwards it, so people sign in once and the gateway applies its own access rules.

1. Deploy Moyai and make `<MOYAI_PUBLIC_URL>/api/mcp` reachable by the gateway. Behind an access proxy, allow the gateway's requests to `/api/mcp`, `/api/mcp/oauth/*` and `/.well-known/*` without a browser login. Moyai authenticates them itself.
2. As a gateway admin, register the server (`POST /v1/mcp/server`, or MCP Servers in the dashboard):

   ```json
   {
     "server_name": "moyai", "alias": "moyai", "transport": "http",
     "url": "https://moyai.example.com/api/mcp",
     "auth_type": "oauth2", "oauth2_flow": "authorization_code",
     "authorization_url": "https://moyai.example.com/connect/mcp",
     "token_url": "https://moyai.example.com/api/mcp/oauth/token",
     "registration_url": "https://moyai.example.com/api/mcp/oauth/register",
     "extra_headers": ["x-moyai-session-id"],
     "allow_all_keys": false, "mcp_access_groups": ["<group that may start Moyai work>"]
   }
   ```

   Keep the alias `moyai` and the `extra_headers` entry: the gateway prefixes tools as `moyai-create_session`, and Moyai refuses `moyai-` tools from its own agents. Leaving the three URLs out also works when the gateway can reach Moyai's discovery documents. Explicit URLs avoid that dependency.
3. The gateway registers itself with Moyai on first use and sends `<gateway>/callback`. Moyai accepts that callback for the AI gateway URL configured in **Settings → AI Gateway** (or `LITELLM_API_BASE`). The gateway sends its own public URL, so when Moyai reaches the gateway at a different address, such as an in-cluster service name, an admin adds `https://<gateway public host>/callback` under **Settings → Security & privacy → MCP client callbacks**. Entries must be HTTPS.
4. Each person opens the gateway's **My Connections**, connects **moyai**, and approves on Moyai's consent page. The gateway refreshes their token and forwards it as `Authorization: Bearer`.

### Claude Code

```sh
claude mcp add --transport http moyai https://<gateway>/moyai/mcp
claude mcp login moyai     # signs in to the gateway, then Moyai's consent page opens
```

Then ask: "Use moyai to start a session that fixes the flaky test in repo X, and tell me the session URL."

### Claude Desktop

Open **Settings → Connectors → Add custom connector**, enter `https://<gateway>/moyai/mcp`, then **Connect**. Claude Desktop signs in to the gateway itself; the person still approves Moyai once in My Connections.

## Connect directly (no gateway)

Both clients can use Moyai as its own authorization server:

```sh
claude mcp add --transport http moyai https://moyai.example.com/api/mcp
claude mcp login moyai
```

Moyai advertises `/.well-known/oauth-protected-resource/api/mcp` and `/.well-known/oauth-authorization-server`. Clients register themselves (RFC 7591) as public clients with up to five callbacks of at most 400 characters, and use S256 PKCE. Loopback callbacks (`http://localhost:<port>/…`) are accepted for any port. Claude Desktop's hosted callback (for example `https://claude.ai/api/mcp/auth_callback`) needs an entry under **Settings → Security & privacy → MCP client callbacks**, which an admin adds.

## Sign-in, tokens and revoking

- Clients that run inside a web page, such as the MCP Inspector in direct mode, are not supported: a deployment with sign-in answers browsers only for the Moyai site, so another site's page cannot read its replies. Clients that call from a program or a server are.
- A person's approvals are listed together under Connected apps whichever way they signed in, password or single sign-on, in deployments that keep a user directory.
- The consent page asks the signed-in person to confirm the app name and callback. An agent acting for a person cannot approve.
- Access tokens last 60 minutes. A refresh token lasts 30 days and rotates on each use. An approval ends 90 days after it was given, however often the client refreshes, and the person approves again. Near that deadline the tokens report only the time that is left.
- An approval given from a single sign-on session ends when the identity provider rejects that sign-in, the same moment the browser stops working. Signing in to the browser again also ends it, whether or not the earlier sign-in was rejected, because a rejected sign-in can be renewed unseen: the client asks for approval again. Signing out of the browser, or a sign-in that merely lapsed, does not end it until the next sign-in. If the stored sign-in cannot be found or read, the approval is refused until it can be, but not deleted. A client that tries to refresh during that time, or that lost its last refresh response before it, may have to connect again. Using a replaced refresh token more than a minute after its replacement, or one older than that at any time, ends the whole approval. So does replaying an authorization code within its one-minute life. Two near-simultaneous refreshes from one client are tolerated.
- A person can end any approval under **Settings → Connections → Connected apps**. Connecting the same client again replaces its earlier approval: the latest completed sign-in wins.
- Tokens and registrations are sealed with `MOYAI_SESSION_SECRET`. Set it to a private value of at least 32 characters, shared by every replica. A shorter value and the built-in development default are never used: without a long enough private value, a proxy deployment seals with its proxy secret, and any other deployment with a secret that lasts only until the server restarts, so everyone signs in again after a restart. A LiteLLM gateway keeps the client ID it registered: if it then shows “This app isn’t registered with Moyai”, a gateway admin registers the server again.
- Deployments with a user directory (accounts, LiteLLM or proxy sign-in) check the person's directory row on every call. In dev mode the identity stays fixed.

## Verify

1. `curl -i https://moyai.example.com/api/mcp` returns `401` with a `WWW-Authenticate` header naming the resource metadata.
2. `claude mcp login moyai`, approve, then `claude mcp list` shows **Connected**.
3. Ask Claude to start a session, then to check it. Confirm the session appears in Moyai under the same person.
4. Connect as a second person: their `search_sessions` does not list the first person's sessions, and `get_session` on one of those IDs returns `not_found_or_inaccessible`.
