# Take control of the sandbox desktop

Start a chat with **Codex** or **Claude Code** using the Moyai image for the sandbox runner. The harness and the **Computer** panel share one Linux desktop inside the sandbox. They cannot control your local desktop through this feature.

## Use a Claude or ChatGPT subscription

Open **Computer** in a trusted personal workspace. Once the desktop starts, choose **Claude via Claude Code** or **ChatGPT via Codex**. Sign in with your plan in the CLI and enter prompts in its terminal. The CLI works in the session workspace. Regular Moyai chat continues to use the configured gateway.

The interactive terminal runs as the desktop user and can access workspace files. Only use it with code and processes you trust. The agent's desktop and recording stay paused while you have control. **End session**, closing the panel, or losing the connection closes the temporary desktop and removes its home directory. Save your work in the workspace before disconnecting. Sign in again for each new connection.

### Use a personal login in a Slack DM

This pilot is off by default. Deploy the updated control plane and runner with OpenSandbox or runner binding keys, harness isolation, the Computer panel and direct outbound access for the official Claude Code client. Set `nativeClaudeUserId` in Helm or `MOYAI_NATIVE_CLAUDE_USER_ID` on the server to **one authenticated Moyai user ID**. Use the ID that owns the session. Keep it in private deployment configuration. OpenSandbox automatically provisions a public key for verifying signed native turns. Static runners need the existing runner binding keys. The account needs a verified email, a linked Slack identity with DM tools enabled and Claude Code selected.

1. Send a DM to Moyai. Open the returned session link, then **Computer → Open desktop → Sign in to Claude Code**.
2. Complete the client's own sign-in on the private display with your matching Claude account. Keep login codes out of Slack and chat.
3. When the login window closes, resend the request in the same Slack conversation. For a smoke test, ask for exactly `pong`. Verify the exact Slack message and the same run's `native_claude` status. It requires a matching first-party Max 20× login before and after inference, no API key, positive output tokens and no reported overage. The client reports overage after inference. Disable extra usage in Claude for a hard spending limit.

This mode handles text only and uses Claude Code's default model. The client has no workspace tools, project settings, MCP servers, gateway key or gateway endpoint. Only the CLI owns the account home. The runner keeps the CLI session ID in memory and excludes this home from checkpoints. An unverified run stops without a gateway retry. Shared channels, bots, web turns and scheduled work retain their existing routing.

Use **Clear login** to erase the sandbox login. A different principal, a switch to ordinary chat, a new sandbox or a new writer requires signing in again. Closing the login window leaves the account available only in the current sandbox for the linked owner's DMs.

## Record a demo

Ask for a video in the same message as the task. For example, with your app running in the sandbox, send this prompt.

> Open my app, record a short demo of adding a task and marking it complete, and save the video for me.

Watch the steps in **Computer**. When the harness finishes, open the recording below the desktop to play it or choose **Download** to save the MP4. The video contains the visible sandbox screen without audio. **Stop task** saves the portion recorded so far. If you started the recording yourself, use **Stop recording** to finish it.

## Try a handoff

Send this message in a new chat.

> Use Computer to open the native editor and type “Atlas 37”. Hand control to me so I can change the number. Wait for my confirmation. Then read the editor again, tell me the new number and save a screenshot.

1. When the request appears, choose **Take control**. Wait for **You have control**, click the editor and change the number.
2. Choose **Release control** or press **Ctrl+Shift+Esc**. The request stays open and the harness keeps waiting.
3. Choose **Done, continue**. Check that the reply and screenshot show the number you chose.

Use **Cancel request** to end the request without confirming it. If the browser tab disconnects, reopen the session and take control again. Only one tab can control the desktop at a time. Other viewers disconnect during control.

## Sign in and save results

When the harness asks you to sign in, take control and enter the details in the sandbox browser. Close any password prompts before choosing **I’m signed in**. Keep credentials out of chat.

Computer blocks harness desktop actions and pauses screen capture during a handoff or while you have control. A confirmed handoff resumes recording. Cancelling finishes the existing clip. Anything still visible after you return control can appear in the next observation or recording. The browser and the harness share a sandbox, including its operating system account. Use a trusted workspace and a test account with limited permissions.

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
