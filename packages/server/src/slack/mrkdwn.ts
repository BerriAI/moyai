import { slackifyMarkdown } from "slackify-markdown"

/**
 * Agent Markdown to Slack mrkdwn.
 *
 * slackify-markdown does the inline work (emphasis, links, escaping), but its
 * block output reads poorly in Slack: GFM tables arrive as raw pipes, task
 * boxes vanish, list markers are padded to four columns, loose lists keep
 * their blank lines and rules print as `***`. The renderer runs small,
 * single-purpose passes around it: Markdown passes before conversion and
 * mrkdwn passes after. Every pass leaves fenced code untouched.
 */
export interface TextPass {
  apply(text: string): string
}

const fence = /^ {0,3}(```|~~~)/

/** Applies a line-level edit to prose only, never inside fenced code. */
export class ProseLines {
  static map(text: string, edit: (lines: string[]) => string[]): string {
    const out: string[] = []
    let prose: string[] = []
    let open: string | undefined
    const flush = () => {
      if (prose.length) out.push(...edit(prose))
      prose = []
    }
    for (const line of text.split("\n")) {
      const marker = line.match(fence)?.[1]
      if (open) {
        out.push(line)
        if (marker === open) open = undefined
      } else if (marker) {
        flush()
        out.push(line)
        open = marker
      } else prose.push(line)
    }
    flush()
    return out.join("\n")
  }
}

/** A parsed GFM table, laid out as aligned monospace text. */
export class MarkdownTable {
  private static readonly divider = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/

  private constructor(private readonly header: string[], private readonly rows: string[][]) {}

  /** Returns the table starting at `lines[start]` and how many lines it spans. */
  static parse(lines: string[], start: number): { table: MarkdownTable; length: number } | undefined {
    const head = lines[start]
    const divider = lines[start + 1]
    if (!head?.includes("|") || !divider || !MarkdownTable.divider.test(divider) || !divider.includes("-")) return
    const header = MarkdownTable.cells(head)
    if (header.length !== MarkdownTable.cells(divider).length) return
    let end = start + 2
    while (end < lines.length && lines[end].includes("|") && lines[end].trim()) end++
    const rows = lines.slice(start + 2, end).map(MarkdownTable.cells)
    return { table: new MarkdownTable(header, rows), length: end - start }
  }

  private static cells(line: string): string[] {
    const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "")
    return trimmed.split(/(?<!\\)\|/).map(cell => MarkdownTable.plain(cell.trim().replace(/\\\|/g, "|")))
  }

  /** Code blocks show markup literally, so keep only what a reader needs. */
  private static plain(cell: string): string {
    return cell
      .replace(/!?\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, label: string, url: string) =>
        !label || label === url ? url : `${label} (${url})`)
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(?<![\w*])([*_])(?!\s)(.+?)(?<!\s)\1(?![\w*])/g, "$2")
      .replace(/~~(.+?)~~/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/<br\s*\/?>/gi, " ")
  }

  private static width(text: string) {
    return [...text].length
  }

  toMonospace(): string {
    const columns = Math.max(this.header.length, ...this.rows.map(row => row.length))
    const rows = [this.header, ...this.rows].map(row => Array.from({ length: columns }, (_, i) => row[i] ?? ""))
    const widths = Array.from({ length: columns }, (_, i) => Math.max(...rows.map(row => MarkdownTable.width(row[i]))))
    const line = (row: string[]) => row.map((cell, i) => cell + " ".repeat(widths[i] - MarkdownTable.width(cell))).join("  ").trimEnd()
    const rule = widths.map(width => "─".repeat(width)).join("  ")
    return [line(rows[0]), rule, ...rows.slice(1).map(line)].join("\n")
  }
}

/** Slack has no tables, so a GFM table becomes an aligned code block. */
export class TablePass implements TextPass {
  apply(text: string) {
    return ProseLines.map(text, lines => {
      const out: string[] = []
      for (let i = 0; i < lines.length; i++) {
        const parsed = MarkdownTable.parse(lines, i)
        if (!parsed) {
          out.push(lines[i])
          continue
        }
        if (out.length && out.at(-1)!.trim()) out.push("")
        out.push("```", parsed.table.toMonospace(), "```")
        if (lines[i + parsed.length]?.trim()) out.push("")
        i += parsed.length - 1
      }
      return out
    })
  }
}

/** Keeps GFM task state, which the converter would otherwise drop. */
export class TaskListPass implements TextPass {
  apply(text: string) {
    return ProseLines.map(text, lines => lines.map(line =>
      line.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]\s+/, (_, marker: string, state: string) =>
        `${marker}${state === " " ? "☐" : "☑"} `)))
  }
}

/**
 * Tightens list layout: one space after each marker, nested items indented
 * under their parent's text, and no blank lines between items.
 */
export class ListLayoutPass implements TextPass {
  private static readonly item = /^((?: {4})*)(•|\d+\.)\s+(.*)$/
  private static readonly step = 4

  /** A blank line between two items of the same kind belongs to one loose list. */
  private static sameList(previous: string | undefined, marker: string) {
    const kind = (m: string) => m === "•" ? "bullet" : "ordered"
    const before = previous?.match(/^\s*(•|\d+\.) /)?.[1]
    return before !== undefined && kind(before) === kind(marker)
  }

  apply(text: string) {
    return ProseLines.map(text, lines => {
      // indents[level] is where text at that nesting level now starts.
      const indents: number[] = [0]
      const out: string[] = []
      for (const line of lines) {
        const item = line.match(ListLayoutPass.item)
        if (item) {
          const level = item[1].length / ListLayoutPass.step
          const indent = indents[level] ?? indents.at(-1)!
          indents.length = level + 1
          indents[level] = indent
          indents[level + 1] = indent + item[2].length + 1
          if (out.length && !out.at(-1)!.trim() && ListLayoutPass.sameList(out.at(-2), item[2])) out.pop()
          out.push(`${" ".repeat(indent)}${item[2]} ${item[3]}`)
          continue
        }
        const nested = line.match(/^( {4,})(\S.*)$/)
        if (nested && indents.length > 1) {
          const level = Math.min(Math.floor(nested[1].length / ListLayoutPass.step), indents.length - 1)
          out.push(`${" ".repeat(indents[level])}${nested[2]}`)
          continue
        }
        // Unindented prose ends the list. A blank line may still sit inside a loose one.
        if (line.trim()) indents.length = 1
        out.push(line)
      }
      return out
    })
  }
}

/** Shows a thematic break as a line instead of a literal `***`. */
export class RulePass implements TextPass {
  apply(text: string) {
    return ProseLines.map(text, lines => lines.map(line => /^\s*\*\*\*\s*$/.test(line) ? "──────────" : line))
  }
}

export class SlackMrkdwnRenderer {
  static readonly default = new SlackMrkdwnRenderer(
    [new TablePass(), new TaskListPass()],
    [new ListLayoutPass(), new RulePass()],
  )

  constructor(
    private readonly before: TextPass[],
    private readonly after: TextPass[],
    private readonly convert: (markdown: string) => string = slackifyMarkdown,
  ) {}

  render(markdown: string): string {
    let converted: string
    try {
      converted = this.convert(this.before.reduce((text, pass) => pass.apply(text), markdown))
    } catch {
      // An unparseable link must not prevent delivery of the reply.
      return markdown
    }
    const rendered = this.after.reduce((text, pass) => pass.apply(text), converted).trimEnd()
    return rendered || markdown
  }
}
