# Theme tokens

The web app takes its colours, fonts and corner radius from CSS variables in [`packages/web/ui/theme.css`](../packages/web/ui/theme.css). `ui.theme()` overrides them at runtime, so a plugin can restyle the app without a fork.

```ts
// Same value in light and dark.
ui.theme({ "--ui-accent": "#ff0066" })

// A value per appearance. Leave one out to keep the default there.
const remove = ui.theme({
  "--ui-accent": { light: "#aa0044", dark: "#ff7aa8" },
  "--ui-primary": { dark: "#7c3aed" },
})

remove() // back to the defaults
```

- Nothing changes until a plugin calls it. With no overrides the app looks exactly as it ships.
- Later calls win over earlier ones, token by token. Each call returns a function that removes only its own overrides.
- An unknown token or a value that is not allowed throws a `TypeError` and the whole call is ignored.
- Overrides last for the page. They are not saved, so a plugin calls `ui.theme()` each time it loads.

Until the `ui` plugin registry lands, import it directly: `import { theme } from "@/lib/theme"`.

## Supported tokens

The defaults and where each colour is used are in the [visual direction](../packages/web/ui/DESIGN.md#color-tokens).

| Token | Value | Styles |
| --- | --- | --- |
| `--ui-canvas` | colour | Session canvas, docked panels, browser chrome colour |
| `--ui-background` | colour | Raised surfaces: composer, details card, popovers |
| `--ui-subtle` | colour | Rail and Sessions pane |
| `--ui-secondary` | colour | User bubble, inputs, preview wells, inline code |
| `--ui-hover` | colour | Row and icon hover |
| `--ui-selection` | colour | Pressed toggles, active tab, current row |
| `--ui-foreground` | colour | Content |
| `--ui-muted` | colour | Icons, times, labels, secondary text |
| `--ui-border` | colour | Every hairline |
| `--ui-accent` | colour | Running, links, focus, active nav, primary Git action |
| `--ui-brand` | colour | Brand fills such as the voice orb |
| `--ui-primary` | colour | Filled primary buttons, send button |
| `--ui-primary-foreground` | colour | Text and icons on a primary fill |
| `--ui-success` | colour | Finished, ready, diff additions |
| `--ui-warning` | colour | Needs the user: approval, review |
| `--ui-danger` | colour | Failed, diff deletions |
| `--ui-destructive` | colour | Filled destructive buttons |
| `--ui-overlay` | colour | Scrim behind dialogs |
| `--ui-font` | font list | Text |
| `--ui-font-mono` | font list | Code, paths, branches, commands |
| `--ui-radius` | radius | Rows, menu items, inputs and cards that read it. See the note below |

## Allowed values

| Value | Accepted | Examples |
| --- | --- | --- |
| colour | A hex colour, or one `rgb()`, `rgba()`, `hsl()`, `hsla()`, `hwb()`, `lab()`, `lch()`, `oklab()` or `oklch()` function made of plain numbers, percentages, angles or `none` | `#f06`, `#ff006680`, `rgb(255 0 102 / .5)`, `oklch(62% 0.25 12)` |
| font list | Comma-separated family names, in any script. Put a name in double quotes when it contains a dot, an apostrophe or a word that starts with a digit. A bare `inherit`, `initial`, `unset`, `revert`, `revert-layer` or `default` is refused | `"Inter", system-ui, sans-serif`, `-apple-system, "Segoe UI", sans-serif` |
| radius | `0`, or pixels from `0px` to `24px` | `4px` |

Colour names, `var()`, `url()`, `calc()`, `color-mix()` and any other nested function are refused. In a browser, a colour or font list must also pass `CSS.supports()`. The font list only names families, so a plugin that wants a web font must get it onto the page some other way.

## Not themeable

These are refused as unknown tokens: `--ui-gutter`, `--ui-page-width`, `--ui-reading-width`, `--ui-topbar-height`, `--ui-details-width`, `--ui-control-height` and `--ui-shadow`. The sizes change with screen width and touch input, and an override would break those rules.

The scale tokens are refused too: the `--ui-text-*`, `--ui-weight-*`, `--ui-leading-*`, `--ui-space-*`, `--ui-radius-*`, `--ui-control-*`, `--ui-duration-*` and `--ui-z-*` steps, `--ui-row-height` and `--ui-ease-out`. Components are sized from them, so a theme that moved one step would shift every screen. They are listed in the [visual direction](../packages/web/ui/DESIGN.md#scales).

The Tailwind `--color-*` variables follow the `--ui-*` colour tokens, so shared components such as `Button` and `Badge` pick up colour overrides. The Tailwind `--radius-*` sizes are fixed and do not follow `--ui-radius`: corners drawn with `rounded-md`, `rounded-lg` and the like, including the shared `Button`, keep their size. Neither set can be passed to `ui.theme()`.

Keep the [visual direction](../packages/web/ui/DESIGN.md) in mind when picking colours: text must stay readable on the surfaces behind it, in both appearances.
