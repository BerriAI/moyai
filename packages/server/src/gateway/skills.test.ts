import assert from "node:assert/strict"
import { it } from "node:test"
import { readSkillArchive } from "@moyai/shared/skill-archive"
import { skillManifest, SkillsHub } from "./skills.js"
import type { DelegatedGatewayLogin } from "./login.js"

const auth = { userId: "writer", revision: "r1" }

function hub(respond: (path: string, init: RequestInit) => Response) {
  const requests: { path: string; init: RequestInit }[] = []
  const login = {
    account: async () => ({ revision: auth.revision }),
    request: async (userId: string, path: string, init: RequestInit) => {
      assert.equal(userId, auth.userId)
      requests.push({ path, init })
      return respond(path, init)
    },
  } as unknown as DelegatedGatewayLogin
  return { hub: new SkillsHub(login), requests }
}

it("keeps the generated manifest a single-line YAML frontmatter", () => {
  const manifest = skillManifest({ name: "handoff", description: "Shift\nnotes:  tidy", instructions: "# Handoff\n" })
  assert.equal(manifest, `---\nname: "handoff"\ndescription: "Shift notes: tidy"\n---\n\n# Handoff\n`)
})

it("uploads a validated single-file archive and reports the hub outcome", async () => {
  let status: string | undefined
  const { hub: skills, requests } = hub(() => Response.json(status ? { status } : {}))
  assert.equal(
    await skills.submit(auth, { name: "handoff", description: "Shift notes", instructions: "# Handoff" }),
    "Published /handoff to the Skills Hub.",
  )
  const { path, init } = requests[0]
  assert.equal(path, "/skill-hub/skills/upload")
  assert.equal(init.method, "POST")
  const form = init.body as FormData
  assert.deepEqual(JSON.parse(form.get("metadata") as string), { name: "handoff", description: "Shift notes" })
  const zip = Buffer.from(await (form.get("file") as File).arrayBuffer())
  const { instructions, files } = await readSkillArchive(zip)
  assert.deepEqual(files, ["SKILL.md"])
  assert.match(instructions, /name: "handoff"[\s\S]*# Handoff/)
  status = "pending_review"
  assert.match(
    await skills.submit(auth, { name: "handoff", description: "Shift notes", instructions: "# Handoff" }),
    /Submitted \/handoff for review/,
  )
})

it("maps hub denials to safe messages and refuses invalid drafts", async () => {
  const denied = hub(() => new Response("upstream detail", { status: 403 })).hub
  await assert.rejects(
    denied.submit(auth, { name: "handoff", description: "Notes", instructions: "# H" }),
    (error: Error & { statusCode?: number }) => error.statusCode === 403 && !error.message.includes("upstream"),
  )
  const offline = hub(() => new Response("detail", { status: 500 })).hub
  await assert.rejects(
    offline.submit(auth, { name: "handoff", description: "Notes", instructions: "# H" }),
    (error: Error & { statusCode?: number }) => error.statusCode === 502,
  )
  const { hub: untouched, requests } = hub(() => Response.json({}))
  await assert.rejects(untouched.submit(auth, { name: "Bad Name", description: "Notes", instructions: "# H" }))
  await assert.rejects(
    untouched.submit(auth, { name: "big", description: "Notes", instructions: "x".repeat(2 * 1024 * 1024) }),
    (error: Error & { statusCode?: number }) => error.statusCode === 422,
  )
  assert.equal(requests.length, 0)
})
