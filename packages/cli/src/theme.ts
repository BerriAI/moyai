/** Moyai's colors, from the web UI's dark and light themes. */
const PALETTE = {
  dark: { accent: "#8794ff", primary: "#3a4cff", muted: "#9a9eab", danger: "#f87171", success: "#4ade80", warning: "#fbbf24", surface: "#1d2030", added: "#12301f", removed: "#3a1620" },
  light: { accent: "#0117be", primary: "#0117be", muted: "#6b7080", danger: "#b91c1c", success: "#15803d", warning: "#b45309", surface: "#eef0f6", added: "#dcf5e3", removed: "#fbe1e1" },
}
type Color = keyof typeof PALETTE.dark

export interface Theme {
  accent(text: string): string
  primary(text: string): string
  muted(text: string): string
  danger(text: string): string
  success(text: string): string
  warning(text: string): string
  bold(text: string): string
  italic(text: string): string
  /** A full-width band, the way a sent message is shown. */
  band(text: string): string
  /** Diff rows, tinted the way the web UI tints them. */
  added(text: string): string
  removed(text: string): string
  /** One cell holding two stacked pixels, each a hex color or blank. Empty without color. */
  pixels(top: string, bottom: string): string
}

const rgb = (hex: string) => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(";")

export function createTheme(color: boolean, light = false): Theme {
  const palette = light ? PALETTE.light : PALETTE.dark
  const wrap = (open: string, close: string) => (text: string) => color && text ? `\x1b[${open}m${text}\x1b[${close}m` : text
  const paint = (name: Color) => wrap(`38;2;${rgb(palette[name])}`, "39")
  const fill = (name: Color) => wrap(`48;2;${rgb(palette[name])}`, "49")
  return {
    accent: paint("accent"), primary: paint("primary"), muted: paint("muted"), danger: paint("danger"),
    success: paint("success"), warning: paint("warning"),
    bold: wrap("1", "22"), italic: wrap("3", "23"),
    band: fill("surface"),
    added: text => fill("added")(paint("success")(text)), removed: text => fill("removed")(paint("danger")(text)),
    pixels: (top, bottom) => !color ? "" : !top && !bottom ? " "
      : !top ? `\x1b[38;2;${rgb(bottom)}m▄\x1b[39m`
      : `\x1b[38;2;${rgb(top)}${bottom ? `;48;2;${rgb(bottom)}` : ""}m▀\x1b[39;49m`,
  }
}

/** Terminals that say so through COLORFGBG have a light background when its last field is 7 or 15. */
export function lightBackground(env: NodeJS.ProcessEnv): boolean {
  return ["7", "15"].includes(env.COLORFGBG?.split(";").at(-1) ?? "")
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g
export const stripAnsi = (text: string) => text.replace(ANSI, "")

function charWidth(code: number): number {
  if (code < 32 || (code >= 0x7f && code < 0xa0)) return 0
  if ((code >= 0x300 && code <= 0x36f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) return 0
  const wide = (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd)
  return wide ? 2 : 1
}

/** Columns a string takes in a terminal, ignoring color codes. */
export function width(text: string): number {
  let total = 0
  for (const char of stripAnsi(text)) total += charWidth(char.codePointAt(0)!)
  return total
}

/** Splits text into rows no wider than `columns`, keeping color codes with the characters they color. */
export function wrap(text: string, columns: number): string[] {
  const rows: string[] = []
  for (const line of text.split("\n")) {
    let row = "", used = 0, active = ""
    for (const part of line.split(/(\x1b\[[0-9;?]*[A-Za-z])/)) {
      if (part.startsWith("\x1b[")) {
        row += part
        active = /\[(0|39|49|22|23)?m$/.test(part) ? "" : active + part
        continue
      }
      for (const char of part) {
        const size = charWidth(char.codePointAt(0)!)
        if (used + size > columns && used > 0) {
          rows.push(row + (active ? "\x1b[0m" : ""))
          row = active
          used = 0
        }
        row += char
        used += size
      }
    }
    rows.push(row)
  }
  return rows
}

export function truncate(text: string, columns: number): string {
  if (width(text) <= columns) return text
  let out = "", used = 0
  for (const char of stripAnsi(text)) {
    const size = charWidth(char.codePointAt(0)!)
    if (used + size > columns - 1) break
    out += char
    used += size
  }
  return out + "…"
}

/** Enough Markdown for a terminal: headings, bold, inline code, bullets and fenced code. One line at a time, so it works while streaming. */
export function markdownLine(line: string, theme: Theme, state: { fence: boolean }): string {
  if (/^\s*(```|~~~)/.test(line)) {
    state.fence = !state.fence
    return theme.muted(line)
  }
  if (state.fence) return theme.accent(line)
  const heading = /^(#{1,6})\s+(.*)$/.exec(line)
  if (heading) return theme.bold(inline(heading[2], theme))
  const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line)
  if (bullet) return `${bullet[1]}${theme.muted("•")} ${inline(bullet[2], theme)}`
  if (/^\s*>\s?/.test(line)) return theme.muted(line.replace(/^\s*>\s?/, "│ "))
  return inline(line, theme)
}

function inline(text: string, theme: Theme): string {
  return text.split(/(`[^`]+`)/).map(part => part.length > 2 && part.startsWith("`") && part.endsWith("`")
    ? theme.accent(part.slice(1, -1))
    : part.replace(/\*\*([^*]+)\*\*/g, (_match, bold: string) => theme.bold(bold))
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_match, label: string, url: string) => `${label} ${theme.muted(`(${url})`)}`)).join("")
}
