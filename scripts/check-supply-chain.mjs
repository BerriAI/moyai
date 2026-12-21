#!/usr/bin/env node
// Static supply-chain invariants for this repository. Dependency-free; run with
// `node scripts/check-supply-chain.mjs [repo-root]`. Exits 1 with file:line findings.
//
// Invariants:
//   image-digest       Every external image in a Dockerfile (FROM, COPY --from, RUN --mount from=,
//                      ARG defaults used as images, the `# syntax=` directive) and every workflow
//                      `image:` is pinned with @sha256:<64 hex>. Build-stage aliases are fine.
//   remote-exec        Remote content is never piped or substituted into a shell or interpreter
//                      (Dockerfiles, scripts/*.sh, workflow `run:` steps). ADD of a URL needs --checksum.
//   unverified-archive A download piped straight into `tar` is only accepted when a sha256/sha512
//                      check (sha256sum, sha512sum, shasum -a 256|512, openssl dgst) appears in the
//                      same unit: one Dockerfile instruction, one workflow `run:` step, or one
//                      blank-line-separated block of a shell script. This is a heuristic, not proof.
//   package-install    Dockerfiles do not use `npm install -g`, `pnpm add -g`, `yarn global add`,
//                      `npx -y`, or `pip install` without --require-hashes; global tools come from a
//                      committed lockfile via `npm ci`.
//   action-pin         Every workflow `uses:` is a 40-hex commit SHA (`./` local actions and
//                      `docker://...@sha256:` are fine).
//   mutable-download   scripts/*.sh fetch GitHub archive/codeload tarballs only by 40-hex commit SHA,
//                      followed by a checksum check in the same block.
//   sandbox-egress     A chart NetworkPolicy for sandboxes has no allow-all `- {}` rule.
//
// Escape hatch: `# supply-chain-allow: <reason>` (or `// supply-chain-allow: <reason>`) at the end of
// the offending line, or alone on the line above it, suppresses that one finding. Every suppression
// is printed so reviewers see it; a suppression without a reason is ignored.

import { readdirSync, readFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"

const DIGEST = /@sha256:[0-9a-f]{64}$/
const SHA40 = /^[0-9a-f]{40}$/
const CHECKSUM = /\bsha(?:256|512)sum\b|\bshasum\s+(?:-a\s*|--algorithm[=\s]+)(?:256|512)\b|\bopenssl\s+dgst\s+-sha(?:256|512)\b/
const ALLOW = /(?:#|\/\/)\s*supply-chain-allow:(.*)$/
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "coverage"])

// Regex building blocks for one shell command: anything except a command separator,
// allowing backslash-newline continuations. A pipe may be followed by a newline.
const CMD = String.raw`(?:\\\n|&(?!&)|[^|;&\n])*`
const PIPE = String.raw`\|(?!\|)[ \t]*(?:\\?\n[ \t]*)*`
const FETCH = String.raw`\b(?:curl|wget)\b`
const PREFIX = String.raw`(?:sudo\s+(?:-\S+\s+)*)?(?:env\s+(?:-\S+\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\S*\/)?`
const INTERPRETER = String.raw`(?:(?:ba|da|k|z|fi)?sh|python[0-9.]*|perl|ruby|node)(?![\w.-])`
const PIPE_TO_SHELL = new RegExp(`${FETCH}${CMD}(?:${PIPE}${CMD})*?${PIPE}${PREFIX}${INTERPRETER}`, "g")
const SUBST_TO_SHELL = new RegExp(
  String.raw`(?:\b(?:(?:ba|da|k|z)?sh|source|eval)|(?:^|[\s;&])\.)\s+(?:-\S+\s+)*["']?(?:<\(|\$\()\s*(?:curl|wget)\b`,
  "gm",
)
const PIPE_TO_TAR = new RegExp(`${FETCH}${CMD}(?:${PIPE}${CMD})*?${PIPE}(?:sudo\\s+)?tar\\b`, "g")
const ARCHIVE_URL = /https?:\/\/(?:github\.com\/[^/\s"']+\/[^/\s"']+\/archive\/|codeload\.github\.com\/)[^\s"'|)]*/g

function lineOf(unit, index) {
  let line = unit.line
  for (let i = 0; i < index; i++) if (unit.text[i] === "\n") line++
  return line
}

