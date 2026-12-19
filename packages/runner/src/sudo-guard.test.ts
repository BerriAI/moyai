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

  it("strips sudo and passes when escalation then fails", () => {
    const { exec, calls } = recording([true, false])
    enforceSudoPolicy({ MOYAI_ALLOW_SUDO: "false" }, exec)
    assert.equal(calls.length, 2)
    assert.equal(calls[0]?.[0], "sudo")
    assert.match(calls[0]?.join(" ") ?? "", /chmod u-s/)
    assert.deepEqual(calls[1], ["sudo", "-n", "true"])
  })

  it("passes when the image has no usable sudo at all", () => {
    const { exec } = recording([false, false])
    enforceSudoPolicy({ MOYAI_ALLOW_SUDO: "false" }, exec)
  })

  it("throws when sudo still elevates after the strip attempt", () => {
    const { exec } = recording([true, true])
    assert.throws(() => enforceSudoPolicy({ MOYAI_ALLOW_SUDO: "false" }, exec), /refusing to start/)
  })
})
