# Plugin security model

The security standard for Moyai plugins ([#2114](https://github.com/BerriAI/moyai/issues/2114)). The plugin loader ([#2131](https://github.com/BerriAI/moyai/issues/2131)) and the sandboxed web frame ([#2138](https://github.com/BerriAI/moyai/issues/2138)) must meet it. The rule is **secure by default**: a plugin gets nothing until a manifest asks for it and an admin approves it, and anything that fails, fails to the safe side.

Every statement is marked:

- **Today**: what the code on `main` does, with the file that does it.
- **Required**: what the plugin work must do. None of it exists yet. Names in this section that are not in the tracking issue are proposals.

## The two kinds of plugin

| | Server plugin | Web plugin |
| --- | --- | --- |
| Runs | Inside the server process | In the user's browser |
| Adds | Harnesses, `before`/`after` hooks | UI slots, theme tokens |
| Boundary | None. It is trusted server code | Sandboxed frame on another origin, unless an admin trusts it |
| Protected by | Who may install, review, commit pin | The frame, the message contract, manifest permissions |

One `moyai-plugin.yaml` can declare both parts. Each part follows its own column.

## 1. Server plugins

### What a loaded server plugin can reach

A server plugin runs in the server's Node process. There is no in-process sandbox, so it can reach everything the server can. **Today** that is:

- The whole environment: `DATABASE_URL`, `MOYAI_SESSION_SECRET`, `MOYAI_AUTH_PROXY_SECRET`, `GITHUB_APP_PRIVATE_KEY`, `SLACK_SIGNING_SECRET` (`packages/server/src/config.ts`).
- Every stored secret. Personal and bot secrets, 1Password settings and Git relay capabilities are sealed with a `SecretBox` keyed by the session secret (`credentials/broker.ts`). Code that holds that secret can open all of them.
- Every identity. `signSessionToken` in `auth/auth.ts` and the preview grants in `routes/preview.ts` are HMACs over the same secret, and `injectAsUser` runs an in-process request as any user.
- Every session, run and workspace of every user and team through the store, and each turn's credential bundle (`CredentialBroker.turnBundle`: gateway key, MCP token, Slack token, personal secrets).
- The network the server is on: the database, the LiteLLM gateway, the sandbox provisioner, cloud metadata.

So installing a server plugin is the same decision as deploying new server code. Manifest permissions on a server plugin tell the reviewer what it intends to do. They are not enforced and must not be described as a boundary.

### Who may install one

**Today**, sandbox plugins are the only Git-installed plugins. Their routes require `user.role === "admin"` (`requireAdmin` in `routes/sandboxes.ts`). A custom role cannot hold this: admin routes without a permission mapping fall back to the Admin role (`allowsAdminRoute` in `auth/roles.ts`). A sandbox plugin is configuration only. The server reads `sandbox.yaml`, whether a `Dockerfile` exists, and `README.md`, and runs nothing from the repo (`runtime/git-plugin-loader.ts`).

**Required** for server plugins:

1. Off by default. The operator turns server plugins on in deployment config and lists the Git sources allowed (proposed: `MOYAI_PLUGIN_SOURCES`, a list of `https://host/owner` or `https://host/owner/repo` entries). An app admin cannot read the server's environment today, so without this gate "install plugin" would raise an admin to operator.
   - A source is matched on the parsed URL, never as a string prefix. The scheme is `https`, there is no user, password, query or fragment, the host equals the entry's host exactly, and the path equals the entry's path or continues it at a `/` boundary. `https://github.com/acme` allows `https://github.com/acme/tool` and refuses `https://github.com/acme-evil/tool` and `https://github.com@evil.example/acme/tool`.
   - The path is normalised first (no `..`, no empty or encoded segments, a trailing `.git` ignored).
   - The fetch does not follow redirects. A source that redirects is refused.
2. Inside that list, only the built-in Admin role installs, updates, enables or removes a plugin. No custom-role permission grants it. The plugin routes live under `/api/admin/` with no permission mapping, so they fail closed to Admin.
3. Every install, update, enable, disable and trust change is recorded with the actor, the repo and the commit.
4. `https://` sources only. Today's loader also accepts `http://`, `file://` and absolute paths (`normalizeRepoUrl`); that is acceptable for a YAML file and not for code.

### How it is reviewed

**Required:**

- Review happens at a commit, not a branch. The admin sees the manifest, the requested permissions and the commit SHA before approving, and approval is stored against that SHA.
- First-party plugins in this repo go through normal review (`.github/CODEOWNERS`). A third-party plugin is reviewed by the installing organisation with the checklist in section 5.
- The loader runs no repo code before approval: no install scripts, no Git hooks, no submodules, no build step. A plugin ships the files it runs.

### How it is pinned

**Today**, the sandbox loader clones with `--depth 1`, accepts a branch, tag or 40-character SHA, and records `commitSha` from `git rev-parse HEAD`. The SHA is recorded, not enforced: `syncFromGit` fetches the stored ref again, so a plugin installed from `main` moves to whatever `main` now is (`runtime/sandbox-registry.ts`).

**Required** for `moyai-plugin.yaml`:

1. The stored pin is always a full commit SHA. A branch or tag given at install is resolved once and only the SHA is kept as what runs.
2. Every load fetches that SHA and checks `rev-parse HEAD` equals it. A mismatch skips the plugin and reports it.
   - Known limit: this needs a Git host that serves a reachable commit by its ID. GitHub and GitLab do. On a host that does not, the plugin is skipped and reported once its branch has moved past the pinned commit, and an admin installs it again to pin the new one. The loader does not fall back to the branch, because that would run a commit nobody approved.
3. No automatic update. An update is an admin action that shows the old and new SHA and any change in permissions. New permissions need new approval. Trust (section 3) is dropped on every update.
4. Keep the existing loader limits: 30 second clone timeout, bounded manifest size, subpath and symlink containment, temporary clone removed afterwards.
5. A plugin that fails to fetch, parse or validate is skipped and reported. The server still starts.
6. The server stores the permissions approved at install with the plugin record. What an enabled plugin's `before` hooks cover comes from that record, not from what the plugin registered at run time, so a plugin that never started still fails closed (section 2).

## 2. Hooks

Hooks do not exist in the code today. Everything in this section is **Required**.

```ts
moyai.before("turn" | "tool", fn)   // may change or block
moyai.after("turn" | "tool", fn)    // observe only
```

### Failure rules

| | `before` | `after` |
| --- | --- | --- |
| Throws | Turn or tool is blocked | Logged, skipped |
| Times out | Turn or tool is blocked | Logged, skipped |
| Returns something invalid | Blocked | Ignored |
| Plugin is enabled but did not load | Blocked for every event its approved permissions cover (`hooks.before.turn` blocks turns, `hooks.before.tool` blocks tool calls), until it loads or an admin disables it | Skipped |

- The host decides what to block from the stored, approved permissions of each enabled plugin. A plugin that failed to fetch, parse or start has registered nothing, and its `before` events are still blocked.
- A `before` hook can only block or change the prompt or the tool input. It cannot change who the run acts as, its credentials, its harness or its workspace.
- A block names the plugin and the reason in the event log and to the user. A change records which plugin made it.
- `after` hooks run off the turn's path. They cannot delay or fail a turn.
- Hooks run in a fixed order (install order) so results do not depend on timing.
- An admin can disable a plugin without a restart. This is the way out when a `before` hook blocks everything.

### Timeouts

Proposed defaults: 5 seconds per hook call, for both kinds. A manifest may ask for up to 30 seconds for a `before` hook. The loader refuses more. The timer is enforced by the host, not the plugin.

### What a hook sees

| Hook | Receives |
| --- | --- |
| `before("turn")` | session id, run id, team id, initiating user id and source, harness id, model, prompt |
| `before("tool")` | the above, plus tool name and tool input |
| `after("tool")` | the above, plus tool result and status |
| `after("turn")` | the above, plus final status and the turn's events |

Everything passes through the run's redaction list first, the same one the activity stream uses (`redactRunnerEvent`, fed by `bundle.redactions` in `runtime/lifecycle.ts`).

### What a hook must never be given

- Brokered credentials: anything in `turnBundle().credentials` (gateway API key, MCP, image and script tokens, Slack token, personal and bot secrets, native state key), the workspace `env`, sealed grants and Git relay capabilities, workload identity tokens.
- Other users' sessions, or any session other than the one the hook was called for. No store handle, no session lookup.
- The browser session cookie, the session secret or the server config.

A server plugin could take these anyway (section 1). The hook API still must not hand them over: it keeps honest plugins safe by default, keeps `@moyai/core` hooks usable with no server, and makes a plugin that reaches around the API easy to spot in review.

## 3. Web plugins

### What exists today

- Session cookies are `httpOnly`, `SameSite=Lax`, and `__Host-` prefixed on HTTPS (`auth/auth.ts`, `auth/accounts.ts`, `auth/oidc.ts`). Page script cannot read them and the browser sends them only to the app host.
- In proxy and account sign-in modes, a state-changing `/api/` request from another origin is refused, and CORS allows only the app origin (`registerProxyOriginProtection`, `index.ts`). In dev mode neither holds; dev mode is not a security boundary.
- Untrusted HTML already renders in a frame with `sandbox="allow-scripts allow-modals"`, never `allow-same-origin`, and a `default-src 'none'` policy (`packages/web/src/components/artifactPrint.ts`).
- Previews run on their own origin per preview under the preview domain, with their own cookie, a single-use ticket and `frame-ancestors` set to the app origin (`routes/preview.ts`). With no preview domain the app sends `frame-src 'none'` (`static-web.ts`).
- The app page sets no other Content-Security-Policy. Script running in the app origin can call every API the signed-in user can.

### Default: the sandboxed frame

**Required** for every third-party web plugin:

1. **Separate origin.** Plugin files are served from a plugin domain that is not the app origin, one origin per plugin, in the same way previews are. With no plugin domain configured, framed plugins are off. Plugin files are never served from the app origin, so opening a plugin URL in a tab cannot run it as the app.
2. **Sandbox.** `sandbox="allow-scripts"` and nothing else. Never `allow-same-origin`, `allow-forms`, `allow-top-navigation`, `allow-popups` or `allow-popups-to-escape-sandbox`. A plugin handles its own form input in script; no permission adds a sandbox flag. `referrerPolicy="no-referrer"`. The plugin response also carries `Content-Security-Policy: sandbox allow-scripts`, so the document is sandboxed even when loaded outside the frame.
3. **No session.** The frame gets no session token, cookie, API key or run capability, in the URL, in a message or anywhere else. It has an opaque origin, so it has no cookies or storage of its own and the app's cookies are not sent with its requests.
4. **Typed message contract.** The frame talks only to the host page, over `postMessage`.
   - Every message is validated against a versioned schema on receipt. Unknown types and extra fields are dropped.
   - The host accepts a message only when `event.source` is that plugin's frame window. A sandboxed frame's origin is `null`, so the host cannot check origin and must check source.
   - The plugin SDK accepts a message only when `event.origin` is the app origin and `event.source` is `window.parent`.
   - Data goes over a `MessageChannel` port handed to the frame once after load, not over broadcast messages. If the frame navigates, the host closes the port.
   - The host answers only requests covered by a granted permission. There is no general "call the API" message.
5. **Strict CSP on the plugin document**, set as a response header by the server:
   `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors <app origin>`.
   `connect-src` gains only the hosts approved under `net.fetch`. The app page's `frame-src` gains the plugin domain and nothing wider.
6. **Data by permission.** The host sends only what the manifest requested and an admin approved (section 4), for the session the user has open, as that user. Data is redacted as in the activity stream.
7. **Contained UI.** The frame draws only inside its slot. It cannot cover app UI, open modals in the app, or change theme tokens without `ui.theme`.

### Trusted in-app mode

A trusted web plugin runs in the app origin with no frame. It can do anything the viewing user can, including admin actions when an admin is viewing.

**Required:** off by default; set per plugin by the built-in Admin role only; bound to the pinned SHA and dropped on update; the confirmation says in plain words that the plugin acts as each person who opens it; recorded like an install. A manifest cannot request trust.

## 4. Manifest permissions

**Required.** A plugin lists permissions in `moyai-plugin.yaml`. An unknown permission fails the load. Nothing is granted by default. These names are proposals.

| Permission | Grants | Enforced by |
| --- | --- | --- |
| `harness.register` | Register a harness id and its launch command | Review only (server code) |
| `hooks.before.turn`, `hooks.before.tool` | Register that `before` hook | Host refuses an undeclared registration |
| `hooks.after.turn`, `hooks.after.tool` | Register that `after` hook | Host refuses an undeclared registration |
| `ui.slot:<slot>` | Mount in one named slot (`session.sidePanel`, `transcript.tool`, `transcript.event`, `nav.tab`, `settings.section`) | Host page |
| `ui.theme` | Set theme tokens | Host page |
| `viewer.read` | The viewer's user id and display name. No email, role or team | Frame bridge |
| `session.read.meta` | Open session's id, title, status, harness and model | Frame bridge |
| `session.read.transcript` | Open session's messages and tool events, redacted | Frame bridge |
| `session.prompt` | Send a prompt to the open session as the viewer. The host shows the text and the user confirms each send | Frame bridge |
| `net.fetch:<https origin>` | Adds that origin to the frame's `connect-src`. The app origin and the gateway are refused | CSP header |

Never grantable to a framed plugin: credentials of any kind, cookies, other users' or other sessions' data, admin APIs, a raw API proxy, top-level navigation.

`session.read.transcript` lets a plugin send conversation content off-site: to any `net.fetch` host it was granted, and over WebRTC with no grant at all (see Residual risk). The approval screen must say so whenever `session.read.transcript` is requested, with or without `net.fetch`.

## 5. Review and tests

### Reviewer checklist

Before approving a plugin PR or install:

1. The source is `https://`, in the operator's allowed list, and pinned to a full commit SHA. You reviewed that SHA.
2. Every permission in the manifest is needed for what the plugin says it does. No `net.fetch` host you do not recognise.
3. Server part: read all of it as server code. No reads of `process.env`, the store, `credentials/` or `auth/` beyond the plugin API. No child processes, dynamic `import`, `eval` or network calls that the description does not explain.
4. Hooks: each `before` hook returns quickly and handles its own errors. You accept that its failure blocks the turn.
5. Hooks do not log or forward prompts, tool inputs or results anywhere the description does not name.
6. Web part: runs framed. No request for trusted mode without a written reason from an admin.
7. No install scripts, submodules, minified or generated files without source, or vendored binaries.
8. Updates: you compared the old and new SHA and read the permission diff.

### Tests the loader must have (#2131)

- Loads the exact pinned SHA. A ref that moved upstream does not change what runs.
- A SHA mismatch, a bad manifest, an unknown permission or an oversized manifest skips the plugin, reports it, and the server starts.
- A non-admin, and a custom role with every grantable permission, cannot install, update, enable or trust a plugin.
- With server plugins off, or a source outside the allowed list, install is refused. Near matches are refused: a sibling owner with the same prefix, the allowed host in the user part of the URL, a `..` path, and an allowed source that redirects elsewhere.
- `http://`, `file://` and local-path sources are refused. Subpath traversal and symlinks out of the repo are refused.
- No repo code runs before approval (install script and Git hook fixtures do not execute).
- An update that adds a permission stays disabled until approved, and drops trust.
- A `before` hook that throws blocks. One that times out blocks.
- An enabled plugin approved for `hooks.before.tool` that fails to fetch, parse or start, and so registers nothing, still blocks tool calls. The same holds for `hooks.before.turn` and turns. Disabling it lifts the block.
- An `after` hook that throws or times out is logged and the turn completes.
- A hook that registers for an event its manifest did not declare is refused.
- Hook payloads contain none of the turn's credential values and only the called session's data. Known secret values are redacted.

### Tests the frame must have (#2138)

Run in a real browser (`e2e/`):

- The frame cannot read the parent DOM, `document.cookie`, `localStorage`, `sessionStorage` or IndexedDB of the app.
- The frame element's sandbox is exactly `allow-scripts`. The frame cannot navigate the top window or open a window.
- A request from the frame to the app's `/api/` is blocked by CSP, and the loader refuses `net.fetch` for the app origin.
- With the CSP removed in a fixture, the same request carries no session cookie and gets 401 in account sign-in mode, and a state-changing one is refused.
- The plugin URL opened directly in a tab is still sandboxed and is not served from the app origin.
- The frame URL and every message contain no token, cookie value or run capability.
- The host ignores a message from a window other than the plugin's frame, a message that fails its schema, and a request for data the plugin has no permission for.
- A plugin with no permissions receives no session or viewer data.
- With `session.read.transcript`, the frame receives only the open session, redacted, and nothing from another session or user.
- By fetch, XHR, WebSocket, beacon or form, the frame cannot reach a host outside its approved `net.fetch` list (CSP blocks it). WebRTC is outside what CSP covers and is not part of this test.
- `session.prompt` sends nothing until the user confirms.
- With no plugin domain configured, a framed plugin does not mount.
- A plugin not marked trusted never mounts in the app origin. Trust is dropped after an update.

## Residual risk

- A server plugin is fully trusted. Review and pinning lower the chance of a bad one; nothing contains it once loaded.
- A trusted web plugin acts as every user who opens it.
- A framed plugin can show misleading content inside its own slot, and can send out whatever it was permitted to read to any `net.fetch` host it was granted.
- The frame cannot block WebRTC. No response header stops it: Chrome does not recognise the CSP `webrtc` directive, so a framed plugin can open a peer connection and send out what it was given even with `connect-src 'none'` and no `net.fetch` grant. The data an admin approved is the real boundary, so approve only data the plugin may share.
- In proxy sign-in mode the identity proxy's own cookie is outside Moyai's control. The frame's opaque origin and CORS still stop it reading a response, but set that cookie `SameSite=Lax` or stricter.
- A `before` hook is a way to stop all work. That is the intended trade: a broken policy hook must not let work through.

See also [Per-turn credential broker](credential-broker.md) and [Sandbox plugins](sandbox-plugins.md).
