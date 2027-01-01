import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test, { type TestContext } from "node:test"
import React, { act } from "react"
import { createServer } from "./viteServer"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis }
}

async function mountKnowledge(
  t: TestContext,
  fetchImpl: typeof fetch,
  props: Record<string, unknown> = {},
) {
  const { window } = new JSDOM('<div id="root"></div>', { url: "http://localhost/knowledge" })
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => window.close()]
  t.after(async () => {
    for (const close of cleanup.reverse()) await close()
  })
  const globals = {
    window, document: window.document, Event: window.Event, CustomEvent: window.CustomEvent,
    Element: window.Element, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement,
    Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    fetch: fetchImpl,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0),
    cancelAnimationFrame: window.clearTimeout.bind(window),
    getComputedStyle: window.getComputedStyle.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    cleanup.push(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const server = await createServer({ configFile: "src/vite.config.ts", server: { middlewareMode: true, hmr: false }, appType: "custom" })
  cleanup.push(() => server.close())
  const { KnowledgePanel } = await server.ssrLoadModule("/components/KnowledgeSettings.tsx") as typeof import("../src/components/KnowledgeSettings")
  const { createRoot } = await import("react-dom/client")
  const container = document.querySelector("#root")!
  const root = createRoot(container)
  cleanup.push(() => act(async () => {
    root.unmount()
    await new Promise(resolve => setTimeout(resolve, 0))
  }))
  const render = (nextProps: Record<string, unknown>) => act(async () => {
    root.render(React.createElement(KnowledgePanel, nextProps))
  })
  await render(props)
  await settle(() => !(container.textContent ?? "").includes("Loading knowledge"))
  return { container, render }
}

// Bounded wait for asynchronous renders; a fixed sleep flakes on loaded CI runners.
async function settle(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  }
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

test("Knowledge starts at page one when the route changes its search query", { timeout: 10000 }, async t => {
  const requests: [string | null, string | null][] = []
  let requested = () => {}
  const nextRequest = () => new Promise<void>(resolve => { requested = resolve })
  const first = nextRequest()
  const { container, render } = await mountKnowledge(t, async input => {
    const params = new URL(String(input), "http://localhost").searchParams
    requests.push([params.get("query"), params.get("page")])
    requested()
    return json({ spaces: [], memories: [], total: 60 })
  })
  await act(() => first)

  const second = nextRequest()
  const next = [...container.querySelectorAll("button")].find(button => button.textContent === "Next")
  assert.ok(next)
  await act(async () => next.click())
  await act(() => second)

  const third = nextRequest()
  await render({ query: "deploy" })
  await act(() => third)
  assert.deepEqual(requests, [["", "1"], ["", "2"], ["deploy", "1"]])
  assert.match(container.textContent ?? "", /Page 1/)
})

test("KnowledgePanel uses harness copy and shows audience and editability up front", async t => {
  const { container } = await mountKnowledge(t, async () => json({
    spaces: [
      { scope: "personal", scope_id: "u1", name: "Personal" },
      { scope: "org", scope_id: "o1", name: "Acme" },
    ],
    memories: [
      { memory_id: "11111111-1111-4111-8111-111111111111", scope: "personal", scope_id: "u1", value: "Short summary first.", updated_at: new Date().toISOString(), can_edit: true },
      { memory_id: "22222222-2222-4222-8222-222222222222", scope: "org", scope_id: "o1", value: "Never commit secrets.", updated_at: new Date().toISOString(), can_edit: false },
    ],
    total: 2,
  }))
  const text = container.textContent ?? ""
  assert.match(text, /What your harnesses remember across conversations/)
  assert.doesNotMatch(text, /\bagents?\b/i)
  assert.match(text, /Personal entries are private to you/)
  assert.match(text, /Editable/)
  assert.match(text, /Read-only/)
})

test("missing gateway memory shows a short status to members", async t => {
  const member = await mountKnowledge(t, async () => json({ setup: "enable" }), { isAdmin: false })
  const memberText = member.container.textContent ?? ""
  assert.match(memberText, /Knowledge isn’t enabled yet/)
  assert.match(memberText, /Ask a workspace admin/)
  assert.doesNotMatch(memberText, /config\.yaml|beta_memory_features_enabled|S3 Vectors/)
})

