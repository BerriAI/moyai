# iOS app

The Moyai iOS app opens your existing deployment in a native app for iPhone and iPad, the same way the [desktop app](desktop.md) does on macOS. It loads the web UI from the server, so web changes reach the app when you deploy. It adds browser sign-in through Safari, notifications, a badge, Home Screen quick actions, iPad keyboard shortcuts and `moyai://sessions/<id>` links.

The server needs no extra setup: the app uses the desktop app's sign-in and `window.moyaiDesktop` bridge, with `platform` set to `ios`.

## Run it from source

On a Mac with Xcode 16 or later and [XcodeGen](https://github.com/yonaskolb/XcodeGen):

```sh
cd packages/ios
xcodegen
open Moyai.xcodeproj
```

Run the Moyai scheme. Enter your Moyai address, or set `MOYAI_IOS_URL` in the scheme's environment to skip that step. `http://` works only for `localhost`. To run on a device, choose your team under Signing & Capabilities.

`project.yml` is the source of truth for the Xcode project. Edit it, not the generated `Moyai.xcodeproj`, which isn't checked in.

| Feature | How |
| --- | --- |
| New session, Search sessions, Change server | Touch and hold the app icon |
| Cmd+N, Cmd+K, Cmd+1 to Cmd+9 | iPad with a keyboard, as on the desktop |
| Back and forward | Swipe from the screen edge |

Notifications arrive while the app is open or was just in use. iOS suspends apps soon after they leave the screen, so the app doesn't notify you about sessions that finish later.

## How sign-in works

Signing in opens a Safari sheet, which shares your Safari sign-in. Approve the app there, as in the [desktop flow](desktop.md#how-sign-in-works): the server encrypts that Safari session to a one-time key held by the app and sends it to the app on a loopback address. Password accounts can also sign in directly in the app.

## Tests

`scripts/simulator-test.sh` starts a Moyai server from this checkout in dev mode, then runs the unit tests and a UI test that connects and uses the app on an iPhone simulator, recording it to `build/demo.mov`. The iOS workflow runs it on pull requests that touch the app.

The unit tests open a sign-in sealed by the server's own code (`scripts/sign-in-fixture.ts`), and run a real sign-in round trip against the server, so a change to the sign-in protocol fails here.
