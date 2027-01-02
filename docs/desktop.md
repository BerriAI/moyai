# Desktop app

The Moyai desktop app opens your existing deployment in its own macOS window. It loads the web UI from the server, so web changes reach the app when you deploy. It adds notifications, a badge, keyboard shortcuts and `moyai://sessions/<id>` links.

## Install it on your Mac

You need Git and Node.js 22 or later.

```sh
git clone https://github.com/BerriAI/moyai.git
cd moyai
npm run desktop:install
```

This builds the app on your Mac, puts it in `/Applications` and opens it. Enter your Moyai address when the app asks. After that, open Moyai like any other app.

If you cannot write to `/Applications`, install to your own folder:

```sh
mkdir -p ~/Applications
MOYAI_INSTALL_DIR=~/Applications npm run desktop:install
```

To update, quit Moyai with Cmd+Q, then run this in the same `moyai` folder:

```sh
git pull
npm run desktop:install
```

To uninstall, quit Moyai and move it from the Applications folder to the Trash.

## Run it from source

To try the app without installing it, on a Mac with Node.js 22 or later, from the repository root:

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

## Build a package

```sh
cd interfaces/desktop
npm ci
npm run package -- --mac
```

Builds go to `interfaces/desktop/release`. A build without a certificate is only for testing on your own Mac. To share the app, sign and notarize it, or macOS blocks it on other Macs.

To sign and notarize, set electron-builder's `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. The app checks the `desktop-latest` GitHub release for updates, which macOS installs only for signed builds. Upload the zip, dmg and `latest-mac.yml` there to publish one.
