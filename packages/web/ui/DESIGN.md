# Moyai visual direction

How the interface should look, precisely enough to rebuild a screen from this page. For layout, page structure and interaction patterns, see [../DESIGN.md](../DESIGN.md). Tokens live in [theme.css](theme.css); change them there, not per component. When a value here and a component disagree, fix the component or update this page in the same change.

## The look in one paragraph

A dense, quiet workspace for watching agents work. Near-black (dark) or white (light) surfaces with a faint cool tint. Regions are split by hairlines, never by fills. Type is small (14px body, 12px detail, 11px labels) and medium weight carries hierarchy, not bold. There is one accent, LiteLLM blue, and it only appears where something is live or actionable. The left side is navigation (rail and Sessions pane). The middle is one narrow reading column. The right side is session state: a floating details card, or a docked Files/diff or Computer panel.

## Principles

1. **Content is the brightest thing on screen.** The user's prompt, the agent's answer and code are full foreground. Chrome is `--ui-muted` until hovered.
2. **Hairlines, not fills.** A pane may sit one step off the canvas at most. Dark borders are alpha white so they work on every surface.
3. **One accent, and it means something.** Blue marks running work, focus, links, the active nav item, the primary Git action and the send button. Never decoration.
4. **State lives on the right.** Sandbox, branch, PR, changes and child sessions go in the details card, not in the top bar or the transcript.
5. **Small and tight, but never cramped.** Rows are 32px, toolbars 44px, the top bar 52px. Touch targets grow to 44px at phone width, where type and spacing follow the [phone rules](../DESIGN.md#phone) instead.
6. **Shadows only on things that float.** Popovers, dialogs and the details card in light mode. Panes, rows and buttons get none.

## Color tokens

| Token | Dark | Light | Use |
| --- | --- | --- | --- |
| `--ui-canvas` | `#0b0c10` | `#fff` | Session canvas, docked panels |
| `--ui-subtle` | `#08090c` | `#f7f8fa` | Rail and Sessions pane |
| `--ui-background` | `#121319` | `#fff` | Raised surfaces: composer, details card, popovers |
| `--ui-secondary` | `#1a1c23` | `#f0f1f5` | User bubble, inputs, preview wells, inline code |
| `--ui-hover` | white 6% | `#eceef3` | Row and icon hover |
| `--ui-selection` | white 10% | `#e4e8f3` | Pressed toggles, active tab, current row |
| `--ui-border` | white 8% | `#e5e7ec` | Every hairline |
| `--ui-foreground` | `#eef0f6` | `#16181d` | Content |
| `--ui-muted` | `#9a9eab` | `#6b7080` | Icons, times, labels, secondary text |
| `--ui-accent` | `#8794ff` | `#0117be` | Running, links, focus, active nav, primary Git action |
| `--ui-primary` | `#3a4cff` | `#0117be` | Filled primary buttons, send button |
| `--ui-success` | `#34d399` | `#047857` | Finished, ready, diff additions |
| `--ui-warning` | `#fbbf24` | `#b45309` | Needs the user: approval, review |
| `--ui-danger` | `#f87171` | `#b91c1c` | Failed, diff deletions |

`#0117be` is the LiteLLM brand blue. Dark mode lifts it to `#8794ff` for text and dots so it passes contrast on near-black, and uses `#3a4cff` for fills. Do not introduce other blues, purples or gradients. The one gradient is the Talk orb, and it is made of these same blues: brand at the top, through primary, to accent.

Status colors always travel with a word or icon. Color alone never carries state.

Plugins can override these tokens at runtime with `ui.theme()`. The tokens it accepts are listed in [Theme tokens](../../../docs/theme-tokens.md); a token added to `theme.css` must be added there or marked as fixed.

## Type

Geist for text, Geist Mono for code, paths, branches and commands. Base is `400 14px/1.5`, letter-spacing `-0.008em`.

| Role | Size / line height | Weight | Color |
| --- | --- | --- | --- |
| Session title (top bar) | 14 / 21 | 500 | foreground; parent crumb muted |
| Message body, user prompt | 14 / 1.65 (bubble 1.6) | 400 | foreground |
| Sidebar row title | 14 / 20 | 500 | foreground |
| Details row label | 13 | 500 | foreground at 84% |
| Byline, status word, counts | 12 / 16 | 400 | muted, tabular numbers |
| Row timestamp | 11 / 16 | 400 | muted, tabular numbers |
| Tabs in docked panels | 12 | 500 | muted; selected is foreground |
| Section labels ("Today", "Child sessions") | 11 | 500, `+0.01em` | muted, sentence case |
| Diff and code blocks | 12 / 20 mono | 400 | foreground |
| Diff hunk header | 11 | 400 | foreground at 50% |

Never bold for emphasis in chrome. Headings inside agent answers may be 600. No uppercase labels.

## Shape and spacing

- Radii: rows, toggles and buttons 8px (`--ui-radius`); docked-panel tabs 6px; rail buttons 10px; details card 14px; composer 16px; user bubble `14px 14px 4px 14px` (the small corner points at the sender); send button, avatars and status dots are circles.
- Spacing scale: 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 24px. Related controls sit 2–8px apart; turns in the transcript 18px apart; sections 24px apart.
- Icons: lucide, 16px in rows and toggles, 14px in docked-panel toolbars, 18px in the rail. Stroke stays default. Icons are muted and take foreground color on hover.

## Layout sizes

| Element | Size |
| --- | --- |
| Rail | 56px wide, 36px buttons, 17px gap |
| Sessions pane | `clamp(218px, 18vw, 272px)`, resizable, 8px side padding |
| Top bar | 52px (`--ui-topbar-height`), padding `0 12px 0 20px` |
| Reading column | 46rem / 736px (`--ui-reading-width`), transcript and composer share it |
| Details card | 280px (`--ui-details-width`), 12px from the top and right edges |
| Files panel | `clamp(380px, 42%, 600px)` |
| Computer panel | `clamp(420px, 50%, 760px)` |
| Docked toolbar | 44px |
| Rows (details card, file list) | 32px |

At 1180px and wider, the reading column reserves room for the details card so it never covers the transcript. Below that the card floats over the transcript with a shadow. At 720px and below it spans the width with 12px margins.

## Regions

### Rail

`--ui-subtle` background. Moyai mark at the top in a rounded tile (brand blue tile with white mark in light mode, white tile with dark mark in dark). Destination icons are muted; the current one gets `--ui-selection` and accent color. Appearance, Settings and the account avatar sit at the bottom. Tooltips use `--ui-primary` fill, 12px medium text.

### Sessions pane

`--ui-subtle` background with a hairline right border. Header row: New session (icon and 14px label), then new folder and collapse icons on the right. Below it, a borderless search row with a leading magnifier.

Groups (Pinned, folders, Recent) use 11px muted labels with a small chevron.

One 26px filter icon sits at the right of the search row, shown only when Recent has something to separate. Its menu narrows Recent by who started a session (Anyone, Me, or Team, which opens a side menu of teammates) and where it lives (Anywhere, Slack, Web app), matching the Slack mark on the row. Pinned sessions and folder contents are left alone. An active filter turns the icon accent and names itself beside it, such as `Mine · Slack`. Search looks through everything, so the filter hides while a search is typed.

Each session row:

1. The title, 14/20 medium (never heavier, whatever the state), one line with ellipsis, and a short relative time (`2m`, `3h`, `5d`, then the date) right-aligned in 11px muted tabular numbers. Every row starts with this line so titles align regardless of source. An unread update shows a 6px accent dot where the time would be. While the row is pointed at, its pin and menu buttons take the time's place.
2. A 12px muted byline below, only when there is something to say: the status as a 6px dot plus the word (`Working` in accent, `Needs approval` in warning, `Failed` in danger), then the source when there is one (who started it, pull requests, Slack mark). A sleeping session with a timer set is not finished: it says `Checks back in 10 minutes`, or the clock time or day when that is further off, in accent like working. A session that is simply ready has no byline and no status word: it is one 32px row. Green is not used here.

The full last message stays in the row tooltip rather than a preview line, so row heights stay uniform.

Child sessions indent under their parent with a hairline guide on the left. Hover is `--ui-hover`. The current row is `--ui-selection` in dark; in light it is white with a 1px `--ui-border` ring, so it reads as lifted off the pane.

### Top bar

52px, no bottom border. Left: muted parent crumb, a separator, then the session title in 14px medium. The title runs up to the toggles before it truncates, and with nothing docked beside the chat it starts on the reading column's left edge. A title that was cut short when it was made from the first prompt shows that prompt's first line instead. Right: three 28px icon-only toggles with tooltips and `aria-pressed`: details, files and diff, Computer. Pressed is `--ui-selection` with foreground icon. A 6px dot on a toggle flags something needing attention (warning or danger). Nothing else goes in the top bar.

### Transcript

One centered 736px column, 20px top padding, 18px between turns.

- **User prompt**: right-aligned bubble, `--ui-secondary`, max 80% of the column, padding `10px 14px`, no border or shadow.
- **Activity**: 13px muted summary per group of steps ("1 read, 2 commands, 2 edits") with a trailing chevron that opens each command and its output. No box.
- **Finished turn**: everything before the answer folds into one 13px muted row, 28px high, "Worked for 2m 14s · 6 steps", with the chevron right after the words. The whole width of the row opens it. The step count is the turn's tool calls and is left out when there were none; a turn with no recorded start is timed from its prompt to its answer. Files and images it shared stay in view. While it runs, the steps stay open under "Working for 12s", and the only accent is the spinner on the current step. A turn that failed or stopped without an answer never folds.
- **Shared thread**: once anyone but the reader speaks, each other speaker gets a 28px picture in a 40px gutter and a 14px name. People are round and use their Slack picture. Moyai is an 8px-radius square, on the same line as its "Worked for" row. The reader's own messages stay on the right.
- **Slack channel**: `#name` in accent on a 14% accent tint, linked to Slack.
- **Agent answer**: plain text on the canvas, no bubble. Inline code on `--ui-secondary` with a 4px radius. Lists keep 6px between items.
- **Response actions**: one row 8px under every finished answer: a 28px copy button, then the time it was sent in 12px muted. Earlier answers show theirs on hover.

### Composer

On `--ui-background`, 1px `--ui-border`, 16px radius, 12px inset (16px on Home), no shadow in either mode. Text and placeholder are 14px on Home and in a session alike; phones use 16px. Bottom row: attach, Skills and Connectors on the left (labels drop to icons when the column is narrow); harness picker with logo, model picker and the send button on the right. Every control in that row is 28px high. Attach is a 28px icon button with the standard hover fill. Send is a 28px circle in `--ui-primary` with a 16px arrow; disabled it is `--ui-selection` with a muted arrow. Focus tints the border 55% toward the accent and adds a 3px accent ring at 14%.

### Details card

Floating, 280px, 14px radius, `--ui-background` at 92% with a 12px backdrop blur. Dark: hairline border, no shadow. Light: no border, `--ui-shadow`. 13px text.

Sections, each with 6px padding and a hairline between them:

1. **Sandbox**: Computer (chevron), Files (chevron), Pause sandbox.
2. **Git**: `repo / branch` (repo muted, branch foreground, ellipsis) with a muted trailing state like `Dirty · ↑2`; Open PR (or Update PR) in accent, the only blue in the card; Changes with a trailing file count.
3. **Child sessions**: an 11px label with a running count, then one row per child: harness logo with an 8px status dot on its corner, title, and a muted trailing status word.

Rows are 32px: 16px muted icon, 10px gap, label, trailing value in 12px muted tabular numbers. Hover `--ui-hover`. The card hides whenever a docked panel opens.

### Docked panels: Files/diff and Computer

Canvas background with a 1px hairline left border; no card, no radius. A 44px toolbar holds small tabs (26px high, 12px medium, 6px radius, selected on `--ui-selection`) and 28px muted icon buttons (expand, close, refresh) on the right. Expanding a panel removes the border and takes the full workspace.

**Files and diff**: a 28px context line (repo and branch in 12px, foreground repo name, refresh on the right). File rows are 32px and sticky while scrolling their hunks: chevron, a status letter chip (`M` warning, `A` success, `D` danger, tinted at low alpha), the path in mono, and `+n −n` counts in 11px mono on the right. Hover adds a 3px inset edge on the left. Diff blocks sit on a faint well (canvas mixed 3% toward foreground), 8px radius, 12/20 mono. Hunk headers are a slightly stronger tint, 11px. Added and removed lines get a 16% tint of success or danger plus a 2px inset edge in the full color; gutter signs take the same color.

**Computer**: the toolbar title in 13px medium, then capture and control icons. The stage runs edge to edge on a faint well; the remote screen is centered with no frame. Recording shows a small danger dot with the word "Recording".

## Motion

Keep it short and functional: 120–160ms ease-out for hover and pressed fills, 180ms for panels sliding in. No bounce, no animated gradients. Respect `prefers-reduced-motion`.

## LiteLLM touches

The brand shows up through restraint, not decoration:

- LiteLLM blue is the single accent and the primary fill.
- The Moyai mark in the rail uses the brand blue tile in light mode.
- Dark mode is tinted cool (blue-black), never neutral gray or warm.
- Harness logos (Claude Code, Codex, Hermes) appear wherever an agent is named, in rows, the details card and the harness picker.

## Avoid

- Filled panels or cards to group things. Use a hairline or space.
- Borders darker than `#d0d0d8` in light mode, or opaque gray borders in dark mode.
- Bold chrome text, uppercase labels, or more than one accent hue on a screen.
- Bordered text buttons in the top bar. Session actions belong in the details card.
- Shadows on static cards, buttons or list rows.
- Large type. Nothing in the session view is above 14px except headings inside an agent's answer (16px for h1 and h2, 14px below that, all 600, 20px above and 8px below). The Home heading is the one 28px line in the app.
- Decorating empty space. An empty state is one short muted sentence and one action.

## Review a change against this doc

Check light and dark at 1440×900 in three states: details card open, Files/diff open with a file expanded, Computer open. Then check 1024px and a phone width.

- Measure: top bar 52px, rows 32px, toolbars 44px, column 736px, card 280px.
- Type: nothing in chrome above 14px; times and counts 12px tabular.
- Color: blue appears only on running state, links, focus, the active nav item, Open PR and send. Every status color has a word or icon next to it.
- Borders are barely visible, and the brightest things on screen are the user's content, status dots and the primary action.
