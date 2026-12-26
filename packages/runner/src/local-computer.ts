import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { RunnerTurnRequest } from "@moyai/shared"
import { spawn, type ChildProcess } from "node:child_process"
import type { FastifyInstance } from "fastify"
import { registerTurnMcp } from "./turn-mcp.js"

const CALL_TIMEOUT_MS = 120_000
const IN_USE = "Another Moyai session is using the apps on this computer. Continue without them, or tell the person to try again when it is done."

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

/**
 * Lets an agent use the apps on a person's own computer, through Open Computer Use. It replaces the sandbox desktop,
 * and has no video or takeover: the person is already in front of the screen. macOS asks them for permission.
 */
export function registerLocalComputer(app: FastifyInstance, command: string, lock: ComputerLock = appLock()) {
  const mcp = registerTurnMcp(app, "/computer/mcp")
  let connection: Promise<Client> | undefined
  /** Set while this session has the screen, or is asking for it. */
  let held: Promise<boolean> | undefined
  let turn = false, actions = 0
  const running = new Set<Promise<unknown>>()
  /** Actions a stopped turn left behind. The next turn must not click or type at the same time. */
  let leftover: Promise<unknown> = Promise.resolve()
  let setup: ChildProcess | undefined

  const connect = () => connection ??= (async () => {
    const client = new Client({ name: "moyai", version: "1.0.0" })
    client.onclose = () => { connection = undefined }
    await client.connect(new StdioClientTransport({ command, args: ["mcp"], stderr: "ignore", env: process.env as Record<string, string> }))
    return client
  })().catch(error => { connection = undefined; throw error })

  /** The screen is free once the turn is over and its last action has landed, even one the turn no longer waits for. */
  const release = async () => {
    if (turn || actions) return
    const acquired = held
    held = undefined
    if (await acquired) lock.release()
  }

  async function serve(signal: AbortSignal) {
    const client = await connect()
    const server = new McpServer({ name: "computer", version: "1.0.0" }, {
      instructions: `These tools use the apps on the person's own computer, with their real accounts. Use them only when the task needs an app.\n${client.getInstructions() ?? ""}`,
    })
    server.server.registerCapabilities({ tools: {} })
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      // It marks every tool as harmless. A click can send a message, so harnesses that ask for approval should ask.
      tools: (await client.listTools()).tools.map(tool => tool.annotations?.readOnlyHint ? tool
        : { ...tool, annotations: { ...tool.annotations, destructiveHint: true, openWorldHint: true } }),
    }))
    server.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      signal.throwIfAborted()
      actions++
      try {
        await leftover
        if (!await (held ??= lock.acquire())) {
          held = undefined
          return { isError: true, content: [{ type: "text", text: IN_USE }] }
        }
        // The turn may have ended while it waited.
        signal.throwIfAborted()
        const action = client.callTool(params, undefined, { timeout: CALL_TIMEOUT_MS }) as Promise<CallToolResult>
        running.add(action)
        const result = await action.finally(() => running.delete(action))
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
    await (await connection?.catch(() => undefined))?.close()
    await release()
  }
  app.addHook("onClose", close)

  return {
    busy: false,
    hasHumanControl: false,
    helperPids: () => [] as number[],
    readCapture: () => undefined,
    reset: close,
    begin(req: RunnerTurnRequest, signal: AbortSignal) {
      if (!req.computerKey) return
      turn = true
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
