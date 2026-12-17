import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { createCheckpointStorage } from "./storage.js"
import { signCheckpointUrl, verifyCheckpointSignature } from "./checkpoint-auth.js"

const secret = "checkpoint-test-secret-at-least-32-characters"
const baseUrl = "https://commit.example.test"
const key = "checkpoints/session-123/epoch-2.tar.gz"
const requestUrl = (url: string) => { const parsed = new URL(url); return parsed.pathname + parsed.search }
const query = (url: string) => Object.fromEntries(new URL(url).searchParams)

describe("checkpoint transfer signatures", () => {
  it("binds the operation, key, expiry, and deployment secret", () => {
    const now = Date.parse("2026-12-14T12:00:00Z")
    const url = signCheckpointUrl(baseUrl, key, "GET", secret, now)
    assert.equal(verifyCheckpointSignature(key, "GET", query(url), secret, now), true)
    assert.equal(verifyCheckpointSignature(key, "GET", query(url), secret, now + 899_000), true)
    assert.equal(verifyCheckpointSignature(key, "GET", query(url), secret, now + 900_000), false)
    assert.equal(verifyCheckpointSignature(key, "PUT", query(url), secret, now), false)
    assert.equal(verifyCheckpointSignature(`${key}-other`, "GET", query(url), secret, now), false)
    assert.equal(verifyCheckpointSignature(key, "GET", query(url), `${secret}-other`, now), false)
    assert.equal(verifyCheckpointSignature(key, "GET", { ...query(url), expires: String(now / 1000 + 901) }, secret, now), false)
    for (const invalid of [undefined, {}, { ...query(url), signature: "ab" }, { ...query(url), expires: [query(url).expires] }]) {
      assert.equal(verifyCheckpointSignature(key, "GET", invalid, secret, now), false)
    }
    assert.throws(() => signCheckpointUrl(baseUrl, key, "GET", undefined, now), /proxy authentication secret/)
  })

  it("accepts signed uploads and downloads while rejecting unsigned, expired, and altered relay requests", async t => {
    const directory = await mkdtemp(join(tmpdir(), "commit-checkpoint-auth-"))
    const config = loadConfig({
      COMMIT_CHECKPOINT_STORAGE: "local",
      COMMIT_TEMPORAL_ENABLED: "false",
      COMMIT_AUTH_MODE: "proxy", COMMIT_AUTH_PROXY_SECRET: secret, COMMIT_PUBLIC_URL: baseUrl,
      COMMIT_SANDBOX_ENDPOINTS: "http://unused-runner.invalid", COMMIT_LOCAL_CHECKPOINT_DIR: directory,
      COMMIT_STATIC_DIR: join(directory, "no-static-files"),
    })
    const server = await createServer({ config })
    t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })
    const storage = createCheckpointStorage(config)
    const uploadUrl = requestUrl(await storage.getUploadUrl(key))
    const downloadUrl = requestUrl(await storage.getDownloadUrl(key))
    const body = Buffer.from("private workspace checkpoint")
    const upload = (url: string) => server.app.inject({ method: "PUT", url, headers: { "content-type": "application/gzip" }, payload: body })
    const unsignedUrl = `/api/internal/checkpoints/${encodeURIComponent(key)}`
    assert.equal((await upload(unsignedUrl)).statusCode, 401)
    assert.equal((await upload(downloadUrl)).statusCode, 401)
    assert.equal((await upload(uploadUrl)).statusCode, 200)
    assert.deepEqual(await readFile(join(directory, key)), body)
    const downloaded = await server.app.inject({ method: "GET", url: downloadUrl })
    assert.equal(downloaded.statusCode, 200)
    assert.deepEqual(downloaded.rawPayload, body)
    assert.equal((await server.app.inject({ method: "GET", url: uploadUrl })).statusCode, 401)
    assert.equal((await server.app.inject({ method: "GET", url: unsignedUrl })).statusCode, 401)
    assert.equal((await server.app.inject({ method: "GET", url: downloadUrl.replace("session-123", "session-other") })).statusCode, 401)
    const expired = requestUrl(signCheckpointUrl(baseUrl, key, "GET", secret, Date.now() - 901_000))
    assert.equal((await server.app.inject({ method: "GET", url: expired })).statusCode, 401)
    const traversal = requestUrl(signCheckpointUrl(baseUrl, "../outside.tar.gz", "GET", secret))
    assert.equal((await server.app.inject({ method: "GET", url: traversal })).statusCode, 400)
    const authorizedHeaders = { "x-commit-auth-secret": secret, "x-commit-user-email": "member@example.test" }
    assert.equal((await server.app.inject({ method: "GET", url: unsignedUrl, headers: authorizedHeaders })).statusCode, 401)
    assert.equal((await server.app.inject({ method: "GET", url: "/api/sessions" })).statusCode, 401)
    assert.equal((await server.app.inject({ method: "GET", url: "/api/sessions", headers: authorizedHeaders })).statusCode, 200)
  })

  it("keeps local development relay transfers compatible and decodes checkpoint keys only once", async t => {
    const directory = await mkdtemp(join(tmpdir(), "commit-checkpoint-dev-"))
    const config = loadConfig({
      COMMIT_CHECKPOINT_STORAGE: "local",
      COMMIT_TEMPORAL_ENABLED: "false",
      COMMIT_AUTH_MODE: "dev", COMMIT_PUBLIC_URL: baseUrl, COMMIT_SANDBOX_ENDPOINTS: "http://unused-runner.invalid",
      COMMIT_LOCAL_CHECKPOINT_DIR: directory, COMMIT_STATIC_DIR: join(directory, "no-static-files"),
    })
    const server = await createServer({ config })
    t.after(async () => { await server.close(); await rm(directory, { recursive: true, force: true }) })
    const storage = createCheckpointStorage(config)
    const literalKey = "checkpoints/literal%2Fname.tar.gz"
    const uploadUrl = await storage.getUploadUrl(literalKey)
    assert.equal(new URL(uploadUrl).search, "")
    const response = await server.app.inject({ method: "PUT", url: requestUrl(uploadUrl), headers: { "content-type": "application/gzip" }, payload: "dev checkpoint" })
    assert.equal(response.statusCode, 200)
    assert.equal(await readFile(join(directory, literalKey), "utf8"), "dev checkpoint")
    const download = await server.app.inject({ method: "GET", url: requestUrl(await storage.getDownloadUrl(literalKey)) })
    assert.equal(download.statusCode, 200)
    assert.equal(download.body, "dev checkpoint")
  })

  it("returns not found only when the local checkpoint path is missing", async t => {
    const directory = await mkdtemp(join(tmpdir(), "commit-checkpoint-read-"))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const config = loadConfig({
      COMMIT_CHECKPOINT_STORAGE: "local", COMMIT_TEMPORAL_ENABLED: "false",
      COMMIT_AUTH_MODE: "dev", COMMIT_PUBLIC_URL: baseUrl, COMMIT_SANDBOX_ENDPOINTS: "http://unused-runner.invalid",
      COMMIT_LOCAL_CHECKPOINT_DIR: directory, COMMIT_STATIC_DIR: join(directory, "no-static-files"),
    })
    const server = await createServer({ config })
    t.after(() => server.close())
    const download = (key: string) =>
      server.app.inject({ method: "GET", url: `/api/internal/checkpoints/${encodeURIComponent(key)}` })

    const missing = await download(key)
    assert.equal(missing.statusCode, 404)
    assert.deepEqual(missing.json(), { error: "Checkpoint not found" })

    await writeFile(join(directory, "checkpoints"), "not a directory")
    const inaccessible = await download(key)
    assert.equal(inaccessible.statusCode, 500)
    assert.deepEqual(inaccessible.json(), { error: "Could not read checkpoint" })
  })
})
