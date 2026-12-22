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

## How sign-in works

The app opens your browser, where you sign in as usual and approve the app. The server encrypts that browser's Moyai session to a one-time key held by the app, and the browser passes it to the app on a loopback address. The app and that browser share one session: signing out of an SSO session in either ends both.

If the deployment is behind Cloudflare Access, the browser's Access session is passed along too, so Access policies and session length still apply. When it expires, the app asks you to sign in again. Access applications that use a [binding cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/#binding-cookie) don't support this, because the session can't be used outside the browser that created it.

Password accounts can also sign in directly in the app.

## Build a package

```sh
cd packages/desktop
npm ci
npm run package -- --mac
```

Builds go to `packages/desktop/release`.

## Release and update

The release pipeline builds and signs the app from the same commit as the server and attaches the installers and update files to the GitHub release. Signing credentials belong in the release repository, not here.

Install the matching DMG from the [latest release](https://github.com/BerriAI/moyai/releases/latest) first, including if you used an ad hoc build. Move Moyai to Applications. The app checks at startup and every six hours. Once macOS verifies the update, click **Update and restart Moyai** above the theme toggle. The button requires a deployment with the updated sidebar.
