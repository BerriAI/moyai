import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { enforceSudoPolicy, type SudoExec } from "./sudo-guard.js"

const recording = (results: boolean[]): { exec: SudoExec; calls: string[][] } => {
  const calls: string[][] = []
  const exec: SudoExec = (file, args) => {
    calls.push([file, ...args])
    return results[calls.length - 1] ?? false
  }
  return { exec, calls }
}

describe("enforceSudoPolicy", () => {
  it("does nothing unless MOYAI_ALLOW_SUDO is exactly false", () => {
    for (const env of [{}, { MOYAI_ALLOW_SUDO: "true" }, { MOYAI_ALLOW_SUDO: "" }]) {
      const { exec, calls } = recording([true, true])
      enforceSudoPolicy(env, exec)
      assert.equal(calls.length, 0)
    }
  })

  it("strips sudo across absolute paths and passes when escalation then fails", () => {
    const calls: string[][] = []
    const exec: SudoExec = (file, args) => {
      calls.push([file, ...args])
      return args.includes("/bin/sh") && file === "/usr/bin/sudo"
    }
    enforceSudoPolicy({ MOYAI_ALLOW_SUDO: "false" }, exec)
    assert.ok(calls.some(c => c[0] === "/usr/bin/sudo" && c.join(" ").includes("chmod u-s")))
    assert.ok(calls.some(c => c[0] === "/usr/bin/sudo" && c[1] === "-n" && c[2] === "true"))
    assert.ok(calls.some(c => c[0] === "/usr/bin/sudo" && c[1] === "-n" && c[2] === "-l"))
  })

  it("passes when the image has no usable sudo at all", () => {
    const { exec } = recording([])
    enforceSudoPolicy({ MOYAI_ALLOW_SUDO: "false" }, exec)
  })

  it("throws when sudo still elevates after the strip attempt", () => {
    const exec: SudoExec = (file, args) => file === "/usr/bin/sudo" && args[1] === "true"
    assert.throws(() => enforceSudoPolicy({ MOYAI_ALLOW_SUDO: "false" }, exec), /refusing to start/)
  })

  it("throws when a command-specific NOPASSWD sudoers rule remains even if true and /bin/sh fail", () => {
    const exec: SudoExec = (file, args) => file === "/usr/bin/sudo" && args[1] === "-l"
    assert.throws(() => enforceSudoPolicy({ MOYAI_ALLOW_SUDO: "false" }, exec), /refusing to start/)
  })
})
