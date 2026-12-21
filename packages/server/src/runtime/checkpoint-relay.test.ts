import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { gzipSync } from "node:zlib"
import pg from "pg"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { createCheckpointStorage } from "./storage.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

it("serves a checkpoint uploaded through one server replica from another replica", { skip: !databaseUrl }, async t => {
  // Fresh schema so the test never touches data owned by other tests or deployments.
  const schema = `moyai_ckpt_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 })
  await admin.query(`CREATE SCHEMA "${schema}"`)
  const scoped = new URL(databaseUrl!)
  scoped.searchParams.set("options", `-c search_path=${schema}`)

  const dirA = await mkdtemp(join(tmpdir(), "moyai-ckpt-a-"))
  const dirB = await mkdtemp(join(tmpdir(), "moyai-ckpt-b-"))
  const replicas: Array<{ close(): Promise<void> }> = []
  t.after(async () => {
    for (const replica of replicas) await replica.close().catch(() => {})
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`).catch(() => {})
    await admin.end()
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  })

  // Remote OpenSandbox relay mode: no S3, shared signing secret, distinct pod-local disks.
  const signingSecret = randomBytes(32).toString("hex")
  const configFor = (localCheckpointDir: string) => ({
    ...loadConfig({
      DATABASE_URL: scoped.toString(),
      MOYAI_AUTH_MODE: "proxy",
      MOYAI_AUTH_PROXY_SECRET: signingSecret,
      MOYAI_PUBLIC_URL: "http://moyai.test",
      MOYAI_INTERNAL_URL: "http://moyai.test",
      MOYAI_TEMPORAL_ENABLED: "false",
      OPENSANDBOX_DOMAIN: "opensandbox.invalid",
      MOYAI_LOCAL_CHECKPOINT_DIR: localCheckpointDir,
    }),
    openSandboxWarmPoolMin: 0,
    openSandboxWarmPoolMax: 0,
  })
  const configA = configFor(dirA)
  assert.equal(configA.s3Bucket, undefined)
  const serverA = await createServer({ config: configA })
  replicas.push(serverA)
  const serverB = await createServer({ config: configFor(dirB) })
  replicas.push(serverB)

  // Same key shape as SessionOrchestrator.checkpointAndRelease.
  const key = `checkpoints/${randomUUID()}/epoch-1-${Date.now()}.tar.gz`
  const storage = createCheckpointStorage(configA)
  const relative = (url: string) => {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  }
  const uploadUrl = await storage.getUploadUrl(key)
  const downloadUrl = await storage.getDownloadUrl(key)
  assert.match(uploadUrl, /^http:\/\/moyai\.test\/api\/internal\/checkpoints\/.+\?expires=\d+&signature=[a-f0-9]{64}$/)

  const archive = gzipSync(Buffer.from(`workspace snapshot ${randomUUID()}`.repeat(64)))
  const put = await serverA.app.inject({
    method: "PUT",
    url: relative(uploadUrl),
    headers: { "content-type": "application/gzip" },
    payload: archive,
  })
  assert.equal(put.statusCode, 200)

  // Control: the replica that received the upload can serve it, so signatures and routing are fine.
  const fromA = await serverA.app.inject({ method: "GET", url: relative(downloadUrl) })
  assert.equal(fromA.statusCode, 200)
  assert.deepEqual(fromA.rawPayload, archive)

  // A resume may be routed to any replica, which must see the same checkpoint.
  const fromB = await serverB.app.inject({ method: "GET", url: relative(downloadUrl) })
  assert.equal(fromB.statusCode, 200, fromB.body)
  assert.deepEqual(fromB.rawPayload, archive)
})
