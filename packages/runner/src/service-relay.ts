import { once } from "node:events"
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type RequestListener, type ServerResponse } from "node:http"
import { request as httpsRequest } from "node:https"
import { pipeline } from "node:stream"
import { GATEWAY_REQUEST_BYTES, reveal, type RunnerStreamEvent, type RunnerTurnRequest } from "@moyai/shared"
import { z } from "zod"
import { AddressProxy } from "./address-proxy.js"
import { DatabaseRelay } from "./database-relay.js"
import { forward, listenOnLoopback, newPlaceholder, plainPath, readRequestBody } from "./loopback-relay.js"

type Services = NonNullable<RunnerTurnRequest["gatewayServices"]>
type Question = Pick<Extract<RunnerStreamEvent, { type: "approval_request" }>, "toolName" | "summary" | "input">
type Service = Services["available"][number]
type Grant = { services: Services; placeholder: string; turn: AbortSignal; ask?: AskPerson }
/** Resolves to the ID of the answered request, whatever the answer was. Undefined when the turn ended first. */
export type AskPerson = (question: Question) => Promise<string | undefined>

const NeedsApproval = z.object({ error: z.object({ approval_id: z.string().min(1) }) })
/** Tells LiteLLM which of a service's other hosts a call is for. */
const SERVICE_HOST_HEADER = "x-litellm-service-host"
const SHOWN_BODY_CHARS = 4000
/** Claude Code moves a command to the background after 120 seconds, and the agent can then ask in chat and end its turn. */
const ANSWER_WAIT_MS = 90_000
const NOT_ANSWERED = "Nobody has answered yet, so this request was not sent. The user has already been asked, so don't ask in chat. " +
  "Do your other steps now, then send exactly the same request again. " +
  "The approval prompt expires when your turn ends. If you stop trying, say that the request was not sent, " +
  "and tell the user to reply here if they still want it, not to answer the prompt."

/**
 * Lets the agent use the APIs and databases LiteLLM holds the keys for. The agent calls an API at its real address,
 * the relay sends the call to the Moyai server with the turn's grant, and LiteLLM adds the key. When LiteLLM wants a person
 * to agree first, the relay asks them the way Moyai asks about a tool, and then sends the call again.
 * A call nobody answers in time comes back unsent, and the question stays open for the agent's next try.
 */
export class ServiceRelay {
  private grant?: Grant
  /** One question per LiteLLM request ID, so a call the agent repeats while it waits asks nobody twice. */
  private readonly asked = new Map<string, Promise<void>>()
  private readonly databases = new DatabaseRelay()
  private readonly addresses: AddressProxy
  private readonly server = createServer(answering((incoming, outgoing) => this.named(incoming, outgoing)))
  private readonly listening = listenOnLoopback(this.server)

  constructor(private readonly answerWaitMs = ANSWER_WAIT_MS, environment: NodeJS.ProcessEnv = process.env) {
    this.addresses = new AddressProxy(answering((incoming, outgoing) => this.addressed(incoming, outgoing)), environment)
    this.server.unref()
  }

  async begin(services: Services | undefined, turn: AbortSignal): Promise<{ env: Record<string, string>; instructions: string } | undefined> {
    this.end()
    if (!services) return
    const port = await this.listening
    const placeholder = newPlaceholder()
    const proxied = await this.addresses.begin([...new Set(services.available.flatMap(hostsOf))])
    this.grant = { services, placeholder, turn }
    return {
      env: { ...proxied, MOYAI_APIS_URL: `http://127.0.0.1:${port}`, MOYAI_APIS_TOKEN: placeholder },
      instructions: instructions(services, await this.databases.begin(services)),
    }
  }

  askWith(ask: AskPerson): void {
    if (this.grant) this.grant.ask = ask
  }

  end(): void {
    this.grant = undefined
    this.asked.clear()
    this.addresses.end()
    this.databases.end()
  }

  close(): void {
    this.end()
    this.addresses.close()
    this.databases.close()
    this.server.close()
    this.server.closeAllConnections()
  }

  /** A call that names the service in its path. */
  private async named(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    const { grant } = this
    if (!grant || incoming.headers.authorization !== `Bearer ${grant.placeholder}`) {
      return refuse(incoming, outgoing, 401, "Send the header \"Authorization: Bearer $MOYAI_APIS_TOKEN\".")
    }
    return this.call(grant, incoming.url ?? "/", incoming.headers, incoming, outgoing)
  }

