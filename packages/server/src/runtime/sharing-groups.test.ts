import assert from "node:assert/strict"
import { it } from "node:test"
import { groupsKey } from "../auth/saved-groups.js"
import { Accounts } from "../auth/accounts.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { gatewayGroupSource, groupIdsOf, sharingGroups, useGroupSource } from "./sharing-groups.js"

type Reply = unknown | undefined
/** Answers like LiteLLM: a regular person sees only organizations they were added to directly. */
function gateway(person: () => { user: Reply; teams: Reply[]; organizations: Reply }, service?: Reply) {
  const paths: string[] = []
  const reply = (body: Reply) => body === undefined ? new Response("{}", { status: 403 }) : Response.json(body)
  return { paths, value: {
    login: {
      account: async () => ({ revision: "1" }),
      connectorRequest: async (_user: string, path: string) => {
        paths.push(path)
        const { user, teams, organizations } = person()
        if (path === "/v2/user/info") return reply(user)
        if (path === "/organization/list") return reply(organizations)
        return reply(teams[Number(new URL(path, "http://gateway").searchParams.get("page")) - 1])
      },
    },
    serviceModelRequest: async (path: string) => { paths.push(path); return reply(service) },
  } as unknown as LiteLLMGateway }
}
const config = loadConfig({ MOYAI_AUTH_MODE: "accounts", DATABASE_URL: "postgres://unused" })
const support = { team_id: "t-support", team_alias: "support", organization_id: "org-1" }
const ids = (groups: Awaited<ReturnType<typeof groupIdsOf>>) => [[...groups.teamIds].sort(), [...groups.organizationIds].sort()]

it("reads every page of a person's own teams, and finds their organizations through them", async () => {
  const store = new MemoryStore()
  const fake = gateway(() => ({
    user: { user_id: "ana@example.test", teams: ["t-support", "t-plain"] },
    teams: [
      // An organization admin's list also names teams they are not in.
      { teams: [support, { team_id: "t-admin-only", team_alias: "other", organization_id: "org-3" }], total_pages: 2 },
      { teams: [{ team_id: "t-plain", team_alias: null, organization_id: null }], total_pages: 2 },
    ],
    // An admin sees every organization, with its members.
    organizations: [
      { organization_id: "org-1", organization_alias: "Acme", members: [] },
      { organization_id: "org-2", organization_alias: "Acme Labs", members: [{ user_id: "ana@example.test" }] },
      { organization_id: "org-9", organization_alias: "Not hers", members: [{ user_id: "ben@example.test" }] },
    ],
  }))
  useGroupSource(store, gatewayGroupSource(config, store, fake.value)!)
  assert.deepEqual(ids(await groupIdsOf(store, "ana", "signed-in")), [["signed-in", "t-plain", "t-support"], ["org-1", "org-2"]])
  assert.deepEqual(await sharingGroups(store, "ana", null), {
    teams: [{ id: "t-support", name: "support" }, { id: "t-plain", name: "t-plain" }],
    organizations: [{ id: "org-1", name: "Acme" }, { id: "org-2", name: "Acme Labs" }],
  })
  assert.equal(fake.paths.filter(path => path === "/v2/user/info").length, 1, "one answer serves every check")
})

it("keeps a person's teams when the gateway has no organizations to list", async () => {
  const store = new MemoryStore()
  const plain = { team_id: "t-plain", team_alias: "plain", organization_id: null }
  // LiteLLM without the organizations feature answers the list with 403.
  const fake = gateway(() => ({ user: { user_id: "ana", teams: ["t-plain"] }, teams: [{ teams: [plain], total_pages: 1 }], organizations: undefined }))
  useGroupSource(store, gatewayGroupSource(config, store, fake.value)!)
  assert.deepEqual(await sharingGroups(store, "ana", null), { teams: [{ id: "t-plain", name: "plain" }], organizations: [] })
})