// Blank out comment-only lines so prose never matches, while keeping line numbers.
function blankComments(lines) {
  return lines.map((l) => (/^\s*#/.test(l) ? "" : l))
}

function checkRemoteExec(unit, add) {
  for (const m of unit.text.matchAll(PIPE_TO_SHELL)) {
    add(lineOf(unit, m.index), "remote-exec", "remote content is piped into a shell or interpreter; download, verify a checksum, then run")
  }
  for (const m of unit.text.matchAll(SUBST_TO_SHELL)) {
    add(lineOf(unit, m.index), "remote-exec", "remote content is executed via substitution; download, verify a checksum, then run")
  }
  if (CHECKSUM.test(unit.text)) return
  for (const m of unit.text.matchAll(PIPE_TO_TAR)) {
    add(lineOf(unit, m.index), "unverified-archive", "download is piped into tar without a sha256/sha512 check in the same step")
  }
}

// The text of one shell command starting at `index`, up to the next separator.
function segmentFrom(text, index) {
  const rest = text.slice(index).replace(/\\\n/g, "  ")
  const end = rest.search(/&&|\|\||;|\||\n/)
  return end < 0 ? rest : rest.slice(0, end)
}

function checkPackageInstalls(unit, add) {
  const rules = [
    [/\bnpm\s+(?:install|i|add)\b/g, (s) => /\s(?:-g|--global|--location[= ]global)(?=\s|$)/.test(s), "global npm install"],
    [/\bpnpm\s+(?:add|install|i)\b/g, (s) => /\s(?:-g|--global)(?=\s|$)/.test(s), "global pnpm install"],
    [/\byarn\s+global\s+add\b/g, () => true, "global yarn install"],
    [/\bnpx\b/g, (s) => /\s(?:-y|--yes)(?=\s|$)/.test(s), "npx --yes fetches an unpinned package"],
    [/\bpip[0-9.]*\s+install\b/g, (s) => !/\s--require-hashes(?=\s|$)/.test(s), "pip install without --require-hashes"],
  ]
  for (const [re, bad, what] of rules) {
    for (const m of unit.text.matchAll(re)) {
      if (bad(segmentFrom(unit.text, m.index))) {
        add(lineOf(unit, m.index), "package-install", `${what}; install tools from a committed lockfile (npm ci) instead`)
      }
    }
  }
}

function dockerInstructions(text) {
  const lines = text.split("\n")
  const out = []
  let cur = null
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!cur) {
      if (trimmed === "" || trimmed.startsWith("#")) continue
      cur = { line: i + 1, parts: [] }
    } else if (trimmed === "" || trimmed.startsWith("#")) {
      cur.parts.push("")
      continue
    }
    cur.parts.push(raw)
    if (!/\\\s*$/.test(raw)) {
      const unitText = cur.parts.join("\n")
      const keyword = unitText.trimStart().split(/\s+/, 1)[0].toUpperCase()
      out.push({ line: cur.line, text: unitText, keyword, args: unitText.trimStart().slice(keyword.length).replace(/\\\n/g, " ").trim() })
      cur = null
    }
  }
  return out
}