test("missing gateway memory links admins to AI Gateway settings with collapsible details", async t => {
  let openedGateway = false
  const admin = await mountKnowledge(t, async () => json({ setup: "enable" }), {
    isAdmin: true,
    onOpenGatewaySettings: () => { openedGateway = true },
  })
  const adminText = admin.container.textContent ?? ""
  assert.match(adminText, /Enable LiteLLM memory on the AI Gateway/)
  assert.match(adminText, /Gateway setup details/)
  assert.doesNotMatch(adminText, /\bagents?\b/i)
  const details = admin.container.querySelector("details.knowledge-setup-details") as HTMLDetailsElement | null
  assert.ok(details)
  assert.equal(details.open, false)
  const gatewayBtn = [...admin.container.querySelectorAll("button")].find(b => b.textContent?.includes("Open AI Gateway settings"))
  assert.ok(gatewayBtn)
  await act(async () => { gatewayBtn.click() })
  assert.equal(openedGateway, true)
})

test("bot-scoped KnowledgePanel distinguishes the bot's own entries from inherited entries", async t => {
  const { container } = await mountKnowledge(t, async input => {
    const url = new URL(String(input), "http://localhost")
    const scope = url.searchParams.get("scope")
    const own = { memory_id: "44444444-4444-4444-8444-444444444444", scope: "agent", scope_id: "bot-1", value: "Tag RC builds.", updated_at: new Date().toISOString(), can_edit: true }
    const team = { memory_id: "55555555-5555-4555-8555-555555555555", scope: "team", scope_id: "t1", value: "Use base Helm chart.", updated_at: new Date().toISOString(), can_edit: false }
    if (scope === "agent") {
      return json({ spaces: [{ scope: "agent", scope_id: "bot-1", name: "Release Bot" }], memories: [own], total: 1 })
    }
    return json({
      spaces: [
        { scope: "agent", scope_id: "bot-1", name: "Release Bot" },
        { scope: "team", scope_id: "t1", name: "Platform" },
      ],
      memories: [own, team],
      total: 2,
    })
  }, { scopedBot: { id: "bot-1", name: "Release Bot" } })

  assert.equal(container.querySelector("nav[aria-label='Knowledge categories']"), null)
  assert.match(container.textContent ?? "", /Available to everyone who can use Release Bot/)

  const toggle = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Show what this bot inherits"))
  assert.ok(toggle)
  await act(async () => { toggle.click() })
  const readGroups = () => [...container.querySelectorAll(".knowledge-group h3")].map(el => el.textContent?.trim())
  await settle(() => readGroups().length === 2)
  assert.deepEqual(readGroups(), ["Saved for Release Bot 1", "Inherited from team and organization 1"])
  assert.match(container.textContent ?? "", /Inherited/)
})

test("paginated inherited bot view scopes empty-group copy to the current page", async t => {
  const { container } = await mountKnowledge(t, async input => {
    const url = new URL(String(input), "http://localhost")
    const scope = url.searchParams.get("scope")
    const own = { memory_id: "66666666-6666-4666-8666-666666666666", scope: "agent", scope_id: "bot-1", value: "Tag RC builds.", updated_at: new Date().toISOString(), can_edit: true }
    if (scope === "agent") {
      return json({ spaces: [{ scope: "agent", scope_id: "bot-1", name: "Release Bot" }], memories: [own], total: 1 })
    }
    return json({
      spaces: [
        { scope: "agent", scope_id: "bot-1", name: "Release Bot" },
        { scope: "team", scope_id: "t1", name: "Platform" },
      ],
      memories: [own],
      total: 80,
    })
  }, { scopedBot: { id: "bot-1", name: "Release Bot" } })

  const toggle = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("Show what this bot inherits"))
  assert.ok(toggle)
  await act(async () => { toggle.click() })
  const readGroups = () => [...container.querySelectorAll(".knowledge-group h3")].map(el => el.textContent?.trim())
  await settle(() => readGroups().length === 2)
  assert.deepEqual(readGroups(), ["Saved for Release Bot", "Inherited from team and organization"])
  assert.match(container.textContent ?? "", /No inherited team or organization entries on this page\./)
})

