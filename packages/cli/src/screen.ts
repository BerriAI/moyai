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

/** A full-terminal transcript with a fixed composer and an independently scrollable history. */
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
  private transcript: string[] = []
  private wrapped: string[] = []
  private wrappedColumns = 0
  /** Null follows new output. A row index holds the view steady while reading earlier output. */
  private scrollTop: number | null = null
  private viewportHeight = 1
  private contentHeight = 0
  private welcome: ((columns: number, rows: number) => string[]) | undefined
  private dialogBodyOffset = 0
  private started = false
  private wasRaw = false
  private lastInterrupt = 0
  private closed = false

  constructor(
    private readonly stdin: NodeJS.ReadStream, private readonly stdout: NodeJS.WriteStream,
    private readonly theme: Theme, private readonly handlers: ScreenHandlers,
  ) {}

  private get columns(): number { return Math.max(1, (this.stdout.columns || 80) - 1) }
  private get height(): number { return Math.max(1, this.stdout.rows || 24) }

  /** The initial view is laid out again on every resize, until the first transcript line arrives. */
  setWelcome(render: (columns: number, rows: number) => string[]) {
    this.welcome = render
    this.render()
  }

  start() {
    if (this.started || this.closed) return
    this.wasRaw = Boolean(this.stdin.isRaw)
    this.started = true
    process.on("exit", this.restore)
    try {
      this.stdout.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?2004h")
      emitKeypressEvents(this.stdin)
      this.stdin.setRawMode(true)
      this.stdin.resume()
      this.stdin.on("keypress", this.onKey)
      this.stdout.on("resize", this.render)
      this.render()
    } catch (error) {
      this.close()
      throw error
    }
  }

  private readonly restore = () => this.close()

  close() {
    if (this.closed) return
    this.title("")
    this.closed = true
    clearInterval(this.ticker)
    clearTimeout(this.noticeTimer)
    process.off("exit", this.restore)
    this.stdin.off("keypress", this.onKey)
    this.stdout.off("resize", this.render)
    this.dialog?.done(null)
    if (this.started) {
      this.stdout.write(`${SYNC_OFF}\x1b[0m\x1b[?2004l\x1b[?1049l\x1b[?25h`)
      try { this.stdin.setRawMode(this.wasRaw) } catch { /* The input may have closed already. */ }
      this.stdin.pause()
    }
  }

  /** Retains logical lines so a resized terminal can rewrap earlier messages. */
  print(lines: string[]) {
    if (this.closed) return
    this.transcript.push(...lines)
    if (this.wrappedColumns === this.columns) this.wrapped.push(...lines.flatMap(line => wrap(line, this.columns)))
    this.render()
  }

  readonly render = () => {
    if (!this.started || this.closed) return
    this.stdout.write(SYNC_ON)
    try { this.draw() } finally { this.stdout.write(SYNC_OFF) }
  }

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
      this.dialogBodyOffset = 0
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

  private dialogRows(): string[] {
    const { theme, columns, height } = this
    const dialog = this.dialog!
    const { title, body, options, selected, query } = dialog
    const bordered = columns >= 6 && height >= 5
    const inner = Math.max(1, columns - (bordered ? 4 : 0))
    const kept = this.kept(dialog)
    const heading = height >= 4 ? [theme.bold(theme.accent(truncate(title, inner)))] : []
    if (height >= 8) heading.push("")
    const search = query !== undefined && height >= 6 ? [truncate(`Search: ${query || "type to filter"}`, inner)] : []
    if (search.length && height >= 8) search.push("")
    const hintHeight = height >= 3 ? 1 : 0
    const fixed = (bordered ? 2 : 0) + heading.length + search.length + hintHeight
    const details = body.flatMap(line => wrap(line, inner))
    const bodyHeight = Math.min(details.length, Math.floor(height / 3), Math.max(0, height - fixed - 1))
    this.dialogBodyOffset = Math.min(this.dialogBodyOffset, Math.max(0, details.length - bodyHeight))
    const page = Math.max(1, Math.min(PAGE, height - fixed - bodyHeight))
    const first = Math.max(0, Math.min(selected - (page >> 1), kept.length - page))
    const choices = kept.length ? kept.slice(first, first + page).map((index, row) => {
      const label = `${first + row === selected ? "❯" : " "} ${query === undefined ? `${index + 1}. ` : ""}${options[index]}`
      const text = truncate(label, inner)
      return first + row === selected ? theme.accent(text) : text
    }) : [theme.muted(truncate("Nothing matches", inner))]
    const content = [...heading, ...details.slice(this.dialogBodyOffset, this.dialogBodyOffset + bodyHeight), ...search, ...choices]
    const rows = bordered ? [
      theme.accent(`╭${"─".repeat(columns - 2)}╮`),
      ...content.map(row => `${theme.accent("│")} ${row}${" ".repeat(Math.max(0, inner - width(row)))} ${theme.accent("│")}`),
      theme.accent(`╰${"─".repeat(columns - 2)}╯`),
    ] : content
    const position = kept.length > page ? `${selected + 1} of ${kept.length} · ` : ""
    const detailHint = details.length > bodyHeight ? "PgUp/PgDn: details · " : ""
    if (hintHeight) rows.push(theme.muted(truncate(`${position}${detailHint}↑↓ to choose · enter to confirm · esc to cancel`, columns)))
    return rows.slice(0, height)
  }

  private composer(): { rows: string[]; row: number; column: number } {
    const { theme, columns, height } = this
    const prefix = columns > 2 ? 2 : 0
    const inner = Math.max(1, columns - prefix)
    const input = wrap(this.input, inner)
    const before = wrap(this.input.slice(0, this.cursor), inner)
    const cursorRow = before.length - 1
    const framed = height >= 4
    const matches = this.matches()
    const menuHeight = Math.min(matches.length, 5, Math.max(0, height - 5), Math.floor(height / 3))
    const footerHeight = menuHeight || (height >= 2 ? 1 : 0)
    const inputHeight = Math.max(1, Math.min(input.length, 8, Math.floor(height / 3) || 1, height - (framed ? 2 : 0) - footerHeight))
    const first = Math.max(0, Math.min(cursorRow - inputHeight + 1, input.length - inputHeight))
    const rule = theme.muted("─".repeat(columns))
    const rows = framed ? [rule] : []
    rows.push(...input.slice(first, first + inputHeight).map((line, index) => `${prefix ? (first + index ? "  " : theme.accent(">") + " ") : ""}${line}`))
    const row = (framed ? 1 : 0) + cursorRow - first
    if (framed) rows.push(rule)
    if (menuHeight) {
      const start = Math.max(0, Math.min(this.menu - (menuHeight >> 1), matches.length - menuHeight))
      rows.push(...matches.slice(start, start + menuHeight).map(({ name, description }, index) => {
        const text = truncate(`  ${name.padEnd(12)} ${description}`, columns)
        return start + index === this.menu ? theme.accent(text) : theme.muted(text)
      }))
    } else if (footerHeight) {
      const label = this.notice || (this.scrollTop !== null ? "PgUp/PgDn to scroll · Ctrl-End for latest" : this.label)
      const right = truncate(this.status, Math.max(columns >> 1, columns - 3 - width(label)))
      const left = truncate(label, Math.max(0, columns - 3 - width(right)))
      rows.push(truncate(`  ${theme.muted(left)}${" ".repeat(Math.max(1, columns - 2 - width(left) - width(right)))}${theme.muted(right)}`, columns))
    }
    return { rows, row, column: Math.min(columns, prefix + width(before.at(-1)!)) }
  }

  private draw() {
    const { columns, height, theme } = this
    let rows: string[]
    let at = { row: 0, column: 0 }
    if (this.dialog) {
      const dialog = this.dialogRows()
      const top = Math.max(0, (height - dialog.length) >> 1)
      rows = [...Array<string>(top).fill(""), ...dialog]
    } else {
      const composer = this.composer()
      const activity = this.activity && height > composer.rows.length + 1 ? [truncate(
        `${theme.accent(`${FRAMES[this.frame % FRAMES.length]} ${this.activity}…`)} ${theme.muted(`(${Math.floor((Date.now() - this.since) / 1000)}s · esc to interrupt)`)}`, columns,
      )] : []
      const available = Math.max(0, height - composer.rows.length - activity.length)
      this.viewportHeight = Math.max(1, available)
      if (this.wrappedColumns !== columns) {
        this.wrapped = this.transcript.flatMap(line => wrap(line, columns))
        this.wrappedColumns = columns
      }
      const content = [...this.wrapped, ...(this.pending ? wrap(this.pending, columns) : [])]
      this.contentHeight = content.length
      let viewport: string[] = []
      if (!content.length && this.welcome && available) {
        const welcome = this.welcome(columns, available).slice(0, available).map(line => truncate(line, columns))
        const left = Math.max(0, (columns - Math.max(0, ...welcome.map(width))) >> 1)
        viewport = [...Array<string>(Math.max(0, (available - welcome.length) >> 1)).fill(""), ...welcome.map(line => " ".repeat(left) + line)]
      } else {
        const end = Math.max(0, content.length - available)
        if (this.scrollTop !== null) this.scrollTop = Math.min(this.scrollTop, end)
        const top = this.scrollTop ?? end
        viewport = content.slice(top, top + available)
      }
      rows = [...viewport, ...Array<string>(Math.max(0, available - viewport.length)).fill(""), ...activity, ...composer.rows]
      at = { row: available + activity.length + composer.row, column: composer.column }
    }
    rows.push(...Array<string>(Math.max(0, height - rows.length)).fill(""))
    this.stdout.write(`\x1b[?25l\x1b[H${rows.map(row => truncate(row, columns) + "\x1b[K").join("\r\n")}`)
    this.stdout.write(`\x1b[${Math.min(height, at.row + 1)};${at.column + 1}H${this.dialog ? "" : "\x1b[?25h"}`)
  }

  private scroll(direction: -1 | 1) {
    const end = Math.max(0, this.contentHeight - this.viewportHeight)
    const top = Math.max(0, Math.min(end, (this.scrollTop ?? end) + direction * Math.max(1, this.viewportHeight >> 1)))
    this.scrollTop = top === end ? null : top
    this.render()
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
    if (name === "pageup" || name === "pagedown") return this.scroll(name === "pageup" ? -1 : 1)
    if (key.ctrl && (name === "home" || name === "end")) {
      this.scrollTop = name === "home" ? 0 : null
      return this.render()
    }
    const { input, cursor } = this
    const matches = this.matches()
    if (this.pasting) return this.insert(name === "return" || name === "enter" ? "\n" : sequence && !key.ctrl && !key.meta ? sequence : "")
    if (name === "return" || name === "enter") {
      if (key.meta || key.shift || name === "enter") return this.insert("\n")
      if (input.endsWith("\\") && cursor === input.length) return this.edit(input.slice(0, -1) + "\n", cursor)
      if (!input.trim()) return
      this.scrollTop = null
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
    if (name === "pageup" || name === "pagedown") {
      this.dialogBodyOffset = Math.max(0, this.dialogBodyOffset + (name === "pageup" ? -1 : 1) * Math.max(1, Math.floor(this.height / 3)))
      return this.render()
    }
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
