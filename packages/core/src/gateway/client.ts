import { stripTrailingSlashes } from "./url.js"

export interface GatewayClientOptions {
  /** The gateway's address, with or without a trailing `/v1`. */
  gateway: string
  apiKey?: string
}

/**
 * Calls a LiteLLM gateway with one key. It only builds the address and adds
 * the key: routing, spend and access stay the gateway's job.
 */
export class GatewayClient {
  /** The address as given, without trailing slashes. OpenAI-style paths such as `/models` hang off it. */
  readonly base: string
  /** The gateway root, without a `/v1` suffix. LiteLLM's own paths such as `/model/info` hang off it. */
  readonly root: string
  private readonly apiKey?: string

  constructor({ gateway, apiKey }: GatewayClientOptions) {
    this.base = stripTrailingSlashes(gateway.trim())
    this.root = this.base.replace(/\/v1$/, "")
    this.apiKey = apiKey
  }

  /** Sends a request to a path under the gateway root, such as `/v1/audio/transcriptions`. */
  request(path: string, init: RequestInit = {}): Promise<Response> {
    return this.send(this.root + path, init)
  }

  /** Lists the models this key can use. */
  models(init: RequestInit = {}): Promise<Response> {
    return this.send(`${this.base}/models`, init)
  }

  private send(url: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers)
    if (this.apiKey) headers.set("authorization", `Bearer ${this.apiKey}`)
    return fetch(url, { ...init, headers })
  }
}
