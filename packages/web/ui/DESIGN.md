# Moyai visual direction

How the interface should look. For layout, page structure and interaction patterns, see [../DESIGN.md](../DESIGN.md). Tokens live in [theme.css](theme.css); change them there, not per component.

The target is a quiet, dense workspace: near-black (dark) or white (light) surfaces with a cool tint, hairline borders instead of filled panels, one accent in LiteLLM blue, and content that carries the hierarchy. Chrome should recede until you look for it. The left side keeps the rail and Sessions pane; the right side is a floating details card plus docked Files and Computer panels.

## Principles

- Separate regions with hairline borders and whitespace, not background fills. A pane may sit one step off the canvas at most.
- One accent (blue) and it means something: focus, links, unread, active. Everything else is neutral or a semantic status color paired with a word.
- Prefer medium weight and muted color over bold and black for hierarchy. Reserve true foreground for the content someone came to read.
- No shadow on anything that doesn't float. Popovers, dialogs and drag previews get `--ui-shadow`; cards and panes get a border.

## Surfaces

| Surface | Token | Target feel |
| --- | --- | --- |
| Workspace canvas | `--ui-canvas` | White in light mode; cool near-black (`#0b0c10`) in dark |
| Side panes, rail | `--ui-subtle` | One step off the canvas: `#f7f8fa` light, darker than the canvas in dark |
| Raised surfaces (composer, popovers, details card) | `--ui-background` | White in light with `--ui-shadow`; one step lighter than the canvas in dark, border only |
| Inputs, bubbles, preview wells | `--ui-secondary` | A soft cool fill, no border needed inside it |
| Borders | `--ui-border` | Hairline. In dark mode it is white at 8% alpha so it works on every surface |
| Hover, selection | `--ui-hover`, `--ui-selection` | Alpha white in dark (6% / 10%); a faint blue-gray in light. Selected rows in light are white with a hairline ring |

## Shape

- Controls and list rows: `--ui-radius` (8px).
- Cards, preview wells and the details card: 12–14px.
- The composer: 16px. The user bubble: 14px with a 4px bottom-right corner that points at the sender.
- Avatars and the 32px send button are circles.

## Type

- Geist for text, Geist Mono for code, paths and commands. 14px for body, messages, prompts and row titles; 12px for bylines, times and counts; 11px for section labels.
- Names and row titles are medium (500), never bold. Timestamps and counts use tabular numbers in `--ui-muted`.
- Keyboard hints render as small bordered `kbd` chips in `--ui-muted`, right-aligned in their row.

## Status color

Pair every color with a word or icon; color alone never carries state.

- `--ui-success` (green): finished, PR is ready.
- `--ui-warning` (amber): waiting on the user — choose next step, review, approve.
- `--ui-accent` (LiteLLM blue, `#0117be` light, lifted to `#8794ff` in dark): running sessions, focus ring, links, active nav icon, the primary Git action.
- `--ui-primary` is the brand blue fill for primary buttons and the send button; a disabled send is a quiet gray circle.
- `--ui-danger` (red): failures only.

## Component recipes

- **Session row**: a 12px byline (harness logo, repo or source, status dot and word, time), a 14px medium title, a 12px muted preview. Hover is `--ui-hover`, selection `--ui-selection`, radius 8px.
- **Chat bubble**: `--ui-secondary` fill, 16px radius, no border or shadow, max-width around 75% of the column. Sender name (medium) and muted timestamp sit above the bubble, not inside it.
- **Activity disclosure**: tool runs collapse to one closed row per turn, a chevron plus a short muted summary ("Worked for a bit"). No box around it.
- **Utility rows** (Changes, Files, Terminal…): icon, 14px label, trailing kbd chip. Flat rows with hover state only; no card per row.
- **Preview well** (Computer, screenshots): a 12px-radius container with a hairline border and `--ui-secondary` interior; media inside gets its own smaller radius.
- **Composer**: a single bordered 16px-radius field, 14px text. Attach on the left; harness, model and a 32px circular send button on the right. Focus tints the border toward the accent with a soft 3px ring.
- **Details card**: 280px, 12px from the top right of the session canvas, translucent `--ui-background` with blur. Sections split by hairlines; 32px rows (icon, label, muted trailing value); 11px muted section labels. Child sessions show the harness logo with a status dot.
- **Docked panel** (Files, Computer): canvas background, hairline left border, 44px toolbar with 26px tabs and 28px icon buttons. Computer's stage is edge to edge on a faint well.
- **Search field**: rounded `--ui-secondary` fill, leading magnifier, trailing kbd chip, no visible border until focus.

## Avoid

- Filled gray page sections, heavy dividers, or borders at `#d0d0d8` and darker in light mode.
- Bold text as the default emphasis, or more than one accent hue on a screen.
- Shadows on static cards, buttons or list rows.
- Decorating empty space — an empty state is a short muted sentence and one action.

## Review a change against this doc

Check light and dark at laptop width with the details card open, then with Files and Computer open. Borders should be barely visible, the brightest things on screen should be the user's content, status dots and the primary action, and blue should appear only where it means something.