export function checkDockerfile(file, text) {
  const findings = []
  const add = (line, rule, message) => findings.push({ file, line, rule, message })
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    const m = t.match(/^#\s*syntax\s*=\s*(\S+)/i)
    if (m && !DIGEST.test(m[1])) add(i + 1, "image-digest", `syntax directive ${m[1]} is not pinned by @sha256 digest`)
    if (t && !t.startsWith("#")) break
  }

  const args = new Map()
  const stages = new Set(["scratch"])
  const checkRef = (ref, line, what) => {
    if (!ref) return
    const vars = [...ref.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)]
    if (vars.length === 0) {
      if (stages.has(ref.toLowerCase()) || /^\d+$/.test(ref) || DIGEST.test(ref)) return
      add(line, "image-digest", `${what} ${ref} is not pinned by @sha256 digest`)
      return
    }
    let expanded = ref
    for (const v of vars) {
      const arg = args.get(v[1])
      if (!arg || arg.value === undefined) {
        add(line, "image-digest", `${what} uses ARG ${v[1]} without a default; give it a digest-pinned default`)
        return
      }
      expanded = expanded.replace(v[0], arg.value)
    }
    if (stages.has(expanded.toLowerCase()) || DIGEST.test(expanded)) return
    const argLine = args.get(vars[0][1]).line
    add(argLine, "image-digest", `ARG default ${expanded} (used by ${what} on line ${line}) is not pinned by @sha256 digest`)
  }

  for (const ins of dockerInstructions(text)) {
    if (ins.keyword === "ARG") {
      for (const tok of ins.args.split(/\s+/)) {
        const m = tok.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/)
        if (m) args.set(m[1], { value: m[2]?.replace(/^(["'])(.*)\1$/, "$2"), line: ins.line })
      }
    } else if (ins.keyword === "FROM") {
      const toks = ins.args.split(/\s+/).filter((t) => !t.startsWith("--"))
      checkRef(toks[0], ins.line, "FROM image")
      if (toks[1]?.toUpperCase() === "AS" && toks[2]) stages.add(toks[2].toLowerCase())
    } else if (ins.keyword === "COPY" || ins.keyword === "ADD") {
      const from = ins.args.match(/(?:^|\s)--from=(\S+)/)
      if (from) checkRef(from[1].replace(/^(["'])(.*)\1$/, "$2"), ins.line, "COPY --from image")
      if (ins.keyword === "ADD" && /(?:^|\s)https?:\/\//.test(ins.args) && !/(?:^|\s)--checksum=sha256:[0-9a-f]{64}\b/.test(ins.args)) {
        add(ins.line, "remote-exec", "ADD of a remote URL without --checksum=sha256:")
      }
    } else if (ins.keyword === "RUN") {
      for (const m of ins.args.matchAll(/--mount=\S*?\bfrom=([^,\s]+)/g)) checkRef(m[1], ins.line, "RUN --mount from image")
      checkRemoteExec(ins, add)
      checkPackageInstalls(ins, add)
    }
  }
  return dedupe(findings)
}

export function checkWorkflow(file, text) {
  const findings = []
  const add = (line, rule, message) => findings.push({ file, line, rule, message })
  const lines = text.split("\n")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const uses = line.match(/^\s*(?:-\s+)?uses:\s*(['"]?)([^'"\s#]+)\1/)
    if (uses) {
      const ref = uses[2]
      if (ref.startsWith("docker://")) {
        if (!DIGEST.test(ref)) add(i + 1, "action-pin", `${ref} is not pinned by @sha256 digest`)
      } else if (!ref.startsWith("./") && !SHA40.test(ref.slice(ref.lastIndexOf("@") + 1))) {
        add(i + 1, "action-pin", `${ref} is not pinned to a 40-hex commit SHA`)
      }
    }
    const image = line.match(/^\s*(?:-\s+)?image:\s*(['"]?)([^'"\s#]+)\1/)
    if (image && !DIGEST.test(image[2])) add(i + 1, "image-digest", `image ${image[2]} is not pinned by @sha256 digest`)

    const run = line.match(/^\s*(?:-\s+)?run:\s*(.*)$/)
    if (run) {
      const keyIndent = line.indexOf("run:")
      let end = i + 1
      if (/^[|>][-+0-9]*\s*(?:#.*)?$/.test(run[1])) {
        while (end < lines.length && (lines[end].trim() === "" || lines[end].search(/\S/) > keyIndent)) end++
      }
      const unit = { line: i + 1, text: blankComments(lines.slice(i, end)).join("\n") }
      checkRemoteExec(unit, add)
    }
  }
  return dedupe(findings)
}

function paragraphs(text) {
  const lines = blankComments(text.split("\n"))
  const out = []
  let start = 0
  for (let i = 0; i <= lines.length; i++) {
    if (i === lines.length || lines[i].trim() === "") {
      if (i > start) out.push({ line: start + 1, text: lines.slice(start, i).join("\n") })
      start = i + 1
    }
  }
  return out
}

// Literal or `${NAME:-default}` values of simple shell assignments, for resolving URLs.
function shellDefaults(text) {
  const vars = new Map()
  for (const m of text.matchAll(/^\s*(?:export\s+|readonly\s+|local\s+)?([A-Za-z_][A-Za-z0-9_]*)=(\S*)/gm)) {
    let v = m[2].replace(/^(["'])(.*)\1$/, "$2")
    const d = v.match(/^\$\{[A-Za-z_][A-Za-z0-9_]*:?-(.*)\}$/)
    if (d) v = d[1]
    if (!vars.has(m[1])) vars.set(m[1], v)
  }
  return vars
}

export function checkShellScript(file, text) {
  const findings = []
  const add = (line, rule, message) => findings.push({ file, line, rule, message })
  const vars = shellDefaults(text)
  for (const unit of paragraphs(text)) {
    checkRemoteExec(unit, add)
    for (const m of unit.text.matchAll(ARCHIVE_URL)) {
      const url = m[0].replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, name) => vars.get(name) ?? all)
      if (!/(?:^|[^0-9a-f])[0-9a-f]{40}(?![0-9a-f])/.test(url)) {
        add(lineOf(unit, m.index), "mutable-download", "archive download uses a mutable tag or branch; reference a 40-hex commit SHA")
      } else if (!CHECKSUM.test(unit.text.slice(m.index))) {
        add(lineOf(unit, m.index), "mutable-download", "archive download is not followed by a sha256/sha512 check in the same block")
      }
    }
  }
  return dedupe(findings)
}

export function checkChartTemplate(file, text) {
  const findings = []
  const lines = text.split("\n")
  let start = 0
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length && !/^---\s*$/.test(lines[i])) continue
    const doc = lines.slice(start, i)
    const isSandboxPolicy = doc.some((l) => /^kind:\s*NetworkPolicy\s*$/.test(l)) && doc.some((l) => /^\s+name:.*sandbox/.test(l))
    if (isSandboxPolicy) {
      doc.forEach((l, j) => {
        if (/^\s*-\s*\{\s*\}\s*(?:#.*)?$/.test(l)) {
          findings.push({ file, line: start + j + 1, rule: "sandbox-egress", message: "sandbox NetworkPolicy contains an allow-all `- {}` rule" })
        }
      })
    }
    start = i + 1
  }
  return findings
}

function dedupe(findings) {
  const seen = new Set()
  return findings.filter((f) => {
    const key = `${f.line}\0${f.rule}\0${f.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function allowReason(lines, line) {
  const same = lines[line - 1]?.match(ALLOW)
  if (same && same[1].trim()) return same[1].trim()
  const prev = lines[line - 2]
  if (prev && /^\s*(?:#|\/\/)/.test(prev)) {
    const m = prev.match(ALLOW)
    if (m && m[1].trim()) return m[1].trim()
  }
  return null
}

export function kindOf(relPath) {
  const p = relPath.split(sep).join("/")
  const name = basename(p)
  if (name === "Dockerfile" || /^Dockerfile\./.test(name) || /\.Dockerfile$/.test(name)) return "dockerfile"
  if (/(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(p)) return "workflow"
  if (/^scripts\/[^/]+\.sh$/.test(p)) return "shell"
  if (/^charts\/[^/]+\/templates\/[^/]+\.ya?ml$/.test(p)) return "chart"
  return null
}

const CHECKERS = { dockerfile: checkDockerfile, workflow: checkWorkflow, shell: checkShellScript, chart: checkChartTemplate }

// Check one file's contents. Returns { findings, suppressed }; suppressed entries carry a reason.
export function checkFile(relPath, text, kind = kindOf(relPath)) {
  if (!kind) return { findings: [], suppressed: [] }
  const lines = text.split("\n")
  const findings = []
  const suppressed = []
  for (const f of CHECKERS[kind](relPath, text)) {
    const reason = allowReason(lines, f.line)
    if (reason) suppressed.push({ ...f, reason })
    else findings.push(f)
  }
  return { findings, suppressed }
}

function* walk(root, dir = root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walk(root, join(dir, entry.name))
    } else if (entry.isFile()) {
      yield relative(root, join(dir, entry.name)).split(sep).join("/")
    }
  }
}

export function checkRepo(root) {
  const findings = []
  const suppressed = []
  for (const rel of [...walk(root)].sort()) {
    const kind = kindOf(rel)
    if (!kind) continue
    const result = checkFile(rel, readFileSync(join(root, rel), "utf8"), kind)
    findings.push(...result.findings)
    suppressed.push(...result.suppressed)
  }
  return { findings, suppressed }
}

function main() {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."))
  const { findings, suppressed } = checkRepo(root)
  if (suppressed.length) {
    console.log(`supply-chain: ${suppressed.length} suppressed finding(s) for review:`)
    for (const f of suppressed) console.log(`  ${f.file}:${f.line}: [${f.rule}] ${f.message} (allowed: ${f.reason})`)
  }
  if (findings.length) {
    console.error(`supply-chain: ${findings.length} finding(s):`)
    for (const f of findings) console.error(`${f.file}:${f.line}: [${f.rule}] ${f.message}`)
    process.exitCode = 1
  } else {
    console.log("supply-chain: ok")
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
