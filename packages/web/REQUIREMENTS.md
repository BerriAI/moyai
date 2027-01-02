# Web UI requirements

Concise, testable expectations for the web UI so behavior does not regress.
Keep this in sync with changes; most items are covered by tests in `test/` and `src/*.test.ts`.

## Session sidebar

- Sessions group by day (Today, Yesterday, then dates), newest first within a group.
- A row's time is the last user message time, falling back to creation time; background activity must not reorder history.
- Child sessions nest under their listed parent; orphaned children stay top-level. Grandchildren flatten into the nearest top-level ancestor's group, one indent deep.
- A child group starts collapsed behind a toggle that counts its sessions and says how many are working, need the user or are blocked. It opens when the user toggles it or opens a session inside it, and never on its own because work inside changed state.
- Within each section and project, two or more runs of one automation collect in a group headed by the automation's name, placed where its newest run sits. Groups start closed in Recent, Archive and projects, and open under Pinned, Needs you and Working; opening one of its sessions opens the group. Search results are not grouped.
- A closed section shows its count and draws none of its rows. The Archive starts closed, so its rows are first drawn when it is opened.
- Opening or closing a section (Pinned, Needs you, Working, Recent, Archive), a project, a child or related group, or an automation group by hand is remembered per browser: it holds when the sidebar closes and reopens, when the list remounts, after a reload, and in other tabs. Only choices made by hand are saved, the most recent 300 of them; anything never toggled keeps its default.
- Opening a session inside a closed project or group reveals it, and a project chosen by the filter reveals its section, for as long as the page stays open. One closed by hand around the open session stays closed until a different session opens inside it. Search results keep their own choice, so a closed Recent cannot hide them.
- A list update costs time in proportion to the number of sessions, not to its square, and a row's title and times are worked out again only for a session that changed. With no filter applied, the list regroups for a new list, minute, open session or unread update, not each time the page around it renders, such as while a reply streams or a key is typed on Home. A relative time ("4 days ago") is formatted only for a row that is drawn.
- Each row shows its source (Moyai, Slack, Child), status, and time. Quiet statuses (idle, paused) are visually hidden but announced to screen readers.
- Slack markup (`Slack · `, `*name* [time]`) stays out of titles; an automatic title is not repeated as the preview.
- Live streams come back without waiting: when the page returns to the front, is restored, or the network returns, a stream that dropped, was refused, was closed by the browser, or has been trying to connect for more than 10 seconds reconnects at once, and the session stream resumes after the last event it received, so no event is shown twice or skipped. A stream whose server heartbeats stop for more than 35 seconds is replaced even if the browser reported no error; a page that was put aside first gets a moment to receive what it missed, so a healthy stream is kept.
- The list follows the server live without downloading it again and again. The list stream names the rows that changed and only those are fetched. A session that appears is named too: its row is fetched and placed among the person's own sessions, newest first. One that goes away is dropped without a request. A project, goal or timer change, and every new connection load the whole list. An unchanged whole list comes back as a 304, a whole-list refresh the stream asks for goes out after one that is still out (so it costs a 304, not a second download beside the first), and a row refresh waits for it so it never lands under older rows. No request is waited for longer than 30 seconds. While the list stream is open, the events of a session the person owns do not reload the list; those of a session a teammate shared, and all of them without the stream, load the whole list.

## Pinned sessions

- Every session row has a pin toggle; the state persists server-side (`PATCH /api/sessions/:id`) and survives reloads.
- Pinned sessions render in a "Pinned" group above folders and day groups, outside child nesting; a pinned session's children still nest under it.
- Unpinning returns the session to its day group.
- The pin button is hover-revealed like the row actions menu, but stays visible and accent-colored while pinned (`aria-pressed="true"`).
- The toggle applies optimistically and rolls back with an error toast if the request fails.

## Clearing Needs you

- Every session in Needs you has an "Acknowledge" checkmark: beside the pin in the sidebar, hover-revealed the same way, and on its board card. It clears the agent's ask without marking the session done, so the session returns to Working, Open PRs, Finished, its pin, its project or Recent.
- On a family head it clears every session in the family that needs the user.
- It clears only the ask on screen, so one the agent has since replaced stays in Needs you.
- The next time the agent asks, the session returns to Needs you.

## Board

- A column draws its first 16 cards and adds more as the reader scrolls toward the last one drawn. Its count is of every card, drawn or not, and a screen reader is told how many are still to come. Search looks through every card. A browser without IntersectionObserver draws them all.
- A card's actions menu is built the first time it is opened. Enter, Space and the down arrow open it on its first item, and closing it returns focus to its button.
- A list update redraws only the cards whose session changed.

