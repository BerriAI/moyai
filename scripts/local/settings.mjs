import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"

/**
 * Reads `settings.json` from the Moyai home folder, asking for it on the first
 * interactive run or when `setup` is set:
 *
 *   { "interface": "browser" | "cli", "gateway": { "baseUrl": "...", "signIn": "sso" | "key", "apiKey": "..." } }
 *
 * Without `gateway`, models come from the Anthropic and OpenAI keys in the environment.
 * With `signIn: "sso"` no key is stored: you sign in to the gateway in the browser.
 */
export async function loadSettings(home, setup) {
  const file = join(home, "settings.json")
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
  // The file can hold a gateway key. An editor may have replaced it with one others can read.
  if (saved && statSync(file).mode & 0o077) chmodSync(file, 0o600)
  if (!setup && (saved || !process.stdin.isTTY || !process.stdout.isTTY)) return { interface: "browser", ...saved }

  let hidden = false
  const output = new Writable({ write: (chunk, _, done) => { if (!hidden) process.stdout.write(chunk); done() } })
  const reader = createInterface({ input: process.stdin, output, terminal: true })
  const ask = async (prompt, secret = false) => {
    // readline prints the prompt itself, so it survives a redraw; only what is typed after it is hidden.
    const answer = reader.question(prompt)
    hidden = secret
    try { return (await answer).trim() } finally {
      if (secret) process.stdout.write("\n")
      hidden = false
    }
  }
  const choose = async (title, options, current) => {
    console.log(`\n${title}`)
    options.forEach((option, index) => console.log(`  ${index + 1}) ${option}`))
    for (;;) {
      const answer = await ask(`Choose [${current + 1}]: `)
      const index = answer ? Number(answer) - 1 : current
      if (options[index]) return index
    }
  }
  try {
    console.log(`Moyai setup. Answers are saved in ${file}.`)
    const settings = {}
    const models = await choose("Where should models come from?", [
      "ANTHROPIC_API_KEY or OPENAI_API_KEY from your environment",
      "An AI gateway you already run, such as LiteLLM",
    ], saved?.gateway ? 1 : 0)
    if (models === 1) {
      const baseUrl = await ask(`Gateway address${saved?.gateway ? ` [${saved.gateway.baseUrl}]` : ""}: `) || saved?.gateway?.baseUrl
      if (!baseUrl) throw new Error("A gateway address is required.")
      const signIn = await choose("How do you sign in to the gateway?", [
        "Single sign-on in the browser, no key needed",
        "A gateway key",
      ], saved?.gateway?.apiKey ? 1 : 0)
      if (signIn === 0) settings.gateway = { baseUrl, signIn: "sso" }
      else {
        const apiKey = await ask(`Gateway key${saved?.gateway?.apiKey ? " [keep saved key]" : ""}: `, true) || saved?.gateway?.apiKey || ""
        settings.gateway = { baseUrl, signIn: "key", apiKey }
      }
    }
    settings.interface = ["browser", "cli"][await choose("How do you want to use Moyai?", [
      "In the browser", "In this terminal",
    ], saved?.interface === "cli" ? 1 : 0)]
    // The file can hold a gateway key, so only its owner may read it.
    writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
    chmodSync(file, 0o600)
    console.log(`\nSaved. Run npm run moyai -- --setup to change this.\n`)
    return settings
  } finally {
    reader.close()
  }
}

/** The secret that protects browser sign-ins, created once and kept private to its owner. */
export function sessionSecret(home) {
  const file = join(home, "session-secret")
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 })
  else if (statSync(file).mode & 0o077) chmodSync(file, 0o600)
  return readFileSync(file, "utf8").trim()
}
