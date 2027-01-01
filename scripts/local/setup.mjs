import { homedir } from "node:os"
import { dirname } from "node:path"
import { emitKeypressEvents } from "node:readline"
import { mascot } from "../../interfaces/cli/src/logo.mjs"
import { detectLocalHarnesses, LOCAL_HARNESSES as AGENTS } from "./harnesses.mjs"

// Setup runs before anything is built, using the terminal app's palette and shared brand asset.
const PALETTE = {
  dark: { accent: "#8794ff", muted: "#9a9eab", danger: "#f87171", success: "#4ade80", warning: "#fbbf24" },
  light: { accent: "#0117be", muted: "#6b7080", danger: "#b91c1c", success: "#15803d", warning: "#b45309" },
}

const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(";")
// Characters a terminal draws two columns wide, as in interfaces/cli/src/theme.ts.
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u
const visible = text => [...text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")].reduce((total, char) => total + (/\p{Mark}|\u200d/u.test(char) ? 0 : WIDE.test(char) ? 2 : 1), 0)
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
const clip = (text, columns) => columns <= 0 ? "" : visible(text) <= columns ? text : `${head(text, columns - 1)}…`

function createTheme(color, light) {
  const palette = PALETTE[light ? "light" : "dark"]
  const wrap = (open, close) => text => color && text ? `\x1b[${open}m${text}\x1b[${close}m` : text
  const paint = name => wrap(`38;2;${rgb(palette[name])}`, "39")
  return {
    accent: paint("accent"), muted: paint("muted"), danger: paint("danger"), success: paint("success"), warning: paint("warning"),
    bold: wrap("1", "22"), inverse: wrap("7", "27"),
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
export async function setup({ input, output, env, file, saved, command = "npm run moyai --", findCommands = detectLocalHarnesses }) {
  const theme = createTheme(!env.NO_COLOR, ["7", "15"].includes(env.COLORFGBG?.split(";").at(-1) ?? ""))
  const columns = () => Math.max(1, Math.min(74, (output.columns || 80) - 5))
  const shown = file.startsWith(homedir()) ? `~${file.slice(homedir().length)}` : file
  const answers = []
  let redraw = () => {}, summary = "", restored = false
  const title = saved ? "Welcome back" : "Welcome to Moyai"
  const centered = (text, size = columns()) => " ".repeat(Math.max(0, Math.floor((size - visible(text)) / 2))) + text
  /** A complete alternate-screen frame, centered in the current terminal dimensions. */
  const draw = (lines, selectedRow = 0) => {
    const width = columns(), height = Math.max(1, output.rows || 24)
    const left = Math.max(0, Math.floor(((output.columns || 80) - 1 - width) / 2))
    const hint = lines.pop()
    while (lines[0] === "") { lines.shift(); selectedRow-- }
    while (lines.at(-1) === "") lines.pop()
    const footer = height >= 6 ? ["", centered(theme.muted(clip(hint, width)))] : []
    const available = height - footer.length
    let header = [centered(theme.bold(title))]
    let answersInHeader = false
    const mark = mascot(true)
    const largeMark = mascot()
    const intro = [theme.bold(title), "", theme.muted("Your coding agent, on your computer."),
      theme.muted(saved ? "Update your setup." : "Let’s get you set up."), "", theme.muted(clip(`Saved in ${shown}`, width - 24)),
      ...answers.map(answer => fit(answer.trimStart(), width - 24))]
    // On a standard 24-row terminal the mark and introduction share a row; tall windows give the mark its own space.
    if (width >= 28 && available >= largeMark.length + lines.length + 5) {
      header = [...largeMark.map(row => centered(row)), "", centered(theme.bold(title)),
        centered(theme.muted(clip("Your coding agent, on your computer.", width))), centered(theme.muted(clip(`Saved in ${shown}`, width)))]
    } else if (width >= 68 && available >= mark.length + lines.length + 1) {
      const top = Math.floor((mark.length - intro.length) / 2)
      header = mark.map((row, index) => `${row}    ${intro[index - top] ?? ""}`)
      answersInHeader = true
    } else if (available >= mark.length + lines.length + 4) {
      header = [...mark.map(row => centered(row)), "", centered(theme.bold(title))]
    }
    let content = [...header, "", ...lines]
    if (!answersInHeader && available >= content.length + answers.length + 1 && answers.length) content = [...header, "", ...answers, "", ...lines]
    // The active question wins in a short pane. Keep the selected option or input visible, even at eight rows.
    if (content.length > available) {
      const first = Math.max(0, Math.min(selectedRow - Math.floor(available / 2), lines.length - available))
      content = lines.slice(first, first + available)
    }
    const top = Math.max(0, Math.floor((available - content.length) / 2))
    const frame = [...Array(top).fill(""), ...content]
    while (frame.length < available) frame.push("")
    frame.push(...footer)
    output.write(`\x1b[?2026h\x1b[H\x1b[2J${frame.map(line => " ".repeat(left) + fit(line, width)).join("\r\n")}\x1b[?2026l`)
  }
  const answered = (label, value) => {
    answers.push(`  ${theme.success("✓")} ${theme.muted(label.padEnd(10))} ${clip(value, columns() - 16)}`)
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
    let selected = options[current]?.disabled ? options.findIndex(option => !option.disabled) : current
    let problem = ""
    const render = redraw = () => draw([
      "", `  ${theme.bold(title)}`, "",
      ...options.flatMap((option, index) => [
        index === selected ? `  ${theme.accent(`❯ ${index + 1}. ${option.name}`)}` : `    ${index + 1}. ${option.name}`,
        `       ${(option.tone ?? theme.muted)(clip(option.detail, columns() - 7))}`,
      ]),
      ...(problem ? [`  ${theme.warning(problem)}`] : []),
      "", `↑↓ move · enter select · 1-${options.length} pick · ctrl-c cancel`,
    ], 3 + selected * 2)
    render()
    const index = await keys((sequence, key) => {
      const digit = Number(sequence)
      const pick = key.name === "return" || key.name === "enter" ? selected
        : Number.isInteger(digit) && digit >= 1 && digit <= options.length ? digit - 1 : undefined
      if (pick !== undefined) {
        if (!options[pick].disabled) return pick
        selected = pick
        problem = "Install this CLI first, or choose gateway settings."
        render()
        return undefined
      }
      if (key.name === "up" || key.name === "k") selected = (selected + options.length - 1) % options.length
      else if (key.name === "down" || key.name === "j" || key.name === "tab") selected = (selected + 1) % options.length
      else return undefined
      render()
      return undefined
    })
    answered(label, options[index].name)
    return index
  }

  const selectAgents = async () => {
    let commands = findCommands(env, dirname(file)), selected = 0, problem = ""
    const available = agent => Boolean(commands[agent.id] || agent.bundled)
    const previous = saved?.harnesses ? AGENTS.filter(agent => saved.harnesses[agent.id]) : []
    const installed = AGENTS.filter(agent => commands[agent.id])
    const enabled = new Set((previous.length ? previous : installed.length ? installed : [AGENTS[0]])
      .filter(available).map(agent => agent.id))
    const detail = agent => commands[agent.id] ? theme.muted("Installed · login unchecked")
      : agent.bundled ? theme.muted("Moyai adapter available · connect a gateway")
      : theme.warning(`Not found: ${agent.command} · ${agent.install}`)
    const render = redraw = () => {
      const wide = columns() >= 68
      draw([
        "", `  ${theme.bold("Which agents do you want to use?")}`,
        hint(wide ? "Keep existing subscriptions or endpoints, add a gateway, or mix them." : "Existing setup, gateway, or both."), "",
        ...AGENTS.flatMap((agent, index) => {
          const label = `  ${index === selected ? theme.accent("❯") : " "} ${index + 1}. ${enabled.has(agent.id) ? "[✓]" : "[ ]"} ${wide ? agent.name.padEnd(17) : agent.name}`
          return wide ? [`${label}  ${theme.muted(commands[agent.id] ? "Installed" : agent.bundled ? "Moyai adapter" : `Install ${agent.command}`)}`]
            : [label, `       ${detail(agent)}`]
        }),
        ...(wide ? [`       ${detail(AGENTS[selected])}`] : []),
        ...(problem ? [`  ${theme.warning(problem)}`] : []),
        "", wide ? "↑↓ move · space/1-4 toggle · enter continue · r rescan · ctrl-c cancel" : "1-4 toggle · enter next · r scan",
      ], 4 + selected * (wide ? 1 : 2))
    }
    render()
    await keys((sequence, key) => {
      if (key.name === "return" || key.name === "enter") {
        if (enabled.size) return true
        problem = "Select at least one agent to continue."
      } else if (key.name === "r") {
        commands = findCommands(env, dirname(file))
        for (const agent of AGENTS) if (!available(agent)) enabled.delete(agent.id)
        problem = ""
      } else if (key.name === "up" || key.name === "k") selected = (selected + AGENTS.length - 1) % AGENTS.length
      else if (key.name === "down" || key.name === "j" || key.name === "tab") selected = (selected + 1) % AGENTS.length
      else {
        const digit = Number(sequence)
        const index = key.name === "space" || sequence === " " ? selected
          : Number.isInteger(digit) && digit >= 1 && digit <= AGENTS.length ? digit - 1 : undefined
        if (index === undefined) return undefined
        selected = index
        const agent = AGENTS[index]
        if (!available(agent)) problem = `Install ${agent.command}, then press r to rescan.`
        else {
          if (enabled.has(agent.id)) enabled.delete(agent.id)
          else enabled.add(agent.id)
          problem = ""
        }
      }
      render()
      return undefined
    })
    const agents = AGENTS.filter(agent => enabled.has(agent.id))
    answered("Agents", agents.map(agent => agent.name).join(", "))
    return { agents, commands }
  }

  const type = async (label, title, detail, { initial = "", placeholder = "", secret = false, parse = text => text }) => {
    let text = initial, problem = ""
    const render = redraw = () => {
      const room = columns() - 6
      const typed = secret ? "•".repeat(text.length) : text
      draw([
        "", `  ${theme.bold(title)}`, hint(detail), "",
        `  ${theme.accent("❯")} ${typed ? tail(typed, room) : ""}${theme.inverse(" ")}${typed ? "" : theme.muted(clip(placeholder, room))}`,
        ...(problem ? [`  ${theme.danger(clip(problem, columns() - 2))}`] : []),
        "", "enter continue · ctrl-c cancel",
      ], 4)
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

  emitKeypressEvents(input)
  const wasRaw = Boolean(input.isRaw)
  input.setRawMode(true)
  input.resume()
  output.write("\x1b[?1049h\x1b[?25l")
  const onResize = () => redraw()
  output.on("resize", onResize)
  // The launcher has no signal handlers yet, so put the terminal back here if setup is killed.
  const restore = () => {
    if (restored) return
    restored = true
    output.off("resize", onResize)
    output.write("\x1b[0m\x1b[?25h\x1b[?1049l")
    try { input.setRawMode(wasRaw) } catch { /* Already closed. */ }
  }
  const killed = signal => () => process.exit(128 + (signal === "SIGHUP" ? 1 : 15))
  const onTerm = killed("SIGTERM"), onHup = killed("SIGHUP")
  process.on("SIGTERM", onTerm)
  process.on("SIGHUP", onHup)
  process.on("exit", restore)
  try {
    const settings = { harnesses: {}, ...(saved?.gateway && { gateway: saved.gateway }) }
    const { agents, commands } = await selectAgents()
    for (const agent of agents) {
      const source = await choose(agent.name, `How should ${agent.name} connect?`, [
        { name: "Keep its current setup", detail: commands[agent.id]
          ? columns() >= 50 ? "Use its sign-in or endpoint. Access is checked when it starts." : "Use CLI sign-in or endpoint."
          : `No ${agent.command} command found. Install and sign in to use an existing account.`, disabled: !commands[agent.id] },
        { name: "Use Moyai gateway settings", detail: "Use a shared gateway or API keys for this agent’s Moyai sessions." },
      ], saved?.harnesses?.[agent.id]?.source === "gateway" || (saved && !saved.harnesses) || !commands[agent.id] ? 1 : 0)
      settings.harnesses[agent.id] = { source: source === 0 ? "existing" : "gateway" }
    }
    const found = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"].filter(name => env[name])
    if (Object.values(settings.harnesses).some(agent => agent.source === "gateway")) {
      const models = await choose("Gateway", "Configure Moyai’s shared model connection", [
        { name: "An AI gateway", detail: "LiteLLM, or anything that speaks its API. Set it up once." },
        {
          name: "API keys from your environment",
          detail: found.length ? `${found.join(" and ")} found` : "Set ANTHROPIC_API_KEY or OPENAI_API_KEY before you start",
          tone: found.length ? theme.success : theme.warning,
        },
      ], saved?.gateway || !found.length ? 0 : 1)
      if (models === 0) {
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
      } else delete settings.gateway
    }
    settings.defaultHarness = agents.length === 1 ? agents[0].id : agents[await choose("Default", "Which agent should new chats start with?",
      agents.map(agent => ({ name: agent.name, detail: settings.harnesses[agent.id].source === "existing" ? "Keep its current setup" : "Moyai gateway settings" })),
      Math.max(0, agents.findIndex(agent => agent.id === saved?.defaultHarness)))].id
    settings.interface = "cli"
    summary = `  ${theme.success("✓")} ${theme.bold("You’re set.")} ${theme.muted(`Run ${command} --setup to change this.`)}`
    return settings
  } catch (error) {
    if (error !== CANCELLED) throw error
    summary = `  ${theme.muted("Setup cancelled. Nothing was saved.")}`
    return undefined
  } finally {
    process.off("SIGTERM", onTerm)
    process.off("SIGHUP", onHup)
    process.off("exit", restore)
    restore()
    input.pause()
    if (summary) output.write(`${fit(summary, Math.max(1, (output.columns || 80) - 1))}\r\n`)
  }
}

const CANCELLED = Symbol("cancelled")