it("names an organization someone is in only through a team, from the service account or from what others saw", async () => {
  const person = () => ({ user: { user_id: "ben", teams: ["t-support"] }, teams: [{ teams: [support], total_pages: 1 }], organizations: [] })
  const names = async (store: MemoryStore, service?: Reply) => {
    useGroupSource(store, gatewayGroupSource(config, store, gateway(person, service).value)!)
    return (await sharingGroups(store, "ben", null)).organizations
  }
  assert.deepEqual(await names(new MemoryStore(), { organization_id: "org-1", organization_alias: "Acme" }), [{ id: "org-1", name: "Acme" }])
  assert.deepEqual(await names(new MemoryStore()), [{ id: "org-1", name: "My organization" }])
  const store = new MemoryStore()
  await store.putSetting("gateway-organization-names", { "org-1": "Acme" })
  assert.deepEqual(await names(store), [{ id: "org-1", name: "Acme" }])
})

it("drops the sign-in team once LiteLLM stops listing it, but not a team LiteLLM never listed", async () => {
  const store = new MemoryStore()
  const now = new Date().toISOString()
  await store.createUser({ id: "ana", email: "ana@example.test", name: "Ana", role: "member", teamId: "t-support", passwordHash: null,
    disabled: false, sessionEpoch: 0, grantIds: [], createdAt: now, lastSignInAt: null })
  let up = true
  let teams: string[] = ["t-support"]
  const fake = gateway(() => ({ user: up ? { user_id: "ana", teams } : undefined, teams: [{ teams: [support], total_pages: 1 }], organizations: [] }))
  useGroupSource(store, gatewayGroupSource(config, store, fake.value)!)
  const teamIds = async (minutes: number) => {
    const last = (await store.getSetting(groupsKey("ana")))?.value
    if (last) await store.putSetting(groupsKey("ana"), { ...last, checkedAt: Date.now() - minutes * 60_000 })
    return ids(await groupIdsOf(store, "ana", null))[0]
  }
  assert.deepEqual(await teamIds(0), ["t-support"])
  teams = []
  assert.deepEqual(await teamIds(6), [], "the directory still names the team")
  assert.deepEqual(await teamIds(6), [], "and a second answer does not bring it back")
  up = false
  assert.deepEqual(await teamIds(25 * 60), [], "nor does losing LiteLLM")
  await store.updateUser("ana", { teamId: "assigned-here" })
  assert.deepEqual(await teamIds(25 * 60), ["assigned-here"])
  up = true
  teams = ["t-support"]
  await store.updateUser("ana", { teamId: "t-support" })
  useGroupSource(store, gatewayGroupSource(config, store, fake.value)!)
  assert.deepEqual(await teamIds(6), ["t-support"], "rejoining does")
})

it("rechecks an old answer, and keeps it for at most a day while LiteLLM is unavailable", async () => {
  const store = new MemoryStore()
  let up = true
  let teams = ["t-support"]
  const fake = gateway(() => ({ user: up ? { user_id: "ana", teams } : undefined, teams: [{ teams: [support], total_pages: 1 }], organizations: [] }))
  useGroupSource(store, gatewayGroupSource(config, store, fake.value)!)
  const age = async (minutes: number) => store.putSetting(groupsKey("ana"), { ...(await store.getSetting(groupsKey("ana")))!.value, checkedAt: Date.now() - minutes * 60_000 })
  assert.deepEqual(ids(await groupIdsOf(store, "ana", null)), [["t-support"], ["org-1"]])
  teams = []
  assert.deepEqual(ids(await groupIdsOf(store, "ana", null)), [["t-support"], ["org-1"]])
  await age(6)
  assert.deepEqual(ids(await groupIdsOf(store, "ana", null)), [[], []], "leaving the team ends access")
  teams = ["t-support"]
  await age(6)
  await groupIdsOf(store, "ana", null)
  up = false
  await age(60)
  assert.deepEqual(ids(await groupIdsOf(store, "ana", null)), [["t-support"], ["org-1"]])
  await age(25 * 60)
  assert.deepEqual(ids(await groupIdsOf(store, "ana", "signed-in")), [["signed-in"], []])
})

