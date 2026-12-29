import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolRequest, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { RunnerTurnRequest } from "@moyai/shared"
import { spawn, type ChildProcess } from "node:child_process"
import type { FastifyInstance } from "fastify"
import { chromeProfile, chromeServer, NEEDS_EXTENSION } from "./local-chrome.js"
import { registerTurnMcp } from "./turn-mcp.js"

const CALL_TIMEOUT_MS = 120_000
const IN_USE = "Another Moyai session is using the apps on this computer. Continue without them, or tell the person to try again when it is done."

const CHROME = "The browser_ tools use the person's own Chrome, signed in as them. The first one opens a page there where they choose the tabs you may use, so say so first. If they choose none you get a new tab. Prefer these tools to the app tools for web pages."
/** Runs any code in the browser's controller, outside the tabs the person chose. */
const HIDDEN = new Set(["browser_run_code_unsafe"])
const NEEDS_PERMISSION = "macOS has not given Open Computer Use permission yet. Its setup window is opening on the person's screen. Ask them to allow Accessibility and Screen Recording there, then to tell you when it is done."

/** The person has one screen, so one session at a time may use it. */
export interface ComputerLock {
  acquire(): Promise<boolean>
  release(): void
}

/** The desktop app started every runner on this computer, so it decides whose turn it is. It also frees the screen when a runner dies. */
export function appLock(channel: NodeJS.Process = process): ComputerLock {
  return {
    acquire: () => new Promise(resolve => {
      if (!channel.send) return resolve(false)
      channel.once("message", (message: { computer?: unknown }) => resolve(message?.computer === true))
      channel.send("computer:acquire")
    }),
    release: () => { if (channel.connected) channel.send?.("computer:release") },
  }
}

/** An MCP server of its own process, started when it is first needed and again if it stops. */
function program(server: () => StdioServerParameters) {
  let connection: Promise<Client> | undefined
  return {
    connect: () => connection ??= (async () => {
      const client = new Client({ name: "Moyai", version: "1.0.0" })
      client.onclose = () => { connection = undefined }
      await client.connect(new StdioClientTransport(server()))
      return client
    })().catch(error => { connection = undefined; throw error }),
    close: async () => { await (await connection?.catch(() => undefined))?.close() },
  }
}

/**
 * Lets an agent use the apps on a person's own computer, through Open Computer Use, and the tabs they choose in their
 * Chrome, through Playwright. It replaces the sandbox desktop, and has no video or takeover: the person is already in
 * front of the screen. macOS asks them for permission, and Chrome asks them which tabs.
 */
export function registerLocalComputer(app: FastifyInstance, command: string, folders: { project: string; output: string }, lock: ComputerLock = appLock()) {
  const mcp = registerTurnMcp(app, "/computer/mcp")
  /** Set while this session has the screen, or is asking for it. */
  let held: Promise<boolean> | undefined
  let turn = false, actions = 0
  const running = new Set<Promise<unknown>>()
  /** Actions a stopped turn left behind. The next turn must not click or type at the same time. */
  let leftover: Promise<unknown> = Promise.resolve()
  let setup: ChildProcess | undefined

  const apps = program(() => ({ command, args: ["mcp"], stderr: "ignore", env: process.env as Record<string, string> }))
  /** The Chrome profile it was started for. Its tools can be listed before the person has added the extension to one. */
  let profile: string | undefined
  const chrome = program(() => chromeServer(folders.project, folders.output, (profile = chromeProfile()) ?? "Default"))

  const act = (client: Client, params: CallToolRequest["params"]) => {
    const action = client.callTool(params, undefined, { timeout: CALL_TIMEOUT_MS }) as Promise<CallToolResult>
    running.add(action)
    return action.finally(() => running.delete(action))
  }

  /** The screen is free once the turn is over and its last action has landed, even one the turn no longer waits for. */
  const release = async () => {
    if (turn || actions) return
    const acquired = held
    held = undefined
    if (await acquired) lock.release()
  }

  /** Either can be missing, for example the apps on an older macOS. The other still works. Each turn tries again. */
  let sources: Promise<(Client | undefined)[]> | undefined
  const connect = () => sources ??= Promise.all([apps, chrome].map(source => source.connect().catch(error => {
    console.warn(JSON.stringify({ level: "warn", msg: "A computer tool could not start", error: String(error) }))
    return undefined
  })))

  async function serve(signal: AbortSignal) {
    const [client, browser] = await connect()
    const server = new McpServer({ name: "computer", version: "1.0.0" }, {
      instructions: `These tools use the apps on the person's own computer, with their real accounts. Use them only when the task needs an app.\n${browser ? `${CHROME}\n` : ""}${client?.getInstructions() ?? ""}`,
    })
    server.server.registerCapabilities({ tools: {} })
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      // Some mark every tool as harmless. A click can send a message, so harnesses that ask for approval should ask.
      tools: (await Promise.all([client && apps, browser && chrome].map(async source => source ? (await (await source.connect()).listTools()).tools : []))).flat()
        .filter(tool => !HIDDEN.has(tool.name))
        .map(tool => tool.annotations?.readOnlyHint ? tool
          : { ...tool, annotations: { ...tool.annotations, destructiveHint: true, openWorldHint: true } }),
    }))
    server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      signal.throwIfAborted()
      actions++
      try {
        await leftover
        if (params.name.startsWith("browser_")) {
          if (HIDDEN.has(params.name)) return { isError: true, content: [{ type: "text", text: "This tool is not available." }] }
          if (!profile || !browser) {
            if (!chromeProfile()) return { isError: true, content: [{ type: "text", text: NEEDS_EXTENSION }] }
            // The person has just added it.
            await chrome.close()
          }
          // Chrome keeps each session to its own tabs, so sessions can use it at the same time and it does not need the screen.
          return await act(await chrome.connect(), params)
        }
        if (!client) return { isError: true, content: [{ type: "text", text: "The apps on this computer cannot be used here." }] }
        if (!await (held ??= lock.acquire())) {
          held = undefined
          return { isError: true, content: [{ type: "text", text: IN_USE }] }
        }
        // The turn may have ended while it waited.
        signal.throwIfAborted()
        const result = await act(await apps.connect(), params)
        const [first] = result.content
        if (first?.type !== "text" || !/^(Accessibility|Screen Recording) permission is required/.test(first.text)) return result
        // It answers with a command to run, which the person does not have. Run it for them. It opens a window with the switches.
        // It keeps running while that window is open, so an agent that tries again does not open another.
        setup ??= spawn(command, ["doctor"], { stdio: "ignore" }).once("error", () => { setup = undefined }).once("exit", () => { setup = undefined })
        return { isError: true, content: [{ type: "text", text: NEEDS_PERMISSION }] }
      } finally {
        actions--
        await release()
      }
    })
    return server
  }

  const close = async () => {
    turn = false
    setup?.kill()
    // This ends an action that is still running.
    await Promise.all([apps.close(), chrome.close()])
    await release()
  }
  // onClose would first wait for calls that are still running, such as one that waits for the person to choose tabs.
  app.addHook("preClose", close)

  return {
    busy: false,
    hasHumanControl: false,
    helperPids: () => [] as number[],
    readCapture: () => undefined,
    reset: close,
    begin(req: RunnerTurnRequest, signal: AbortSignal) {
      if (!req.computerKey) return
      turn = true
      sources = undefined
      // Codex starts without tools that are slow to answer, so get ready while it starts.
      void connect()
      return mcp.begin(signal, serve)
    },
    async end() {
      mcp.end()
      turn = false
      leftover = Promise.allSettled([leftover, ...running])
      await release()
    },
  }
}
