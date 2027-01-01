export interface DiffLine {
  kind: "add" | "del" | "context"
  text: string
  oldLine?: number
  newLine?: number
}

export interface DiffHunk {
  header: string
  lines: DiffLine[]
}

export interface FileDiff {
  hunks: DiffHunk[]
  binary: boolean
  additions: number
  deletions: number
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/**
 * Parses one file's unified diff, as produced by `git diff`, into hunks of
 * numbered lines. Binary patches report `binary` instead of hunks.
 */
export function parseUnifiedDiff(patch: string): FileDiff {
  const hunks: DiffHunk[] = []
  let hunk: DiffHunk | undefined
  let oldLine = 0
  let newLine = 0
  let additions = 0
  let deletions = 0
  let binary = false
  // Split keeps CRLF content intact: only the trailing LF separates diff lines.
  const lines = patch.split("\n")
  if (lines.at(-1) === "") lines.pop()
  for (const line of lines) {
    const header = HUNK_HEADER.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
      hunk = { header: line, lines: [] }
      hunks.push(hunk)
      continue
    }
    if (!hunk) {
      if (line.startsWith("Binary files ") || line === "GIT binary patch") binary = true
      continue
    }
    if (line.startsWith("+")) {
      hunk.lines.push({ kind: "add", text: line.slice(1), newLine: newLine++ })
      additions++
    } else if (line.startsWith("-")) {
      hunk.lines.push({ kind: "del", text: line.slice(1), oldLine: oldLine++ })
      deletions++
    } else if (line.startsWith(" ") || line === "") {
      hunk.lines.push({ kind: "context", text: line.slice(1), oldLine: oldLine++, newLine: newLine++ })
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file" annotates the previous line; keep numbering unchanged.
      continue
    } else {
      // The next file header in a multi-file patch ends this file's hunks.
      hunk = undefined
      if (line.startsWith("Binary files ") || line === "GIT binary patch") binary = true
    }
  }
  return { hunks, binary, additions, deletions }
}

/** Lines drawn as one block. A block is a little taller than a phone screen. */
export const DIFF_BLOCK_LINES = 50

/** Splits a hunk's lines into blocks, so a view can lay out only the blocks near the screen. */
export function diffBlocks(lines: DiffLine[], size = DIFF_BLOCK_LINES): DiffLine[][] {
  const blocks: DiffLine[][] = []
  for (let start = 0; start < lines.length; start += size) blocks.push(lines.slice(start, start + size))
  return blocks
}

/**
 * The browser lays a block out when it comes near the screen, which a fast scroll through a long file has to wait
 * for. Asking for a line's box lays its block out without painting it, and the browser keeps the result, so this
 * works through the blocks one at a time in quiet moments. Returns a function that stops.
 */
export function layOutBlocksWhenIdle(
  blocks: ArrayLike<{ firstElementChild: { getBoundingClientRect(): unknown } | null }>,
  schedule: (step: () => void) => void = step => { window.requestIdleCallback ? window.requestIdleCallback(step) : window.setTimeout(step, 50) },
): () => void {
  let next = 0
  let stopped = false
  const step = () => {
    if (stopped) return
    blocks[next++].firstElementChild?.getBoundingClientRect()
    if (next < blocks.length) schedule(step)
  }
  if (blocks.length) schedule(step)
  return () => { stopped = true }
}

/**
 * The widest line of a diff in monospace columns, so every block can be as wide as the widest one before it is drawn.
 * A tab runs to the next multiple of eight and any other character outside ASCII counts as two, which is never too few
 * for the usual wide scripts.
 */
export function diffColumns(diff: FileDiff): number {
  let widest = 0
  for (const hunk of diff.hunks) {
    for (const { text } of hunk.lines) {
      // No line shorter than the widest so far can beat it, since a character is at least one column.
      if (text.length * 8 <= widest) continue
      let columns = 0
      for (let at = 0; at < text.length; at++) {
        const code = text.charCodeAt(at)
        columns = code === 9 ? (Math.floor(columns / 8) + 1) * 8 : columns + (code > 126 ? 2 : 1)
      }
      if (columns > widest) widest = columns
    }
  }
  return widest
}

export function formatByteSize(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

/** Decodes a base64 payload as UTF-8 text. */
export function decodeBase64Text(content: string): string {
  const bytes = Uint8Array.from(atob(content), char => char.charCodeAt(0))
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
}
