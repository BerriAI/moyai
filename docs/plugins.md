# Moyai plugins

A Moyai plugin is a Git repository with a **`moyai-plugin.yaml`** manifest and a JavaScript entry module. The server fetches it at start, imports the entry, and calls its setup function. It uses the same Git model as [sandbox plugins](sandbox-plugins.md): a repository URL, an optional branch, tag or commit, and an optional subpath.

Plugins are off by default. The operator has to allow a Git source, and then an admin has to install a plugin from it. Until both happen the server fetches nothing and imports nothing. The full standard is in the [plugin security model](plugin-security.md).

## Who may install a plugin

**A plugin is trusted server code.** Its entry module runs inside the Moyai server process with everything the server has: the database, stored credentials, every session, and the network. Moyai does not sandbox it and does not review it.

- The **operator** of the deployment decides where plugins may come from, with the `MOYAI_PLUGIN_SOURCES` environment variable. It is a comma separated list of `https://host/owner` or `https://host/owner/repo` entries, such as `https://github.com/your-org`. It is empty by default, and then nobody can install a plugin. An admin of the app cannot change it.
- Inside those sources, only a Moyai **admin** can list, install or remove plugins. Members get `403`.
- Every install and removal is written to the server log as one JSON line with the admin, the repository and the commit.
- Treat an install like a deploy of your own server code. Install only a repository you own or have read, and have the same people approve it who approve changes to the server.
- Someone who can push to the installed repository still cannot change what runs. The install pins one commit, and the server runs that commit until an admin installs again.

## Write a plugin

```text
my-plugin/
├── moyai-plugin.yaml    # Required manifest
└── index.mjs            # Entry module named in the manifest
```

```yaml
apiVersion: moyai.ai/v1
kind: MoyaiPlugin
id: prompt-check
name: Prompt check
description: Logs a line when the server loads it.
version: 1.0.0
sdk: ^2.0.0
entry: index.mjs
```

