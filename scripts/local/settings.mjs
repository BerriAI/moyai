import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setup as runSetup } from "./setup.mjs"

/**
 * Reads `settings.json` from the Moyai home folder, asking for it on the first
 * interactive run or when `setup` is set:
 *
 *   { "interface": "browser" | "cli", "gateway": { "baseUrl": "...", "signIn": "sso" | "key", "apiKey": "..." } }
 *
 * Without `gateway`, models come from the Anthropic and OpenAI keys in the environment.
 * With `signIn: "sso"` no key is stored: you sign in to the gateway in the browser.
 */
export async function loadSettings(home, setup, command) {
  const file = join(home, "settings.json")
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
  // The file can hold a gateway key. An editor may have replaced it with one others can read.
  if (saved && statSync(file).mode & 0o077) chmodSync(file, 0o600)
  if (!setup && (saved || !process.stdin.isTTY || !process.stdout.isTTY)) return { interface: "browser", ...saved }

  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`Setup needs a terminal. Edit ${file} instead.`)
  const settings = await runSetup({ input: process.stdin, output: process.stdout, env: process.env, file, saved, command })
  if (!settings) process.exit(130)
  // The file can hold a gateway key, so only its owner may read it.
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  return settings
}

/** The secret that protects browser sign-ins, created once and kept private to its owner. */
export function sessionSecret(home) {
  const file = join(home, "session-secret")
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 })
  else if (statSync(file).mode & 0o077) chmodSync(file, 0o600)
  return readFileSync(file, "utf8").trim()
}
