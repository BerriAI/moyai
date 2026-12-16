import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import {
  DEFAULT_HARNESSES,
  HarnessCapabilitiesSchema,
  HarnessFlavorSchema,
  type HarnessEntry,
  type SetupScriptsPayload,
  type SetupScriptsView,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { getRequestUser } from "../auth/auth.js"
import { resolveSessionDefaults } from "../session-defaults.js"

const MAX_SCRIPT_BYTES = 64_000
const SAFE_COMMAND_RE = /^[a-zA-Z0-9._/@+-]+$/

const SETTING_DEFAULT_HARNESS = "default_harness"
const SETTING_PERSONAL_HARNESSES = "personal_harnesses"
const SETTING_SETUP_ORG = "setup_script_organization"
const SETTING_SETUP_PERSONAL_ENABLED = "personal_setup_scripts"
const personalSetupKey = (userId: string) => `setup_script_user:${userId}`
const DEFAULT_ADDONS_SNIPPET = `git clone --depth 1 https://github.com/BerriAI/litellm-factory-addons.git /tmp/addons
for f in /tmp/addons/*/install.sh; do bash "$f"; done
rm -rf /tmp/addons`

async function getTextSetting(store: Store, key: string): Promise<string | null> {
  const row = await store.getSetting(key)
  return typeof row?.value?.text === "string" ? row.value.text : null
}

async function setTextSetting(store: Store, key: string, text: string): Promise<void> {
  await store.putSetting(key, { text })
}

export async function listVisibleHarnesses(
  store: Store,
  user: { id: string; role?: string } | null,
): Promise<Array<HarnessEntry & { editable: boolean }>> {
  const personalEnabled = (await getTextSetting(store, SETTING_PERSONAL_HARNESSES)) !== "off"
  const isAdmin = user?.role === "admin"
  const custom = await store.listHarnesses()
  const builtins = DEFAULT_HARNESSES.map((h) => ({ ...h, editable: false }))
  const visible = custom
    .filter((h) => h.scope === "organization" || (user && h.ownerId === user.id && personalEnabled))
    .map((h) => ({
      ...h,
      editable: h.scope === "organization" ? isAdmin : Boolean(user && h.ownerId === user.id && personalEnabled),
    }))
  return [...builtins, ...visible]
}

export async function resolveHarnessProfile(
  store: Store,
  userId: string,
  harnessId: string,
): Promise<HarnessEntry | null> {
  const builtin = DEFAULT_HARNESSES.find((h) => h.id === harnessId)
  if (builtin) return builtin
  const custom = await store.getHarness(harnessId)
  if (!custom) return null
  if (custom.scope === "organization") return custom
  const personalEnabled = (await getTextSetting(store, SETTING_PERSONAL_HARNESSES)) !== "off"
  if (personalEnabled && custom.ownerId === userId) return custom
  return null
}

export async function resolveSetupScripts(store: Store, userId: string): Promise<SetupScriptsPayload> {
  const organization = (await getTextSetting(store, SETTING_SETUP_ORG)) ?? ""
  const personalEnabled = (await getTextSetting(store, SETTING_SETUP_PERSONAL_ENABLED)) !== "off"
  const personal = personalEnabled ? ((await getTextSetting(store, personalSetupKey(userId))) ?? "") : ""
  return { organization, personal }
}

async function setupView(store: Store, config: AppConfig, user: { id: string; role?: string }): Promise<SetupScriptsView> {
  const organization = (await getTextSetting(store, SETTING_SETUP_ORG)) ?? ""
  const personalEnabled = (await getTextSetting(store, SETTING_SETUP_PERSONAL_ENABLED)) !== "off"
  const personal = (await getTextSetting(store, personalSetupKey(user.id))) ?? ""
  return {
    organization,
    personal,
    personalEnabled,
    canEditOrganization: user.role === "admin",
    snippet: DEFAULT_ADDONS_SNIPPET,
  }
}

function normalizeHarnessDraft(
  body: Record<string, unknown>,
  existing: HarnessEntry | null,
  user: { id: string; role?: string },
): { ok: true; harness: HarnessEntry } | { ok: false; status: number; error: string } {
  const scope = existing?.scope ?? (body.scope === "organization" ? "organization" : "personal")
  if (scope === "builtin") return { ok: false, status: 403, error: "Built-in harnesses cannot be modified." }
  if (scope === "organization" && user.role !== "admin") {
    return { ok: false, status: 403, error: "Only admins can edit organization harnesses." }
  }
  if (scope === "personal" && existing && existing.ownerId !== user.id) {
    return { ok: false, status: 403, error: "You can only edit your own personal harnesses." }
  }

  const name = (typeof body.name === "string" ? body.name : existing?.name ?? "").trim()
  const description = (typeof body.description === "string" ? body.description : existing?.description ?? "").trim()
  const command = (typeof body.command === "string" ? body.command : existing?.command ?? "").trim()
  const installScript = typeof body.installScript === "string" ? body.installScript : existing?.installScript ?? ""
  const flavorParsed = HarnessFlavorSchema.safeParse(body.flavor ?? existing?.flavor ?? "custom")
  const flavor = flavorParsed.success ? flavorParsed.data : "custom"
  const args = Array.isArray(body.args)
    ? body.args.filter((a): a is string => typeof a === "string")
    : existing?.args ?? []
  const nativeStatePaths = Array.isArray(body.nativeStatePaths)
    ? body.nativeStatePaths.filter((p): p is string => typeof p === "string" && !p.startsWith("/") && !p.includes(".."))
    : existing?.nativeStatePaths ?? [`.${flavor}`]
  const env: Record<string, string> = {}
  const rawEnv = body.env && typeof body.env === "object" && !Array.isArray(body.env)
    ? (body.env as Record<string, unknown>)
    : existing?.env ?? {}
  for (const [k, v] of Object.entries(rawEnv)) {
    if (typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = v
  }

  if (!name || name.length > 60) return { ok: false, status: 400, error: "Harness name must be 1 to 60 characters." }
  if (description.length > 200) return { ok: false, status: 400, error: "Description must be 200 characters or fewer." }
  if (!command || !SAFE_COMMAND_RE.test(command) || command.includes("..")) {
    return { ok: false, status: 400, error: "Harness command must be a valid executable name or path." }
  }
  if (installScript.length > MAX_SCRIPT_BYTES) {
    return { ok: false, status: 400, error: `Install script exceeds ${MAX_SCRIPT_BYTES} bytes.` }
  }

  const id = existing?.id ?? `h-${randomUUID().slice(0, 8)}`
  const slug = (typeof body.slug === "string" && body.slug.trim())
    ? body.slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-")
    : existing?.slug ?? id

  const harness: HarnessEntry = {
    id,
    slug,
    name,
    version: typeof body.version === "string" && body.version.trim() ? body.version.trim() : existing?.version ?? "1.0.0",
    scope,
    ownerId: existing?.ownerId ?? (scope === "personal" ? user.id : null),
    flavor,
    adapterType: "acp",
    command,
    args,
    installScript,
    env,
    disableNativeSubagents:
      typeof body.disableNativeSubagents === "boolean"
        ? body.disableNativeSubagents
        : existing?.disableNativeSubagents ?? true,
    nativeStatePaths,
    capabilities: HarnessCapabilitiesSchema.parse(body.capabilities ?? existing?.capabilities ?? {}),
    certified: false,
    description,
    updatedAt: new Date().toISOString(),
  }
  return { ok: true, harness }
}

export function registerHarnessAndSetupRoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
): void {
  app.get("/api/harnesses", async (request) => {
    const user = getRequestUser(request, config)
    const harnesses = await listVisibleHarnesses(store, user)
    const defaultHarness = (await getTextSetting(store, SETTING_DEFAULT_HARNESS)) ?? DEFAULT_HARNESSES[0].id
    const personalHarnesses = (await getTextSetting(store, SETTING_PERSONAL_HARNESSES)) !== "off"
    const defaults = await resolveSessionDefaults(store, config)
    return { harnesses, defaults, settings: { defaultHarness, personalHarnesses } }
  })

  app.post("/api/harnesses", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const body = (request.body ?? {}) as Record<string, unknown>
    const personalEnabled = (await getTextSetting(store, SETTING_PERSONAL_HARNESSES)) !== "off"
    if (body.scope !== "organization" && !personalEnabled) {
      return reply.status(403).send({ error: "Personal harnesses are disabled by your organization." })
    }
    const result = normalizeHarnessDraft(body, null, user)
    if (!result.ok) return reply.status(result.status).send({ error: result.error })
    await store.upsertHarness(result.harness)
    return reply.status(201).send({ harness: { ...result.harness, editable: true } })
  })

  app.put("/api/harnesses/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const existing = await store.getHarness(id)
    if (!existing) return reply.status(404).send({ error: "Harness not found" })
    const personalEnabled = (await getTextSetting(store, SETTING_PERSONAL_HARNESSES)) !== "off"
    if (existing.scope === "personal" && !personalEnabled) {
      return reply.status(403).send({ error: "Personal harnesses are disabled by your organization." })
    }
    const result = normalizeHarnessDraft((request.body ?? {}) as Record<string, unknown>, existing, user)
    if (!result.ok) return reply.status(result.status).send({ error: result.error })
    await store.upsertHarness(result.harness)
    return { harness: { ...result.harness, editable: true } }
  })

  app.delete("/api/harnesses/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const { id } = request.params as { id: string }
    const existing = await store.getHarness(id)
    if (!existing) return reply.status(404).send({ error: "Harness not found" })
    if (existing.scope === "organization" && user.role !== "admin") {
      return reply.status(403).send({ error: "Only admins can delete organization harnesses." })
    }
    if (existing.scope === "personal" && existing.ownerId !== user.id) {
      return reply.status(403).send({ error: "You can only delete your own personal harnesses." })
    }
    await store.deleteHarness(id)
    if ((await getTextSetting(store, SETTING_DEFAULT_HARNESS)) === id) {
      await setTextSetting(store, SETTING_DEFAULT_HARNESS, DEFAULT_HARNESSES[0].id)
    }
    return { ok: true }
  })

  app.patch("/api/harnesses/settings", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    if (user.role !== "admin") return reply.status(403).send({ error: "Admin access required." })
    const body = (request.body ?? {}) as { defaultHarness?: string; personalHarnesses?: boolean }
    if (typeof body.personalHarnesses === "boolean") {
      await setTextSetting(store, SETTING_PERSONAL_HARNESSES, body.personalHarnesses ? "on" : "off")
    }
    if (typeof body.defaultHarness === "string") {
      const builtin = DEFAULT_HARNESSES.some((h) => h.id === body.defaultHarness)
      const org = (await store.getHarness(body.defaultHarness))?.scope === "organization"
      if (!builtin && !org) return reply.status(400).send({ error: "Default harness must be built-in or organization-scoped." })
      await setTextSetting(store, SETTING_DEFAULT_HARNESS, body.defaultHarness)
    }
    return {
      settings: {
        defaultHarness: (await getTextSetting(store, SETTING_DEFAULT_HARNESS)) ?? DEFAULT_HARNESSES[0].id,
        personalHarnesses: (await getTextSetting(store, SETTING_PERSONAL_HARNESSES)) !== "off",
      },
    }
  })

  app.get("/api/setup-scripts", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    return { setup: await setupView(store, config, user) }
  })

  app.put("/api/setup-scripts", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    const body = (request.body ?? {}) as { organization?: string; personal?: string; personalEnabled?: boolean }
    for (const text of [body.organization, body.personal]) {
      if (typeof text === "string" && text.length > MAX_SCRIPT_BYTES) {
        return reply.status(400).send({ error: `Setup script exceeds ${MAX_SCRIPT_BYTES} bytes.` })
      }
    }
    const adminEdit = body.organization !== undefined || body.personalEnabled !== undefined
    if (adminEdit && user.role !== "admin") {
      return reply.status(403).send({ error: "Only admins can update organization setup scripts." })
    }
    const personalEnabled = (await getTextSetting(store, SETTING_SETUP_PERSONAL_ENABLED)) !== "off"
    if (typeof body.personal === "string" && !personalEnabled && body.personalEnabled !== true) {
      return reply.status(403).send({ error: "Personal setup scripts are disabled by your organization." })
    }
    if (typeof body.organization === "string") {
      await setTextSetting(store, SETTING_SETUP_ORG, body.organization)
    }
    if (typeof body.personalEnabled === "boolean") {
      await setTextSetting(store, SETTING_SETUP_PERSONAL_ENABLED, body.personalEnabled ? "on" : "off")
    }
    if (typeof body.personal === "string") {
      await setTextSetting(store, personalSetupKey(user.id), body.personal)
    }
    return { setup: await setupView(store, config, user) }
  })
}
