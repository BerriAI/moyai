# Moyai visual direction

How the interface should look. For layout, page structure and interaction patterns, see [../DESIGN.md](../DESIGN.md). Tokens live in [theme.css](theme.css); change them there, not per component.

The target is a quiet, light-first workspace in the style of modern agent tools: near-white surfaces, hairline borders instead of filled panels, one restrained accent, and content that carries the hierarchy. Chrome should recede until you look for it.

## Principles

- Separate regions with hairline borders and whitespace, not background fills. A pane may sit one step off the canvas at most.
- One accent (blue) and it means something: focus, links, unread, active. Everything else is neutral or a semantic status color paired with a word.
- Prefer medium weight and muted color over bold and black for hierarchy. Reserve true foreground for the content someone came to read.
- No shadow on anything that doesn't float. Popovers, dialogs and drag previews get `--ui-shadow`; cards and panes get a border.

## Surfaces

| Surface | Token | Target feel |
| --- | --- | --- |
| Workspace canvas | `--ui-canvas` | Pure white in light mode; deep neutral in dark |
| Side panes, rail | `--ui-subtle` | Barely off the canvas — closer to `#fafafa` than a gray block |
| Inputs, bubbles, preview wells | `--ui-secondary` | A soft gray fill, no border needed inside it |
| Borders | `--ui-border` | Hairline, low contrast (`#ececf0`-range in light); legibility comes from spacing, not line weight |

When retuning tokens, move light mode toward softer values than the current ones: lighter borders, a fainter `--ui-subtle`, and hover/selection states only one step apart. Dark mode mirrors the same relationships.

## Shape

- Controls and list rows: `--ui-radius` (8px).
- Cards and preview wells: 12px.
- Chat bubbles, the composer and large search fields: 16px. These are the biggest shapes on screen and set the tone — keep them generously padded (12px vertical, 16px horizontal minimum).
- Avatars and the send button are circles or near-circles.

## Type

- Geist for text, Geist Mono for code, paths and commands. 14px base, 15px row titles, 13px supporting text, 12px section labels.
- Names and row titles are medium (500), never bold. Timestamps, counts and section headers ("Pinned", "Recent 30+") are 12–13px `--ui-muted`.
- Keyboard hints render as small bordered `kbd` chips in `--ui-muted`, right-aligned in their row.

## Status color

Pair every color with a word or icon; color alone never carries state.

- `--ui-success` (green): finished, PR is ready.
- `--ui-warning` (amber): waiting on the user — choose next step, review, approve.
- `--ui-accent` (blue): unread/activity dot, focus ring, links, active nav icon.
- `--ui-danger` (red): failures only.

## Component recipes

- **Session row**: 15px medium title, one 13px status line under it in the semantic color above (or muted for timestamps), a small trailing blue dot when unread. Hover is `--ui-hover`, selection `--ui-selection`, radius 8px, no border.
- **Chat bubble**: `--ui-secondary` fill, 16px radius, no border or shadow, max-width around 75% of the column. Sender name (medium) and muted timestamp sit above the bubble, not inside it.
- **Activity disclosure**: tool runs collapse to one closed row per turn — chevron plus a short muted summary ("Worked for a bit"). No box around it.
- **Utility rows** (Changes, Files, Terminal…): icon, 14px label, trailing kbd chip. Flat rows with hover state only; no card per row.
- **Preview well** (Computer, screenshots): a 12px-radius container with a hairline border and `--ui-secondary` interior; media inside gets its own smaller radius.
- **Composer**: a single bordered 16px-radius field on the canvas. Placeholder in `--ui-muted`; attach on the left; mode label, mic and a circular `--ui-primary` send button on the right. It grows with content and never gains a shadow.
- **Search field**: rounded `--ui-secondary` fill, leading magnifier, trailing kbd chip, no visible border until focus.

## Avoid

- Filled gray page sections, heavy dividers, or borders at `#d0d0d8` and darker in light mode.
- Bold text as the default emphasis, or more than one accent hue on a screen.
- Shadows on static cards, buttons or list rows.
- Decorating empty space — an empty state is a short muted sentence and one action.

## Review a change against this doc

Check light mode first at laptop width: borders should be barely visible, panes should read as one continuous surface, and the brightest things on screen should be the user's content, the unread dots and the primary action. Then confirm dark mode keeps the same relationships.
