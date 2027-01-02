# Computer

Computer works with **Codex** and **Claude Code**. Local Moyai on macOS controls your Mac's running applications. A hosted Moyai sandbox uses its own Linux desktop.

## Use your Mac

When you start Moyai with `npm run moyai` or an installed `moyai` on macOS 14 or later, computer tools are available in supported chats in both the browser and terminal interfaces. The bundled **Open Computer Use** helper operates your actual apps, including the Safari or Chrome windows you already use. It does not need a browser extension, a debugging port, or a separate browser profile.

Before the first computer task:

1. Open **Computer** in a chat and choose **Set up computer access**.
2. Follow the native setup to grant **Open Computer Use** both **Accessibility** and **Screen Recording** permission in **System Settings → Privacy & Security**.
3. Return to Moyai and choose **Check access**, then ask it to use an app. For example: “Inspect my open Google Chrome window and tell me which page is active.”

In the terminal, run `npm run moyai -- --computer-setup` from a checkout, or `moyai --computer-setup` when [installed](../README.md#run-locally). This opens the same native setup before model configuration; no API key is needed. Retry your task after granting access. You can also open the web app with `/browser` to check access there.

Ordinary chat and tool discovery do not open native permission prompts. If access is missing, Moyai reports which setup step is needed. macOS requires you to approve the permission switches yourself.

Computer actions happen on your visible desktop. One local session can use it at a time; **Stop task** cancels the active turn. The Computer panel shows access status and saved captures instead of streaming a copy of your own screen. Sign in or enter private credentials directly in the app when needed, then tell Moyai to continue. Ending a turn or closing Moyai leaves your applications and browser tabs open.

To disable local computer tools, start Moyai with `MOYAI_COMPUTER_ENABLED=false npm run moyai` (or set the same environment variable before `moyai`). Native local computer control currently supports macOS; the Linux sandbox features below remain separate.

## Use a sandbox desktop

With the Moyai runner image, the harness and the **Computer** panel share one Linux desktop inside the sandbox. It cannot control your local desktop. The streaming, recording, subscription sign-in, and handoff features below apply to this sandbox desktop.

## Use a Claude or ChatGPT subscription

Open **Computer** in a trusted personal workspace. Once the desktop starts, select the key button, **Use your subscription**, in the panel toolbar, then choose **Claude via Claude Code** or **ChatGPT via Codex**. Sign in with your plan in the CLI and enter prompts in its terminal. The CLI works in the session workspace. Regular Moyai chat continues to use the configured gateway.

The CLI can read and change the workspace files, so only use it with code and processes you trust. In the Moyai image it runs under its own operating system account, so it cannot read the runner's or the agent's private files and the agent cannot read your sign-in. Like the agent, it can read the files the runner shares with the agent, but it cannot open the agent's desktop. The agent's desktop and recording stay paused while you have control. **End session**, closing the panel, or losing the connection closes the temporary desktop and removes its home directory. Save your work in the workspace before disconnecting. Sign in again for each new connection.

## Record a demo

Ask for a video in the same message as the task. For example, with your app running in the sandbox, send this prompt.

> Open my app, record a short demo of adding a task and marking it complete, and save the video for me.

Watch the steps in **Computer**. When the harness finishes, open the recording below the desktop to play it or choose **Download** to save the MP4. The video shows the visible sandbox screen, with the harness's spoken narration in the [Moyai voice](spoken-voice.md) on its audio track. If the gateway has no speech model the video is silent, and the harness says so. **Stop task** saves the portion recorded so far. If you started the recording yourself, use **Stop recording** to finish it. A recording you start yourself has no narration.

## Try a handoff

Send this message in a new chat.

> Use Computer to open the native editor and type “Atlas 37”. Hand control to me so I can change the number. Wait for my confirmation. Then read the editor again, tell me the new number and save a screenshot.

1. When the request appears, choose **Take control**. Wait for **You have control**, click the editor and change the number.
2. Choose **Release control** or press **Ctrl+Shift+Esc**. The request stays open and the harness keeps waiting.
3. Choose **Done, continue**. Check that the reply and screenshot show the number you chose.

Use **Cancel request** to end the request without confirming it. If the browser tab disconnects, reopen the session and take control again. Only one tab can control the desktop at a time. Other viewers disconnect during control.

## Sign in and save results

When the harness asks you to sign in, take control and enter the details in the sandbox browser. Close any password prompts before choosing **I’m signed in**. Keep credentials out of chat.

For an app running inside the sandbox, such as a dev server on `localhost`, the harness can type a made-up test password itself. It first asks you to approve the exact password and site, and the request appears with your other approvals even if the session runs tools without asking. Slack only tells you a request is waiting. Open the session in Moyai to see the password and answer it. Other people in a shared session see that you were asked, but not the password. Approve it only if the password is fake. The harness can then use that password on that site again until the desktop restarts. Sites outside the sandbox and passwords found in saved session secrets always need a private sign-in. An unanswered request expires after four minutes.

Computer blocks harness desktop actions and pauses screen capture during a handoff or while you have control. A confirmed handoff resumes recording. Cancelling finishes the existing clip. Anything still visible after you return control can appear in the next observation or recording. The browser and the harness share a sandbox. In the Moyai image the browser runs under its own operating system account, so it cannot read files private to the runner or the harness, but the harness still drives it. Use a trusted workspace and a test account with limited permissions.

Use **Screenshot** or **Record** in view-only mode. Choose **Stop recording** to finish the video, then open a capture to preview or download it. Saved captures stay on the active desktop until you or the harness remove them, or until you release the sandbox. Download any you need before choosing **Pause**. Checkpointing preserves workspace files and native conversation state. A released sandbox loses its browser profile, open programs and captures.

For a benchmark, ask the harness to copy the screenshots you want to keep into a workspace folder. The capture tool returns a sandbox file path for each saved screenshot or finished recording. The harness can use its regular file tools to organize them. Screen inspections leave no file behind.

Available disk space depends on the sandbox host. If you run out of space while recording, the last clip may be incomplete. After a handoff, Computer joins the recorded clips into one MP4. If the join fails, you can download the clips separately.

## Test the runner without a model

From the repository root, with Docker, Git, curl and npm installed, run the following command.

```sh
npm run test:computer
```

The build downloads the image dependencies and a pinned [Playwright Docker seccomp profile](https://playwright.dev/docs/docker). The test runs without network access in a disposable runner. It uses real Chromium, Mousepad, MCP and desktop streaming to check editing, exclusive control, cancellation, capture and reset. Look for zero failures and zero skipped tests.

## Run with Moyai

- The Moyai image sets `MOYAI_COMPUTER_ENABLED=true` for the runner. Set it to `false` to disable Computer. Ordinary chat and tool discovery start no display.
- Run the runner as its non-root image user. Allow Chromium’s user namespace sandbox. The Docker test shows the required profile. Keep the runner private and allow WebSocket upgrades on the existing Moyai API route. No VNC or browser debugging port is needed.
- Use the same session signing secret across replicas. Use `MOYAI_AUTH_PROXY_SECRET` in proxy mode or `MOYAI_SESSION_SECRET` for gateway login, OIDC and Temporal development. The key must be at least 32 characters. Single-process development uses an ephemeral key.
- Computer is available on interactive turns for enabled harnesses whose ACP adapters support HTTP MCP. Bot chats and unattended runs do not receive it. If the button is missing, check the selected harness, active sandbox, runner image and signing configuration.
