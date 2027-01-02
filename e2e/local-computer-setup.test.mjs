import assert from "node:assert/strict"
import { test } from "node:test"
import { setupComputer } from "../scripts/local/computer-setup.mjs"

test("explicit computer setup opens the bundled onboarding without forwarding provider keys", () => {
  const lines = [], calls = []
  const status = setupComputer({ platform: "darwin", systemRelease: "26.0.0",
    resolveHelper: () => "/installed/open-computer-use/package.json",
    run: (...args) => { calls.push(args); return { status: 0 } }, log: line => lines.push(line), error: assert.fail })
  assert.equal(status, 0)
  assert.equal(calls.length, 1)
  const [command, args, options] = calls[0]
  assert.equal(command, process.execPath)
  assert.deepEqual(args, ["/installed/open-computer-use/bin/ocu", "doctor"])
  assert.equal(options.stdio, "inherit")
  assert.deepEqual(Object.keys(options.env).filter(name => !["HOME", "PATH", "LANG", "TMPDIR"].includes(name)), [])
  assert.match(lines.join("\n"), /Accessibility/)
  assert.match(lines.join("\n"), /Screen Recording/)
  assert.match(lines.join("\n"), /Check access/)
})

test("unsupported Macs and missing native dependencies report a setup problem without launching", () => {
  const messages = []
  const common = { log: assert.fail, error: line => messages.push(line), run: assert.fail }
  assert.equal(setupComputer({ ...common, platform: "linux" }), 1)
  assert.equal(setupComputer({ ...common, platform: "darwin", systemRelease: "22.6.0" }), 1)
  assert.equal(setupComputer({ ...common, platform: "darwin", systemRelease: "23.0.0", resolveHelper: () => { throw new Error("missing") } }), 1)
  assert.match(messages[0], /macOS 14/)
  assert.match(messages[1], /macOS 14/)
  assert.match(messages[2], /npm ci/)
})
