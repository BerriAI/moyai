import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { before, it } from "node:test"
import { fileURLToPath } from "node:url"
import { broadGrants, scopeRbac } from "./opensandbox-scoped-rbac.mjs"

const postRenderer = fileURLToPath(new URL("opensandbox-scoped-rbac.mjs", import.meta.url))
const vendored = fileURLToPath(new URL("../charts/vendor/opensandbox", import.meta.url))
let chart

function render(...flags) {
  return execFileSync("helm", ["template", "opensandbox", chart, "-n", "opensandbox-system", ...flags], { encoding: "utf8" })
}

before(() => {
  const dir = mkdtempSync(join(tmpdir(), "opensandbox-chart-"))
  cpSync(vendored, dir, { recursive: true })
  chart = join(dir, "opensandbox")
  execFileSync("helm", ["dependency", "build", chart], { stdio: "ignore" })
})

it("the vendored chart grants secrets and pods/exec cluster-wide without the post-renderer", () => {
  assert.deepEqual(broadGrants(render()).sort(), ["opensandbox-manager-role", "opensandbox-server-role"])
})

it("moves secrets and pods/exec into Roles in the sandbox namespace", () => {
  const out = render("--post-renderer", postRenderer, "--post-renderer-args", "sandboxes")
  assert.deepEqual(broadGrants(out), [])
  assert.match(out, /kind: Role\nmetadata:\n {2}name: "opensandbox-server-role-sandbox"\n {2}namespace: "sandboxes"\nrules:\n {2}- \{"apiGroups":\[""\],"resources":\["secrets"\],"verbs":\["create","delete","get","update"\]\}/)
  assert.match(out, /kind: Role\nmetadata:\n {2}name: "opensandbox-manager-role-sandbox"\n {2}namespace: "sandboxes"\nrules:\n {2}- \{"apiGroups":\[""\],"resources":\["pods\/exec"\],"verbs":\["create"\]\}/)
  assert.match(out, /name: "opensandbox-server-role-sandbox"\n {2}namespace: "sandboxes"\nroleRef:[\s\S]*?subjects:\n {2}- \{"kind":"ServiceAccount","name":"opensandbox-server","namespace":"opensandbox-system"\}/)
  assert.match(out, /name: "opensandbox-manager-role-sandbox"\n {2}namespace: "sandboxes"\nroleRef:[\s\S]*?subjects:\n {2}- \{"kind":"ServiceAccount","name":"opensandbox-controller-manager","namespace":"opensandbox-system"\}/)
  // Pod management and informer reads stay cluster-wide.
  assert.match(out, /resources: \["pods", "pods\/status", "pods\/log", "events", "services", "configmaps"\]/)
  assert.match(out, /resources:\n {2}- pods\n {2}verbs:\n {2}- create\n {2}- delete\n {2}- get\n {2}- list/)
})

it("splits a rule that mixes moved and kept resources", () => {
  const out = scopeRbac(`---
kind: ClusterRole
metadata:
  name: r
rules:
  - apiGroups: [""]
    resources: ["configmaps", "secrets"]
    verbs: ["get"]
---
kind: ClusterRoleBinding
metadata:
  name: r
roleRef:
  kind: ClusterRole
  name: r
subjects:
  - kind: ServiceAccount
    name: sa
    namespace: system
`, "work")
  assert.match(out, /rules:\n {2}- \{"apiGroups":\[""\],"resources":\["configmaps"\],"verbs":\["get"\]\}\n/)
  assert.match(out, /namespace: "work"\nrules:\n {2}- \{"apiGroups":\[""\],"resources":\["secrets"\],"verbs":\["get"\]\}/)
  assert.deepEqual(broadGrants(out), [])
})

it("fails instead of guessing on rules it cannot narrow", () => {
  const role = (rule) => `kind: ClusterRole\nmetadata:\n  name: r\nrules:\n${rule}\n`
  assert.throws(() => scopeRbac(role(`- apiGroups: ["*"]\n  resources: ["*"]\n  verbs: ["*"]`), "work"), /cannot narrow/)
  assert.throws(() => scopeRbac(role(`- apiGroups: [""]\n  resources: ["secrets"]\n  resourceNames: ["x"]\n  verbs: ["get"]`), "work"), /cannot narrow/)
  assert.throws(() => scopeRbac(role(""), "Not A Namespace"), /invalid sandbox namespace/)
})
