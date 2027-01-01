import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { RunnerTurnRequest } from "@moyai/shared"
import { agentFileMode } from "./agent-isolation.js"
import { configuredRelay, configuredServer } from "./relay.js"
import { failedTool } from "./tool-errors.js"
import { registerTurnMcp } from "./turn-mcp.js"

// The one Moyai voice. Video narration and every other spoken message use it, so
// Moyai sounds the same everywhere. See docs/spoken-voice.md.
export function moyaiVoice(env: NodeJS.ProcessEnv = process.env) {
  return {
    model: env.MOYAI_VOICE_MODEL?.trim() || "openai/gpt-4o-mini-tts",
    voice: env.MOYAI_VOICE?.trim() || "ash",
    instructions: env.MOYAI_VOICE_STYLE?.trim() ||
      "Speak like a teammate giving a quick update out loud: calm, plain and direct, at an easy pace. No announcer or sales tone.",
  }
}

// A line is a sentence or two. Longer text belongs in several lines or in writing.
export const spokenText = z.string().trim().min(1).max(600)
const SPEECH_BYTES = 8 * 1024 * 1024

/** The gateway gave no speech. The message is safe to show the agent. */
export class SpeechUnavailable extends Error {}
export type Speak = (text: string, signal: AbortSignal) => Promise<Buffer>

export const noVoice = "Moyai has no voice on this turn: it has no access to a speech model on the gateway."

// Speech is one more model call on the signed-in user's gateway access, the same
// access scripts get. The turn credential only ever goes to the deployment's relay.
export function speaker(req: Pick<RunnerTurnRequest, "gatewayBaseUrl" | "gatewayScriptToken">, serverUrl?: string): Speak | undefined {
  const relay = configuredRelay(serverUrl)
  const token = req.gatewayScriptToken
  if (!token || !relay || relay !== configuredServer(req.gatewayBaseUrl)) return
  const endpoint = relay.slice(0, -"/v1".length) + "/scripts/v1/audio/speech"
  return async (text, signal) => {
    const voice = moyaiVoice()
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...voice, input: text, response_format: "mp3" }),
      })
    } catch (error) {
      signal.throwIfAborted()
      throw new SpeechUnavailable(`The gateway did not answer the speech request for ${voice.model}.`, { cause: error })
    }
    if (!response.ok || !response.headers.get("content-type")?.startsWith("audio/")) {
      await response.body?.cancel()
      throw new SpeechUnavailable(`The gateway refused the speech model ${voice.model} (HTTP ${response.status}).`)
    }
    // Stop reading as soon as the reply is too large to be a few spoken sentences.
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.length
        if (size > SPEECH_BYTES) break
        chunks.push(chunk)
      }
    } catch (error) {
      signal.throwIfAborted()
      throw new SpeechUnavailable(`The gateway did not finish the speech reply for ${voice.model}.`, { cause: error })
    }
    if (!size || size > SPEECH_BYTES) throw new SpeechUnavailable(`The speech model ${voice.model} returned no usable audio.`)
    return Buffer.concat(chunks)
  }
}

function voiceMcp(speak: Speak, workspace: string, signal: AbortSignal) {
  const server = new McpServer({ name: "voice", version: "1.0.0" })
  server.registerTool("speak", {
    description: "Say something out loud in the Moyai voice, for a voice note or a spoken update. Saves an MP3 in the workspace. " +
      "Write it the way you would say it to a teammate: plain, short sentences. To narrate a screen recording, use capture narrate instead.",
    inputSchema: { text: spokenText.describe("The words to speak, up to 600 characters.") },
  }, async ({ text }, extra) => {
    const active = AbortSignal.any([signal, extra.signal])
    try {
      const audio = await speak(text, active)
      const path = join(workspace, `voice-${randomUUID()}.mp3`)
      await writeFile(path, audio, { flag: "wx", mode: agentFileMode, signal: active })
      return { content: [{ type: "text", text: `Saved ${path}. Share it with send_file or attach_file. It is not delivered until you do.` }] }
    } catch (error) {
      if (active.aborted) return failedTool("voice.cancelled", "Speech was cancelled.")
      return failedTool("voice.unavailable", (error instanceof SpeechUnavailable ? error.message : "Could not save the audio.") +
        " Nothing was spoken. Send the update as text and do not say there is audio.")
    }
  })
  return server
}

export function registerVoice(app: FastifyInstance, workspace: string) {
  const mcp = registerTurnMcp(app, "/voice/mcp")
  return {
    begin(speak: Speak | undefined, abort: AbortSignal) {
      if (speak) return mcp.begin(abort, signal => voiceMcp(speak, workspace, signal))
    },
    end: mcp.end,
  }
}
