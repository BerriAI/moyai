#!/usr/bin/env node
// Helm post-renderer for the OpenSandbox chart. It moves the `secrets` and
// `pods/exec` rules out of every ClusterRole into a Role in the sandbox
// namespace, bound to the same subjects. Everything else is left as rendered,
// including the cluster-wide reads the controller and server informers need.
//
//   helm upgrade --install opensandbox CHART \
//     --post-renderer scripts/opensandbox-scoped-rbac.mjs --post-renderer-args SANDBOX_NAMESPACE
//
// It fails rather than guess when a rule it would move also grants something
// else it cannot split, so a chart change shows up as an install error.
import { readFileSync, realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

export const NAMESPACED_RESOURCES = ["secrets", "pods/exec"]
const RULE_KEYS = new Set(["apiGroups", "resources", "verbs"])

const indentOf = (line) => line.length - line.trimStart().length
const isNoise = (line) => line.trim() === "" || line.trimStart().startsWith("#")
const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, "$2")

function scalarList(value) {
  const v = value.trim()
  if (v.startsWith("[")) {
    if (!v.endsWith("]")) throw new Error(`unsupported list: ${v}`)
    const inner = v.slice(1, -1).trim()
    return inner === "" ? [] : inner.split(",").map(unquote)
  }
  return [unquote(v)]
}

// Parse a block sequence of flat mappings (RBAC rules or subjects) starting
// after `key:` at top level. Returns the items with their line ranges.
function parseItems(lines, key) {
  const start = lines.findIndex((l) => l === `${key}:` || l.startsWith(`${key}: `) || l.startsWith(`${key}:\t`))
  if (start < 0) return { start: -1, end: -1, items: [] }
  const rest = lines[start].slice(key.length + 1).trim()
  if (rest !== "" && rest !== "[]") throw new Error(`unsupported inline ${key}: ${rest}`)
  let end = start + 1
  while (end < lines.length && (isNoise(lines[end]) || indentOf(lines[end]) > 0 || lines[end].startsWith("-"))) end++
  const items = []
  let itemIndent = -1
  for (let i = start + 1; i < end; i++) {
    const line = lines[i]
    if (isNoise(line)) continue
    const m = /^(\s*)- (.*)$/.exec(line)
    if (m && (itemIndent < 0 || m[1].length === itemIndent)) {
      itemIndent = m[1].length
      // Flow mappings are only expected as JSON, the form this script writes.
      const flow = m[2].startsWith("{") ? JSON.parse(m[2]) : null
      items.push({ first: i, last: i, fields: flow ?? {}, lastKey: null, text: flow ? [] : [`${" ".repeat(itemIndent + 2)}${m[2]}`] })
      continue
    }
    if (!items.length) throw new Error(`unexpected line in ${key}: ${line}`)
    const item = items[items.length - 1]
    item.last = i
    item.text.push(line)
  }
  for (const item of items) {
    const keyIndent = itemIndent + 2
    for (const line of item.text) {
      if (isNoise(line)) continue
      const kv = /^(\s*)([A-Za-z]+):\s*(.*)$/.exec(line)
      if (kv && kv[1].length === keyIndent) {
        item.lastKey = kv[2]
        item.fields[kv[2]] = kv[3] === "" ? [] : kv[3].startsWith("[") ? scalarList(kv[3]) : unquote(kv[3])
        continue
      }
      const seq = /^(\s*)- (.*)$/.exec(line)
      if (seq && seq[1].length >= keyIndent && item.lastKey && Array.isArray(item.fields[item.lastKey])) {
        item.fields[item.lastKey].push(unquote(seq[2]))
        continue
      }
      throw new Error(`unsupported ${key} line: ${line}`)
    }
  }
  return { start, end, itemIndent, items }
}

function field(lines, path) {
  // field(lines, ["metadata", "name"]) for two-level maps in rendered manifests.
  let inside = false
  for (const line of lines) {
    if (!inside && line === `${path[0]}:`) { inside = true; continue }
    if (inside) {
      if (!isNoise(line) && indentOf(line) === 0) return undefined
      const m = /^ {2}([A-Za-z]+):\s*(.*)$/.exec(line)
      if (m && m[1] === path[1]) return unquote(m[2])
    }
  }
  return undefined
}

const kindOf = (lines) => {
  const line = lines.find((l) => /^kind:\s/.test(l))
  return line ? unquote(line.slice(5)) : undefined
}

function splitDocs(manifest) {
  return manifest.split(/^---[ \t]*$/m).map((doc) => doc.split("\n"))
}

