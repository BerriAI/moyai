import { emitKeypressEvents, type Key } from "node:readline"
import { stripAnsi, truncate, width, wrap, type Theme } from "./theme"

export interface Dialog {
  title: string
  body: string[]
  options: string[]
  /** The highlighted row, counted among the options that match `query`. */
  selected: number
  /** What has been typed to narrow a long list. Undefined when the options are picked by number instead. */
  query?: string
  /** The picked option's index, or null when dismissed. */
  done(index: number | null): void
}

export interface ScreenHandlers {
  submit(text: string): void
  interrupt(): void
  exit(): void
  /** Completions offered under the input while a slash command is being typed. */
  commands(prefix: string): { name: string; description: string }[]
}

const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"]
/** The most options a searchable dialog shows at once. A short terminal shows fewer. */
const PAGE = 9
const SYNC_ON = "\x1b[?2026h", SYNC_OFF = "\x1b[?2026l"

/**
 * A transcript that scrolls like any terminal output, above a live region (streaming line, spinner,
 * input box) that is erased and redrawn in place.
 */
export class Screen {
  input = ""
  cursor = 0
  dialog: Dialog | undefined
  /** The streaming reply's unfinished line. */
  pending = ""
  /** Shown beside the spinner. Null hides it. */
  activity: string | null = null
  status = ""
  /** The session's title, shown under the input. */
  label = ""
  /** The highlighted row of the slash command menu. */
  private menu = 0
  private titled = ""
  private notice = ""
  private noticeTimer: NodeJS.Timeout | undefined
  private history: string[] = []
  private historyAt = 0
  private pasting = false
  private frame = 0
  private since = 0
  private ticker: NodeJS.Timeout | undefined
  private liveRows = 0
  private cursorRow = 0
  private lastInterrupt = 0
  private closed = false

  constructor(
    private readonly stdin: NodeJS.ReadStream, private readonly stdout: NodeJS.WriteStream,
    private readonly theme: Theme, private readonly handlers: ScreenHandlers,
  ) {}

  private get columns(): number { return Math.max(20, (this.stdout.columns || 80) - 1) }