## Search

- Search matches the session title and last user message; Enter opens the first result.
- Results stay flat — no day groups, no Pinned group, no child nesting — so the visible order matches the ranked order Enter uses.
- On mobile, Escape clears an active search before closing the sidebar.

## Deleting sessions

- Delete always confirms first, naming the session in the dialog.
- The dialog cannot be dismissed while the deletion is in flight.

## Mobile and accessibility

- The sidebar opens as a modal dialog on small screens.
- On small screens the closed menu draws no session rows. Opening it draws the first screenful at once and the rest right after.
- Opening or closing the menu on a small screen leaves the page behind it alone: the app around the menu does not render again and the page's elements are not restyled, however long the transcript is.
- Nothing behind the open menu can be tapped, including alerts that float over the page. A tap outside the menu closes it.
- A dialog or an actions menu that opens over a page leaves that page alone in the same way: the page's elements are not restyled as it opens or closes, however long the conversation is. The page behind still cannot be clicked, hovered or scrolled, stays hidden from assistive technology, and a press outside a menu closes it.
- Row controls meet a 44px touch target on coarse pointers or small screens.
- A button, link, summary, menu item or board card shows a pressed tint on the frame after a finger lands on it, without waiting for the finger to lift or for the result. Inside a list that can scroll it waits 40 ms, a touch that becomes a scroll in that time never shows it, and one that becomes a scroll later clears it at once. A quick tap keeps the tint for at least 100 ms. A mouse keeps hover.
- Opening or closing the details card over a long conversation changes only the card: the workspace around it keeps its own position, so the conversation under it is not painted again from scratch.
- A touch or pen opens a menu when it lifts from the menu's button, not when it lands, so a scroll or a swipe between Board columns that starts on the button scrolls and opens nothing. A mouse still opens it on the press, and Enter, Space and the down arrow still open it from the keyboard.
- Row buttons carry explicit `aria-label`s including the session title; the selected session is marked with `aria-current="page"`.

## Loading the app

- The page shows the loading screen as soon as its stylesheet arrives, before the app's script has downloaded. It is the same screen the app shows while it checks the account.
- The sign-in settings and the account are requested while the app's script downloads. Once that script has downloaded, so that they never slow it, Home requests the session list and a session link requests its session. A link with a fragment and every other page request neither early.
- An answer fetched this early is used once, only if it succeeded and was requested under 30 seconds ago. A refusal or failure is asked again by the app, so sign-in, SSO redirects and session expiry behave as they do for a request made late. Showing the sign-in, setup or error screen, or leaving the page, discards the rest. An answer that is discarded, refused or too old has its download cancelled, so it does not keep a connection. The address `/sessions/stream` is not a session and opens Home.
- A session link opened on a phone asks for the session list only once that session has arrived or failed, the menu is opened, the reader goes elsewhere, the screen becomes wide, or 30 seconds have passed. The menu is closed until then, and the list would otherwise share the connection with the session.
- The first session list to arrive is shown. A refresh the session stream asks for while that list is still loading runs after it, not alongside it, or after 10 seconds if the list has not arrived.

## Videos in a conversation

- A video shared in the conversation downloads nothing until it is within a screen of the view, so videos far up in the history do not load when the session opens.
- A video that takes its real height once it loads does not move a view resting on the latest message, nor the place of a reader who has scrolled up, including when its size arrived while the conversation was hidden.
- A view resting on the latest message keeps following it when the page grows under it. The reader counts as having scrolled up only once the view has moved up from where it rested.

## Opening a session