test("a member can turn team knowledge off from the Teams tab", async t => {
  const choices: object[] = []
  let fail = true
  const props = {
    skips: { team: false, entries: [] as string[] },
    onSkip: async (change: object) => {
      if (fail) throw new Error("Couldn’t save.")
      choices.push(change)
    },
  }
  const { container, render } = await mountKnowledge(t, async () => json({
    spaces: [{ scope: "personal", scope_id: "u1", name: "Personal" }, { scope: "team", scope_id: "t1", name: "Platform" }],
    memories: [], total: 0,
  }), props)
  const checkbox = () => container.querySelector<HTMLInputElement>("input[type=checkbox]")
  assert.equal(checkbox(), null)
  const teams = [...container.querySelectorAll("button")].find(b => b.textContent === "Teams")
  assert.ok(teams)
  await act(async () => teams.click())
  assert.equal(checkbox()?.checked, true)

  await act(async () => checkbox()!.click())
  assert.match(container.textContent ?? "", /Couldn’t save/)
  assert.equal(checkbox()?.checked, true)

  fail = false
  await act(async () => checkbox()!.click())
  assert.deepEqual(choices, [{ team: true }])
  await render({ ...props, skips: { team: true, entries: [] } })
  assert.equal(checkbox()?.checked, false)
  assert.match(container.textContent ?? "", /Your sessions skip entries from all your teams/)
})

test("a member can turn off single shared entries, but not personal ones", async t => {
  const [own, shared, policy] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"]
  const entry = (memory_id: string, scope: string, scope_id: string, value: string) =>
    ({ memory_id, scope, scope_id, value, updated_at: new Date().toISOString(), can_edit: scope === "personal" })
  const changes: object[] = []
  const props = { skips: { team: false, entries: [policy] }, onSkip: async (change: object) => { changes.push(change) } }
  const { container, render } = await mountKnowledge(t, async () => json({
    spaces: [{ scope: "personal", scope_id: "u1", name: "Personal" }, { scope: "team", scope_id: "t1", name: "Platform" }, { scope: "org", scope_id: "o1", name: "Acme" }],
    memories: [entry(own, "personal", "u1", "Mine."), entry(shared, "team", "t1", "Deploy on Tuesdays."), entry(policy, "org", "o1", "Use tabs.")],
    total: 3,
  }), props)
  const box = (value: string) => container.querySelector<HTMLInputElement>(`input[aria-label="Use in my sessions: ${value}"]`)
  assert.equal(box("Mine."), null)
  assert.equal(box("Deploy on Tuesdays.")?.checked, true)
  assert.equal(box("Use tabs.")?.checked, false)

  await act(async () => box("Deploy on Tuesdays.")!.click())
  await act(async () => box("Use tabs.")!.click())
  assert.deepEqual(changes, [{ entry: shared, skip: true }, { entry: policy, skip: false }])

  // With all team knowledge off, a single team entry can't be turned on. Organization entries still can.
  await render({ ...props, skips: { team: true, entries: [] } })
  assert.equal(box("Deploy on Tuesdays.")?.checked, false)
  assert.equal(box("Deploy on Tuesdays.")?.disabled, true)
  assert.equal(box("Use tabs.")?.checked, true)
  assert.equal(box("Use tabs.")?.disabled, false)
})

