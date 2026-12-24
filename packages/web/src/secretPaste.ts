// Credential formats recognised in pasted text, each with the secret name it suggests. Earlier entries win.
const FORMATS: [name: string, pattern: string][] = [
  ["PRIVATE_KEY", "-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]+?-----END [A-Z ]*PRIVATE KEY-----"],
  ["ANTHROPIC_API_KEY", "sk-ant-[\\w-]{20,}"],
  ["OPENROUTER_API_KEY", "sk-or-[\\w-]{20,}"],
  ["OPENAI_API_KEY", "sk-(?:proj|svcacct|admin)-[\\w-]{20,}|sk-[A-Za-z0-9]{48}(?![\\w-])"],
  // Other sk- keys, such as LiteLLM's. The digit keeps hyphenated words like CSS class names out.
  ["API_KEY", "sk-(?=[\\w-]*\\d)[\\w-]{16,}"],
  ["GITHUB_TOKEN", "gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\\w{36,}"],
  ["GITLAB_TOKEN", "glpat-[\\w-]{20,}"],
  ["SLACK_TOKEN", "xox[abeprs]-[A-Za-z0-9-]{10,}"],
  ["AWS_ACCESS_KEY_ID", "(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])"],
  ["GOOGLE_API_KEY", "AIza[\\w-]{35}(?![\\w-])"],
  ["HF_TOKEN", "hf_[A-Za-z0-9]{30,}"],
  ["STRIPE_API_KEY", "[sr]k_(?:live|test)_[A-Za-z0-9]{16,}"],
  ["NPM_TOKEN", "npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])"],
]
const SECRET = new RegExp(`(?<![\\w-])(?:${FORMATS.map(([, pattern]) => `(${pattern})`).join("|")})`, "g")
// `OPENAI_API_KEY=`, `export TOKEN="` or `"api_key": "` directly before a value names it.
const ASSIGNED = /([A-Za-z_]\w*)["']?\s*[:=]\s*["']?$/
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/

export interface PastedSecret { name: string; value: string }

/**
 * Replaces each credential in pasted text with a reference to the personal secret that will hold it.
 * `taken` lists names already in use, so a paste never overwrites a saved secret.
 */
export function vaultPaste(text: string, taken: Iterable<string> = []) {
  const used = new Set(taken)
  const secrets: PastedSecret[] = []
  const replaced = text.replace(SECRET, (value: string, ...rest: unknown[]) => {
    let secret = secrets.find(saved => saved.value === value)
    if (!secret) {
      const offset = rest[FORMATS.length] as number
      const assigned = ASSIGNED.exec(text.slice(0, offset))?.[1].toUpperCase()
      const base = assigned && NAME.test(assigned) ? assigned : FORMATS[rest.findIndex(group => group !== undefined)][0]
      let name = base
      for (let n = 2; used.has(name); n++) name = `${base.slice(0, 60)}_${n}`
      used.add(name)
      secrets.push(secret = { name, value })
    }
    return `$MOYAI_SECRET_${secret.name}`
  })
  return { text: replaced, secrets }
}

/** Saves the credentials in pasted text as personal secrets and returns the text to insert in their place. */
export async function savePastedSecrets(
  text: string,
  secretNames: () => Promise<{ names: string[] }>,
  changeSecret: (name: string, value: string) => Promise<unknown>,
) {
  const pasted = vaultPaste(text, (await secretNames()).names)
  for (const { name, value } of pasted.secrets) await changeSecret(name, value)
  return { text: pasted.text, names: pasted.secrets.map(secret => secret.name) }
}