  /** A call to a service's real address, which the proxy took. */
  private async addressed(incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    const { grant } = this
    const host = URL.parse(`https://${incoming.headers.host}`)?.host
    const url = incoming.url ?? "/"
    if (!grant || !host || !url.startsWith("/")) return refuse(incoming, outgoing, 400, "This request can't be sent.")
    const [found, ...others] = serviceAt(grant.services, host, url)
    if (!found) return forward(incoming, outgoing, new URL(`https://${host}`), url, incoming.headers)
    if (others.length) {
      const names = [found, ...others].map(({ service }) => service.name).join(" and ")
      return refuse(incoming, outgoing, 400, `${names} share this address. Call "$MOYAI_APIS_URL/<name>/path" ` +
        "with the header \"Authorization: Bearer $MOYAI_APIS_TOKEN\" instead.")
    }
    const { service, path, otherHost } = found
    return this.call(grant, `/${service.name}${path}`, { ...incoming.headers, ...(otherHost && { [SERVICE_HOST_HEADER]: host }) }, incoming, outgoing)
  }

  private async call(grant: Grant, path: string, sent: IncomingHttpHeaders, incoming: IncomingMessage, outgoing: ServerResponse): Promise<void> {
    if (!plainPath(path)) return refuse(incoming, outgoing, 400, "This path is not clear. Send it without dot segments or encoded slashes.")
    const body = await readRequestBody(incoming, GATEWAY_REQUEST_BYTES)
    if (!body) return refuse(incoming, outgoing, 413, "This request is too large.")
    const { authorization: _, "transfer-encoding": __, ...headers } = sent
    const target = grant.services.url + path.slice(1)
    const send = () => this.send(grant.services, target, incoming.method ?? "GET", {
      ...headers, ...(body.length > 0 && { "content-length": body.length }),
    }, body)
    const first = await send()
    const requestId = await approvalNeeded(first)
    if (!requestId) return passOn(first.response, first.head, outgoing)
    if (!grant.ask) return passOn(first.response, first.head, outgoing)
    const answer = this.answered(grant, grant.ask, requestId, {
      toolName: `${incoming.method} ${path}`, summary: "An API asks for your approval",
      input: { requestId, method: incoming.method, path, body: body.toString("utf8").slice(0, SHOWN_BODY_CHARS), ...(body.length > SHOWN_BODY_CHARS && { bodyBytes: body.length }) },
    })
    const inTime = await settlesWithin(answer, this.answerWaitMs)
    // The agent may have given up waiting. LiteLLM then lets its next identical call through.
    if (outgoing.destroyed || grant.turn.aborted) return
    if (!inTime) return refuse(incoming, outgoing, 403, NOT_ANSWERED)
    const second = await send()
    passOn(second.response, undefined, outgoing)
  }

  private answered(grant: Grant, ask: AskPerson, requestId: string, question: Question): Promise<void> {
    const open = this.asked.get(requestId)
    if (open) return open
    const answer = ask(question).then(async approvalId => {
      if (!approvalId) return
      const url = new URL("../approvals", grant.services.url).href
      const reported = await this.send(grant.services, url, "POST", { "content-type": "application/json" },
        Buffer.from(JSON.stringify({ approvalId, requestId })))
      reported.response.resume()
    }).finally(() => this.asked.delete(requestId))
    this.asked.set(requestId, answer)
    return answer
  }

  private async send(services: Services, url: string, method: string, headers: OutgoingHttpHeaders, body: Buffer): Promise<{ response: IncomingMessage; head?: Buffer }> {
    const target = new URL(url)
    const open = target.protocol === "https:" ? httpsRequest : httpRequest
    const request = open(target, { method, headers: { ...headers, host: target.host, authorization: `Bearer ${reveal(services.token)}` } })
    request.end(body)
    const [response] = await once(request, "response") as [IncomingMessage]
    return { response }
  }
}

const answering = (answer: (incoming: IncomingMessage, outgoing: ServerResponse) => Promise<void>): RequestListener => (incoming, outgoing) => {
  answer(incoming, outgoing).catch(() => {
    if (!outgoing.headersSent) outgoing.writeHead(502, { "content-type": "text/plain" })
    outgoing.end("The relay could not complete this call.\n")
  })
}

