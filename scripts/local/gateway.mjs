const shell = {
  type: "function",
  function: {
    name: "shell",
    description: "Run a command in the in-memory bash workspace.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
}

export async function complete(messages, model, signal) {
  const key = process.env.OPENAI_API_KEY
  if (!key) throw new Error("Missing OPENAI_API_KEY")
  const base = new URL(process.env.MOYAI_LOCAL_BASE_URL || "https://api.openai.com/v1/")
  if (base.protocol !== "https:" && !(base.protocol === "http:" && base.hostname === "127.0.0.1"))
    throw new Error("Invalid gateway URL")
  base.pathname = base.pathname.replace(/\/$/, "") + "/chat/completions"
  const response = await fetch(base, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      tools: [shell],
      messages: [
        {
          role: "system",
          content:
            "You are Moyai, a coding assistant. Use shell to work in /workspace. Files persist across calls. Each command starts in /workspace. Use just-bash utilities or run standalone JavaScript with js file.js or js -e, using console.log for output. No host files, network, git, Node or Python. Save deliverables under /workspace.",
        },
        ...messages,
      ],
    }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error("Gateway request failed")
  }
  const { content, tool_calls } = (await response.json()).choices[0].message
  if (content != null && typeof content !== "string") throw new Error("Invalid assistant content")
  if (tool_calls != null && !Array.isArray(tool_calls)) throw new Error("Invalid tool calls")
  if (!content && !tool_calls?.length) throw new Error("Empty model response")
  return { role: "assistant", content, tool_calls }
}
