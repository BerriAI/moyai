import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import { gatewayModelInput, gatewayProviderInput, resourceId } from "@moyai/shared"
import { AccountError } from "../auth/accounts.js"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import { gatewayPermissions } from "../gateway/management.js"
import {
  createModel, createProvider, deleteModel, deleteProvider, listGatewayModels, listModelCatalog, ModelManagementError,
} from "../gateway/model-management.js"
import { setHttpErrorDetail } from "../telemetry.js"

type Send = (path: string, init: RequestInit) => Promise<Response>

/**
 * Lets a gateway admin add providers and models from Moyai. Every call goes to
 * the gateway with the signed-in person's own credential, so the gateway decides
 * what they may do. Provider keys pass straight through and are never stored or
 * returned here. These routes stay out of the agent's tools for the same reason.
 */
export function registerGatewayModels(app: FastifyInstance, config: AppConfig, gateway: LiteLLMGateway) {
  const root = "/api/integrations/gateway-"

  async function admin(request: FastifyRequest, reply: FastifyReply, work: (send: Send, signal: AbortSignal) => Promise<unknown>) {
    reply.header("cache-control", "private, no-store")
    const user = getRequestUser(request, config)
    const login = gateway.login
    if (config.authMode !== "accounts" || !user || !login?.connectorRequest) {
      return reply.code(403).send({ error: "Connect a personal gateway account to manage models." })
    }
    try {
      const { revision } = await login.account(user.id)
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)])
      const send: Send = (path, init) => login.connectorRequest!(user.id, path, { signal, ...init }, revision)
      const allowed = await gatewayPermissions(send, { enabled: false, team: Boolean(user.teamId), personalKey: !user.subject })
      if (!allowed?.models) return reply.code(403).send({ error: "Only a gateway admin can manage models and providers." })
      return await work(send, signal)
    } catch (error) {
      if (error instanceof ModelManagementError) {
        if (error.detail) setHttpErrorDetail(reply, error.detail)
        return reply.code(error.statusCode).send({ error: error.detail ?? error.message })
      }
      if (error instanceof AccountError) return reply.code(error.statusCode).send({ error: error.message })
      if (error instanceof SignInRequired) return reply.code(401).send({ error: "Sign in again." })
      return reply.code(502).send({ error: "Gateway request failed. Refresh before trying again." })
    }
  }

  app.get(root + "models", (request, reply) => admin(request, reply, listGatewayModels))

  // The gateway's own list of models for one provider, so nobody has to type model ids from memory.
  app.get(root + "model-catalog", (request, reply) => {
    const query = z.object({ provider: gatewayModelInput.shape.provider }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: "Unknown provider." })
    return admin(request, reply, (send, signal) => listModelCatalog(send, query.data.provider, signal))
  })

  app.post(root + "providers", (request, reply) => {
    const body = gatewayProviderInput.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: "Enter a name without spaces, a provider and its API key." })
    return admin(request, reply, async (send, signal) => {
      await createProvider(send, body.data, signal)
      return { saved: true }
    })
  })

  app.delete(root + "providers/:name", (request, reply) => {
    const params = z.object({ name: gatewayProviderInput.shape.name }).safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: "Unknown provider." })
    return admin(request, reply, async (send, signal) => {
      await deleteProvider(send, params.data.name, signal)
      return { deleted: true }
    })
  })

  app.post(root + "models", (request, reply) => {
    const body = gatewayModelInput.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: "Pick a provider and a model." })
    return admin(request, reply, async (send, signal) => {
      await createModel(send, body.data, signal)
      gateway.forgetModelCatalogs()
      return { saved: true }
    })
  })

  app.delete(root + "models/:id", (request, reply) => {
    const params = z.object({ id: resourceId }).safeParse(request.params)
    if (!params.success) return reply.code(400).send({ error: "Unknown model." })
    return admin(request, reply, async (send, signal) => {
      await deleteModel(send, params.data.id, signal)
      gateway.forgetModelCatalogs()
      return { deleted: true }
    })
  })
}
