import assert from "node:assert/strict"
import test from "node:test"
import {
  approvalModeSummary,
  configurableHarnesses,
  effectiveGlobalState,
  effectiveRoleState,
  globalAvailabilitySummary,
  piApprovalNote,
  roleRestrictionSummary,
  validateHarnessConfigJson,
  type HarnessRow,
} from "../src/harnessSettingsState"

function row(overrides: Partial<HarnessRow> = {}): HarnessRow {
  return {
    id: "claude-code",
    name: "Claude Code",
    description: "Anthropic Claude Code",
    disabled: false,
    settings: null,
    settingsFile: ".claude/settings.json",
    ...overrides,
  }
}

test("effective global and role states distinguish available, inherited global disable, and role restriction", () => {
  assert.deepEqual(effectiveGlobalState({ disabled: false }), { label: "Available to all teams", tone: "available" })
  assert.deepEqual(effectiveGlobalState({ disabled: true }), { label: "Disabled globally", tone: "inherited" })

  assert.deepEqual(effectiveRoleState({ disabled: false, inherited: false }, "Member"), {
    label: "Available (inherited)",
    tone: "available",
  })
  assert.deepEqual(effectiveRoleState({ disabled: true, inherited: true }, "Member"), {
    label: "Disabled globally (inherited)",
    tone: "inherited",
  })
  assert.deepEqual(effectiveRoleState({ disabled: true, inherited: false }, "Member"), {
    label: "Restricted for members",
    tone: "restricted",
  })
})

test("global and team-role summaries report effective counts and restriction breakdowns", () => {
  assert.equal(
    globalAvailabilitySummary([{ disabled: false }, { disabled: false }]),
    "Effective state: all 2 harnesses available across the organization.",
  )
  assert.equal(
    globalAvailabilitySummary([{ disabled: false }, { disabled: true }, { disabled: false }]),
    "Effective state: 2 of 3 harnesses available across the organization (1 disabled globally).",
  )
  assert.equal(
    roleRestrictionSummary(
      [
        { disabled: false, inherited: false },
        { disabled: true, inherited: true },
        { disabled: true, inherited: false },
      ],
      "Engineering",
      "Member",
    ),
    "Effective for Engineering · Member: 1 of 3 harnesses available (1 disabled globally, 1 restricted for this role).",
  )
})

test("tool approval mode summary and Pi exception note reflect plain-language state", () => {
  assert.match(approvalModeSummary(true), /auto-approve tool requests/i)
  assert.match(approvalModeSummary(false), /ask for approval before running tools/i)

  const warn = piApprovalNote(false, true)
  assert.match(warn, /Pi does not send tool permission requests/)
  assert.match(warn, /currently available globally/)

  const calm = piApprovalNote(true, true)
  assert.match(calm, /Pi does not send tool permission requests/)
  assert.doesNotMatch(calm, /currently available globally/)
})

test("configurableHarnesses surfaces configurable and stale-configured harnesses for Advanced JSON", () => {
  const result = configurableHarnesses([
    row({ id: "claude-code", settingsFile: ".claude/settings.json", settings: { extraKnownMarketplaces: ["internal"] } }),
    row({ id: "codex", name: "Codex", settingsFile: null, settings: null }),
    row({ id: "legacy", name: "Legacy", settingsFile: null, settings: { stale: true } }),
  ])
  assert.deepEqual(result.rows.map(item => item.id), ["claude-code", "legacy"])
  assert.equal(result.customizedCount, 2)
  assert.equal(result.nonConfigurableCount, 2)
})

test("validateHarnessConfigJson validates JSON objects and rejects arrays or syntax errors", () => {
  assert.deepEqual(validateHarnessConfigJson(""), { settings: {}, keys: [] })
  assert.deepEqual(validateHarnessConfigJson('{"a": 1, "b": true}'), { settings: { a: 1, b: true }, keys: ["a", "b"] })
  assert.match(validateHarnessConfigJson("[]").error ?? "", /JSON object/)
  assert.match(validateHarnessConfigJson("{").error ?? "", /Not valid JSON/)
})
