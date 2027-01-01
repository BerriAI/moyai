import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import type { Session } from "@moyai/shared"
import { directoryId } from "../auth/accounts.js"
import { getRequestUser, type AuthUser } from "../auth/auth.js"
import { allowsAdminRoute } from "../auth/roles.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { talkBrief } from "../runtime/talk-brief.js"
import { talkSession } from "../runtime/talk.js"

const Offer = z.object({ sdp: z.string().min(1).max(20000) }).strict()
const SPEECH_KEY = "speech_models"
const Model = z.string().trim().max(512).regex(/^[^\p{Cc}]*$/u).transform(value => value || null).nullable()
const SpeechInput = z.object({ talkModel: Model, dictationModel: Model }).strict()
// How long starting a call waits for its first use to be remembered.
const USED_WRITE_MS = 500
// About ten minutes of compressed speech.
const RECORDING_BYTES = 12 * 1024 * 1024
// How many of the newest turns are read to brief a call. The brief itself keeps less.
const BRIEF_TURNS = 8
// How long a call waits for its brief. Past this it starts as it did before there was one.
const BRIEF_WAIT_MS = 1500
// The request that started a session is among its first events.
const FIRST_EVENTS = 20

/**
 * Speech for the composer. Talk trades the browser's WebRTC offer for a realtime model's answer,
 * and audio then flows between the browser and the model. Dictation turns one recording into text.
 * Work still goes through the session's own message route, so nothing here can start or steer a turn.
 */
