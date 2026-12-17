import { isUtf8 } from "node:buffer"
import { App, HTTPModuleFunctions, isValidSlackRequest } from "@slack/bolt"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import type { SlackSettings, SlackWorkspace } from "./workspace.js"

export function signedSlackRequest(headers: FastifyRequest["headers"], raw: unknown) {
  const timestamp = headers["x-slack-request-timestamp"]
  const signature = headers["x-slack-signature"]
  if (typeof timestamp !== "string" || typeof signature !== "string" || !Buffer.isBuffer(raw) || !isUtf8(raw)) return
  // Bolt checks stale requests. Also reject future timestamps and noncanonical
  // headers before converting the timestamp to the number used by Bolt.
  const seconds = Number(timestamp)
  if (!Number.isSafeInteger(seconds) || String(seconds) !== timestamp || Math.abs(Date.now() / 1000 - seconds) > 300
    || !/^v0=[a-f0-9]{64}$/.test(signature)) return
  return {
    rawBody: raw,
    verify: (signingSecret: string) => isValidSlackRequest({
      signingSecret, body: raw.toString(),
      headers: { "x-slack-request-timestamp": seconds, "x-slack-signature": signature },
    }),
  }
}

const form = "application/x-www-form-urlencoded"
const events = "/hooks/slack/events"

export function registerSlackReceiver(app: FastifyInstance, slack?: SlackWorkspace, deploymentSecret?: string) {
  const bolt = new App<{ installation: SlackSettings }>({
    // Fastify owns the HTTP server. Workers resolve bot credentials at delivery time.
    receiver: { init: register, async start() {}, async stop() {} },
    authorize: async ({ teamId }) => ({ teamId }),
    convoStore: false,
    ignoreSelf: false, // The thread timeline includes bot posts and edits.
  })
  bolt.error(async error => { throw error })
  bolt.event("message", async ({ body, context }) => {
    await slack?.observeEvent(body, context.installation)
    await slack?.handleEvent(body, context.installation)
  })
  bolt.event("app_mention", async ({ body, context }) => slack?.handleEvent(body, context.installation))
  bolt.action({ type: "block_actions" }, async ({ body, context, ack }) => {
    await slack?.acceptInteraction(body, context.installation)
    await ack()
  })

  function register(receiver: App) {
    app.register(async hooks => {
      hooks.removeContentTypeParser("application/json")
      hooks.addContentTypeParser(["application/json", form], { parseAs: "buffer" }, (_, body, done) => done(null, body))
      hooks.post(events, { bodyLimit: 131_072 }, receive)
      // Block actions echo the entire picker, including all dropdown options.
      hooks.post("/hooks/slack/interactive", { bodyLimit: 1_048_576 }, receive)
    })

    async function receive(request: FastifyRequest, reply: FastifyReply) {
      if (!slack) return reply.code(401).send({ error: "Slack integration is not configured." })
      const signed = signedSlackRequest(request.headers, request.body)
      const installation = signed ? await slack.current() : null
      const secret = installation?.signingSecret ?? deploymentSecret
      if (!secret || !signed?.verify(secret)) {
        return reply.code(401).send({ error: "Invalid Slack signature." })
      }
      const interactive = request.routeOptions.url !== events
      const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase()
      if (contentType !== (interactive ? form : "application/json")) return reply.code(415).send()
      // Bolt matches the bare media type when decoding Slack's form payload.
      request.raw.headers["content-type"] = contentType
      let body
      try {
        body = HTTPModuleFunctions.parseHTTPRequestBody(Object.assign(request.raw, { rawBody: signed.rawBody }))
      } catch {
        if (interactive) return { ok: true }
        return reply.code(400).send()
      }
      if (!interactive && body?.type === "url_verification" && typeof body.challenge === "string") {
        return { challenge: body.challenge }
      }
      if (!installation?.botToken || body?.type !== (interactive ? "block_actions" : "event_callback")) return { ok: true }
      try {
        // Bolt acks events before calling listeners. Only Fastify sends the HTTP
        // response, after processEvent has awaited the durable inbox write.
        await receiver.processEvent({ body, customProperties: { installation }, ack: async () => {} })
      } catch {
        return reply.code(interactive ? 503 : 500).send({ error: "Could not accept Slack delivery." })
      }
      return { ok: true }
    }
  }
}