| Field | Required | Meaning |
| --- | --- | --- |
| `apiVersion` | yes | Always `moyai.ai/v1`. |
| `kind` | yes | Always `MoyaiPlugin`. |
| `id` | yes | 2 to 63 lowercase letters, numbers or hyphens. One plugin per ID. |
| `name` | yes | Display name, up to 80 characters. |
| `description` | no | Up to 400 characters. |
| `version` | yes | The plugin's own version. |
| `sdk` | yes | The Moyai versions the plugin supports, as an npm-style range: `2.0.0`, `2.x`, `^2.0.0`, `~2.1.0`, `>=2.1.0 <3.0.0`, or several joined with `\|\|`. |
| `entry` | yes | A `.js`, `.mjs` or `.cjs` file inside the plugin folder. |
| `permissions` | no | What the plugin asks for, as a list of the names in the [plugin security model](plugin-security.md#4-manifest-permissions), such as `ui.slot:session.sidePanel` and `session.read.meta`. A `net.fetch:` host is a public name such as `https://api.example.com`, not an IP address. An unknown name or one listed twice refuses the plugin. |
| `web.panels` | no | Panels the plugin draws in the browser. Each has a `slot` (only `session.sidePanel` today), an `id`, a `title` of up to 40 characters, and a `page`: a `.html` file at a plain path inside the plugin folder. The manifest must also list `ui.slot:<slot>`. |

Listing a permission grants nothing. An admin has to approve each one (see below). A manifest cannot ask to be trusted; a third-party panel always runs in a sandboxed frame unless an admin opts the plugin in.

The manifest is checked strictly. A missing field, an unknown field, a wrong type, or an entry path that leaves the plugin folder refuses the plugin.

The entry module default-exports a setup function. Moyai calls it once at server start with the plugin API:

```js
// index.mjs
export default async function setup(moyai) {
  // Runs before every turn. Return a changed turn, or nothing to leave it as it is.
  moyai.before("turn", turn => ({ ...turn, prompt: `${turn.prompt}\n\nFollow the team style guide.` }))
  // Runs after every turn has ended.
  moyai.after("turn", turn => console.log("turn", turn.runId, turn.result.status))
  moyai.trigger({
    id: "prompt-check-ping",
    routes: app => { app.get("/api/plugins/prompt-check/ping", async () => ({ ok: true })) },
    start: () => console.log("prompt-check started"),
    stop: () => console.log("prompt-check stopped"),
  })
}
```

- `moyai.before("turn", fn)` registers a hook that runs before every turn, in the order plugins were installed. It gets the turn (session, run, who started it, where from, the prompt) and may return a changed one. **It fails closed**: if it throws or times out, the turn is blocked, and the block names the plugin.
- `moyai.after("turn", fn)` registers a hook that runs once a turn has ended and been saved. It also gets `result`, with the status and the final text. **It fails open**: if it throws or times out, that is logged and nothing else changes.
- Both return a function that removes the hook. `"turn"` is the only hook point today; asking for another refuses the plugin.
- `moyai.trigger({ id, routes?, start?, stop? })` registers something that starts work without a person asking, such as a schedule or an inbound request. It is the same call the built-in automations plugin uses. A trigger ID can be registered once across all plugins.
- Nothing a plugin registers takes effect until its setup has finished without an error, and then all of it does or none of it.
- A trigger's `routes` may only declare routes (`get`, `post`, `put`, `patch`, `delete`, `head`, `options`, `route`), and must do so synchronously. Every route has to be under `/api/plugins/<plugin id>/` with no wildcard, so a plugin cannot take or shadow a path of the server's or of another plugin. A route outside that refuses the plugin.
- A plugin's routes are under `/api/` and get the same session check as the rest of the API. In the `accounts`, `litellm` and `proxy` sign-in modes that means a signed-in Moyai session; a plugin cannot open an endpoint for callers without one yet. The `dev` and `local` modes are for one person on their own machine and do not check a session on these routes.
- A trigger whose `start` throws or takes more than 10 seconds is logged and skipped. The server still starts.
- Setup may be `async` and has 10 seconds to finish.
- Moyai does not run `npm install`. Ship an entry that needs no packages, or commit a bundled file.
- Use `.mjs`, or `.js` with `"type": "module"` in the repository's `package.json`.

[`examples/plugin-audit`](../examples/plugin-audit) is a sample plugin with an audit log and a bash policy. Its audit log runs today. Its bash policy needs `"tool"` hooks, which the server does not have yet.

## Install, list and remove

```bash
# Install, or move an installed plugin to the repository's current commit (admin only)
curl -s -X POST http://localhost:8787/api/admin/plugins/install \
  -H "content-type: application/json" \
  -d '{ "repoUrl": "https://github.com/your-org/moyai-prompt-check", "gitRef": "main" }'

# List installed plugins and what happened when this server loaded each one
curl -s http://localhost:8787/api/admin/plugins

# Remove
curl -s -X DELETE http://localhost:8787/api/admin/plugins/prompt-check
```

`repoUrl` is a full `https://` URL at or under one of the allowed sources. `gitRef` (a branch, tag or commit) and `subpath` are optional. A repository outside the allowed sources gets `403`, and a source that redirects is refused.

Install checks the manifest, the `sdk` range against the server's version, and that the entry file exists. It does not run the plugin. It records the repository and the exact commit.

### Approve what a plugin asks for

`GET /api/admin/plugins` shows `permissions.requested`, from the manifest of the commit this server loaded, and `permissions.approved`. `requested` is `null` when the server has not loaded that commit or skipped the plugin: what it asks for is then unknown. Nothing is approved by default.

```bash
curl -s -X PUT http://localhost:8787/api/admin/plugins/prompt-check/permissions \
  -H "content-type: application/json" \
  -d '{ "approved": ["ui.slot:session.sidePanel", "session.read.meta"] }'
```

- The list replaces the earlier approval. Send `[]` to approve nothing.
- Only a permission in the manifest can be approved. Anything else gets `400`.
- An approval is for one pinned commit. After installing a newer commit the plugin has nothing approved, and it cannot be approved until the server has restarted and loaded it (`409` before that), so the admin approves the manifest that is running.
- Removing a plugin drops its approval. Installing it again, even at the same commit, starts with nothing approved.
- Each approval is written to the server log with the admin, the commit and the list.

**Installs and removals take effect when the server restarts.** Every replica then loads the same pinned commit, so replicas never disagree about which plugins are running. Restart all replicas after a change.

One thing happens sooner: removing a plugin drops its turn hooks at once in the server process that handled the request, so a `before` hook that blocks turns can be stopped without waiting. Its triggers and routes, and any other replica, still run until the restart.

## Plugin panels and the plugin domain

A third-party panel is a web page, and Moyai never serves it from its own address. It is served from a domain the operator sets aside, one host per plugin:

```bash
MOYAI_PLUGIN_DOMAIN=plugins.example.com     # the notes plugin is then at https://notes.plugins.example.com
```

- **Unset, which is the default, no plugin panel is served or shown.** `GET /api/admin/plugins` says so in `panels.message`. Server plugins are not affected.
- The domain needs wildcard DNS and a wildcard TLS certificate, routed to port `8790` of the Moyai server. With the Helm chart, set `plugins.domain`: it sets `MOYAI_PLUGIN_DOMAIN` and opens port `8790` on the pod, the Service and the network policy. Routing `*.<domain>` to that Service port, and the certificate, are yours to add, as they are for previews.
- The domain must not be the Moyai address or contain it, and must not overlap `MOYAI_PREVIEW_DOMAIN`. The server refuses to start otherwise.
- Moyai's session cookie is host-only, so a browser never sends it to the plugin domain. The plugin server has no cookie parser, no API and no sign-in.
- A page is served only for a plugin that this server loaded, that is still installed at that commit, and whose `ui.slot:session.sidePanel` an admin approved. Taking the approval back or removing the plugin stops it at once.
- Only a panel's page and the files beside or below it are public. A page at `web/panel.html` opens `web/`. A page at the top of the plugin folder is served alone, with none of the files beside it, so keep a panel and its scripts in a folder of their own. The manifest, hidden files and the server entry are never served, even if the entry sits in a panel's folder. A link is served only when the file it leads to is public too. Everything else in a panel's folder can be read by anyone who can reach the plugin domain, so keep server code and private files out of it.
- Every response carries the plugin policy from the [security model](plugin-security.md): the page is sandboxed even when opened in a tab, only Moyai may frame it, and it can load only its own files. Load Moyai's script first with `<script src="/moyai-plugin.js"></script>`, then your own. Your script can be a classic script or a browser module.
- One address can make 6000 requests a minute to one plugin's host. After that it gets `429` until the minute ends. Behind a proxy every visitor comes from the proxy's address and shares that number, which is why it is this large.
- The web app reads `GET /api/plugin-panels` and shows a row under Plugins in the session details card for each listed panel. The panel opens beside the chat in a sandboxed frame, with Moyai's own toolbar saying what the plugin can read. It is sent only the data for permissions that are both in the manifest and approved; today that is `session.read.meta`.

## When a plugin is broken

At start the server loads each installed plugin in install order. A plugin is **skipped** when its source is no longer allowed, its repository cannot be fetched, the pinned commit is gone, the manifest is invalid, the `sdk` range no longer matches the server, the entry fails to import, or setup throws or does not finish in time. A skipped plugin:

- does not stop the server or the other plugins,
- keeps no hook, trigger or route, even if it registered some before it failed,
- is written to the server log as `Moyai plugin '<id>' was skipped: <reason>`,
- shows `"load": { "status": "failed", "error": "<reason>" }` in `GET /api/admin/plugins`.

A loaded plugin shows `"status": "loaded"`. `"load": null` means what is installed now was installed after this server started and has not been loaded yet. That includes a plugin whose pin or folder was changed by installing it again.

The server fetches a plugin by its pinned commit ID. GitHub and GitLab serve any reachable commit that way. On a Git host that does not, a plugin is skipped once its branch has moved past the pinned commit; install it again to pin the new commit.

If a plugin enforces a rule you depend on, check its load status after every restart and upgrade. A skipped plugin means the server is running without that rule.
