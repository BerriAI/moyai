import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

type Block = { type: string; text?: string; content?: unknown }
const texts = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? (content as Block[]).map(block => block.text ?? "").join("\n") : ""

/**
 * A gateway whose model follows the prompt literally: `RUN <command>` runs that command once, then it answers with
 * what the command printed. `USE list_apps {}` calls one of the
 * tools for the apps on the computer, and `USE orchestration.read_session {}` one of Moyai's. With `(ask)`, Codex asks to run it outside its sandbox. Claude Code and Codex are real, so this tests everything but the model.
 */
export async function scriptedModel() {
  const event = (response: ServerResponse, type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  const seen = { claude: 0, codex: 0 }
  const usedTool = (prompt: string) => /USE ([\w.]+) (\{.*?\})/.exec(prompt.slice(prompt.lastIndexOf("USE ")))
  const command = (prompt: string) => /RUN `([^`]+)`/g.exec(prompt.slice(prompt.lastIndexOf("RUN `")))?.[1]
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const path = request.url ?? ""
    if (path.includes("/models")) {
      return void response.setHeader("content-type", "application/json").end(JSON.stringify({ object: "list", data: [
        { id: "claude-opus-latest", object: "model", owned_by: "anthropic" }, { id: "gpt-astra-latest", object: "model", owned_by: "openai" },
      ] }))
    }
    if (path.includes("count_tokens")) return void response.end('{"input_tokens":1}')
    if (request.method !== "POST" || !/\/(?:messages|responses)/.test(path)) return void response.writeHead(404).end("{}")
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    response.setHeader("content-type", "text/event-stream")
    const id = `id_${Date.now()}_${Math.random().toString(36).slice(2)}`
    if (path.includes("/responses")) {
      seen.codex++
      const items = body.input as Array<{ type: string; role?: string; content?: unknown; output?: unknown }>
      const at = items.findLastIndex(item => item.role === "user" && texts(item.content).includes("RUN `"))
      const output = items.slice(at + 1).findLast(item => item.type.endsWith("_output"))
      const run = at >= 0 ? command(texts(items[at].content)) : undefined
      const tools = (body.tools ?? []) as Array<{ name?: string; type: string }>
      const tool = tools.find(({ name }) => name === "exec_command" || name === "shell_command" || name === "shell")?.name
      // As the real model does for a command that its sandbox would refuse.
      const escalate = at >= 0 && texts(items[at].content).includes("(ask)") ? { sandbox_permissions: "require_escalated", justification: "It changes a file" } : {}
      const use = usedTool(texts(items.findLast(item => item.role === "user" && texts(item.content).includes("USE "))?.content))
      const used = use && items.findLast(item => item.type === "function_call_output") as { output?: unknown } | undefined
      const item = use && !used && tools.some(({ name }) => name === "mcp__computer")
        ? { type: "function_call", id, call_id: id, namespace: "mcp__computer", name: use[1], arguments: use[2] }
        : used ? { type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text: `Used: ${JSON.stringify(used.output)}`, annotations: [] }] }
        : run && !output && tool
        ? { type: "function_call", id, call_id: id, name: tool, arguments: JSON.stringify(tool === "exec_command" ? { cmd: run, ...escalate } : tool === "shell" ? { command: ["sh", "-c", run] } : { command: run }) }
        : { type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text: `Printed: ${JSON.stringify(output?.output ?? "nothing")}`, annotations: [] }] }
      event(response, "response.created", { response: { id, status: "in_progress", output: [] } })
      event(response, "response.output_item.added", { output_index: 0, item })
      event(response, "response.output_item.done", { output_index: 0, item })
      event(response, "response.completed", { response: { id, status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } })
      return void response.end()
    }
    seen.claude++
    const messages = body.messages as Array<{ role: string; content: unknown }>
    const at = messages.findLastIndex(message => message.role === "user" && texts(message.content).includes("RUN `"))
    const result = messages.slice(at + 1).flatMap(message => Array.isArray(message.content) ? message.content as Block[] : []).findLast(block => block.type === "tool_result")
    const run = at >= 0 && body.tools?.some((tool: { name: string }) => tool.name === "Bash") ? command(texts(messages[at].content)) : undefined
    // Claude Code loads app tools on demand, as it does for a real model.
    const use = usedTool(texts(messages.findLast(message => texts(message.content).includes("USE "))?.content))
    const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content as Array<Block & { name?: string; id?: string; tool_use_id?: string }> : [])
    const app = use && `mcp__${use[1].includes(".") ? use[1].replace(".", "__") : `computer__${use[1]}`}`
    const called = app && blocks.findLast(block => block.type === "tool_use" && block.name === app)
    const used = called && blocks.find(block => block.type === "tool_result" && block.tool_use_id === called.id)
    const block = used ? { type: "text", text: `Used: ${texts(used.content)}` }
      : app && body.tools?.some((tool: { name: string }) => tool.name === app) ? { type: "tool_use", id: `toolu_${id}`, name: app, input: JSON.parse(use![2]) }
      : app && body.tools?.some((tool: { name: string }) => tool.name === "ToolSearch") && !blocks.some(block => block.type === "tool_use") ? { type: "tool_use", id: `toolu_${id}`, name: "ToolSearch", input: { query: `select:${app}` } }
      : run && !result ? { type: "tool_use", id: `toolu_${id}`, name: "Bash", input: { command: run, description: "Run the command" } }
      : { type: "text", text: `Printed: ${JSON.stringify(typeof result?.content === "string" ? result.content : texts(result?.content))}` }
    const usage = { input_tokens: 1, output_tokens: 1 }
    event(response, "message_start", { message: { id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage } })
    event(response, "content_block_start", { index: 0, content_block: "text" in block ? { type: "text", text: "" } : { ...block, input: {} } })
    event(response, "content_block_delta", { index: 0, delta: "text" in block ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } })
    event(response, "content_block_stop", { index: 0 })
    event(response, "message_delta", { delta: { stop_reason: "text" in block ? "end_turn" : "tool_use" }, usage })
    event(response, "message_stop", {})
    response.end()
  })
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, close: () => { server.close(); server.closeAllConnections() } }
}
