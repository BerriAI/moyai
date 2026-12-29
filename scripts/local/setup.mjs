import { homedir } from "node:os"
import { emitKeypressEvents } from "node:readline"

// The terminal app's colors and logo (packages/cli/src/theme.ts and repl.ts). Setup runs before anything is built, so it keeps its own copy.
const PALETTE = {
  dark: { accent: "#8794ff", muted: "#9a9eab", danger: "#f87171", success: "#4ade80", warning: "#fbbf24" },
  light: { accent: "#0117be", muted: "#6b7080", danger: "#b91c1c", success: "#15803d", warning: "#b45309" },
}
const LOGO = [
  ".....#######....", "....#########...", "....##########..", ".##.###########.", ".##.###.....###.", ".##.####.##.....",
  ".##.####.###....", ".##.####.####...", ".##.####.#####..", ".##.#####.......", "....##########..", "....######......",
  "....#########...", "....#.#######...", "..###.########..", ".####.#########.",
]

const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(";")
// Characters a terminal draws two columns wide, as in packages/cli/src/theme.ts.
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u
const visible = text => [...text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")].reduce((total, char) => total + (WIDE.test(char) ? 2 : 1), 0)
/** The most leading characters of plain text that fit in `columns`. */
function head(text, columns) {
  let out = "", used = 0
  for (const char of text) {
    used += visible(char)
    if (used > columns) break
    out += char
  }
  return out
}
const reverse = text => [...text].reverse().join("")
const tail = (text, columns) => reverse(head(reverse(text), columns))
/** Cuts a line to `columns` columns, keeping its color codes, so it never wraps and draw() can count its rows. */
function fit(text, columns) {
  let out = "", used = 0, open = false
  for (const part of text.split(/(\x1b\[[0-9;?]*[A-Za-z])/)) {
    if (part.startsWith("\x1b[")) { out += part; open = !/\[(0|39|49|22|27)m$/.test(part); continue }
    const kept = head(part, columns - used)
    out += kept
    // Once something is cut, nothing after it may slip into the space left.
    used = kept === part ? used + visible(kept) : columns
  }
  return open ? `${out}\x1b[0m` : out
}
const clip = (text, columns) => visible(text) <= columns ? text : `${head(text, columns - 1)}…`

function createTheme(color, light) {
  const palette = PALETTE[light ? "light" : "dark"]
  const wrap = (open, close) => text => color && text ? `\x1b[${open}m${text}\x1b[${close}m` : text
  const paint = name => wrap(`38;2;${rgb(palette[name])}`, "39")
  return {
    accent: paint("accent"), muted: paint("muted"), danger: paint("danger"), success: paint("success"), warning: paint("warning"),
    bold: wrap("1", "22"), inverse: wrap("7", "27"),
    mascot: () => Array.from({ length: LOGO.length / 2 }, (_, row) => [...LOGO[row * 2]].map((top, column) => {
      const bottom = LOGO[row * 2 + 1][column]
      return top === "#" ? (bottom === "#" ? "█" : "▀") : bottom === "#" ? "▄" : " "
    }).join("")),
  }
}

/** Reads an address the way people type one: `localhost:4000` and `litellm.example.com` both work. */
function gatewayAddress(text) {
  const address = /^https?:\/\//i.test(text) ? text : `${/^(localhost|127\.|\[::1\])/i.test(text) ? "http" : "https"}://${text}`
  return URL.canParse(address) && new URL(address).hostname ? address : undefined
}

/**
 * The first-run questions, drawn in the terminal app's colors: arrow keys or a number pick an
 * option, and each answer folds into one line. Resolves to the settings to save, or undefined when cancelled.
 */
export async function setup({ input, output, env, file, saved, command = "npm run moyai --" }) {
  const theme = createTheme(!env.NO_COLOR, ["7", "15"].includes(env.COLORFGBG?.split(";").at(-1) ?? ""))
  const columns = () => Math.max(24, (output.columns || 80) - 1)
  const shown = file.startsWith(homedir()) ? `~${file.slice(homedir().length)}` : file
  let rows = 0
  /** Redraws the question in place. Rows are kept narrower than the terminal so none wraps. */
  const draw = lines => {
    const fitted = lines.map(line => fit(line, columns()))
    output.write(`${rows ? `\x1b[${rows}A` : ""}\r\x1b[J${fitted.join("\n")}\n`)
    rows = lines.length
  }
  const answered = (label, value) => {
    draw([`  ${theme.success("✓")} ${theme.muted(label.padEnd(10))} ${clip(value, columns() - 16)}`])
    rows = 0
  }
  /** Waits for a key the question handles: `handle` returns a result to finish, or undefined to keep going. */
  const keys = handle => new Promise((resolve, reject) => {
    const onKey = (sequence, key = {}) => {
      const cancelled = key.ctrl && (key.name === "c" || key.name === "d")
      const result = cancelled ? CANCELLED : handle(sequence, key)
      if (result === undefined) return
      input.off("keypress", onKey)
      if (cancelled) reject(CANCELLED)
      else resolve(result)
    }
    input.on("keypress", onKey)
  })
  const hint = text => `  ${theme.muted(clip(text, columns() - 2))}`

  const choose = async (label, title, options, current) => {
    let selected = current
    const render = () => draw([
      "", `  ${theme.bold(title)}`, "",
      ...options.flatMap((option, index) => [
        index === selected ? `  ${theme.accent(`❯ ${index + 1}. ${option.name}`)}` : `    ${index + 1}. ${option.name}`,
        `       ${(option.tone ?? theme.muted)(clip(option.detail, columns() - 7))}`,
      ]),
      "", hint(`↑↓ to move · enter to select · 1-${options.length} to pick · ctrl-c to cancel`),
    ])
    render()
    const index = await keys((sequence, key) => {
      if (key.name === "return" || key.name === "enter") return selected
      const digit = Number(sequence)
      if (Number.isInteger(digit) && digit >= 1 && digit <= options.length) return digit - 1
      if (key.name === "up" || key.name === "k") selected = (selected + options.length - 1) % options.length
      else if (key.name === "down" || key.name === "j" || key.name === "tab") selected = (selected + 1) % options.length
      else return undefined
      render()
      return undefined
    })
    answered(label, options[index].name)
    return index
  }

  const type = async (label, title, detail, { initial = "", placeholder = "", secret = false, parse = text => text }) => {
    let text = initial, problem = ""
    const render = () => {
      const room = columns() - 6
      const typed = secret ? "•".repeat(text.length) : text
      draw([
        "", `  ${theme.bold(title)}`, hint(detail), "",
        `  ${theme.accent("❯")} ${typed ? tail(typed, room) : ""}${theme.inverse(" ")}${typed ? "" : theme.muted(clip(placeholder, room))}`,
        ...(problem ? [`  ${theme.danger(clip(problem, columns() - 2))}`] : []),
        "", hint("enter to continue · ctrl-c to cancel"),
      ])
    }
    render()
    const value = await keys((sequence, key) => {
      if (key.name === "return" || key.name === "enter") {
        const parsed = parse(text.trim())
        if (parsed !== undefined) return parsed
        problem = text.trim() ? "That doesn’t look like an address. Try https://litellm.example.com" : "Type the address of your gateway."
      } else if (key.name === "backspace") text = [...text].slice(0, -1).join("")
      else if (key.ctrl && key.name === "u") text = ""
      else if (sequence && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(sequence)) { text += sequence; problem = "" }
      else return undefined
      render()
      return undefined
    })
    answered(label, secret ? (value ? "•".repeat(Math.min(value.length, 12)) : "none") : value)
    return value
  }

  const title = saved ? "Welcome back" : "Welcome to Moyai"
  const about = [
    [title, theme.bold], ["A coding agent that runs on your computer.", theme.muted], ["", theme.muted],
    [saved ? "Change how Moyai runs here." : "Two quick questions and you’re in.", theme.muted], [`Saved in ${shown}`, theme.muted],
  ]
  const mascot = theme.mascot()
  const total = Math.min(columns(), 72)
  const side = theme.accent("│")
  const heading = ` ${theme.bold(theme.accent("Moyai"))} ${theme.muted("setup")} `
  // The logo is taller than the text, which sits beside its middle.
  const height = Math.max(mascot.length, about.length)
  const blank = " ".repeat(visible(mascot[0]))
  const body = total >= 60
    ? Array.from({ length: height }, (_, index) => {
      const [text, style] = about[index - ((height - about.length) >> 1)] ?? ["", theme.muted]
      return `  ${mascot[index - ((height - mascot.length) >> 1)] ?? blank}   ${style(clip(text, total - 9 - blank.length))}`
    })
    : about.map(([text, style]) => ` ${style(clip(text, total - 4))}`)
  output.write([
    "", `${theme.accent("╭───")}${heading}${theme.accent(`${"─".repeat(Math.max(0, total - 5 - visible(heading)))}╮`)}`,
    ...["", ...body, ""].map(row => `${side}${row}${" ".repeat(Math.max(0, total - 2 - visible(row)))}${side}`),
    theme.accent(`╰${"─".repeat(total - 2)}╯`), "",
  ].join("\n") + "\n")

  emitKeypressEvents(input)
  input.setRawMode(true)
  input.resume()
  output.write("\x1b[?25l")
  // The launcher has no signal handlers yet, so put the terminal back here if setup is killed.
  const restore = () => { output.write("\x1b[?25h"); try { input.setRawMode(false) } catch { /* Already closed. */ } }
  const killed = signal => () => process.exit(128 + (signal === "SIGHUP" ? 1 : 15))
  const onTerm = killed("SIGTERM"), onHup = killed("SIGHUP")
  process.on("SIGTERM", onTerm)
  process.on("SIGHUP", onHup)
  process.on("exit", restore)
  try {
    const settings = {}
    const found = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"].filter(name => env[name])
    const models = await choose("Models", "Where should models come from?", [
      {
        name: "API keys from your environment",
        detail: found.length ? `${found.join(" and ")} found` : "Set ANTHROPIC_API_KEY or OPENAI_API_KEY before you start",
        tone: found.length ? theme.success : theme.warning,
      },
      { name: "An AI gateway you already run", detail: "LiteLLM, or anything that speaks its API" },
    ], saved?.gateway ? 1 : 0)
    if (models === 1) {
      const baseUrl = await type("Gateway", "What’s the gateway’s address?", "Where your gateway answers, with or without /v1.", {
        initial: saved?.gateway?.baseUrl, placeholder: "https://litellm.example.com", parse: gatewayAddress,
      })
      const signIn = await choose("Sign-in", "How do you sign in to the gateway?", [
        { name: "Single sign-on", detail: "Sign in through the gateway in your browser. No key is stored." },
        { name: "A gateway key", detail: `Kept in ${shown}, readable only by you.` },
      ], saved?.gateway?.apiKey ? 1 : 0)
      if (signIn === 0) settings.gateway = { baseUrl, signIn: "sso" }
      else {
        const kept = saved?.gateway?.apiKey
        const apiKey = await type("Key", "Paste your gateway key", kept ? "Leave it empty to keep the saved key." : "It’s hidden as you type.", {
          secret: true, placeholder: kept ? "keep the saved key" : "sk-…", parse: text => text || kept || "",
        })
        settings.gateway = { baseUrl, signIn: "key", apiKey }
      }
    }
    settings.interface = ["browser", "cli"][await choose("Interface", "How do you want to use Moyai?", [
      { name: "In the browser", detail: "The full web app, opened on this computer." },
      { name: "In this terminal", detail: "Chat right here. /browser opens the web app any time." },
    ], saved?.interface === "cli" ? 1 : 0)]
    output.write(`\n  ${theme.success("✓")} ${theme.bold("You’re set.")} ${theme.muted("Change this any time with")} ${theme.accent(`${command} --setup`)}\n\n`)
    return settings
  } catch (error) {
    if (error !== CANCELLED) throw error
    draw([`  ${theme.muted("Setup cancelled. Nothing was saved.")}`, ""])
    return undefined
  } finally {
    process.off("SIGTERM", onTerm)
    process.off("SIGHUP", onHup)
    process.off("exit", restore)
    restore()
    input.pause()
  }
}

const CANCELLED = Symbol("cancelled")