- The composer can be written in as soon as it is drawn. Where skills are on, the mention editor is fetched while the session loads. If it is still on its way, a plain box of the same height takes the words, and the editor takes them over when it arrives. If the box was being typed in, typing carries on at the same caret or selection, a `/` or `@` just written opens its picker, and an IME composition in progress is finished in the box first. Drawing a long history does not hold the editor back.
- A long conversation draws its latest messages first, then the earlier history in steps that do not block touches or typing.
- Those steps start small and double while the page lays each one out in time, up to 24 rows, and shrink after a slow one, so a long conversation is not drawn again once for every six rows. History that lands above what is drawn while the conversation is open, such as a Slack thread once it is read, arrives in the same steps.
- Opening a conversation downloads only its latest events. The earlier ones follow in pages once those are drawn, newest first, and join the same steps. Until they have all arrived, changed files and pages list only what has loaded.
- Leaving stops the download. Only a conversation whose whole history arrived is kept for reopening without a reload.
- History arriving above keeps the view at the latest message, or at the reader's place once they have scrolled up. The place is kept when the page around the conversation moves it in the meantime.
- A scroll counts from the moment it happens, not from when the browser reports it: history or a streamed word drawn in between never pulls a reader who scrolled up back to the latest message, and the line they were reading stays on the same pixel while history arrives.
- A reader at the latest message stays there when the composer grows or the keyboard takes room from the conversation, and is not offered a way back to it.
- A session's row asks for its session ahead of the click that opens it, one session at a time: a mouse as it presses, a finger as it lifts from a tap. A touch that scrolls or holds asks for nothing, and a request no click follows within two seconds is stopped. Up to two conversations are kept for the way back, each up to about eight million characters, and opening one never pushes its own kept copy out.
- A finished turn's steps, a group of tool calls and a tool call's output are each drawn when their row is first opened, and stay as they were left after that. Until then they are not in the page, so the browser's find does not reach them. A long turn shows its first steps with the tap and the rest right after.
- A running turn keeps its steps in view, its current step says what it is doing, and an opened step follows its live output.
- A finished reply or Slack message is parsed once. Opening its conversation again draws it without parsing, until about a million characters of newer ones have taken its place.
- Once the Markdown renderer has arrived after a page load, its parser is warmed up with short samples while the page is idle, so the first conversation opened does not wait for it. No sample is parsed within a second of a touch, a key or a scroll.
- Going back to one of a person's own conversations that is still remembered draws it at once, from the transcript kept and the state its menu row shows, and the server's answer then corrects it. A session waiting on an approval or opened from a link to one, a Slack conversation, a bot chat and a session someone else shared wait for that answer. A harness, model or profile picked before the answer stands, and until then a message or a saved task that is started names no model the person did not pick.
- A session started from Slack that was opened before draws its Slack messages with the rest of the conversation. Its thread is read again each time, and the conversation is drawn again only when that read found a change. The five threads opened most recently are kept, until Slack is linked or unlinked.
- A person mentioned in a reply is named from the open Slack thread when the thread names them. Only someone it leaves out is asked for, once the thread's first page has arrived or failed.

## Scrolling a conversation

- Scrolling up from the latest message stops the view following new output at once and shows a "Jump to latest message" button, so a reply that is still arriving does not pull the reader back. Following resumes, and the button goes, when the reader reaches the end again, taps the button or sends a message.

## A reply that is streaming

- Only the unfinished end of a reply is parsed when more of it arrives. Blocks that are complete keep their drawn form.
- What is on screen always equals the text so far parsed once: across open code fences, tables and lists, and once a link or footnote definition arrives. The finished reply is one parsed text.
- Rows above the reply are not drawn again as it grows.
- Typing in the message box and a reply arriving do not restyle the conversation already on screen, however long it is.
- Draws are spaced by what the last one cost, a quarter of a second at most, so a long reply on a slow phone leaves about half of the main thread to touches and typing.

## Sending a message

- A message sent in a session of one's own shows in the conversation and leaves the composer on the tap, before the server answers. Attached files are uploaded first.
- The recorded message takes the shown one's place without a second copy, whichever of the recorded message and the server's answer comes first. It is known by the run the server names, never by its words, so the same words can be sent twice.
- A send that fails takes the message out of the conversation and puts its words and files back in the composer, ahead of anything written since, with the error shown.
- A message sent while a turn is running shows the same way, and is then queued or steered in as before.
- Home, a command such as `!model`, a dictated Send and a teammate's shared session keep their words in the composer until the server has answered.

## Redrawing

- Typing does not redraw the conversation, and a streamed reply does not redraw the session list.
- Reading the session list, the open session, profiles, speech availability or a Slack thread again and getting the same answer redraws nothing. This covers a return to the tab and a window focus.
- A handler given to the session list, the conversation or the composer acts on the page as it is on screen when it is called, even if that part has not been redrawn since. One held by a page that is hidden acts as when that page was last shown, so a send still waiting there cannot open its session over the page the person moved to.
- When the open session and its list row both carry a goal, the newer one shows, whichever arrived last. A goal that only the list row carries is taken when that row changes, not when the list changes elsewhere.

## First load

- Home loads without the code for the transcript, the Markdown parser, or the pages behind other tabs (Board, Automations, Artifacts, Skills, MCPs, Agents, Settings and Connections). Each loads when it is first needed.
- The transcript's code is requested when a session is chosen, alongside its events, and ahead of that once Home is idle. A session keeps its loading sketch until both have arrived, so a linked approval or message is there when the session first draws.
- A page that is still loading shows a status line in its place. The open session stays mounted behind it, and the list of sections in Customizations and Settings stays on screen.
- Code fetched ahead of need never reloads the page when its download fails. The reload is left to the moment the code is needed.
- The styles of pages that load later stay in the first stylesheet, in their original order, because pages share rules.