function classify(rule, role) {
  const groups = rule.fields.apiGroups ?? []
  const resources = rule.fields.resources ?? []
  const core = groups.includes("") || groups.includes("*")
  const moved = core ? resources.filter((r) => NAMESPACED_RESOURCES.includes(r) || r === "*") : []
  if (!moved.length) return null
  const unsupported = Object.keys(rule.fields).filter((k) => !RULE_KEYS.has(k))
  if (moved.includes("*") || groups.includes("*") || groups.length !== 1 || unsupported.length) {
    throw new Error(`ClusterRole ${role}: cannot narrow rule ${JSON.stringify(rule.fields)}`)
  }
  return { moved, kept: resources.filter((r) => !moved.includes(r)), verbs: rule.fields.verbs ?? [] }
}

/** Returns the ClusterRole names in `manifest` that still grant a namespaced-only resource. */
export function broadGrants(manifest) {
  const found = []
  for (const lines of splitDocs(manifest)) {
    if (kindOf(lines) !== "ClusterRole") continue
    const name = field(lines, ["metadata", "name"])
    for (const rule of parseItems(lines, "rules").items) {
      const groups = rule.fields.apiGroups ?? []
      const resources = rule.fields.resources ?? []
      if ((groups.includes("") || groups.includes("*")) && resources.some((r) => r === "*" || NAMESPACED_RESOURCES.includes(r))) {
        found.push(name)
      }
    }
  }
  return found
}

export function scopeRbac(manifest, namespace) {
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace ?? "")) {
    throw new Error(`invalid sandbox namespace: ${namespace}`)
  }
  const docs = splitDocs(manifest)

  const subjectsByRole = new Map()
  for (const lines of docs) {
    if (kindOf(lines) !== "ClusterRoleBinding") continue
    if (field(lines, ["roleRef", "kind"]) !== "ClusterRole") continue
    const role = field(lines, ["roleRef", "name"])
    const subjects = parseItems(lines, "subjects").items.map((s) => s.fields)
    subjectsByRole.set(role, [...(subjectsByRole.get(role) ?? []), ...subjects])
  }

  const added = []
  const out = docs.map((lines) => {
    if (kindOf(lines) !== "ClusterRole") return lines.join("\n")
    const name = field(lines, ["metadata", "name"])
    const rules = parseItems(lines, "rules")
    const moved = []
    const replace = new Map()
    for (const rule of rules.items) {
      const split = classify(rule, name)
      if (!split) continue
      moved.push({ apiGroups: [""], resources: split.moved, verbs: split.verbs })
      replace.set(rule.first, { last: rule.last, kept: split.kept.length ? { apiGroups: [""], resources: split.kept, verbs: split.verbs } : null })
    }
    if (!moved.length) return lines.join("\n")

    const result = []
    for (let i = 0; i < lines.length; i++) {
      const r = replace.get(i)
      if (!r) { result.push(lines[i]); continue }
      if (r.kept) result.push(`${" ".repeat(rules.itemIndent)}- ${JSON.stringify(r.kept)}`)
      i = r.last
    }
    const subjects = subjectsByRole.get(name) ?? []
    if (subjects.length) {
      const roleName = `${name}-sandbox`.slice(0, 253)
      added.push([
        "# Source: scripts/opensandbox-scoped-rbac.mjs",
        "apiVersion: rbac.authorization.k8s.io/v1",
        "kind: Role",
        "metadata:",
        `  name: ${JSON.stringify(roleName)}`,
        `  namespace: ${JSON.stringify(namespace)}`,
        "rules:",
        ...moved.map((rule) => `  - ${JSON.stringify(rule)}`),
        "",
      ].join("\n"))
      added.push([
        "# Source: scripts/opensandbox-scoped-rbac.mjs",
        "apiVersion: rbac.authorization.k8s.io/v1",
        "kind: RoleBinding",
        "metadata:",
        `  name: ${JSON.stringify(roleName)}`,
        `  namespace: ${JSON.stringify(namespace)}`,
        "roleRef:",
        "  apiGroup: rbac.authorization.k8s.io",
        "  kind: Role",
        `  name: ${JSON.stringify(roleName)}`,
        "subjects:",
        ...subjects.map((s) => `  - ${JSON.stringify(s)}`),
        "",
      ].join("\n"))
    }
    return result.join("\n")
  })

  let rendered = out.join("---")
  for (const doc of added) rendered += `${rendered.endsWith("\n") ? "" : "\n"}---\n${doc}`
  const left = broadGrants(rendered)
  if (left.length) throw new Error(`ClusterRoles still grant namespaced-only resources: ${left.join(", ")}`)
  return rendered
}

const invoked = process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (invoked) {
  try {
    process.stdout.write(scopeRbac(readFileSync(0, "utf8"), process.argv[2]))
  } catch (err) {
    process.stderr.write(`opensandbox-scoped-rbac: ${err.message}\n`)
    process.exit(1)
  }
}