it("remembers a left team through disabling, overlapping answers and an admin's edits, and keeps other groups", async () => {
  const store = new MemoryStore()
  const accounts = new Accounts(loadConfig({ MOYAI_AUTH_MODE: "accounts", DATABASE_URL: "postgres://unused", MOYAI_SESSION_SECRET: "x".repeat(40) }), store)
  await store.createUser({ id: "ana", email: "ana@example.test", name: "Ana", role: "member", teamId: "old", passwordHash: "set",
    disabled: false, sessionEpoch: 0, grantIds: [], createdAt: new Date().toISOString(), lastSignInAt: null })
  const team = (id: string, organizationId: string | null = null) => ({ id, name: id, organizationId })
  let answer: () => Promise<{ teams: ReturnType<typeof team>[]; organizationIds: string[] }>
  useGroupSource(store, () => answer())
  const lists = (...teams: ReturnType<typeof team>[]) => { answer = async () => ({ teams, organizationIds: ["direct"] }) }
  const age = async (minutes = 6) => store.putSetting(groupsKey("ana"), { ...(await store.getSetting(groupsKey("ana")))!.value, checkedAt: Date.now() - minutes * 60_000 })
  const groups = async () => ids(await groupIdsOf(store, "ana", null))

  lists(team("old"), team("kept", "acme"))
  assert.deepEqual(await groups(), [["kept", "old"], ["acme", "direct"]])
  lists(team("kept", "acme"))
  await age()
  assert.deepEqual(await groups(), [["kept"], ["acme", "direct"]])
  // Disabling and enabling, or renaming with the same team, does not bring the left team back.
  await accounts.updateUser("ana", { disabled: true })
  await accounts.updateUser("ana", { disabled: false })
  await accounts.updateUser("ana", { name: "Ana B", teamId: "old" })
  assert.deepEqual(await groups(), [["kept"], ["acme", "direct"]])

  // An admin assigns a team while an answer without it is on its way.
  let deliver!: () => void
  answer = () => new Promise(resolve => { deliver = () => resolve({ teams: [team("kept", "acme")], organizationIds: ["direct"] }) })
  await age()
  const late = groups()
  await new Promise(resolve => setImmediate(resolve))
  await accounts.updateUser("ana", { teamId: "assigned" })
  deliver()
  assert.deepEqual(await late, [["kept"], ["acme", "direct"]])
  assert.deepEqual(await groups(), [["assigned", "kept"], ["acme", "direct"]])

  // While LiteLLM is away, assigning a team leaves the other groups in place.
  answer = async () => { throw new Error("away") }
  await age(60)
  await accounts.updateUser("ana", { teamId: "old" })
  assert.deepEqual(await groups(), [["kept", "old"], ["acme", "direct"]])

  // A team assigned while LiteLLM lists it still counts, with its organization, once LiteLLM does not.
  await accounts.updateUser("ana", { teamId: "kept" })
  assert.deepEqual(await groups(), [["kept"], ["acme", "direct"]])
  useGroupSource(store, () => answer())
  lists()
  await age()
  assert.deepEqual(await groups(), [["kept"], ["direct"]])

  // What was known before someone was disabled does not count again until LiteLLM confirms it.
  lists(team("other"))
  await age()
  assert.deepEqual(await groups(), [["kept", "other"], ["direct"]])
  await accounts.updateUser("ana", { disabled: true })
  await accounts.updateUser("ana", { disabled: false })
  useGroupSource(store, async () => { throw new Error("away") })
  assert.deepEqual(await groups(), [["kept"], []])
  await accounts.deleteUser("ana")
  assert.equal(await store.getSetting(groupsKey("ana")), null)
})

it("still reads a person's groups when an organization has no name", async () => {
  const store = new MemoryStore()
  const fake = gateway(() => ({ user: { user_id: "ana", teams: ["t-support"] }, teams: [{ teams: [support], total_pages: 1 }],
    organizations: [{ organization_id: "org-2", organization_alias: "", members: [{ user_id: "ana" }] }] }))
  useGroupSource(store, gatewayGroupSource(config, store, fake.value)!)
  assert.deepEqual(ids(await groupIdsOf(store, "ana", null)), [["t-support"], ["org-1", "org-2"]])
})
