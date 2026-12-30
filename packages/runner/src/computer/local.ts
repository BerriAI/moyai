import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { ComputerActionSchema, type ComputerState, type RunnerTurnRequest } from "@moyai/shared"
import { StaleWriterError } from "../activity.js"
import { sendFile } from "../file-response.js"
import { registerTurnMcp } from "../turn-mcp.js"
import { CaptureFiles } from "./files.js"
import { LauncherComputerLease, MacComputer, type ComputerLease, type NativeComputer } from "./local-native.js"

const permissionHelp = "Allow Open Computer Use in macOS System Settings → Privacy & Security → Accessibility and Screen Recording. " +
  "Open Moyai’s Computer panel and choose Set up computer access, then Check access. " +
  "In a terminal, run npm run moyai -- --computer-setup from your checkout, or npx @berriai/moyai --computer-setup if installed from npm."
const text = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }] })
const failure = (message: string): CallToolResult => ({ ...text(message), isError: true })

// This intentionally describes the actual Mac, rather than pretending it has the sandbox's Playwright browser.
const desktopInput = z.object({
  action: z.enum(["list_apps", "get_app_state", "open_app", "click", "perform_secondary_action", "scroll", "drag", "type_text", "press_key", "set_value"]),
  app: z.string().min(1).max(200).optional().describe("Running application name from list_apps, for example Google Chrome or Safari"),
  element_index: z.string().optional(),
  x: z.number().nonnegative().optional(), y: z.number().nonnegative().optional(),
  from_x: z.number().nonnegative().optional(), from_y: z.number().nonnegative().optional(),
  to_x: z.number().nonnegative().optional(), to_y: z.number().nonnegative().optional(),
  click_count: z.number().int().min(1).max(3).optional(), mouse_button: z.enum(["left", "right", "middle"]).optional(),
  click_method: z.enum(["auto", "accessibility", "app_post", "sky_click"]).optional()
    .describe("Use sky_click when a window_id observation requires a click addressed to that window"),
  key_method: z.enum(["auto", "sky_key"]).optional()
    .describe("Use sky_key for typing or shortcuts in the observed window without changing foreground focus"),
  direction: z.enum(["up", "down", "left", "right"]).optional(), pages: z.number().positive().optional(),
  text: z.string().max(20000).optional(), key: z.string().max(200).optional(), value: z.string().max(20000).optional(),
  secondary_action: z.string().optional().describe("Action name returned by get_app_state for perform_secondary_action"),
  include_ax: z.boolean().optional(), include_screenshot: z.boolean().optional(),
  text_limit: z.union([z.number().int().positive(), z.literal("max")]).optional(),
  max_tree_nodes: z.number().int().positive().optional(), max_tree_depth: z.number().int().positive().optional(),
  window_id: z.number().int().positive().optional(),
})
type DesktopInput = z.infer<typeof desktopInput>
const fields: Record<DesktopInput["action"], string[]> = {
  list_apps: [], open_app: ["app"],
  get_app_state: ["app", "include_ax", "include_screenshot", "text_limit", "max_tree_nodes", "max_tree_depth", "window_id"],
  click: ["app", "element_index", "x", "y", "click_count", "mouse_button", "click_method"],
  perform_secondary_action: ["app", "element_index", "secondary_action"],
  scroll: ["app", "element_index", "x", "y", "direction", "pages"],
  drag: ["app", "from_x", "from_y", "to_x", "to_y"],
  type_text: ["app", "text", "key_method"], press_key: ["app", "key", "key_method"], set_value: ["app", "element_index", "value"],
}
const required: Partial<Record<DesktopInput["action"], string[]>> = {
  perform_secondary_action: ["element_index", "secondary_action"], scroll: ["direction"],
  drag: ["from_x", "from_y", "to_x", "to_y"], type_text: ["text"], press_key: ["key"], set_value: ["element_index", "value"],
}

/** Native app calls share a launcher-wide turn lease. Nothing starts during MCP discovery or status polling. */
export class LocalComputer {
  private queue = Promise.resolve()
  private pending = 0
  private closed = false
  private owned = false
  private finishing?: Promise<void>
  private observed = new Set<string>()
  private local: NonNullable<ComputerState["local"]> = { platform: "macos", permissions: "unknown" }
  private captures?: CaptureFiles
  private captureDir?: string
  constructor(private readonly native: NativeComputer = new MacComputer(), private readonly lease: ComputerLease = new LauncherComputerLease()) {}

