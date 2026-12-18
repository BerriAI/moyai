import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { signInNotice, signInNoticePrompt } from "./sign-in-notice.js"

const publicUrl = "https://moyai.example.test"

describe("sign-in notice", () => {
  it("asks plainly when nothing more is known", () => {
    assert.equal(
      signInNotice("Slack", publicUrl, undefined),
      "Your Slack profile is still linked. Sign in to Moyai at https://moyai.example.test with the same account, then try again.",
    )
    assert.match(signInNotice("Slack", publicUrl, { active: true, signedInAt: 1 }), /still linked\. Sign in to Moyai/)
  })

  it("explains each way a sign-in stops working, with dates when known", () => {
    const signedInAt = Date.UTC(2026, 11, 10)
    const parkedAt = Date.UTC(2026, 11, 17)
    assert.equal(
      signInNotice("Slack", publicUrl, { active: false, reason: "rejected", signedInAt, parkedAt }),
      "Your Slack profile is still linked. Your sign-in from 2026-12-10 stopped working because the gateway ended it"
        + " on 2026-12-17. Sign in to Moyai at https://moyai.example.test with the same account, then try again.",
    )
    assert.match(
      signInNotice("Slack", publicUrl, { active: false, reason: "interrupted", parkedAt }),
      /stopped working because a server restart interrupted its renewal on 2026-12-17/,
    )
    assert.match(
      signInNotice("Slack", publicUrl, { active: false, reason: "expired" }),
      /Your sign-in stopped working because it expired\. Sign in to Moyai/,
    )
  })

  it("carries the private link after the explanation", () => {
    assert.equal(
      signInNotice("Slack", publicUrl, { active: false, reason: "expired" }, publicUrl + "/#slack_sign_in=example"),
      "Your Slack profile is still linked. Your sign-in stopped working because it expired."
        + " [Sign in to Moyai](<https://moyai.example.test/#slack_sign_in=example>) with the same account,"
        + " then send your message again. This link expires in five minutes.",
    )
    assert.equal(
      signInNotice("Slack", publicUrl, { active: false, reason: "expired" }, publicUrl + "/#slack_sign_in=example", true),
      "Your Slack profile is still linked. Your sign-in stopped working because it expired."
        + " [Sign in to Moyai](<https://moyai.example.test/#slack_sign_in=example>) with the same account,"
        + " and I’ll pick up your message. This link expires in five minutes.",
    )
    assert.equal(
      signInNoticePrompt("Slack", { active: false, reason: "expired" }, true),
      "Your Slack profile is still linked. Your sign-in stopped working because it expired."
        + " Sign in to Moyai with the same account, and I’ll pick up your message. This link expires in five minutes.",
    )
  })
})
