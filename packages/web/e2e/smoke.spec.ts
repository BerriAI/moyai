import { expect, test, type Page } from "@playwright/test"

// Guards the one thing that must never break: the app loads, the left nav stays a sidebar,
// and the chat composer is on screen and usable. Long goal objectives and session titles
// once pushed the sidebar across the whole chat area.
const long = (label: string) => `${label} ` + "Drive BerriAI/moyai PR to merged per the drive-pr skill: botloop until Greptile and Bugbot are clean, pass readiness gates, ".repeat(4)

function fakeSessions() {
  const now = new Date().toISOString()
  return Array.from({ length: 6 }, (_, i) => ({
    id: `e2e-session-${i}`,
    title: long(`Session ${i}`),
    userId: "user-dev",
    teamId: "team-default",
    folderId: null,
    parentSessionId: null,
    linkedFromSessionId: null,
    botId: null,
    harnessId: "claude-code",
    blueprintId: "default",
    modelId: "anthropic/claude-opus-5-5",
    runtimeProfile: "portable",
    status: "idle",
    nativeSessionId: null,
    sandboxId: null,
    sandboxEndpoint: null,
    writerEpoch: 0,
    latestCheckpointKey: null,
    latestEventSeq: 0,
    lastUserMessage: { at: now, text: long(`Message ${i}`) },
    goal: i < 4 ? {
      objective: long(`Goal ${i}`), criteria: [], state: "active", note: "",
      ticks: 1, maxTicks: null, expiresAt: null, updatedAt: now,
    } : null,
    lastActiveAt: now,
    createdAt: now,
    updatedAt: now,
  }))
}

async function seedLongSessions(page: Page) {
  const sessions = fakeSessions()
  // Everything else hits the real server; only the session list is seeded.
  await page.route("**/api/sessions", route => route.request().method() === "GET"
    ? route.fulfill({ json: { sessions, folders: [] } })
    : route.fallback())
  await page.route("**/api/sessions/stream", route => route.fulfill({
    contentType: "text/event-stream",
    body: `data: ${JSON.stringify({ sessions })}\n\n`,
  }))
}

test("chat UI loads with a usable composer and a bounded sidebar", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await seedLongSessions(page)
  await page.goto("/")

  const sidebar = page.getByRole("complementary", { name: "Sidebar" })
  await expect(sidebar).toBeVisible()
  await expect(page.getByRole("group", { name: "Active goals" })).toBeVisible()

  const viewport = page.viewportSize()!
  const sidebarBox = (await sidebar.boundingBox())!
  expect(sidebarBox.width, "sidebar should stay a narrow column").toBeLessThan(Math.min(480, viewport.width * 0.4))

  // No sidebar content may paint past the sidebar's right edge (long titles must truncate).
  const sidebarRight = sidebarBox.x + sidebarBox.width
  const overflowing = await sidebar.evaluate((aside, right) => [...aside.querySelectorAll("*")].filter(el => {
    const style = getComputedStyle(el)
    if (style.visibility === "hidden" || style.opacity === "0") return false
    // Painted right edge, after clipping by any overflow-hidden ancestor inside the sidebar.
    let { left, right: paintedRight, width, height } = el.getBoundingClientRect()
    if (!width || !height) return false
    for (let a = el.parentElement; a && a !== aside.parentElement; a = a.parentElement) {
      if (getComputedStyle(a).overflowX === "visible") continue
      const clip = a.getBoundingClientRect()
      paintedRight = Math.min(paintedRight, clip.right)
      left = Math.max(left, clip.left)
    }
    return paintedRight > left && paintedRight > right + 1
  }).map(el => `${el.tagName.toLowerCase()} ${el.getAttribute("class") ?? ""}`.slice(0, 80)), sidebarRight)
  expect(overflowing, "sidebar elements overflowing into the chat pane").toEqual([])

  // Points across the chat pane must hit the chat pane, not the nav.
  const coveredBySidebar = await page.evaluate(({ left, width, height }) => {
    const aside = document.querySelector("aside.sidebar")!
    const hits: string[] = []
    for (let x = left + 20; x < width; x += 80) for (let y = 20; y < height; y += 60) {
      const el = document.elementFromPoint(x, y)
      if (el && aside.contains(el)) hits.push(`${x},${y}`)
    }
    return hits
  }, { left: sidebarRight, width: viewport.width, height: viewport.height })
  expect(coveredBySidebar, "chat pane points covered by the sidebar").toEqual([])

  // Nothing should overflow the window horizontally.
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(viewport.width)

  const composer = page.getByRole("textbox").filter({ visible: true }).first()
  await expect(composer).toBeVisible()
  const composerBox = (await composer.boundingBox())!
  expect(composerBox.x, "composer should sit right of the sidebar").toBeGreaterThanOrEqual(sidebarBox.x + sidebarBox.width - 1)
  expect(composerBox.x + composerBox.width).toBeLessThanOrEqual(viewport.width)

  // The composer must be the top element at its center (not covered by the nav) and accept typing.
  await composer.click()
  await page.keyboard.type("hello from the smoke test")
  await expect(composer).toContainText("hello from the smoke test")

  expect(errors).toEqual([])
})
