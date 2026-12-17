import assert from "node:assert/strict"
import { it } from "node:test"
import { readSkillArchive } from "@moyai/shared/skill-archive"
import type { DelegatedGatewayLogin } from "./login.js"
import { SkillsHub } from "./skills.js"

function fakeLogin(handler: (path: string, init: RequestInit) => Response | Promise<Response>): DelegatedGatewayLogin {
  return {
    account: async () => ({ revision: "rev-1" }),
    request: async (_userId: string, path: string, init: RequestInit) => handler(path, init),
  } as unknown as DelegatedGatewayLogin
}

it("publishes a personal skill as a valid ZIP with scope and updates on 409", async () => {
  const seen: Array<{ method: string; path: string; scope: string | null; instructions: string }> = []
  const hub = new SkillsHub(fakeLogin(async (path, init) => {
    const form = init.body as FormData
    const file = form.get("file") as Blob
    const preview = await readSkillArchive(Buffer.from(await file.arrayBuffer()))
    seen.push({
      method: init.method ?? "GET",
      path,
      scope: form.get("scope") as string | null,
      instructions: preview.instructions,
    })
    if (seen.length === 1) {
      return new Response(JSON.stringify({ detail: "already exists" }), { status: 409 })
    }
    return new Response(JSON.stringify({
      name: "eng-blog-post",
      version: "1.0.1",
      scope: "personal",
    }), { status: 201 })
  }))

  const result = await hub.publish("user-1", {
    name: "eng-blog-post",
    description: "Write LiteLLM engineering blog posts",
    instructions: "Use clear headings and real benchmarks.",
    scope: "personal",
  })

  assert.equal(seen.length, 2)
  assert.equal(seen[0].method, "POST")
  assert.equal(seen[0].path, "/skill-hub/skills/upload")
  assert.equal(seen[0].scope, "personal")
  assert.match(seen[0].instructions, /^---\nname: eng-blog-post\ndescription: "Write LiteLLM engineering blog posts"\n---/)
  assert.equal(seen[1].method, "PUT")
  assert.equal(seen[1].path, "/skill-hub/skills/eng-blog-post/upload")
  assert.deepEqual(result, {
    status: "published",
    name: "eng-blog-post",
    scope: "personal",
    visibility: "private",
    version: "1.0.1",
    submissionId: undefined,
    message: undefined,
  })
})

it("returns pending_review when gateway queues a team/org submission", async () => {
  let receivedTeamId: string | null = null
  const hub = new SkillsHub(fakeLogin(async (_path, init) => {
    const form = init.body as FormData
    receivedTeamId = form.get("team_id") as string | null
    return new Response(JSON.stringify({
      status: "pending_review",
      scope: "team",
      submission: { id: "sub-42" },
    }), { status: 202 })
  }))

  const result = await hub.publish("user-1", {
    name: "team-runbook",
    description: "On-call runbook",
    instructions: "Check dashboards first.",
    scope: "team",
    teamId: "team-eng",
  })

  assert.equal(receivedTeamId, "team-eng")
  assert.equal(result.status, "pending_review")
  assert.equal(result.scope, "team")
  assert.equal(result.visibility, "private")
  assert.equal(result.submissionId, "sub-42")
})
