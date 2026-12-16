export const MOYAI_CLI_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")

const HELP = \`moyai: child sessions, managed jobs, notifications, and usage

Child sessions (each runs in its own isolated sandbox; you can only see descendants):
  moyai spawn [--name <name>] [--model <id>] [--file <path>] "<prompt>"
  moyai tree [--json]
  moyai send <id> "<text>"
  moyai wait [<id> ...] [--timeout <secs>]
  moyai snapshot <id> [<dir>]
  moyai stop <id>
  moyai delete <id>
  moyai parent-context [<dir>]

Managed jobs (persisted in .moyai/jobs.json and restarted after checkpoint restore):
  moyai job start --name <name> [--cwd <dir>] [--keep-awake] -- <command ...>
  moyai job list [--json]
  moyai job logs <name> [-n <lines>]
  moyai job stop <name> | restart <name> | rm <name>

Notifications & usage:
  moyai notify "<text>"
  moyai usage

Slack bot (multi-persona Socket Mode, no Slack token in sandbox):
  moyai slack start <name> [channel|#name|thread-link|dms ...]
  moyai slack listen <target...> | unlisten <target...>
  moyai slack status | who | stop
  moyai slack say <channel> [--thread <ts>] <text | ->
  moyai slack history <channel> [--thread <ts>] [--limit <n>]
  moyai slack file <file-id> [--out <path>]
\`

const fail = (msg) => {
  console.error(\`moyai: \${msg}\`)
  process.exit(1)
}

const args = process.argv.slice(2)
const flag = (name, takesValue = true) => {
  const end = args.indexOf("--")
  const idx = args.findIndex(
    (item, i) => (item === name || (takesValue && item.startsWith(\`\${name}=\`))) && (end === -1 || i < end),
  )
  if (idx === -1) return undefined
  if (args[idx] !== name) return args.splice(idx, 1)[0].slice(name.length + 1)
  const [, val] = args.splice(idx, takesValue ? 2 : 1)
  if (takesValue && val === undefined) fail(\`\${name} requires a value\`)
  return takesValue ? val : true
}

const readControlToken = () => {
  const tokenFile = process.env.MOYAI_CONTROL_TOKEN_FILE
  if (tokenFile) {
    try {
      const fresh = fs.readFileSync(tokenFile, "utf8").trim()
      if (fresh) return fresh
    } catch {}
  }
  return process.env.MOYAI_CONTROL_TOKEN
}

const serverCall = async (method, route, body) => {
  const base = process.env.MOYAI_CONTROL_URL
  const token = readControlToken()
  if (!base || !token) fail("session control API is not configured in this sandbox")
  const res = await fetch(\`\${base}\${route}\`, {
    method,
    headers: {
      authorization: \`Bearer \${token}\`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((err) => fail(\`cannot reach Moyai control plane: \${err.message}\`))
  const text = await res.text()
  let parsed = {}
  try { parsed = text ? JSON.parse(text) : {} } catch {}
  if (!res.ok) fail(parsed.error || \`HTTP \${res.status}\`)
  return parsed
}

const slackBase = () => {
  const base = process.env.MOYAI_CONTROL_URL
  const token = readControlToken()
  if (!base || !token) fail("session control API is not configured in this sandbox")
  return { url: base.replace(/\\/session-control\\/?$/, "/slack"), token }
}

const slackCall = async (method, route, body) => {
  const { url, token } = slackBase()
  const res = await fetch(\`\${url}\${route}\`, {
    method,
    headers: {
      authorization: \`Bearer \${token}\`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((err) => fail(\`cannot reach Moyai Slack control plane: \${err.message}\`))
  const text = await res.text()
  let parsed = {}
  try { parsed = text ? JSON.parse(text) : {} } catch {}
  if (!res.ok) fail(parsed.error || \`HTTP \${res.status}\`)
  return parsed
}

const parseSlackTargets = (items) => {
  const channels = []
  const threads = []
  let dms = false
  for (const item of items) {
    if (item === "dms") dms = true
    else if (/^https?:\\/\\//i.test(item) || /^[CGD][A-Z0-9]{8,}:\\d+\\.\\d+$/i.test(item)) threads.push(item)
    else channels.push(item)
  }
  return { channels, threads, dms }
}

const formatPersonaTargets = (p) => {
  const parts = [...(p.channels || []), ...(p.threads || []), ...(p.dms ? ["dms"] : [])]
  return parts.length ? parts.join(", ") : "nothing yet"
}

const runnerCall = async (method, route, body) => {
  const port = process.env.PORT || "8788"
  const res = await fetch(\`http://127.0.0.1:\${port}\${route}\`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((err) => fail(\`cannot reach sandbox runner: \${err.message}\`))
  const parsed = await res.json().catch(() => ({}))
  if (!res.ok) fail(parsed.error || \`HTTP \${res.status}\`)
  return parsed
}

const writeSnapshot = (dir, payload) => {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length && !fs.existsSync(path.join(dir, "session.json"))) {
    fail(\`\${dir} already has files that are not a snapshot. Choose an empty directory.\`)
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "session.json"), JSON.stringify(payload.session, null, 2))
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), payload.transcript || "")
  const lines = (payload.transcript || "").split("\\n").filter(Boolean)
  console.log(dir)
  console.log(\`session \${payload.session.id} "\${payload.session.title}": \${lines.length} entries, status=\${payload.session.status}\`)
  console.log(\`  \${path.join(dir, "transcript.jsonl")}\`)
  const last = lines.map((l) => { try { return JSON.parse(l) } catch { return {} } }).filter((e) => e.role === "assistant" && e.text).pop()
  if (last) console.log(\`last assistant message:\\n\${String(last.text).slice(-1500)}\`)
}

const main = async () => {
  const cmd = args.shift()
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") return console.log(HELP)

  if (cmd === "spawn") {
    const name = flag("--name")
    const model = flag("--model")
    const file = flag("--file")
    const prompt = file ? fs.readFileSync(file, "utf8") : args.join(" ")
    if (!prompt.trim()) fail('usage: moyai spawn [--name <name>] [--model <id>] "<prompt>"')
    const out = await serverCall("POST", "/spawn", { prompt, title: name, modelId: model })
    console.log(out.session.id)
    console.error(\`Started child session \${out.session.id} ("\${out.session.title}") on \${out.session.modelId}. End your turn to be woken when it completes, or run 'moyai wait \${out.session.id}'.\`)
    return
  }

  if (cmd === "tree") {
    const asJson = flag("--json", false)
    const out = await serverCall("GET", "/tree")
    if (asJson) return console.log(JSON.stringify(out, null, 2))
    if (!out.sessions.length) return console.log("No child sessions beneath this one.")
    const walk = (parentId, depth) => {
      for (const s of out.sessions.filter((item) => item.parentSessionId === parentId)) {
        const who = s.createdBy === "user" ? " (created by developer)" : ""
        console.log(\`\${"  ".repeat(depth)}\${s.id}  \${s.status.padEnd(10)} \${s.title} (\${s.modelId})\${who}\`)
        walk(s.id, depth + 1)
      }
    }
    walk(out.rootId, 0)
    return
  }

  if (cmd === "send") {
    const id = args.shift()
    const text = args.join(" ")
    if (!id || !text.trim()) fail('usage: moyai send <id> "<text>"')
    const out = await serverCall("POST", \`/sessions/\${encodeURIComponent(id)}/send\`, { content: text })
    console.log(\`Sent to \${id} (run \${out.run.id})\`)
    return
  }

  if (cmd === "wait") {
    const timeout = Number(flag("--timeout") || "300")
    const ids = args.filter(Boolean)
    const out = await serverCall("POST", "/wait", { sessionIds: ids, timeoutSeconds: timeout })
    console.log(JSON.stringify(out, null, 2))
    return
  }

  if (cmd === "snapshot") {
    const id = args.shift()
    if (!id) fail("usage: moyai snapshot <id> [<dir>]")
    const dir = args.shift() || path.join(process.env.HOME || "/workspace", ".moyai", "snapshots", id)
    const out = await serverCall("GET", \`/sessions/\${encodeURIComponent(id)}/snapshot\`)
    writeSnapshot(dir, out)
    return
  }

  if (cmd === "parent-context") {
    const dir = args.shift() || path.join(process.env.HOME || "/workspace", ".moyai", "snapshots", "parent")
    const out = await serverCall("POST", "/parent-context", {})
    writeSnapshot(dir, out)
    return
  }

  if (cmd === "stop") {
    const id = args.shift()
    if (!id) fail("usage: moyai stop <id>")
    await serverCall("POST", \`/sessions/\${encodeURIComponent(id)}/stop\`, {})
    console.log(\`Stopped \${id}\`)
    return
  }

  if (cmd === "delete") {
    const id = args.shift()
    if (!id) fail("usage: moyai delete <id>")
    await serverCall("DELETE", \`/sessions/\${encodeURIComponent(id)}\`)
    console.log(\`Deleted \${id}\`)
    return
  }

  if (cmd === "notify") {
    const text = args.join(" ")
    if (!text.trim()) fail('usage: moyai notify "<text>"')
    const out = await serverCall("POST", "/notify", { text })
    console.log(\`Notified session (run \${out.run.id})\`)
    return
  }

  if (cmd === "usage") {
    const out = await serverCall("GET", "/usage")
    console.log(JSON.stringify(out, null, 2))
    return
  }

  if (cmd === "job") {
    const sub = args.shift()
    if (sub === "start") {
      const name = flag("--name")
      const cwd = flag("--cwd")
      const keepAwake = Boolean(flag("--keep-awake", false))
      const sep = args.indexOf("--")
      const command = (sep >= 0 ? args.slice(sep + 1) : args).join(" ")
      if (!name || !command.trim()) fail("usage: moyai job start --name <name> [--cwd <dir>] [--keep-awake] -- <command...>")
      if (keepAwake) {
        await serverCall("POST", "/keep-awake/check", {})
      }
      const out = await runnerCall("POST", "/jobs", { name, command, cwd, keepAwake })
      console.log(\`Started job \${out.job.name} (pid \${out.job.pid})\${out.job.keepAwake ? " [keep-awake]" : ""}\`)
      return
    }
    if (sub === "list") {
      const asJson = flag("--json", false)
      const out = await runnerCall("GET", "/jobs")
      if (asJson) return console.log(JSON.stringify(out.jobs, null, 2))
      if (!out.jobs.length) return console.log("No managed jobs.")
      for (const j of out.jobs) {
        console.log(\`\${j.name}  \${j.state}  \${j.pid ? \`pid \${j.pid}\` : ""}  restarts=\${j.restarts}\${j.keepAwake ? "  keep-awake" : ""}  \${j.command}\`)
      }
      return
    }
    if (sub === "logs") {
      const name = args.shift()
      const lines = Number(flag("-n") || "100")
      if (!name) fail("usage: moyai job logs <name> [-n <lines>]")
      const out = await runnerCall("GET", \`/jobs/\${encodeURIComponent(name)}/logs?lines=\${lines}\`)
      console.log(out.log)
      return
    }
    if (sub === "stop" || sub === "restart") {
      const name = args.shift()
      if (!name) fail(\`usage: moyai job \${sub} <name>\`)
      const out = await runnerCall("POST", \`/jobs/\${encodeURIComponent(name)}/\${sub}\`, {})
      console.log(\`\${sub}: \${out.job.name} (\${out.job.state})\`)
      return
    }
    if (sub === "rm") {
      const name = args.shift()
      if (!name) fail("usage: moyai job rm <name>")
      await runnerCall("DELETE", \`/jobs/\${encodeURIComponent(name)}\`)
      console.log(\`Removed job \${name}\`)
      return
    }
    fail("usage: moyai job <start|list|logs|stop|restart|rm>")
  }

  if (cmd === "slack") {
    const sub = args.shift()
    const stateDir = path.join(process.env.HOME || "/workspace", ".moyai", "slack-bot")
    if (sub === "start") {
      const botName = args.shift()
      if (!botName) fail("usage: moyai slack start <name> [target...]")
      const targets = parseSlackTargets(args)
      const out = await slackCall("POST", "/start", { name: botName, ...targets })
      fs.mkdirSync(stateDir, { recursive: true })
      const ledgerPath = path.join(stateDir, "ledger.md")
      if (!fs.existsSync(ledgerPath)) {
        fs.writeFileSync(
          ledgerPath,
          \`# \${out.persona.name}: bot ledger\\n\\nOpen pull requests for people other than the developer: NO (the default; change only when the developer says so here in this session)\\nThe developer in Slack: unknown\\n\\n## Requests\\n<!-- one line per request: Slack channel and thread ts | who asked | what | child session id | state -->\\n\`,
          "utf8",
        )
      }
      console.log(\`\${out.persona.name} listens to: \${formatPersonaTargets(out.persona)}\`)
      console.log("Slack events will wake this session automatically as [moyai slack] messages (no polling job needed).")
      console.log("Now ask the developer whether people other than them may have this bot change code and open pull requests, then end your turn.")
      return
    }
    if (sub === "listen") {
      if (!args.length) fail("usage: moyai slack listen <target...>")
      const out = await slackCall("POST", "/listen", parseSlackTargets(args))
      console.log(\`\${out.persona.name} listens to: \${formatPersonaTargets(out.persona)}\`)
      return
    }
    if (sub === "unlisten") {
      if (!args.length) fail("usage: moyai slack unlisten <target...>")
      const out = await slackCall("POST", "/unlisten", parseSlackTargets(args))
      console.log(\`\${out.persona.name} listens to: \${formatPersonaTargets(out.persona)}\`)
      return
    }
    if (sub === "status") {
      const out = await slackCall("GET", "/status")
      if (!out.persona) return console.log("This session is not a Slack bot.")
      console.log(\`\${out.persona.name} listens to: \${formatPersonaTargets(out.persona)}\`)
      return
    }
    if (sub === "who") {
      const out = await slackCall("GET", "/who")
      if (!out.personas || !out.personas.length) return console.log("No active Slack bots.")
      for (const p of out.personas) {
        console.log(\`\${p.name} (session \${p.sessionId}): \${formatPersonaTargets(p)}\`)
      }
      return
    }
    if (sub === "say") {
      const threadTs = flag("--thread")
      const channel = args.shift()
      let text = args.join(" ")
      if (text === "-") text = fs.readFileSync(0, "utf8")
      if (!channel || !text.trim()) fail("usage: moyai slack say <channel> [--thread <ts>] <text | ->")
      const out = await slackCall("POST", "/say", { channel, ...(threadTs ? { threadTs } : {}), text })
      console.log(\`Posted to \${out.channel}\${out.ts ? \` (ts \${out.ts})\` : ""}\`)
      return
    }
    if (sub === "history") {
      const threadTs = flag("--thread")
      const limit = Number(flag("--limit") || "30")
      const channel = args.shift()
      if (!channel) fail("usage: moyai slack history <channel> [--thread <ts>] [--limit <n>]")
      const out = await slackCall("POST", "/history", { channel, ...(threadTs ? { threadTs } : {}), limit })
      for (const m of out.messages || []) {
        const files = (m.files || []).length
          ? \` [Files: \${m.files.map((f) => \`\${f.id} \${f.name} (\${f.mimetype})\`).join(", ")}]\`
          : ""
        console.log(\`[\${m.ts}] \${m.userName} (\${m.user}): \${m.text}\${files}\`)
      }
      return
    }
    if (sub === "file") {
      const outPath = flag("--out")
      const fileId = args.shift()
      if (!fileId) fail("usage: moyai slack file <file-id> [--out <path>]")
      const { url, token } = slackBase()
      const res = await fetch(\`\${url}/files/\${encodeURIComponent(fileId)}\`, {
        headers: { authorization: \`Bearer \${token}\` },
      }).catch((err) => fail(\`cannot download Slack file: \${err.message}\`))
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}))
        fail(errBody.error || \`HTTP \${res.status}\`)
      }
      const headerName = res.headers.get("x-slack-file-name")
      const decoded = headerName ? decodeURIComponent(headerName) : \`\${fileId}.bin\`
      const safeName = decoded.replace(/[^a-zA-Z0-9._-]/g, "_")
      const filesDir = path.join(stateDir, "files")
      fs.mkdirSync(filesDir, { recursive: true })
      const dest = outPath || path.join(filesDir, \`\${fileId}-\${safeName}\`)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()))
      console.log(dest)
      return
    }
    if (sub === "stop") {
      const out = await slackCall("POST", "/stop", {})
      console.log(out.ok ? "Stopped Slack bot and freed persona name." : "This session was not registered as a Slack bot.")
      return
    }
    fail("usage: moyai slack <start|listen|unlisten|status|who|say|history|file|stop>")
  }

  fail(\`unknown command '\${cmd}'. Run moyai --help.\`)
}

main().catch((err) => fail(err && err.message ? err.message : String(err)))
`