function refuse(incoming: IncomingMessage, outgoing: ServerResponse, status: number, reason: string): void {
  incoming.resume()
  outgoing.writeHead(status, { "content-type": "text/plain" }).end(reason + "\n")
}

const hostsOf = ({ type, url, hosts }: Service) =>
  type === "http" && url.startsWith("https:") ? [url, ...hosts.map(host => `https://${host}`)].map(address => new URL(address).host) : []

/** The services at an address, with what is left of the path. The longest base path wins, and two can share one. */
function serviceAt({ available }: Services, host: string, path: string): { service: Service; path: string; otherHost: boolean }[] {
  const matches = available.flatMap(service => {
    const [own, ...others] = hostsOf(service)
    if (others.includes(host)) return [{ service, base: "", otherHost: true }]
    const base = own === host ? new URL(service.url).pathname.replace(/\/$/, "") : undefined
    return base !== undefined && (path.startsWith(`${base}/`) || path.split("?", 1)[0] === base) ? [{ service, base, otherHost: false }] : []
  })
  const longest = Math.max(...matches.map(({ base }) => base.length))
  return matches.filter(({ base }) => base.length === longest)
    .map(({ service, base, otherHost }) => ({ service, path: path.slice(base.length), otherHost }))
}

async function settlesWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<false>(resolve => { timer = setTimeout(resolve, ms, false) })
  try {
    return await Promise.race([work.then(() => true), late])
  } finally {
    clearTimeout(timer)
  }
}

/** The ID LiteLLM gave this call, when a person has to agree to it first. Reads the body only then. */
async function approvalNeeded(sent: { response: IncomingMessage; head?: Buffer }): Promise<string | undefined> {
  const { statusCode, headers } = sent.response
  if (statusCode !== 403 || headers["x-litellm-error"] !== "approval_required" || headers["x-litellm-answered-by"] !== "litellm") return
  sent.head = await readRequestBody(sent.response, 64 * 1024) ?? Buffer.alloc(0)
  try {
    return NeedsApproval.parse(JSON.parse(sent.head.toString("utf8"))).error.approval_id
  } catch {
    return
  }
}

function passOn(response: IncomingMessage, head: Buffer | undefined, outgoing: ServerResponse): void {
  outgoing.writeHead(response.statusCode ?? 502, response.headers)
  if (head) outgoing.end(head)
  else pipeline(response, outgoing, () => {})
}

function instructions({ available }: Services, databases: ReadonlyMap<string, number>): string {
  const apis = available.filter(({ type }) => type === "http")
  const described = (service: Services["available"][number], text: string) =>
    [`- ${service.name}, which is ${service.url}. ${text}`, service.howToUse && `  ${service.howToUse}`].filter(Boolean)
  return [
    ...(apis.length ? [
      "You can call these APIs at their real address, with any tool. LiteLLM adds the key itself, so never ask for one. If a tool insists on a key, give it any text:",
      ...apis.flatMap(service => [
        ...described(service, `Allowed: ${service.allow.map(({ methods, paths, asks }) =>
          `${methods.join(", ")} ${paths.join(" ")}${asks ? " (the user is asked first)" : ""}`).join("; ")}.`),
        ...(service.connectUrl ? [`  The user has not connected their own key yet. Ask them to open ${service.connectUrl}, then try again.`] : []),
      ]),
      `For example: curl "${apis[0]!.url}/path". A few tools go around LiteLLM. Then the key is called invalid, the certificate is refused, or the host can't be reached. ` +
      `Point such a tool at the API's name instead: curl "$MOYAI_APIS_URL/${apis[0]!.name}/path" -H "Authorization: Bearer $MOYAI_APIS_TOKEN". ` +
      "When the user is asked first, the call waits for their answer. If it says nobody has answered yet, or times out, do your other steps and then send exactly the same request again. Don't ask in chat. " +
      "If nobody answers after a few tries, finish what you can and say which request was not sent. " +
      "It can't be approved after your turn ends, so tell the user to reply here to have you send it again.",
    ] : []),
    ...(databases.size ? [
      "You can use these Postgres databases through LiteLLM. It logs in itself, so connect to the address given here, without a password and without TLS:",
      ...available.filter(({ type }) => type === "postgres").flatMap(service =>
        described(service, `Connect to postgres://agent@127.0.0.1:${databases.get(service.name)}/${new URL(service.url).pathname.slice(1)}`)),
      "What you may do there is up to the database account. Connections close when your turn ends.",
    ] : []),
  ].join("\n")
}