  start() {
    emitKeypressEvents(this.stdin)
    this.stdin.setRawMode(true)
    this.stdin.resume()
    this.stdout.write("\x1b[?2004h")
    this.stdin.on("keypress", this.onKey)
    this.stdout.on("resize", this.render)
    this.render()
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.ticker)
    clearTimeout(this.noticeTimer)
    this.erase()
    this.title("")
    this.stdin.off("keypress", this.onKey)
    this.stdout.off("resize", this.render)
    this.stdout.write("\x1b[?2004l\x1b[?25h")
    this.stdin.setRawMode(false)
    this.stdin.pause()
  }

  /** Adds lines to the transcript, above the live region. */
  print(lines: string[]) {
    if (this.closed) return
    if (lines.length) {
      this.stdout.write(SYNC_ON)
      this.erase()
      this.stdout.write(lines.join("\r\n") + "\r\n")
    }
    this.draw()
    if (lines.length) this.stdout.write(SYNC_OFF)
  }

  readonly render = () => { if (!this.closed) { this.stdout.write(SYNC_ON); this.draw(); this.stdout.write(SYNC_OFF) } }

  setBusy(activity: string | null) {
    if (activity && !this.activity) this.since = Date.now()
    this.activity = activity
    if (activity && !this.ticker) this.ticker = setInterval(() => { this.frame++; this.render() }, 120)
    if (!activity && this.ticker) { clearInterval(this.ticker); this.ticker = undefined }
  }

  /** Resolves to the picked option's index. `search` lets a list of any length be narrowed by typing. */
  ask(title: string, body: string[], options: string[], search = false): Promise<number | null> {
    return new Promise(resolve => {
      this.dialog?.done(null)
      this.dialog = { title, body, options, selected: 0, query: search ? "" : undefined, done: index => { this.dialog = undefined; resolve(index); this.render() } }
      this.render()
    })
  }

  /** Names the terminal's tab or window, so several panes can be told apart. */
  title(text: string) {
    if (text === this.titled) return
    this.titled = text
    if (!this.closed) this.stdout.write(`\x1b]0;${text.replace(/[\x00-\x1f\x7f]/g, " ")}\x07`)
  }

  /** The indexes of the options the dialog's query keeps. */
  private kept({ options, query }: Dialog): number[] {
    const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean)
    return options.flatMap((option, index) => {
      const text = stripAnsi(option).toLowerCase()
      return words.every(word => text.includes(word)) ? [index] : []
    })
  }

  private matches() {
    return /^\/\S*$/.test(this.input) ? this.handlers.commands(this.input) : []
  }

  flash(message: string) {
    this.notice = message
    clearTimeout(this.noticeTimer)
    this.noticeTimer = setTimeout(() => { this.notice = ""; this.render() }, 2_000)
    this.render()
  }

  private erase() {
    if (!this.liveRows) return
    this.stdout.write(`${this.cursorRow ? `\x1b[${this.cursorRow}A` : ""}\r\x1b[J`)
    this.liveRows = 0
  }

  private box(rows: string[], color: (text: string) => string): string[] {
    const inner = this.columns - 4
    const line = (row: string) => `${color("│")} ${row}${" ".repeat(Math.max(0, inner - width(row)))} ${color("│")}`
    return [color(`╭${"─".repeat(inner + 2)}╮`), ...rows.flatMap(row => wrap(row, inner)).map(line), color(`╰${"─".repeat(inner + 2)}╯`)]
  }

  private draw() {
    const { theme, columns } = this
    this.erase()
    const rows: string[] = []
    let at = { row: 0, column: 0 }
    if (this.pending) rows.push(...wrap(this.pending, columns))
    if (this.activity) {
      const seconds = Math.floor((Date.now() - this.since) / 1000)
      rows.push(...(this.pending ? [""] : []), `${theme.accent(`${FRAMES[this.frame % FRAMES.length]} ${this.activity}…`)} ${theme.muted(`(${seconds}s · esc to interrupt)`)}`, "")
    }
    if (this.dialog) {
      const { title, body, options, selected, query } = this.dialog
      const head = [theme.bold(theme.accent(title)), ...(body.length ? ["", ...body.map(line => `  ${line}`), ""] : [""])]
      if (query === undefined) {
        rows.push(...this.box([
          ...head, ...options.map((option, index) => index === selected ? theme.accent(`❯ ${index + 1}. ${option}`) : `  ${index + 1}. ${option}`),
        ], theme.accent))
        rows.push(theme.muted("  ↑↓ to choose · enter to confirm · esc to cancel"))
      } else {
        const kept = this.kept(this.dialog)
        const top = [...head, `  ${theme.muted("Search:")} ${query || theme.muted("type to filter")}`, ""]
        // The box must fit the terminal: a row scrolled off the top cannot be erased on the next draw.
        // Its fixed rows are the wrapped heading and search line, two borders and the hint below.
        const fixed = top.flatMap(row => wrap(row, columns - 4)).length + 3
        const height = this.stdout.rows || 24
        // A reply still streaming above gives way when the two do not fit together.
        if (rows.length + fixed >= height) rows.length = 0
        const page = Math.max(1, Math.min(PAGE, height - rows.length - fixed))
        const first = Math.max(0, Math.min(selected - (page >> 1), kept.length - page))
        const inner = columns - 6
        rows.push(...this.box([
          ...top, ...(kept.length ? [] : [theme.muted("  Nothing matches")]),
          ...kept.slice(first, first + page).map((index, row) => first + row === selected
            ? theme.accent(`❯ ${truncate(options[index], inner)}`) : `  ${truncate(options[index], inner)}`),
        ], theme.accent))
        const position = kept.length > page ? `${selected + 1} of ${kept.length} · ` : ""
        rows.push(theme.muted(truncate(`  ${position}↑↓ to choose · enter to confirm · esc to cancel`, columns)))
      }
      at = { row: rows.length - 1, column: 0 }
    } else {
      const inner = columns - 2
      const before = wrap(this.input.slice(0, this.cursor), inner)
      const rule = theme.muted("─".repeat(columns))
      const first = rows.length
      rows.push(rule, ...wrap(this.input, inner).map((line, index) => `${index ? " " : theme.accent(">")} ${line}`), rule)
      at = { row: first + before.length, column: 2 + width(before.at(-1)!) }
      const matches = this.matches()
      if (matches.length) {
        rows.push(...matches.map(({ name, description }, index) => {
          const row = truncate(`  ${name.padEnd(12)} ${description}`, columns)
          return index === this.menu ? theme.accent(row) : theme.muted(row)
        }))
      } else {
        // The harness and model take the room the title leaves, and never less than half the row.
        const label = this.notice || this.label
        const right = truncate(this.status, Math.max(columns >> 1, columns - 3 - width(label)))
        const left = truncate(label, Math.max(0, columns - 3 - width(right)))
        rows.push(`  ${theme.muted(left)}${" ".repeat(Math.max(1, columns - 2 - width(left) - width(right)))}${theme.muted(right)}`)
      }
    }
    this.stdout.write(`${this.dialog ? "\x1b[?25l" : "\x1b[?25h"}${rows.join("\r\n")}`)
    const up = rows.length - 1 - at.row
    this.stdout.write(`${up ? `\x1b[${up}A` : ""}\x1b[${at.column + 1}G`)
    this.liveRows = rows.length
    this.cursorRow = at.row
  }

  private edit(input: string, cursor: number) {
    if (input !== this.input) this.menu = 0
    this.input = input
    this.cursor = Math.max(0, Math.min(cursor, input.length))
    this.render()
  }

  private insert(text: string) {
    this.edit(this.input.slice(0, this.cursor) + text + this.input.slice(this.cursor), this.cursor + text.length)
  }

  private readonly onKey = (sequence: string | undefined, key: Key = {}) => {
    const { name } = key
    if (name === "paste-start") return void (this.pasting = true)
    if (name === "paste-end") return void (this.pasting = false)
    if (key.ctrl && name === "c") {
      if (this.dialog) return this.dialog.done(null)
      if (this.input) return this.edit("", 0)
      if (Date.now() - this.lastInterrupt < 2_000) return this.handlers.exit()
      this.lastInterrupt = Date.now()
      return this.flash("Press Ctrl-C again to exit")
    }
    if (this.dialog) return this.dialogKey(sequence, key)
    const { input, cursor } = this
    const matches = this.matches()
    if (this.pasting) return this.insert(name === "return" || name === "enter" ? "\n" : sequence && !key.ctrl && !key.meta ? sequence : "")
    if (name === "return" || name === "enter") {
      if (key.meta || key.shift || name === "enter") return this.insert("\n")
      if (input.endsWith("\\") && cursor === input.length) return this.edit(input.slice(0, -1) + "\n", cursor)
      if (!input.trim()) return
      this.history.push(input)
      this.historyAt = this.history.length
      this.input = ""
      this.cursor = this.menu = 0
      return this.handlers.submit(matches[this.menu]?.name ?? input)
    }
    if (name === "escape") return this.activity ? this.handlers.interrupt() : this.edit("", 0)
    if (key.ctrl && name === "d") return input ? undefined : this.handlers.exit()
    if (key.ctrl && name === "l") return this.render()
    if (name === "tab") {
      const match = matches[this.menu]
      return match ? this.edit(match.name + " ", match.name.length + 1) : undefined
    }
    if ((name === "up" || name === "down") && matches.length) {
      this.menu = (this.menu + (name === "up" ? matches.length - 1 : 1)) % matches.length
      return this.render()
    }
    if (name === "up" || name === "down") {
      const next = this.historyAt + (name === "up" ? -1 : 1)
      if (next < 0 || next > this.history.length) return
      this.historyAt = next
      const entry = this.history[next] ?? ""
      return this.edit(entry, entry.length)
    }
    if (name === "left") return this.edit(input, cursor - 1)
    if (name === "right") return this.edit(input, cursor + 1)
    if (name === "home" || (key.ctrl && name === "a")) return this.edit(input, 0)
    if (name === "end" || (key.ctrl && name === "e")) return this.edit(input, input.length)
    if (name === "backspace" && key.meta) {
      // Option+Backspace: the word before the cursor, or the run of punctuation, with any spaces after it.
      const before = Array.from(input.slice(0, cursor))
      const kind = (character: string) => /\s/u.test(character) ? "space" : /[\p{L}\p{N}_]/u.test(character) ? "word" : "other"
      /** Where the character ending at `end` starts, counting combining marks as part of the character they follow. */
      const base = (end: number) => {
        let at = end - 1
        while (at > 0 && /\p{M}/u.test(before[at]!)) at--
        return at
      }
      let end = before.length
      while (end && kind(before[end - 1]!) === "space") end--
      const run = end ? kind(before[base(end)]!) : ""
      while (end && kind(before[base(end)]!) === run) end = base(end)
      before.length = end
      const kept = before.join("")
      return this.edit(kept + input.slice(cursor), kept.length)
    }
    if (name === "backspace") return cursor ? this.edit(input.slice(0, cursor - 1) + input.slice(cursor), cursor - 1) : undefined
    if (name === "delete") return this.edit(input.slice(0, cursor) + input.slice(cursor + 1), cursor)
    if (key.ctrl && name === "u") return this.edit(input.slice(cursor), 0)
    if (key.ctrl && name === "k") return this.edit(input.slice(0, cursor), cursor)
    if (key.ctrl && name === "w") {
      const kept = input.slice(0, cursor).replace(/\S+\s*$/, "")
      return this.edit(kept + input.slice(cursor), kept.length)
    }
    if (key.ctrl && name === "j") return this.insert("\n")
    if (sequence === "?" && !input) return this.handlers.submit("/help")
    if (sequence && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(sequence)) this.insert(sequence)
  }

  private dialogKey(sequence: string | undefined, key: Key) {
    const { name } = key
    const dialog = this.dialog!
    const kept = this.kept(dialog)
    const count = kept.length
    if (name === "escape") return dialog.done(null)
    if (name === "return" || name === "enter") return count ? dialog.done(kept[dialog.selected]) : undefined
    if (name === "up" || name === "down") {
      if (count) dialog.selected = (dialog.selected + (name === "up" ? count - 1 : 1)) % count
      return this.render()
    }
    if (dialog.query === undefined) {
      const digit = Number(sequence)
      if (Number.isInteger(digit) && digit >= 1 && digit <= count) dialog.done(digit - 1)
      return
    }
    const query = name === "backspace" ? dialog.query.slice(0, -1)
      : sequence && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(sequence) ? dialog.query + sequence : dialog.query
    if (query === dialog.query) return
    dialog.query = query
    dialog.selected = 0
    this.render()
  }
}