test("an editable personal entry can be moved to a team from the Personal tab", async t => {
  const own = "11111111-1111-4111-8111-111111111111"
  const personal = { scope: "personal", scope_id: "u1", name: "Personal" }
  const team = { scope: "team", scope_id: "t1", name: "Platform" }
  const memories = [{ memory_id: own, ...personal, name: undefined, value: "Mine.", updated_at: new Date().toISOString(), can_edit: true }]
  const writes: [string, string, unknown][] = []
  const { container } = await mountKnowledge(t, async (input, init) => {
    const url = new URL(String(input), "http://localhost")
    if (init?.method && init.method !== "GET") {
      writes.push([init.method, url.pathname, JSON.parse(String(init.body))])
      return json({ ok: true })
    }
    // A scoped tab lists only its own spaces.
    return json({ spaces: url.searchParams.get("scope") ? [personal] : [personal, team], memories, total: 1 })
  })
  const press = (label: string) => act(async () => {
    [...document.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label)!.click()
  })
  await press("Personal")
  await settle(() => !(container.textContent ?? "").includes("Loading knowledge"))
  await press("Edit entry")
  await settle(() => document.querySelectorAll("select option").length === 2)
  const select = document.querySelector("select")!
  assert.deepEqual([...select.options].map(o => o.textContent), ["Personal · Personal", "Platform · Teams"])
  await act(async () => {
    select.value = "1"
    select.dispatchEvent(new window.Event("change", { bubbles: true }))
  })
  assert.match(document.body.textContent ?? "", /Shared with everyone on the Platform team\./)
  assert.match(document.body.textContent ?? "", /Saving moves this entry out of Personal\./)
  await press("Save changes")
  await settle(() => writes.length > 0)
  assert.deepEqual(writes, [["PUT", "/api/knowledge/" + own, { content: "Mine.", scope: "team", scope_id: "t1" }]])
})

test("the editor says when it cannot list other spaces and lets you retry", async t => {
  const personal = { scope: "personal", scope_id: "u1", name: "Personal" }
  const team = { scope: "team", scope_id: "t1", name: "Platform" }
  const memories = [{ memory_id: "11111111-1111-4111-8111-111111111111", scope: "personal", scope_id: "u1", value: "Mine.", updated_at: new Date().toISOString(), can_edit: true }]
  let down = false
  await mountKnowledge(t, async () => down
    ? new Response(JSON.stringify({ error: "Couldn’t reach LiteLLM memory." }), { status: 502, headers: { "content-type": "application/json" } })
    : json({ spaces: [personal, team], memories, total: 1 }))
  const press = (label: string) => act(async () => {
    [...document.querySelectorAll("button")].find(b => b.textContent === label || b.getAttribute("aria-label") === label)!.click()
  })
  down = true
  await press("Edit entry")
  await settle(() => (document.body.textContent ?? "").includes("Couldn’t load the other spaces"))
  assert.match(document.body.textContent ?? "", /Couldn’t load the other spaces this entry can move to\./)
  assert.equal(document.querySelectorAll("select option").length, 1)
  down = false
  await press("Try again")
  await settle(() => document.querySelectorAll("select option").length === 2)
  assert.equal(document.querySelectorAll("select option").length, 2)
  assert.doesNotMatch(document.body.textContent ?? "", /Couldn’t load the other spaces/)
})

test("always-on lines are added, matched, replaced and removed without touching the rest", async () => {
  const { ALWAYS_ON_MAX, addAlwaysOn, alwaysOnLine, isAlwaysOn, removeAlwaysOn, replaceAlwaysOn } = await import("../src/components/alwaysOn")
  assert.equal(ALWAYS_ON_MAX, 4000)
  assert.equal(alwaysOnLine("  Lead with\n the   verdict. "), "Lead with the verdict.")
  const mine = "Keep replies short.\n\n  Two  spaces stay.  "
  assert.equal(addAlwaysOn("", "Use tabs."), "Use tabs.")
  const added = addAlwaysOn(mine, "Lead with\nthe verdict.")
  assert.equal(added, "Keep replies short.\n\n  Two  spaces stay.\nLead with the verdict.")
  assert.equal(addAlwaysOn(added, "Lead with the  verdict."), added)
  assert.equal(isAlwaysOn(added, " Lead with the verdict.\n"), true)
  assert.equal(isAlwaysOn(added, "Lead with the"), false)
  assert.equal(isAlwaysOn("", ""), false)
  assert.equal(removeAlwaysOn(added, "Lead with the verdict."), "Keep replies short.\n\n  Two  spaces stay.")
  assert.equal(removeAlwaysOn(mine, "Not there."), mine)
  assert.equal(replaceAlwaysOn("a\nold\nb", "old", "new\ntext"), "a\nnew text\nb")
  assert.equal(replaceAlwaysOn("a\nold\nb", "old", null), "a\nb")
  // The new text is already a line, so the old line only goes away.
  assert.equal(replaceAlwaysOn("a\nold\nb", "old", "b"), "a\nb")
})