  get busy() { return this.pending > 0 || this.owned }
  get hasHumanControl() { return false }
  helperPids() { return this.native.pid ? [this.native.pid] : [] }
  readCapture = (path: string) => this.captures?.readPath(path)
  readMedia = (id: string) => this.captures?.read(id)
  async state(): Promise<ComputerState> {
    return { local: { ...this.local }, available: true, subscriptions: false, running: this.local.permissions === "granted",
      controlled: false, recording: false, request: null, media: await this.captures?.list() ?? [] }
  }

  async permissions(request = false) {
    try {
      if (request) await this.native.requestPermissions()
      const status = await this.native.permissions()
      const missing = [!status.accessibilityTrusted && "Accessibility", !status.screenCaptureGranted && "Screen Recording"].filter(Boolean)
      this.local = { platform: "macos", permissions: status.allGranted ? "granted" : "required",
        ...(status.allGranted ? {} : { message: `Allow ${missing.join(" and ")} for Open Computer Use.` }) }
    } catch {
      this.local = { platform: "macos", permissions: "required", message: "Could not check local computer access. " +
        "Local computer use needs macOS 14 or later and the installed Open Computer Use helper. Run npm ci --include=dev, then Check access." }
    }
    return this.state()
  }

  private serial<T>(work: () => Promise<T>) {
    this.pending++
    const task = this.queue.then(async () => {
      if (this.closed) throw new Error("The local computer connection is closed.")
      return work()
    }).finally(() => { this.pending-- })
    this.queue = task.then(() => {}, () => {})
    return task
  }

  private async perform(action: string, args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted()
    const status = await this.permissions()
    signal.throwIfAborted()
    if (status.local?.permissions !== "granted") return failure(`${status.local?.message ?? ""} ${permissionHelp}`.trim())
    if (!this.owned) {
      if (!await this.lease.acquire(signal)) return failure("Another Moyai session is using this Mac. Wait for that turn to finish before trying again.")
      this.owned = true
    }
    signal.throwIfAborted()
    const result = await this.native.call(action, args, signal)
    signal.throwIfAborted()
    return result
  }

  desktop(input: DesktopInput, signal: AbortSignal) {
    const { action, app } = input
    const missing = [...(action === "list_apps" ? [] : ["app"]), ...(required[action] ?? [])].find(name => input[name as keyof DesktopInput] === undefined)
    if (missing) return Promise.resolve(failure(`Missing argument: ${missing}.`))
    if (action === "click" && input.element_index === undefined && (input.x === undefined || input.y === undefined)) {
      return Promise.resolve(failure("A click needs an observed element_index or both x and y window coordinates."))
    }
    if (action === "get_app_state" && input.include_ax === false && input.include_screenshot === false) {
      return Promise.resolve(failure("Keep include_ax or include_screenshot enabled to inspect the app."))
    }
    return this.serial(async () => {
      const observation = action === "list_apps" || action === "get_app_state" || action === "open_app"
      if (!observation && !this.observed.has(app!)) return failure("Run get_app_state for this app and inspect its current state before acting.")
      const args = Object.fromEntries(fields[action].filter(name => input[name as keyof DesktopInput] !== undefined).map(name => [
        name === "secondary_action" ? "action" : name, input[name as keyof DesktopInput],
      ]))
      const result = await this.perform(action, args, signal)
      if (!result.isError && action === "get_app_state") this.observed.add(app!)
      if (action === "open_app") this.observed.delete(app!)
      return result
    }).catch(error => failure(signal.aborted ? "Computer action cancelled." : error instanceof Error ? error.message : "Local computer action failed."))
  }

  capture(app: string, save: boolean, signal: AbortSignal) {
    return this.serial(async () => {
      const result = await this.perform("get_app_state", { app, include_ax: false, include_screenshot: true }, signal)
      if (result.isError) return result
      this.observed.add(app)
      if (!save) return result
      const image = result.content.find(item => item.type === "image")
      // MacComputer pins the helper's image format to PNG, matching saved sandbox captures.
      if (!image || image.type !== "image" || image.mimeType !== "image/png") return failure("The app did not return a PNG screenshot to save. Inspect it with desktop get_app_state.")
      if (!this.captures) {
        this.captureDir = await mkdtemp(join(tmpdir(), "moyai-local-captures-"))
        this.captures = new CaptureFiles(this.captureDir)
      }
      const path = await this.captures.save("screenshot", file => writeFile(file, Buffer.from(image.data, "base64"), { mode: 0o600 }))
      return { ...result, content: [...result.content, { type: "text" as const, text: `Screenshot saved in ${path}. Use send_file to show it in chat. Saved captures are also in Computer until this session releases its runner.` }] }
    }).catch(error => failure(signal.aborted ? "Computer action cancelled." : error instanceof Error ? error.message : "Could not capture the app."))
  }