export function registerTalkRoutes(
  app: FastifyInstance, config: AppConfig, store: Pick<Store, "getSession" | "getSetting" | "putSetting" | "initSetting" | "getUser" | "findUserByGrant" | "listEvents" | "listRuns" | "turnStart" | "listSessionPullRequests">, gateway: Pick<LiteLLMGateway, "enabled" | "realtimeCall" | "transcribe" | "speechModels">,
) {
  const limited = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }
  // An admin's choice wins. Left blank, the gateway's own model list decides, so nothing has to be set.
  const chosen = async () => {
    const value = (await store.getSetting(SPEECH_KEY))?.value
    return { talkModel: Model.safeParse(value?.talkModel).data ?? null, dictationModel: Model.safeParse(value?.dictationModel).data ?? null }
  }
  const speechModels = async (userId: string, ...kinds: Array<"talk" | "dictation">) => {
    // Nothing is offered while the gateway is off, whatever was saved before.
    if (!gateway.enabled) return {}
    const saved = await chosen()
    const named = { talk: saved.talkModel ?? undefined, dictation: saved.dictationModel ?? undefined }
    // A named model is used as it is. The gateway's list is read once, and only for a kind left blank.
    const found = kinds.every(kind => named[kind]) ? {} : await gateway.speechModels(userId)
    return { talk: named.talk ?? found.talk, dictation: named.dictation ?? found.dictation }
  }

  // Kept per person like their other preferences, so it follows them to every browser they sign in from.
  const usedKey = async (user: AuthUser) => {
    const id = directoryId(user)
    return `talk_used:${((await store.getUser(id)) ?? await store.findUserByGrant(id))?.id ?? id}`
  }

  // What the web app can offer this person, and whether they have ever started a call, so Home stops inviting them to.
  app.get("/api/speech", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    // A lookup that fails reads as used, so speech is still offered and nobody is invited by mistake.
    const [models, talkUsed] = await Promise.all([speechModels(user.id, "talk", "dictation"), usedKey(user).then(key => store.getSetting(key)).then(Boolean, () => true)])
    reply.header("cache-control", "private, no-store")
    return { talk: Boolean(models.talk), dictation: Boolean(models.dictation), talkUsed }
  })

  const settingsPath = "/api/admin/settings/speech"
  const settings = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    if (!allowsAdminRoute(user, settingsPath)) return reply.code(403).send({ error: "Your role does not include this permission." })
    if (request.method === "PUT") {
      const input = SpeechInput.parse(request.body)
      await store.putSetting(SPEECH_KEY, input.talkModel || input.dictationModel ? input : null)
    }
    const found = await gateway.speechModels(user.id)
    reply.header("cache-control", "private, no-store")
    // `found` is what is used while a field is blank, so the page can say which model that is.
    return { ...await chosen(), found: { talk: found.talk ?? null, dictation: found.dictation ?? null } }
  }
  app.get(settingsPath, settings)
  app.put(settingsPath, settings)

  // What the voice is told about the session it speaks for. Only the newest turns are read, however long the
  // session is, and a call never depends on it: one that cannot be read in time starts knowing only the title.
  const read = async (session: Session) => {
    const [runs, opening, pullRequests] = await Promise.all([
      store.listRuns(session.id), store.listEvents(session.id, 0, FIRST_EVENTS), store.listSessionPullRequests([session.id]),
    ])
    const oldest = runs[BRIEF_TURNS - 1]
    const from = oldest ? (await store.turnStart(session.id, oldest.id))?.seq ?? 1 : 1
    const events = from <= 1 && opening.length < FIRST_EVENTS ? opening : await store.listEvents(session.id, from - 1)
    const asked = opening.find(event => event.kind === "user_message" && !event.payload.automatic)?.payload.text
    return talkBrief({
      session, events, pullRequests, first: typeof asked === "string" ? asked : undefined,
      // Newest first from the store. The brief wants the one being worked on before those queued behind it.
      runs: runs.filter(run => !run.finishedAt).reverse(),
    })
  }
  const brief = async (session: Session) => {
    let deadline: NodeJS.Timeout | undefined
    const late = new Promise<undefined>(resolve => { deadline = setTimeout(() => resolve(undefined), BRIEF_WAIT_MS) })
    try {
      return await Promise.race([read(session).catch(() => undefined), late])
    } finally {
      clearTimeout(deadline)
    }
  }

  async function talk(request: FastifyRequest, reply: FastifyReply, sessionId?: string) {
    const user = getRequestUser(request, config)
    if (!user) return reply.code(401).send({ error: "Not authenticated" })
    const model = (await speechModels(user.id, "talk")).talk
    if (!model) return reply.code(404).send({ error: "Your AI gateway has no realtime voice model. Ask an admin to add one." })
    const session = sessionId === undefined ? undefined : await store.getSession(sessionId)
    // A bot speaks for itself and a teammate's session belongs to its owner.
    if (sessionId !== undefined && (!session || session.userId !== user.id || session.botId)) {
      return reply.code(404).send({ error: "Session not found" })
    }
    const { sdp } = Offer.parse(request.body)
    reply.header("cache-control", "private, no-store")
    // Looked up while the gateway is asked, so remembering the call adds one write to starting it.
    const key = usedKey(user).catch(() => undefined)
    const answer = await gateway.realtimeCall(user.id, sdp, talkSession(model, session?.title, config.voiceEnv, session ? await brief(session) : undefined))
    // The gateway answered, so the call has started. Only the first one is written, and a call is never lost to it
    // or held up by it: a slow database gets half a second before the answer goes out, and finishes the write after.
    const written = key.then(found => found ? store.initSetting(found, { at: new Date().toISOString() }) : undefined).catch(() => {})
    let deadline: NodeJS.Timeout | undefined
    await Promise.race([written, new Promise(resolve => { deadline = setTimeout(resolve, USED_WRITE_MS) })])
    clearTimeout(deadline)
    return { sdp: answer }
  }
  // From Home the call has no session yet. The first spoken request starts one, as the first typed one does.
  app.post("/api/talk", { bodyLimit: 32768, ...limited }, (request, reply) => talk(request, reply))
  app.post<{ Params: { id: string } }>("/api/sessions/:id/talk", { bodyLimit: 32768, ...limited },
    (request, reply) => talk(request, reply, request.params.id))

  // Only this route reads an audio body.
  void app.register(async routes => {
    routes.addContentTypeParser(/^audio\//, { parseAs: "buffer" }, (_request, body, done) => done(null, body))
    routes.post("/api/dictation", { bodyLimit: RECORDING_BYTES, ...limited }, async (request, reply) => {
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send({ error: "Not authenticated" })
      const model = (await speechModels(user.id, "dictation")).dictation
      if (!model) return reply.code(404).send({ error: "Your AI gateway has no speech-to-text model. Ask an admin to add one." })
      const type = String(request.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase()
      if (!Buffer.isBuffer(request.body) || !request.body.length || !/^audio\/[a-z0-9.+-]+$/.test(type)) {
        return reply.code(400).send({ error: "Send one audio recording." })
      }
      reply.header("cache-control", "private, no-store")
      return { text: await gateway.transcribe(user.id, model, request.body, type) }
    })
  })
}
