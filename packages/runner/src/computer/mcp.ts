import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { SpanStatusCode } from "@opentelemetry/api"
import { errors } from "playwright-core"
import { z } from "zod"
import { getRunnerTracer } from "../telemetry.js"
import type { Computer } from "./computer.js"
import type { Display } from "./display.js"

const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] })

const browserInput = z.object({
  action: z.enum(["snapshot", "navigate", "new_tab", "switch_tab", "close_tab", "back", "click", "fill", "select", "press", "scroll"]),
  url: z.string().optional(),
  ref: z.string().regex(/^(f\d+)?e\d+$/).optional().describe("Element ref from the latest snapshot"),
  value: z.string().optional().describe("Text, option label, key chord, or scroll direction (up/down)"),
  tab: z.number().int().positive().optional(),
})

class BrowserActionError extends Error {}

async function browser(display: Display, input: z.infer<typeof browserInput>) {
  let page = await display.page()
  const ctx = page.context()
  const { action, url, ref, value } = input
  if (action === "switch_tab") {
    const target = input.tab && ctx.pages()[input.tab - 1]
    if (!target) throw new BrowserActionError("Inspect the open tabs first.")
    page = target
    await page.bringToFront()
  } else if (action === "navigate" || action === "new_tab") {
    const target = new URL(url ?? "about:blank")
    if (target.href !== "about:blank" && !["https:", "http:"].includes(target.protocol)) {
      throw new BrowserActionError("Use a web address.")
    }
    if (target.username || target.password) throw new BrowserActionError("Ask the user to sign in.")
    if (action === "new_tab") page = await ctx.newPage()
    await page.bringToFront()
    await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 15000 })
  } else if (action === "close_tab") {
    if (ctx.pages().length === 1) await ctx.newPage()
    await page.close()
    page = await display.page()
  } else if (action === "back") {
    await page.goBack({ waitUntil: "domcontentloaded" })
  } else if (action === "scroll") {
    await page.mouse.wheel(0, value === "up" ? -600 : 600)
  } else if (action === "press") {
    await page.keyboard.press(value ?? "Enter")
  } else if (action !== "snapshot") {
    if (!ref) throw new BrowserActionError("Use a ref from the current browser snapshot.")
    const element = page.getByRef(ref)
    if (action === "click") await element.click()
    if (action === "fill") {
      if ((await element.getAttribute("type"))?.toLowerCase() === "password") throw new BrowserActionError("Request a private sign-in.")
      await element.fill(value ?? "")
    }
    if (action === "select") await element.selectOption({ label: value ?? "" })
  }
  for (const frame of page.frames()) {
    if (await frame.locator('input[type="password" i]').evaluateAll(fields =>
      fields.some(field => !!(field as { value?: string }).value))) {
      throw new BrowserActionError("Sign-in is still open. Request a handoff and ask the user to finish or dismiss it.")
    }
  }
  const tabs = await Promise.all(ctx.pages().map(async (p, i) =>
    `${i + 1}${page === p ? "*" : ""} ${await p.title()}`))
  return text(`Tabs: ${tabs.join(" | ")}\n${await page.ariaSnapshot({ mode: "ai" })}`)
}

function browserFailureReason(error: unknown, signal: AbortSignal, started: boolean) {
  // Playwright messages and stacks can include browser inputs and process logs.
  if (error instanceof BrowserActionError) return error.message
  if (signal.aborted && error === signal.reason) return "Browser call cancelled."
  if (error instanceof errors.TimeoutError) return "Browser operation timed out."
  if (error instanceof Error && "code" in error && error.code === "ERR_INVALID_URL") return "Invalid browser URL."
  if (error instanceof Error && "statusCode" in error && error.statusCode === 409) return "Desktop control unavailable."
  return started ? "Browser operation failed." : "Could not prepare the desktop."
}

async function callBrowser(computer: Computer, signal: AbortSignal, input: z.infer<typeof browserInput>) {
  const span = getRunnerTracer().startSpan("moyai.runner.computer.browser", {
    attributes: { "moyai.tool.name": "browser", "moyai.tool.action": input.action },
  })
  let started = false
  try {
    const result = await computer.agent(input.action === "snapshot", signal, display => {
      started = true
      return browser(display, input)
    })
    span.setStatus({ code: SpanStatusCode.OK })
    return result
  } catch (error) {
    const reason = browserFailureReason(error, signal, started)
    span.setStatus({ code: SpanStatusCode.ERROR, message: reason })
    span.recordException({ message: reason })
    throw error
  } finally {
    span.end()
  }
}

