import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createInterface } from "node:readline"
import { test } from "node:test"
import { chromium } from "playwright-core"

async function launch(t, env = {}) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  t.after(() => browser.close())
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const start = performance.now()
  const child = spawn(process.execPath, ["scripts/local/index.mjs"], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  })
  t.after(() => child.kill())
  const lines = createInterface({ input: child.stdout })
  for await (const line of lines) {
    if (!line.startsWith("Open ")) continue
    const url = new URL(line.slice(5))
    const listening = Math.round(performance.now() - start)
    await page.goto(url.href)
    await page.getByTitle("Ready").waitFor()
    t.diagnostic(`Listening in ${listening} ms, browser sandbox ready in ${Math.round(performance.now() - start)} ms`)
    assert.equal(page.url(), `${url.origin}/`)
    async function send(text) {
      const input = page.getByRole("textbox")
      await input.fill(text)
      await input.press("Enter")
    }
    return { page, url, send, start }
  }
  assert.fail("Local launcher exited before listening")
}

test("a fresh local sandbox can run commands and exchange files without a key", async (t) => {
  const { page, send, start, url } = await launch(t)
  await send("$ pwd && echo hello > hello.txt && cat hello.txt")
  await page.getByText(/\/workspace\s+hello\s+Exit 0/).waitFor()
  t.diagnostic(`First command completed in ${Math.round(performance.now() - start)} ms`)
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "input.txt", mimeType: "text/plain", buffer: Buffer.from("world") })
  await page.getByRole("button", { name: "input.txt" }).waitFor()
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "large.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(20 * 1024 * 1024) })
  await page.getByText("Choose a file up to 4 MB.").waitFor()
  await send("$ cat hello.txt input.txt > result.txt")
  const download = page.waitForEvent("download")
  await page.getByRole("button", { name: "result.txt" }).click()
  assert.equal(await readFile(await (await download).path(), "utf8"), "hello\nworld")
  const other = await page.context().newPage()
  await other.goto(url.href)
  await other.getByTitle("Ready").waitFor()
  await other.getByRole("textbox").fill("$ test ! -e /workspace/result.txt")
  await other.getByRole("textbox").press("Enter")
  await other.getByText(/Exit 0/).waitFor()
  await page.reload()
  await page.getByTitle("Ready").waitFor()
  await send("$ test ! -e result.txt && test ! -e /workspace/package.json")
  await page.getByText(/Exit 0/).waitFor()
  await page.getByRole("textbox").fill("chat")
  assert.ok(await page.getByRole("button", { name: "Send" }).isDisabled())
})

test("only an authorized local client can use the gateway, and tools run in the browser", async (t) => {
  const calls = []
  const provider = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    calls.push({ auth: req.headers.authorization, url: req.url, ...JSON.parse(body) })
    if (calls.length === 3) {
      res.end(JSON.stringify({ choices: [{ message: { content: { invalid: true } } }] }))
      return
    }
    const command = 'test -z "$OPENAI_API_KEY" && echo safe > proof.txt && cat proof.txt'
    const message =
      calls.length === 1
        ? {
            content: null,
            tool_calls: [
              { id: "example", type: "function", function: { name: "shell", arguments: JSON.stringify({ command }) } },
            ],
          }
        : { content: "Created **proof.txt** as [proof.txt](proof.txt) and [unsafe](javascript:0)" }
    res.end(JSON.stringify({ choices: [{ message }] }))
  })
  provider.listen(0, "127.0.0.1")
  await once(provider, "listening")
  t.after(() => {
    provider.close()
    provider.closeAllConnections()
  })
  const { page, url, send } = await launch(t, {
    MOYAI_LOCAL_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
    MOYAI_LOCAL_MODEL: "test-model",
    OPENAI_API_KEY: "server-only",
  })
  const endpoint = `${url.origin}/api/chat`
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}` }
  assert.equal((await fetch(endpoint, { method: "POST" })).status, 403)
  assert.equal(
    (await fetch(endpoint, { method: "POST", headers: { ...headers, Origin: "https://example.org" } })).status,
    403,
  )
  assert.deepEqual(await (await fetch(`${url.origin}/api/local`, { headers })).json(), {
    model: "test-model",
    configured: true,
  })
  assert.equal(calls.length, 0)
  await send("Write a test file")
  await page.getByText("Created proof.txt").waitFor()
  assert.equal(calls.length, 2)
  const download = page.waitForEvent("download")
  await page.getByText("unsafe").click()
  await page.getByRole("link", { name: "proof.txt" }).click()
  assert.equal(await readFile(await (await download).path(), "utf8"), "safe\n")
  assert.equal(page.url(), `${url.origin}/`)
  await send("Malformed response")
  await page.getByText(/Model request failed/).waitFor()
  await send("Continue")
  await page.getByText("Created proof.txt").nth(1).waitFor()
  assert.deepEqual(
    calls[3].messages.filter(({ role }) => role === "user").map(({ content }) => content.split("\n")[1]),
    ["Write a test file", "Malformed response", "Continue"],
  )
  await send("$ cat proof.txt")
  await page.locator("article").filter({ hasText: /safe\s+Exit 0/ }).waitFor()
  assert.equal(calls[0].url, "/v1/chat/completions")
  assert.equal(calls[0].auth, "Bearer server-only")
  assert.equal(calls[0].model, "test-model")
  assert.equal(calls[0].tools[0].function.name, "shell")
  assert.deepEqual(calls[1].messages.at(-1), { role: "tool", tool_call_id: "example", content: "safe\n\nExit 0" })
})

test("load JavaScript on demand and limit access and runtime", async (t) => {
  const { page, send } = await launch(t)
  await page.getByRole("button", { name: "Try JavaScript" }).click()
  await page.getByRole("button", { name: "Send" }).click()
  await page.getByText(/Hello, Moyai\s+Exit 0/).waitFor()
  await send(`$ js -e 'console.log(typeof fetch, typeof process, typeof document)'`)
  await page.getByText(/undefined undefined undefined\s+Exit 0/).waitFor()
  await send(`$ js -e 'Promise.resolve().then(() => console.log("later"))'`)
  await page.getByText(/later\s+Exit 0/).waitFor()
  await send(`$ js -e 'while(true) {}'`)
  await page.getByText(/Exit 1/).waitFor()
  await send(`$ js -e '(async () => { while (true) await 0 })()'`)
  await page.getByText(/Exit 1/).nth(1).waitFor()
  await send(`$ js -e '(async () => { await 0; throw new Error("late") })()'`)
  await page.getByText(/js: late\s+Exit 1/).waitFor()
  await send("$ cat hello.js")
  await page
    .getByText(/console.log.*\s+Exit 0/)
    .last()
    .waitFor()
})

test("stop interrupts an in-flight command and keeps the workspace usable", async (t) => {
  const { page, send } = await launch(t)
  await send("$ echo before > file && sleep 4 && echo after > file")
  await page.getByRole("button", { name: "Stop" }).click()
  await page.getByText("Stopped").waitFor({ timeout: 2000 })
  await send("$ cat file")
  await page.getByText(/before\s+Exit 0/).waitFor()
})