## Session panels

- On a narrow screen a panel (Files, a pull request, an artifact or Computer) covers the chat instead of removing it. Closing the panel shows the transcript where the reader left it, without drawing it again.
- A long diff draws the lines near the screen first and lays the rest out in quiet moments. Its scrollbars do not move as more of it is drawn, and every line can be found, selected and scrolled to sideways.
- A pull request’s overview is drawn before its description. The description follows a moment later, or at once when it is opened first.
- Files asks for a checkout's changes at once when the details card has already read the checkouts, and reads the checkouts again beside it.
- A Computer poll that finds nothing new does not draw the session again.

## Navigation

- The URL is the single source of truth for navigation (active tab, session, and settings section); never mirror route state in React `useState` or hand-roll `window.history` sync.
- Refreshing any page, reloading after a chunk error, or using browser back/forward restores the exact tab, session, or settings section.
- Switching from a session to another tab (such as Skills or Settings) keeps the active session mounted via `React.Activity` so drafts and undo history survive until the user opens a different session.
- Moving between sessions and pages does not check the sign-in again.
- SSO redirects and session-expiry bounces save the full in-app route and restore it after sign-in instead of landing on Home.
- The account is read again on return to the tab, so a role, a team or a saved default changed elsewhere shows without a reload. The same answer draws nothing, an answer asked for before the person saved a change of their own is dropped, and a page with no account asks for none. A login that has ended is noticed then and by any request the server refuses. Signing out is not taken for one.
- OAuth callbacks (`?github=...`, `?slack=...`) normalize to their settings section URL and strip callback query parameters without breaking reload or back navigation.
- All route parsing, formatting, and history navigation go through `src/routing/` backed by `react-router`.

## Settings

- Profile draws without the code for the Usage dashboard and the Administration sections (Session execution, Harnesses, the AI Gateway model list, Cloud access). Each is its own chunk, fetched when its section is first opened.
- Once the signed-in page is idle it fetches the Settings code, and open Settings fetches those sections the account can open. A section whose code is already there draws in the same step as the tap, with no loading line.
- Switching to a section whose code has not arrived says so inside the Settings frame: the section list and the page title stay. Settings opened straight on Usage, Session execution or Harnesses waits for that code behind the loading line already showing and draws once. A link to a section the account may not open lands on Profile without waiting for that section's code.
- Code fetched ahead of need never reloads the page when the fetch fails. Opening that page later reloads once, as for any missing chunk.
- Home on a phone builds its session rows when the session list changes, not each time the app draws. It stays mounted behind Settings and Customizations, where each letter typed in a search box draws the app again.

## Speed on this device

- Settings, Profile shows how long this browser took to load, to open each session (split into the request leaving, the network, parsing and drawing, with the payload size and the count of events it opened with), to open the menu and to show a sent message, since the page loaded. It can be copied.
- It also lists each input and each task that held the page for more than 200 ms, with what the person was doing.
- The most recent 40 things the person did and the most recent 40 slow inputs and tasks stay in the page's memory. Nothing is sent anywhere.
- A timing holds numbers and fixed words only: no message text, titles, names, emails or ids.
- A timing that spans the page being in the background is dropped. What a browser cannot measure is listed as not measured and left out, never shown as zero.
- Asking for the open session again, as switching tabs does, is not counted as opening it.

## Connecting an MCP client

- `/connect/mcp` shows the app's name and the address it returns to, and nothing is granted until the person chooses Allow access. Cancel returns to the app with a refusal.
- The request survives a sign-in redirect in the same tab for ten minutes, then the page opens Moyai as usual.
- The page refuses to work inside a frame, and an incomplete link says so instead of opening Moyai.
- Admins list the HTTPS callbacks of hosted MCP apps under Settings → Security & privacy, one per line. Apps on a person’s own computer and the AI gateway need no entry.
- Settings → Connections lists Connected apps only when there is one or when loading them failed. Disconnect asks for confirmation and names the app. A paused approval says so in place of its date, and can still be disconnected.

## Talk and dictation