  end(): Promise<void> {
    return this.finishing ??= (async () => {
      await this.queue
      this.observed.clear()
      // A native timeout can leave an action running in the shared app broker.
      // Keep the desktop lease until the helper confirms it has drained.
      await this.native.close()
      this.owned = false
      this.lease.release()
    })().finally(() => { this.finishing = undefined })
  }
  async close() {
    this.closed = true
    await this.end()
    if (this.captureDir) await rm(this.captureDir, { recursive: true, force: true })
  }
}

export function localComputerMcp(computer: LocalComputer, signal: AbortSignal) {
  const server = new McpServer({ name: "computer", version: "1.0.0" }, {
    instructions: "Moyai is running locally. These tools operate the user's actual Mac and existing signed-in apps, including Google Chrome and Safari. " +
      "Use desktop list_apps, then get_app_state for the app. Screenshots and coordinates are app-window relative. " +
      "Do not claim browser control is unavailable just because there is no Chrome extension or Playwright tool. " +
      "For private sign-in, ask the user to complete it on their Mac and end the turn; resume after they reply. Do not capture or type real passwords. " +
      "If permissions are missing, explain the returned setup instructions. Do not use shell commands to bypass missing permission or another session's control.",
  })
  const active = (request: AbortSignal) => AbortSignal.any([signal, request])
  server.registerTool("desktop", {
    description: "Inspect and control this Mac's actual running apps, including its existing browser tabs and sign-ins. Start with list_apps and get_app_state. " +
      "Use open_app to launch an installed app, then inspect it. Click observed element indexes or screenshot coordinates; type_text enters text, press_key supports shortcuts such as cmd+l or cmd+a.",
    inputSchema: desktopInput.shape,
  }, (input, extra) => computer.desktop(input, active(extra.signal)))
  server.registerTool("capture", {
    description: "Inspect or save a screenshot of a named app window on this Mac. Save screenshots explicitly to attach in chat or find in Computer. Do not capture private sign-in data.",
    inputSchema: { app: z.string().min(1).max(200), action: z.enum(["inspect", "screenshot"]) },
  }, ({ app, action }, extra) => computer.capture(app, action === "screenshot", active(extra.signal)))
  return server
}

export function registerLocalComputer(app: FastifyInstance, create = () => new LocalComputer()) {
  let computer = create()
  let ownerKey: string | undefined
  let turn: AbortSignal | undefined
  const mcp = registerTurnMcp(app, "/computer/mcp")
  void app.register(async routes => {
    routes.addHook("preHandler", async (request, reply) => {
      reply.header("cache-control", "no-store")
      if (!ownerKey || request.headers["x-moyai-computer"] !== ownerKey) return reply.code(403).send()
    })
    routes.get("/computer", () => computer.state())
    routes.post("/computer", async (request, reply) => {
      const command = ComputerActionSchema.safeParse(request.body)
      if (!command.success) return reply.code(400).send()
      if (command.data.action !== "open" && command.data.action !== "permissions") return reply.code(400).send({ error: "Use the local computer tools to operate this Mac." })
      return computer.permissions(command.data.action === "permissions")
    })
    routes.route<{ Params: { id: string } }>({ method: ["GET", "HEAD"], url: "/computer/media/:id", async handler(request, reply) {
      const file = await computer.readMedia(request.params.id)
      return file ? sendFile(request, reply, file) : reply.code(404).send()
    } })
  })
  const disconnected = () => { mcp.end(); void computer.close().catch(() => {}) }
  process.once("disconnect", disconnected)
  app.addHook("onClose", async () => { process.off("disconnect", disconnected); mcp.end(); await computer.close() })
  return {
    get busy() { return computer.busy }, get hasHumanControl() { return computer.hasHumanControl },
    helperPids: () => computer.helperPids(),
    readCapture: (path: string) => turn && !turn.aborted ? computer.readCapture(path) : undefined,
    async reset() { ownerKey = undefined; turn = undefined; mcp.end(); await computer.close(); computer = create() },
    begin(req: RunnerTurnRequest, signal: AbortSignal) {
      if (!req.computerKey || !req.localComputer) return
      if (ownerKey && ownerKey !== req.computerKey) throw new StaleWriterError("Local computer binding changed")
      ownerKey = req.computerKey
      const endpoint = mcp.begin(signal, active => localComputerMcp(computer, active))
      if (endpoint) turn = signal
      return endpoint
    },
    async end() { mcp.end(); turn = undefined; await computer.end() },
  }
}
