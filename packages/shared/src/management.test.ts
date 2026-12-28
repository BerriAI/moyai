import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { safeManagementErrorDetail } from "./management.js"
import { skillManagementErrorClass } from "./tool-errors.js"

describe("safeManagementErrorDetail", () => {
  const detail = "Security scanning is not configured"
  const fragment = "example" + "credential"
  const exactLimit = "word ".repeat(59) + "words"
  const cases: [string, unknown, string | undefined][] = [
    ["keeps a plain detail", detail, detail],
    ["rejects a missing detail", undefined, undefined],
    ["rejects a structured detail", [{ msg: detail }], undefined],
    ["rejects a numeric detail", 503, undefined],
    ["rejects whitespace only", "  \t", undefined],
    ["rejects a control character", "Security\u0000 scanning failed", undefined],
    ["rejects a format character", "Security\u200B scanning failed", undefined],
    ["rejects bearer credentials", ["Bearer", fragment].join(" "), undefined],
    ["rejects basic credentials", ["Basic", fragment].join(" "), undefined],
    ["rejects an API token", ["sk", fragment].join("-"), undefined],
    ["rejects a GitHub token", ["ghp", fragment].join("_"), undefined],
    ["rejects a Slack token", ["xoxb", fragment].join("-"), undefined],
    ["rejects a JWT-shaped token", ["eyJ", fragment, ".signature"].join(""), undefined],
    ["rejects a long opaque token", "Token " + fragment.repeat(2), undefined],
    ["rejects a cookie header", "Cookie: auth=" + fragment, undefined],
    ["keeps only the first line", "\n  " + detail + " \r\nCookie: auth=" + fragment, detail],
    ["stops at a Unicode line separator", detail + "\u2028hidden", detail],
    ["keeps exactly 300 characters", exactLimit, exactLimit],
    ["caps a longer detail at 300 characters", exactLimit + " more", "word ".repeat(59) + "word…"],
  ]
  for (const [name, input, expected] of cases) {
    it(name, () => assert.equal(safeManagementErrorDetail(input), expected))
  }
})

describe("skillManagementErrorClass", () => {
  it("types every gateway status a management call can fail with", () => {
    for (const [status, code] of [
      [400, "invalid_request"], [413, "invalid_request"], [422, "invalid_request"], [401, "access_denied"], [403, "access_denied"],
      [404, "not_found"], [409, "conflict"], [429, "rate_limited"], [500, "failed"],
      [502, "network_error"], [503, "network_error"], [504, "network_error"],
    ] as const) assert.equal(skillManagementErrorClass(status), "skills.management_" + code, String(status))
  })
})
