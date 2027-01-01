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
//   unverified-archive A download piped straight into `tar`, or a unit that downloads a file and
//                      extracts with `tar`, is only accepted when a sha256/sha512 check (sha256sum,
//                      sha512sum, shasum -a 256|512, openssl dgst) appears in the same unit: one
//                      Dockerfile instruction, one workflow `run:` step, or one blank-line-separated
//                      block of a shell script. This is a heuristic, not proof.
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
// the offending line, or alone on the line above it, suppresses exactly one finding on that line;
// a second finding on the same line needs its own comment (one same-line plus one line-above at
// most). Every suppression is printed so reviewers see it; one without a reason is ignored.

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
// Value-taking sudo flags keep their argument inside the prefix, so `sudo -u root bash` is seen.
const SUDO = String.raw`(?:sudo\s+(?:(?:-[ugCDRTUh]|--(?:user|group|host|chdir|role|type))[=\s]+\S+\s+|-\S+\s+)*)?`
// Likewise for env: `env -u NAME bash` and `env --chdir /x bash` still reach the interpreter.
const ENV = String.raw`(?:(?:\S*\/)?env\s+(?:(?:-[uCS]|--(?:unset|chdir|split-string))[=\s]+\S+\s+|-\S+\s+)*)?`
const PREFIX = SUDO + ENV + String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\S*\/)?`
const INTERPRETER = String.raw`(?:(?:ba|da|k|z|fi)?sh|python[0-9.]*|perl|ruby|node)(?![\w.-])`
const PIPE_TO_SHELL = new RegExp(`${FETCH}${CMD}(?:${PIPE}${CMD})*?${PIPE}${PREFIX}${INTERPRETER}`, "g")
const SUBST_TO_SHELL = new RegExp(
  String.raw`(?:\b(?:${INTERPRETER}|source|eval)|(?:^|[\s;&])\.)\s+(?:-\S+\s+)*["']?(?:<\(|\$\(|${"`"})\s*(?:\S*\/)?(?:curl|wget)\b`,
  "gm",
)
const PIPE_TO_TAR = new RegExp(`${FETCH}${CMD}(?:${PIPE}${CMD})*?${PIPE}${SUDO}tar\\b`, "g")
const FETCH_CMD = new RegExp(`${FETCH}${CMD}`, "g")
const TAR_CMD = new RegExp(String.raw`\btar\b(${CMD})`, "g")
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

