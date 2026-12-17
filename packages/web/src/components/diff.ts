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
