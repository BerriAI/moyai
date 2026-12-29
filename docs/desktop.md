# Desktop app

The Moyai desktop app opens your existing deployment in its own macOS window. It loads the web UI from the server, so web changes reach the app when you deploy. It adds notifications, a badge, keyboard shortcuts and `moyai://sessions/<id>` links.

## Run it from source

On a Mac with Node.js 22 or later, from the repository root:

```sh
npm run desktop
```

Enter your Moyai address, or set `MOYAI_DESKTOP_URL` to skip that step. `http://` works only for `localhost`. Links that start with `moyai://` need a packaged app.

The server must include this feature for browser sign-in, notifications and shortcuts to work.

| Shortcut | Action |
| --- | --- |
| Cmd+Shift+M, from any app | Open Moyai with a new session |
| Cmd+N | New session |
| Cmd+K | Search sessions |
| Cmd+1 to Cmd+9 | Open that session in the sidebar |

Closing the window keeps the app running so it can notify you. Quit with Cmd+Q.

## Choose your notifications

In the app, open **Settings > Notifications** to turn off every notification, or only those from automations or bots. Turn off **While Moyai is focused** to get notifications only when you are in another app. To mute one session, bot or automation, choose **Mute notifications** in its menu. A crossed-out bell marks what you muted. Muting also hides approval requests, but unread dots still appear. These choices are saved in the app on that computer, and the browser version of Moyai does not show them.

## How sign-in works

The app opens your browser, where you sign in as usual and approve the app. The server encrypts that browser's Moyai session to a one-time key held by the app, and the browser passes it to the app on a loopback address. The app and that browser share one session: signing out of an SSO session in either ends both.

If the deployment is behind Cloudflare Access, the browser's Access session is passed along too, so Access policies and session length still apply. When it expires, the app asks you to sign in again. Access applications that use a [binding cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/#binding-cookie) don't support this, because the session can't be used outside the browser that created it.

Password accounts can also sign in directly in the app.

Connecting an MCP server opens your browser too, so it can reuse the identity provider session there. That browser must be signed in to Moyai.

## Sessions on this computer

With local sessions, Claude Code and Codex run on your computer instead of in a cloud sandbox. They use your files, terminal and Git credentials. The conversation is saved in Moyai like any other session.

- An admin has to turn local sessions on first, in **Settings → Local sessions**. They can also require approval before tools and commands run. Then the message box in the app has a **Cloud** button. Choose **This computer** there. The app asks you once before it connects your computer.
- A session stays where it started. A browser shows no such button, but you can read and reply to a session on your computer from there.
- The app keeps one outbound connection open. Nothing on your computer listens to the network.
- Sessions start in your home folder unless you pick another one. Moyai keeps its own files in `~/.moyai` and never deletes, restores or uploads the folder you work in.
- Quitting the app stops sessions that are running. Closing the window does not. The computer stays awake while a session works, but closing the lid still puts it to sleep. The session continues when it wakes up.
- Only you can work in a session on your computer, by writing to it in Moyai. Your other sessions can read the conversation, including commands and edits submitted for approval, and the files attached to it. They cannot send it messages, approve requests or open other files. Bots, Slack, automations and timers cannot start work there.
- With approval required, read-only commands can still run without asking, and so can anything your own Claude Code settings allow.
- Sessions can use the apps on your Mac, unless an admin turned that off. This needs macOS 14 or later. The first time, a setup window asks you to give **Open Computer Use** Accessibility and Screen Recording access. One session can use your apps at a time, until its turn ends. The others are told to try later.
- Sessions can also use tabs in your own Chrome, signed in as you. Add the [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm) from Microsoft to Chrome once. The first time a session uses Chrome, a page there asks you which tabs it may use. It gets only those tabs and the ones it opens, in a tab group named Moyai. Drag tabs in or out of the group to change that, or choose the extension's icon to disconnect a session. Several sessions can use Chrome at the same time. The same admin setting turns this off.
- Models still go through your Moyai gateway, even if your own Claude Code settings point somewhere else. Your other Claude Code settings, hooks and permissions apply.

`npm run desktop` downloads the harnesses the first time, about 400 MB. If a session cannot start, look in `~/.moyai/logs`.

## Build a package

```sh
cd packages/desktop
npm ci
npm run package -- --mac
```

Builds go to `packages/desktop/release`. A build without a certificate is only for testing on your own Mac. To share the app, sign and notarize it, or macOS blocks it on other Macs.

To sign and notarize, set electron-builder's `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. The app checks the `desktop-latest` GitHub release for updates, which macOS installs only for signed builds. Upload the zip, dmg and `latest-mac.yml` there to publish one.
