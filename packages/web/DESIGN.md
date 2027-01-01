# Moyai interface

Start with the task someone came to do. On Home, that is writing a prompt. In a session, it is reading the answer or deciding whether to allow an action. In Settings, it is finding the right scope and changing one thing.

## Rules for every change

These hold on every surface. A person or an agent building UI here follows them without being asked, and a reviewer checks them.

1. **Sizes come from the scales.** Text, weight, spacing, radius, control height and duration are tokens from the [scales](ui/DESIGN.md#scales), and colors are `--ui-*` tokens. `npm run test -w @moyai/web` fails when a stylesheet gains an off-scale value.
2. **Reuse before you write.** Take headings, fields, rows, dialogs, empty states and errors from [ManagementUI](src/components/ManagementUI.tsx) and buttons, inputs and badges from [ui/components](ui/components/ui). If a pattern is missing, add it there once. Do not restyle a shared component from a page's stylesheet.
3. **One heading ladder.** A page title is 20px semibold and appears once. A section title is 14px semibold. A description is 13px muted and at most about 64 characters wide. Nothing else is a heading.
4. **Every control has every state.** Rest, hover, focus-visible, pressed, disabled and, where it applies, selected and loading. A disabled button is `--ui-secondary` with muted text, never a dimmed primary. Hover and selection never change a font weight, so nothing shifts.
5. **Things line up.** Content on one surface shares a left edge and a column width. Controls in one row share a height and a baseline. Numbers that change or sit in a column use tabular figures.
6. **Targets are big enough.** 28px or more for an icon button with a pointer and 44px on touch, reaching past the glyph when it is smaller. Icon-only buttons have a tooltip and an `aria-label`.
7. **Waiting is quiet, then clear.** Show nothing for the first 200ms, then a spinner or a skeleton the size of what is coming, kept for at least 300ms so it does not flash. A button that started something keeps its label and shows progress in place.
8. **Empty, failed and locked states are designed.** Empty is one muted sentence and one action, compact when it sits inside a form. A failure is shown once, beside what failed, with a way to retry. A setting someone else controls stays visible and says who controls it.
9. **State never rides on color alone.** Pair it with a word or an icon, and use the same words everywhere: Working, Needs you, Failed, Ready.
10. **Look at it before calling it done.** Open the real app in dark and light at 1440 by 900 and at a phone width, with real content: a long name, an empty list, a failure. Attach the screenshots to the pull request.

## Layout

Use the [shared navigation](src/components/Sidebar.tsx) and [theme](ui/theme.css), and follow the [visual direction](ui/DESIGN.md). A 56px rail holds destinations, with appearance directly above Settings. The adjacent `SidebarPane` holds sessions or settings. Reuse its header, collapse button and `sidebar-link` rows. Each list can collapse independently. Use a book for Skills and a gear for Settings.

| Surface | Width and alignment | Main action |
| --- | --- | --- |
| Home | Center the 760px composer in the remaining workspace | Send a prompt |
| Conversation | Center the transcript and composer on the same 46rem (736px) column. The details card floats 12px from the top right; on wide screens the column stays clear of it | Reply, stop, or resolve a pending request |
| Library | Center a column up to 1040px wide | Put the create action opposite the page title |
| Automations | One column up to 1040px wide; a row opens a 760px page. Who runs it sits under the name and the next run under the schedule, so a row scans as three things | See what ran and what needs attention |
| Artifacts | Sections and people in a `SidebarPane`, then a `clamp(290px, 28vw, 400px)` list, then the page. One column at 900px and below | Preview a page without leaving the list |
| Settings | Keep navigation flush with the rail. One left-aligned 720px column on every page; only data-heavy pages (Usage, the roles matrix) use `settings-content-wide`. See [Settings](#settings) | Change one setting in its row, then Save in that group |

At 720px and below, move navigation into the drawer. Adapt each panel to its available width with container queries. Keep touch targets at least 44px high on small screens. Let long names wrap where they affect a decision.

### Phone

[mobile.css](src/mobile.css) holds the phone layout in one 720px media query, and `usePhone` covers the few places that need different controls. Keep the colors, radii and hairlines, but do not carry over desktop density: use 16px text, 13–14px details, 48px rows and 24px gutters. Show fewer things rather than smaller ones.

- Each page has one top row: the menu button, its title, then its main action. There is no bottom tab bar.
- The drawer is one column: search, destinations, then sessions on one line each. The group names the state, so a row adds only a dot, a word or a short time. Hold a row for its actions.
- Home shows up to two sessions that need the user and a count of running ones. Its message box stays full size at the bottom.
- In a session the composer rests on one line until tapped. The details card is the only top bar button and opens Files, Computer, pull requests and artifacts.
- The + button holds files, skills, connectors and, on Home, bots. Pickers and dialogs rise from the bottom edge.
- A finger on a control tints it with 8% of the text color on the next frame, before the tap's result is ready. Inside a list that scrolls it waits 40 ms first, so most scrolls do not flash a row. [press.ts](src/press.ts) does this for every button, link, summary and menu item; add `data-pressable` to anything else that opens on a tap, and `data-press-parent` to a control inside it that only repeats it, such as a card's title. Do not style `:active` for touch: the browser applies it too late to be seen.

## Session chrome

- The top bar is 52px: the title (with a muted parent crumb) on the left, three icon toggles on the right: details, files and diff, Computer. Toggles are 28px, icon-only, with a tooltip and `aria-pressed`.
- Session state lives in the details card, not the top bar. Group rows into sections separated by hairlines: sandbox (Computer, Files, Pause), Git (branch, pull request, changes), then child sessions with their harness logo and status. Rows are 32px, icon then label then a muted trailing value.
- Files and Computer open as a docked panel on the right with a hairline left border and a compact 44px toolbar of small tabs and icon buttons. Opening a panel hides the details card. The diff uses sticky file rows, 12px mono code on 20px lines, a tinted hunk bar and a 2px add/remove edge.

- A session’s pull requests, on GitHub or GitLab, open as a docked panel too. The server reads and changes them through the Git provider, so a new host only implements its ChangeFacet. Overview answers three questions in one line each, checks, review bots and approval, then shows the images. The description stays collapsed and the file list lives in Files. Files shows one diff at a time, with a file tree once the panel is wide. Show a check or review that could not be read as unavailable, never as passed. A footer holds the merge verdict with Close and Merge. Each opens an inline card in place of the footer, like GitHub’s merge box: the pull request’s name and title, its branches and size, the ready-for-review line, the merge method as a segmented control and the commit title, with Cancel and an explicit confirm button. Ready for review means checks and review bots passed on the latest commit and nobody has approved yet. It informs, and only GitHub’s own rules disable Merge.

## Color and type

- Use `--ui-canvas` for the workspace, `--ui-subtle` for the side pane and `--ui-secondary` for inputs. Leave space between groups. Keep shadows for floating controls.
- Give hover and selection distinct tones with `--ui-hover` and `--ui-selection`. Reserve blue for focus, links, active icons and mentions. Pair semantic color with a word, icon or diff sign.
- Use Geist for text and Geist Mono for code, commands and paths. Use 14px for titles, messages and controls, 13px for descriptions, 12px for bylines and counts, 11px for section labels and row times. Use sentence case.
- Use an 8px control radius, 8–12px between related controls and 24–32px between sections. The shared gutter scales with the viewport. Every step is in the [scales](ui/DESIGN.md#scales).

## Build a page

Start from [Skills](src/components/Skills.tsx) for a collection and [Settings](src/components/Settings.tsx) for a form. Reuse [ManagementUI](src/components/ManagementUI.tsx) for headings, search, fields, dialogs, empty states and errors.

1. Put the primary action in `PanelHeader`. Add a label only when it resolves ambiguity. Account, Team and Organization clarify who is affected by a setting.
2. Show frequently used setup actions in the first viewport. Keep account linking separate from automation triggers. Show admin controls only to admins.
3. Use `SearchSelect` for choices that can grow. Keep short action menus direct. Support typing, arrow keys, Enter and Escape. Return focus when a dialog closes.
4. Show progress at the action, preserve input after failures and offer a recovery path. Confirm destructive changes and name the item affected.

## Settings

Every settings page is the same column, header and rows. Copy [NotificationSettings](src/components/NotificationSettings.tsx) for switches and [GatewayOptionsCard](src/components/GatewayOptionsCard.tsx) for a saved form.

- **Column.** 720px, left aligned, 32px (`--ui-space-9`) between sections. No breadcrumb: the sidebar and the title name the page.
- **Header.** `PanelHeader` with the page title at `--ui-text-xl` semibold and at most one muted line at `--ui-text-md`.
- **Heading ladder.** Section title (`PanelHeader as="h2"`) at `--ui-text-md` semibold, description at `--ui-text-sm` muted, 64ch at most. Nothing in between: no 15px or 17px headings.
- **Group.** A section is its header, then one `SettingsGroup`: a hairline box (`--ui-radius-lg`, no fill) with hairlines between rows.
- **Row.** `SettingRow` has a label and an optional one-line description on the left and exactly one control on the right: a `SettingSwitch` for a boolean, a 240px select (320px with `wide` for model names), a text input up to 360px, a button or a read-only value. Pass `stacked` when the control needs the width (textarea, URL, tag list). Lists of saved things (presets, secrets, targets) are rows too, with their actions on the right.
- **Save.** Where a group saves explicitly, use `SaveButton` in the group footer, right aligned and always labelled "Save": primary with unsaved changes, secondary without. Quiet actions such as "Reset to defaults" are ghost buttons to its left, and the saved message sits at the far left. Switches that save on their own need no footer.
- **Empty.** Inside a form use `SettingsEmpty`: one muted sentence and the action, inside the group, no icon.
- **Disabled.** A disabled button is `--ui-secondary` with muted text, never a dimmed primary.

## Bot portraits

Use [BotAvatar](src/components/BotAvatar.tsx) anywhere a bot appears. Use upright tactile enamel e-ink portraits on a shared square grid with transparent backgrounds. Give each a distinct silhouette that reads at 32px. Use 64px for the preview. Start custom bots with the Moyai rock. Show the selected portrait beside the name, with the built-in choices and color swatches below. Choose Original to restore the untinted preset. Keep task settings separate.

## Bot chat

A bot is a teammate with one job. Use four words everywhere: bot, outcome, automation and session. The left bar lists bots, with the selected bot's sessions under them. A bot and its work never appear in the personal session list. When a bot needs someone, its row and the Bots icon say so. The three dots on a row hold its everyday actions, one step each. Everything else stays in Settings.

Each message from the bot carries its portrait, name and time, and a label marks each new day. Scheduled runs have no prompt in the chat, so without these their replies read as one.

Setup asks only what a person has to choose: name, avatar, access, tools and privacy. The bot works out its job, summary, outcome and schedule from the first message. Settings are edited where they are shown.

The outcome opens beside the chat only when asked for, and takes the chat's place where there is no room for both. Lead with the number, then its history. Read it only from recorded values and never call more of it better. Leave out empty sections, such as Archived with nothing in it.

## Chat

Keep the prompt and response readable during long runs. Group tool outcomes in closed disclosures, and fold them into one "Worked for" row once the turn has an answer. Show the reasoning count only when reported. Keep arguments, raw results and token accounting out of the transcript. Put proposed changes and commands in the approval request so the user can review them before acting.

Talk is a voice for the session, so it adds no second transcript. A top bar toggle starts the call and turns accent while it is up. On Home a large blue orb takes the heading's place, and in a session a small one sits above the composer so the transcript stays in view. On a phone the orb is at the middle of the screen on both. In a session it takes the transcript's place until the call ends, and goes back above the composer while an approval is waiting. It is blue and moving from the moment Talk is pressed, before the call is up. The orb moves with whoever is speaking and the words appear under it. Mute and End sit where Send does and look like Stop. What is said becomes an ordinary message, and the answer is read aloud and shown as usual.

The composer microphone is dictation, not a call. While it records, the composer shows only four things: discard, the last few seconds of sound as muted dots and accent bars, stop and the usual send.

Speech gets one large element, plenty of space and slow motion, and otherwise uses the same tokens, sizes and controls as the rest of the interface.

Use `/` for Skills and `@` for connectors. Opening a picker leaves the draft alone. Sending a message is always explicit, including after sign-in.

## Review a change

Compare light and dark at a laptop width and a phone width. Navigate by keyboard, collapse and restore both sidebars, try a long name, and check loading, empty, failure and retry states. Verify user and admin views separately. Check a long tool run, an interrupted turn and a pending approval. The answer and the next action should stay easy to find.