- Nothing has to be configured: the models come from the gateway's own list. An admin can name either one under Settings, AI Gateway, and clearing the field goes back to the one found.
- When the gateway has no model for a control, pressing it starts nothing and says a model is needed. Members are told to ask an admin. Admins get a link to the setting.
- One microphone at a time: starting a call discards a recording, and the composer microphone is replaced by Mute and End during a call.
- Discard drops a recording at any point, including while its words are being written, but not once they are being sent. A dictated Send that the composer would refuse, or that fails, leaves the words in the composer. A recording that ends by itself, from an unplugged microphone or at its length limit, still becomes words.
- The Talk button sits at the top right of Home and of a person's own session. Bot chats and shared sessions have none. The desktop app has no speech controls until it grants the microphone.
- A call started on Home continues only in the session its own first request starts. Opening any other session, or leaving for another page such as Settings, ends it and releases the microphone.
- Safari, and every browser on an iPhone, forgets that the microphone was allowed soon after it is released, and asks again. There the page keeps the microphone between a call or recording and the next, silenced and feeding nothing, so a person is asked once per visit. It is released when the page is hidden, and other browsers release it at once.
- While a call is up the orb shows Connecting, Listening, Speaking, Working on it, Muted or Microphone is off, with the words being spoken under it. Mute and End take the microphone's place in the composer.
- A spoken request is sent as the person's message through the usual route and shows in the transcript. "Stop" interrupts the running turn, and the voice says it stopped when the stopped turn arrives, never on its own guess.
- Every turn that ends during a call is spoken once and in order, whether it was asked aloud or typed, including one that ends while the call is connecting. Turns from before the call are not read out.
- A refused microphone does not end a call: answers are still read aloud. A call that fails to start or drops says why where the orb was.
- The composer microphone records with a moving waveform. Discard drops the recording, Stop puts the words in the composer after any draft, and Send sends them unless a draft is already there.

## Bots and automations

- Bots opens the last bot talked to. When the session list already holds that chat it opens at once: it does not wait for the bot list, ask for the chat or read the session list again. A chat the list does not hold is still asked for.
- A person's chat with a bot carries the bot's name. A chat opened without asking for it asks once it knows its bot was renamed, unless its title was edited by hand.
- A bot that was archived or removed stops being where Bots opens once its old chat has shown that.
- Choosing a bot in the left bar opens a chat the session list holds the same way.
- The Bots page, the left bar and an open bot chat share one read of the bot list, and each shows what was last read while it reads again. A list read in the last ten seconds is not read again only because another of them came on screen. Changing a bot, a turn ending and opening a bot's settings read it at once.
- An outcome's page shows what was last read, by itself or by the outcome beside the chat, while it reads again. A deleted outcome is not shown again from what was read before.
- A bot chat calls its bot gone only on the word of a list it read itself. A list read before the chat opened, one already on its way then, and a read that failed do not count.
- The Automations list writes its times in the viewer's time zone, read once for the page, and its rows share their date formatters.

## Third-party plugin panels

[docs/plugin-security.md](../../docs/plugin-security.md) is the standard. These are the parts the web app holds.

- The app reads `/api/plugin-panels` when it opens and again every time the window gets focus, and registers each listed panel. A session already on screen shows a panel as soon as it is listed, and closes and drops it as soon as it is not. A read that fails drops every panel until one succeeds. A panel whose listing did not change keeps its frame across a read. The server lists a panel only when a plugin domain is set and an admin approved the plugin's slot, so with neither there is no row and no frame. If the list cannot be read, nothing is registered.
- A third-party panel registers on the `session.sidePanel` slot with a title and gets a row with that title in the session details card, on desktop and phone. The top bar gains no button. It is drawn in a frame whose `sandbox` is exactly `allow-scripts`.
- The frame loads the panel's page from the plugin's own origin. A page on Moyai's origin is not framed and the panel says so. HTTPS is required, except for a local plugin host at `http://localhost` or `http://127.0.0.1`. Nothing about the session or the person is in the address.
- The frame cannot read Moyai's page, cookies or storage, and the plugin origin's policy lets it load only its own files and refuses fetch, XHR, WebSocket, beacons and forms. It cannot block WebRTC, so the data an admin approved is the real boundary. `e2e/plugin-frame.test.mjs` tries each of these in a real browser.
- A plugin receives data only for a permission its manifest asks for and an admin approved. `session.read.meta` gives the open session's ID, title, status, harness and model. A permission Moyai does not define grants nothing, and each permission copies named fields, so nothing else on the session can reach a plugin.
- The app and the frame check each other before talking: the app answers only its own frame with an opaque origin, and the frame answers only the app that framed it. Data travels on a channel handed once to the first page in the frame. A page the frame opens later gets no channel, and the channel closes when the frame loads again.
- The toolbar around the frame is Moyai's: the panel's title, a Sandboxed label that says what the plugin can read, expand and close.