const desktopInput = z.object({
  action: z.enum(["open_editor", "list_apps", "get_app_state", "click", "drag", "type_text", "press_key", "scroll"]),
  app: z.string().optional().describe("Application name from list_apps, e.g. mousepad"),
  text: z.string().optional(),
  key: z.string().optional(),
  element_index: z.string().optional(),
  x: z.number().int().nonnegative().optional(), y: z.number().int().nonnegative().optional(),
  from_x: z.number().int().nonnegative().optional(), from_y: z.number().int().nonnegative().optional(),
  to_x: z.number().int().nonnegative().optional(), to_y: z.number().int().nonnegative().optional(),
  direction: z.enum(["up", "down"]).optional(),
})

async function native(display: Display, { action, ...args }: z.infer<typeof desktopInput>) {
  if (action === "open_editor") {
    await display.launch("mousepad", ["--disable-server"])
    return text("Opened Mousepad. Inspect it with get_app_state before editing.")
  }
  const result = await display.native(action, action === "get_app_state" ? { ...args, include_screenshot: false } : args)
  // OCU can attach a screenshot to every tree. Keep screen capture explicit.
  const content = (result.content as CallToolResult["content"]).filter(item => item.type === "text")
  return { content, isError: !!result.isError }
}

export function computerMcp(computer: Computer, signal: AbortSignal) {
  const server = new McpServer({ name: "computer", version: "1.0.0" }, {
    instructions: "For a screen recording or demo video, use the computer browser or desktop with capture " +
      "(start_recording before the steps, stop_recording when finished). This publishes a downloadable MP4 " +
      "in Moyai’s Computer panel. Recordings made with shell commands stay in the workspace.",
  })
  server.registerTool("browser", {
    description: "Use Playwright in the shared visible Chromium. Returns tabs and a fresh snapshot with refs. Work directly in the browser; use request_handoff only for private sign-in or a step that requires the user.",
    inputSchema: browserInput.shape,
  }, input => callBrowser(computer, signal, input))

  server.registerTool("desktop", {
    description: "Operate a native Linux app using Open Computer Use on the shared desktop. Open the editor or list apps, then get_app_state and use the app name for actions.",
    inputSchema: desktopInput.shape,
  }, input => computer.agent(input.action === "get_app_state", signal, display => native(display, input)))

  server.registerTool("capture", {
    description: "Inspect the screen, save a screenshot or record a demo video. Saved captures appear in Computer. " +
      "Use the returned sandbox path to copy files into the workspace for later use. Never capture private data.",
    inputSchema: { action: z.enum(["inspect", "screenshot", "start_recording", "stop_recording"]) },
  }, ({ action }) => computer.agent(action === "inspect", signal, async (_, capture) => {
    if (action === "start_recording") {
      await capture.start("agent")
      return text("Recording the visible desktop.")
    }
    if (action === "stop_recording") {
      const paths = await capture.stop()
      const message = capture.recordingError ?? "Video ready in Computer."
      return text(message + (paths.length === 1 ? " Saved in the sandbox at " + paths[0] : "\nClips in order:\n" + paths.join("\n")))
    }
    const { data, path } = await capture.screenshot(action === "screenshot")
    const result: CallToolResult = { content: [{ type: "image", data: data.toString("base64"), mimeType: "image/png" }] }
    if (path) result.content.push({ type: "text", text: "Screenshot ready in Computer. Saved in the sandbox at " + path })
    return result
  }))

  server.registerTool("request_handoff", {
    description: "Pause for private sign-in or another necessary step that only the user can perform. Explain what they should do in reason. For login, set signIn to true. " +
      "Waits for confirmation or cancellation. Inspect the screen again before continuing.",
    inputSchema: {
      reason: z.string().min(1).max(300).default("Complete the step that requires your input.").describe("Short instructions, no sensitive data"),
      signIn: z.boolean().default(false),
    },
  }, async ({ reason, signIn }) => {
    if (!await computer.request(reason, signIn, signal)) {
      return text("The user cancelled. Do not assume success or repeat the action.")
    }
    const button = signIn ? "I’m signed in" : "Done, continue"
    return text(`The user explicitly confirmed this handoff by clicking “${button}” in Moyai. ` +
      "No further chat confirmation is needed. Inspect the current screen now to verify the outcome before acting.")
  })
  return server
}