const alwaysOnEntries = () => {
  const entry = (memory_id: string, scope: string, scope_id: string, value: string) =>
    ({ memory_id, scope, scope_id, value, updated_at: new Date().toISOString(), can_edit: scope === "personal" })
  return {
    spaces: [{ scope: "personal", scope_id: "u1", name: "Personal" }, { scope: "team", scope_id: "t1", name: "Platform" }],
    memories: [
      entry("11111111-1111-4111-8111-111111111111", "personal", "u1", "Lead with\nthe verdict."),
      entry("22222222-2222-4222-8222-222222222222", "personal", "u1", "Use tabs."),
      entry("33333333-3333-4333-8333-333333333333", "team", "t1", "Deploy on Tuesdays."),
    ],
    total: 3,
  }
}

test("a personal entry can be made always on, and team entries cannot", async t => {
  const saved: (string | null)[] = []
  let fail = true
  const props = {
    alwaysOn: "Keep replies short.\nLead with the verdict.",
    onAlwaysOn: async (text: string | null) => {
      if (fail) throw new Error("Couldn’t save.")
      saved.push(text)
    },
  }
  const { container, render } = await mountKnowledge(t, async () => json(alwaysOnEntries()), props)
  const box = (value: string) => [...container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find(input => input.getAttribute("aria-label") === "Always on: " + value)
  assert.match(container.textContent ?? "", /Always on adds a personal entry to your preferences, which Moyai follows on every turn you send\./)
  assert.equal(box("Lead with\nthe verdict.")?.checked, true)
  assert.equal(box("Use tabs.")?.checked, false)
  assert.equal(box("Deploy on Tuesdays."), undefined)
  assert.equal(container.querySelectorAll("input[type=checkbox]").length, 2)

  await act(async () => box("Use tabs.")!.click())
  assert.match(container.textContent ?? "", /Couldn’t save/)
  assert.equal(box("Use tabs.")?.checked, false)

  fail = false
  await act(async () => box("Use tabs.")!.click())
  assert.deepEqual(saved, ["Keep replies short.\nLead with the verdict.\nUse tabs."])
  assert.doesNotMatch(container.textContent ?? "", /Couldn’t save/)

  await render({ ...props, alwaysOn: saved[0] })
  assert.equal(box("Use tabs.")?.checked, true)
  await act(async () => box("Lead with\nthe verdict.")!.click())
  assert.equal(saved[1], "Keep replies short.\nUse tabs.")

  // Unchecking the only line clears the preference.
  await render({ ...props, alwaysOn: "Use tabs." })
  await act(async () => box("Use tabs.")!.click())
  assert.equal(saved[2], null)
})

test("a full preference refuses another always-on line", async t => {
  const saved: (string | null)[] = []
  const { container } = await mountKnowledge(t, async () => json(alwaysOnEntries()), {
    alwaysOn: "x".repeat(3995),
    onAlwaysOn: async (text: string | null) => { saved.push(text) },
  })
  const box = container.querySelector<HTMLInputElement>('input[aria-label="Always on: Use tabs."]')!
  await act(async () => box.click())
  assert.deepEqual(saved, [])
  assert.equal(box.checked, false)
  assert.match(container.querySelector("[role=alert]")?.textContent ?? "", /Your preferences are full.*Shorten them in Settings → Profile\./)
})

test("editing or deleting an always-on entry keeps the preference in step", async t => {
  const saved: (string | null)[] = []
  const props = { alwaysOn: "Keep replies short.\nUse tabs.\nEnd.", onAlwaysOn: async (text: string | null) => { saved.push(text) } }
  const { container } = await mountKnowledge(t, async (_input, init) =>
    init?.method && init.method !== "GET" ? json({ ok: true }) : json(alwaysOnEntries()), props)
  const press = (label: string, nth = 0) => act(async () => {
    [...document.querySelectorAll("button")].filter(b => b.textContent === label || b.getAttribute("aria-label") === label)[nth].click()
  })
  await press("Edit entry", 1)
  const textarea = document.querySelector("textarea")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Use spaces.")
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await press("Save changes")
  await settle(() => saved.length === 1)
  assert.deepEqual(saved, ["Keep replies short.\nUse spaces.\nEnd."])

  await settle(() => !(container.textContent ?? "").includes("Loading knowledge"))
  await press("Edit entry", 1)
  await press("Delete")
  await press("Delete")
  await settle(() => saved.length === 2)
  assert.equal(saved[1], "Keep replies short.\nEnd.")
})

test("an edit made while an always-on save is pending keeps both changes, and a failed one can be retried", async t => {
  const saved: (string | null)[] = []
  let release = () => {}
  let hold = true
  let fail = false
  const props = {
    alwaysOn: "Use tabs.",
    onAlwaysOn: async (text: string | null) => {
      if (hold) await new Promise<void>(resolve => { release = resolve })
      if (fail) throw new Error("Couldn’t save.")
      saved.push(text)
    },
  }
  const { container, render } = await mountKnowledge(t, async (_input, init) =>
    init?.method && init.method !== "GET" ? json({ ok: true }) : json(alwaysOnEntries()), props)
  const press = (label: string, nth = 0) => act(async () => {
    [...document.querySelectorAll("button")].filter(b => b.textContent === label || b.getAttribute("aria-label") === label)[nth].click()
  })
  await act(async () => [...container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find(input => input.getAttribute("aria-label") === "Always on: Lead with\nthe verdict.")!.click())
  await press("Edit entry", 1)
  const textarea = document.querySelector("textarea")!
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Use spaces.")
    textarea.dispatchEvent(new window.Event("input", { bubbles: true }))
  })
  await press("Save changes")
  await settle(() => !document.querySelector("textarea"))
  assert.deepEqual(saved, [])
  hold = false
  await act(async () => release())
  await settle(() => saved.length === 2)
  assert.deepEqual(saved, ["Use tabs.\nLead with the verdict.", "Use spaces.\nLead with the verdict."])

  // The deleted entry's row is gone, so a notice offers the retry. Other actions don't dismiss it.
  fail = true
  await render({ ...props, alwaysOn: saved[1] })
  await settle(() => !(container.textContent ?? "").includes("Loading knowledge"))
  await press("Edit entry", 0)
  await press("Delete")
  await press("Delete")
  const staleNotice = /Your preferences still have a line from an entry you changed or deleted\./
  await settle(() => staleNotice.test(container.textContent ?? ""))
  assert.match(container.textContent ?? "", /Couldn’t save/)
  fail = false
  await settle(() => !(container.textContent ?? "").includes("Loading knowledge"))
  await act(async () => container.querySelector<HTMLInputElement>('input[aria-label="Always on: Use tabs."]')!.click())
  await settle(() => saved.length === 3)
  assert.equal(saved[2], "Use spaces.\nLead with the verdict.\nUse tabs.")
  assert.match(container.textContent ?? "", staleNotice)
  await render({ ...props, alwaysOn: saved[2] })
  await press("Try again")
  await settle(() => saved.length === 4)
  assert.equal(saved[3], "Use spaces.\nUse tabs.")
  assert.doesNotMatch(container.textContent ?? "", staleNotice)
  assert.doesNotMatch(container.textContent ?? "", /Couldn’t save/)

  // Acting on that text again settles it, so a retry can't undo the newer choice.
  fail = true
  await render({ ...props, alwaysOn: "Lead with the verdict." })
  await settle(() => !(container.textContent ?? "").includes("Loading knowledge"))
  await press("Edit entry", 0)
  await press("Delete")
  await press("Delete")
  await settle(() => staleNotice.test(container.textContent ?? ""))
  fail = false
  await settle(() => !(container.textContent ?? "").includes("Loading knowledge"))
  await act(async () => [...container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")]
    .find(input => input.getAttribute("aria-label") === "Always on: Lead with\nthe verdict.")!.click())
  await settle(() => saved.length === 5)
  assert.equal(saved[4], null)
  assert.doesNotMatch(container.textContent ?? "", staleNotice)
})