// Index of the first curl/wget command that names a URL, literally or through a variable,
// on its own line or a continued one.
function fetchIndex(text) {
  for (const m of text.matchAll(FETCH_CMD)) {
    if (/https?:\/\/|\$[{A-Za-z_]/.test(m[0])) return m.index
  }
  return -1
}

// True when a tar command extracts: old-style `tar xzf`, a short option cluster with `x`
// anywhere among its options (`tar -C dir -xzf a`, also with the archive attached as in
// `-xzf/tmp/a.tgz`), or `--extract`/`--get`. Letters after `f` are a file name, not options.
function tarExtracts(text) {
  for (const m of text.matchAll(TAR_CMD)) {
    const args = m[1].replace(/\\\n/g, " ")
    if (/^\s+[A-Za-z]*x[A-Za-z]*(?=\s|$)/.test(args) || /\s-[A-Za-eg-z]*x/.test(args) || /\s--(?:extract|get)(?=\s|$)/.test(args)) return true
  }
  return false
}

function checkRemoteExec(unit, add) {
  for (const m of unit.text.matchAll(PIPE_TO_SHELL)) {
    add(lineOf(unit, m.index), "remote-exec", "remote content is piped into a shell or interpreter; download, verify a checksum, then run")
  }
  for (const m of unit.text.matchAll(SUBST_TO_SHELL)) {
    add(lineOf(unit, m.index), "remote-exec", "remote content is executed via substitution; download, verify a checksum, then run")
  }
  if (CHECKSUM.test(unit.text)) return
  let piped = false
  for (const m of unit.text.matchAll(PIPE_TO_TAR)) {
    piped = true
    add(lineOf(unit, m.index), "unverified-archive", "download is piped into tar without a sha256/sha512 check in the same step")
  }
  if (!piped) {
    const fetch = fetchIndex(unit.text)
    if (fetch >= 0 && tarExtracts(unit.text)) {
      add(lineOf(unit, fetch), "unverified-archive", "downloaded file is extracted by tar without a sha256/sha512 check in the same step")
    }
  }
}

// The text of one shell command starting at `index`, up to the next separator.
function segmentFrom(text, index) {
  const rest = text.slice(index).replace(/\\\n/g, "  ")
  const end = rest.search(/&&|\|\||;|\||\n/)
  return end < 0 ? rest : rest.slice(0, end)
}

// Commands each tool knows. The first word of a command line that is one of these is the
// subcommand; words before it are options and their values (`npm --prefix /x install`), and
// words after it are arguments (`npm run install` runs a script named install).
const TOOL_COMMANDS = {
  npm: "install i add ci run run-script exec x test t start stop restart rebuild rb pack publish cache config c uninstall remove rm un update up upgrade link ln prune audit version view ls list root prefix init create dedupe outdated doctor explain fund login logout pkg query set get install-test it install-ci-test cit",
  pnpm: "add install i run exec dlx remove rm uninstall un update up upgrade test t start store config fetch rebuild rb prune link ln import patch publish pack audit list ls outdated why create init setup env deploy",
  pip: "install download uninstall freeze inspect list show check config search cache index wheel hash completion debug help",
}

// Options that take their value as the next word. That value is skipped, so one that happens
// to be a command name (`pip --cache-dir download install`) is not read as the subcommand.
const TOOL_VALUE_OPTIONS = {
  npm: "--prefix -C --cache --userconfig --globalconfig --registry --loglevel --location --workspace -w",
  pnpm: "--dir -C --filter -F --store-dir --prefix --loglevel --registry",
  pip: "--cache-dir --python --log --proxy --retries --timeout --exists-action --trusted-host --cert --client-cert --keyring-provider --use-feature --use-deprecated",
}

function subcommandOf(tool, segment) {
  const known = new Set(TOOL_COMMANDS[tool].split(" "))
  const takesValue = new Set(TOOL_VALUE_OPTIONS[tool].split(" "))
  const words = segment.split(/\s+/).slice(1)
  for (let i = 0; i < words.length; i++) {
    if (takesValue.has(words[i])) i++
    else if (!words[i].startsWith("-") && known.has(words[i])) return words[i]
  }
  return undefined
}

function checkPackageInstalls(unit, add) {
  const global = (s) => /\s(?:-g|--global|--location[= ]global)(?=\s|$)/.test(s)
  const rules = [
    ["npm", "npm", ["install", "i", "add"], global, "global npm install"],
    ["pnpm", "pnpm", ["add", "install", "i"], global, "global pnpm install"],
    ["pip[0-9.]*", "pip", ["install"], (s) => !/\s--require-hashes(?=\s|$)/.test(s), "pip install without --require-hashes"],
  ]
  const flag = (line, what) => add(line, "package-install", `${what}; install tools from a committed lockfile (npm ci) instead`)
  for (const [pattern, tool, installs, bad, what] of rules) {
    for (const m of unit.text.matchAll(new RegExp(String.raw`(?<![\w.-])${pattern}(?![\w.-])`, "g"))) {
      const segment = segmentFrom(unit.text, m.index)
      if (installs.includes(subcommandOf(tool, segment)) && bad(segment)) flag(lineOf(unit, m.index), what)
    }
  }
  for (const m of unit.text.matchAll(/\byarn\s+global\s+add\b/g)) flag(lineOf(unit, m.index), "global yarn install")
  for (const m of unit.text.matchAll(/\bnpx\b/g)) {
    if (/\s(?:-y|--yes)(?=\s|$)/.test(segmentFrom(unit.text, m.index))) flag(lineOf(unit, m.index), "npx --yes fetches an unpinned package")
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
      // Docker drops comment and blank lines inside a continued instruction, so keep the
      // continuation alive with a lone backslash instead of breaking the command regexes.
      cur.parts.push("\\")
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

  // Docker scopes ARGs: ones declared before the first FROM are global and are the only ones a
  // FROM line sees. Inside a stage, `ARG NAME=value` is local to that stage and a bare
  // `ARG NAME` brings the global default into scope.
  const globals = new Map()
  let stageArgs = null
  const stages = new Set(["scratch"])
  const checkRef = (ref, line, what, args = globals) => {
    if (!ref) return
    // $VAR, ${VAR}, ${VAR:-default} and ${VAR:+alternate}, as Docker expands them.
    const vars = [...ref.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-+])([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)]
    if (vars.length === 0) {
      if (stages.has(ref.toLowerCase()) || /^\d+$/.test(ref) || DIGEST.test(ref)) return
      add(line, "image-digest", `${what} ${ref} is not pinned by @sha256 digest`)
      return
    }
    let expanded = ref
    let argLine = line
    for (const v of vars) {
      const name = v[1] ?? v[5]
      const arg = args.get(name) ?? globals.get(name)
      // With a colon (`:-`, `:+`) an empty value counts as unset; without one it counts as set.
      // An empty default is a value too, as in `ARG PREFIX=` used as `${PREFIX}node@sha256:...`.
      const declared = arg?.value !== undefined
      const set = declared && (v[2] === ":" ? arg.value !== "" : true)
      let value
      if (v[3] === "+") value = set ? v[4] : ""
      else if (set) value = arg.value
      else if (v[3] === "-") value = v[4]
      else {
        add(line, "image-digest", `${what} uses ARG ${name} without a default; give it a digest-pinned default`)
        return
      }
      if (set && v[3] !== "+" && argLine === line) argLine = arg.line
      expanded = expanded.replace(v[0], value)
    }
    if (stages.has(expanded.toLowerCase()) || DIGEST.test(expanded)) return
    add(argLine, "image-digest", `ARG default ${expanded} (used by ${what} on line ${line}) is not pinned by @sha256 digest`)
  }

  for (const ins of dockerInstructions(text)) {
    if (ins.keyword === "ARG") {
      for (const tok of ins.args.split(/\s+/)) {
        const m = tok.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:=(.*))?$/)
        if (!m) continue
        const arg = { value: m[2]?.replace(/^(["'])(.*)\1$/, "$2"), line: ins.line }
        if (!stageArgs) globals.set(m[1], arg)
        else stageArgs.set(m[1], m[2] === undefined ? (globals.get(m[1]) ?? arg) : arg)
      }
    } else if (ins.keyword === "FROM") {
      const toks = ins.args.split(/\s+/).filter((t) => !t.startsWith("--"))
      checkRef(toks[0], ins.line, "FROM image")
      stageArgs = new Map()
      if (toks[1]?.toUpperCase() === "AS" && toks[2]) stages.add(toks[2].toLowerCase())
    } else if (ins.keyword === "COPY" || ins.keyword === "ADD") {
      const from = ins.args.match(/(?:^|\s)--from=(\S+)/)
      if (from) checkRef(from[1].replace(/^(["'])(.*)\1$/, "$2"), ins.line, "COPY --from image", stageArgs ?? globals)
      if (ins.keyword === "ADD" && /(?:^|\s)https?:\/\//.test(ins.args) && !/(?:^|\s)--checksum=sha256:[0-9a-f]{64}\b/.test(ins.args)) {
        add(ins.line, "remote-exec", "ADD of a remote URL without --checksum=sha256:")
      }
    } else if (ins.keyword === "RUN") {
      for (const m of ins.args.matchAll(/--mount=\S*?\bfrom=([^,\s]+)/g)) checkRef(m[1], ins.line, "RUN --mount from image", stageArgs ?? globals)
      let unit = ins
      // BuildKit flags (`--mount=...`, `--network=none`) may come before an exec-form array.
      const command = ins.args.replace(/^(?:--\S+\s+)+/, "")
      if (command.startsWith("[")) {
        // Exec form: check the joined argv like a shell command.
        try {
          const tokens = JSON.parse(command)
          if (Array.isArray(tokens)) unit = { line: ins.line, text: tokens.join(" ") }
        } catch { /* Not valid JSON; Docker treats it as shell form. */ }
      }
      checkRemoteExec(unit, add)
      checkPackageInstalls(unit, add)
    }
  }
  return dedupe(findings)
}

export function checkWorkflow(file, text) {
  const findings = []
  const add = (line, rule, message) => findings.push({ file, line, rule, message })
  const lines = text.split("\n")
  // Lines inside a `run:` block scalar are script text, not workflow keys.
  let scriptEnd = 0
  for (let i = 0; i < lines.length; i++) {
    if (i < scriptEnd) continue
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
    const image = line.match(/^\s*(?:-\s+)?(?:image|container):\s*(['"]?)([^'"\s#]+)\1/)
    if (image && !DIGEST.test(image[2])) add(i + 1, "image-digest", `image ${image[2]} is not pinned by @sha256 digest`)

    const run = line.match(/^\s*(?:-\s+)?run:\s*(.*)$/)
    if (run) {
      const keyIndent = line.indexOf("run:")
      let end = i + 1
      let text
      if (/^[|>][-+0-9]*\s*(?:#.*)?$/.test(run[1])) {
        while (end < lines.length && (lines[end].trim() === "" || lines[end].search(/\S/) > keyIndent)) end++
        const body = blankComments(lines.slice(i + 1, end))
        // YAML folds `>` blocks into one line, so check the joined command the step runs.
        text = run[1].startsWith(">")
          ? lines[i] + "\n" + body.map((l) => l.trim()).join(" ")
          : lines[i] + "\n" + body.join("\n")
        scriptEnd = end
      } else {
        // A plain or quoted value can continue on more-indented lines, which YAML folds into one.
        while (end < lines.length && lines[end].trim() !== "" && lines[end].search(/\S/) > keyIndent) end++
        text = [line, ...blankComments(lines.slice(i + 1, end)).map((l) => l.trim())].join(" ")
        scriptEnd = end
      }
      checkRemoteExec({ line: i + 1, text }, add)
    }
  }
  return dedupe(findings)
}

function paragraphs(text) {
  const raw = text.split("\n")
  const lines = blankComments(raw)
  const out = []
  let start = 0
  for (let i = 0; i <= raw.length; i++) {
    // Split on lines that are blank in the source; a blanked comment stays inside its
    // paragraph so a pipeline continued around a comment is still one unit. A blank line
    // after a trailing `|`, `&&` or `||` does not end the command, so it does not split.
    if (i === raw.length || raw[i].trim() === "") {
      if (i < raw.length && i > start) {
        const prev = lines.slice(start, i).findLast((l) => l.trim() !== "")
        if (prev && /(?:\||&&)\s*$/.test(prev)) continue
      }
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
      // A default may itself name another variable (`${COMMIT:-$DEFAULT_COMMIT}`), so expand a few levels.
      let url = m[0]
      for (let depth = 0; depth < 4 && url.includes("$"); depth++) {
        url = url.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, name) => vars.get(name) ?? all)
      }
      if (!/(?:^|[^0-9a-f])[0-9a-f]{40}(?![0-9a-f])/.test(url)) {
        add(lineOf(unit, m.index), "mutable-download", "archive download uses a mutable tag or branch; reference a 40-hex commit SHA")
      } else if (!CHECKSUM.test(unit.text.slice(m.index))) {
        add(lineOf(unit, m.index), "mutable-download", "archive download is not followed by a sha256/sha512 check in the same block")
      }
    }
  }
  return dedupe(findings)
}

// True when a one-line YAML flow list has `{}` as a direct entry.
function flowListHasEmptyEntry(list) {
  let depth = 0
  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    if (c === "#" && /\s/.test(list[i - 1] ?? " ")) break
    if (c === "[" || c === "{") {
      if (c === "{" && depth === 1 && /^\{\s*\}/.test(list.slice(i))) return true
      depth++
    } else if (c === "]" || c === "}") {
      depth--
      if (depth === 0) break
    }
  }
  return false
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
      const flag = (j) => findings.push({ file, line: start + j + 1, rule: "sandbox-egress", message: "sandbox NetworkPolicy contains an allow-all `- {}` egress rule" })
      doc.forEach((l, j) => {
        // Flow style: `egress: [{}]`. Only an empty object that is itself a list entry allows
        // everything; an empty selector nested in a rule (`podSelector: {}`) does not.
        const flow = l.match(/^\s*egress:\s*(\[.*)$/)
        if (flow && flowListHasEmptyEntry(flow[1])) return flag(j)
        const m = l.match(/^(\s*)-\s*\{\s*\}\s*(?:#.*)?$/)
        if (!m) return
        // Only an allow-all entry in the egress list matters; walk up to the mapping key that
        // owns this list. YAML lets list items sit at the key's own indent, so skip deeper
        // lines and sibling items, and stop at the first key at or above the item's indent.
        for (let k = j - 1; k >= 0; k--) {
          const prev = doc[k]
          if (!prev.trim() || /^\s*(?:#|\/\/|\{\{)/.test(prev)) continue
          const indent = prev.search(/\S/)
          if (indent > m[1].length || (indent === m[1].length && /^\s*-(?:\s|$)/.test(prev))) continue
          if (/^\s*egress:\s*(?:#.*)?$/.test(prev)) flag(j)
          break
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

function allowReasons(lines, line) {
  const reasons = []
  const same = lines[line - 1]?.match(ALLOW)
  if (same && same[1].trim()) reasons.push(same[1].trim())
  const prev = lines[line - 2]
  if (prev && /^\s*(?:#|\/\/)/.test(prev)) {
    const m = prev.match(ALLOW)
    if (m && m[1].trim()) reasons.push(m[1].trim())
  }
  return reasons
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
  // Each allow comment is consumed by exactly one finding, so a second finding on the
  // same line is still reported unless it has its own comment.
  const used = new Map()
  for (const f of CHECKERS[kind](relPath, text)) {
    const reasons = allowReasons(lines, f.line)
    const taken = used.get(f.line) ?? 0
    if (taken < reasons.length) {
      suppressed.push({ ...f, reason: reasons[taken] })
      used.set(f.line, taken + 1)
    } else {
      findings.push(f)
    }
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
