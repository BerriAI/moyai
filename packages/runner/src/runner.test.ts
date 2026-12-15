import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, readFile, rm, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gatewayMcpServers } from "./acp-bridge.js"
import { ActivityTracker, StaleWriterError } from "./activity.js"
import { createWorkspaceBundle, downloadBundle, extractWorkspaceBundle, uploadBundle } from "./workspace.js"
import { createRunnerApp } from "./index.js"

describe("@moyai/runner", () => {
  it("offers the delegated relay only to HTTP-capable ACP adapters", () => {
    const gatewayBaseUrl = "https://moyai.example.test/prefix/api/internal/gateway/v1/"
    const request = { gatewayBaseUrl, gatewayMcpToken: "mcp-credential" }
    const http = { mcpCapabilities: { http: true } }
    assert.deepEqual(gatewayMcpServers({ gatewayBaseUrl }, http), [])
    assert.deepEqual(gatewayMcpServers(request), [])
    assert.deepEqual(gatewayMcpServers(request, { mcpCapabilities: { sse: true } }), [])
    assert.deepEqual(gatewayMcpServers({ ...request, gatewayBaseUrl: "https://gateway.example.test/v1" }, http), [])
    assert.deepEqual(gatewayMcpServers(request, http), [{
      type: "http", name: "litellm", url: "https://moyai.example.test/prefix/api/internal/gateway/mcp",
      headers: [{ name: "Authorization", value: "Bearer mcp-credential" }],
    }])
  })

  it("fences stale writer epochs and blocks release during active turns", () => {
    const tracker = new ActivityTracker()
    tracker.assertEpoch("sess-1", 2)
    assert.throws(() => tracker.assertEpoch("sess-1", 1), StaleWriterError)
    assert.throws(() => tracker.assertEpoch("sess-2", 3), StaleWriterError)

    tracker.startRun("run-1")
    assert.equal(tracker.getActivity().canRelease, false)
    assert.equal(tracker.getActivity().activeTurns, 1)

    tracker.finishRun("run-1")
    assert.equal(tracker.getActivity().canRelease, true)
  })

  it("excludes secret files when bundling and restoring workspaces", async () => {
    const srcDir = await mkdtemp(join(tmpdir(), "moyai-ws-src-"))
    const dstDir = await mkdtemp(join(tmpdir(), "moyai-ws-dst-"))
    try {
      await writeFile(join(srcDir, "index.ts"), "export const ok = true\n")
      await writeFile(join(srcDir, ".env"), "SECRET_VALUE=should_not_persist\n")
      await writeFile(join(srcDir, "private.key"), "not-persisted\n")

      const bundle = await createWorkspaceBundle(srcDir)
      await extractWorkspaceBundle(dstDir, bundle)

      const content = await readFile(join(dstDir, "index.ts"), "utf8")
      assert.equal(content, "export const ok = true\n")
      await assert.rejects(() => access(join(dstDir, ".env")))
      await assert.rejects(() => access(join(dstDir, "private.key")))
    } finally {
      await rm(srcDir, { recursive: true, force: true })
      await rm(dstDir, { recursive: true, force: true })
    }
  })

  it("rejects cloud metadata and link-local checkpoint URLs", async () => {
    await assert.rejects(
      () => uploadBundle("http://169.254.169.254/latest/meta-data/", Buffer.from("x")),
      /Disallowed checkpoint host/,
    )
    await assert.rejects(
      () => downloadBundle("http://metadata.google.internal/computeMetadata/v1/"),
      /Disallowed checkpoint host/,
    )
  })

  it("serves health and activity endpoints", async () => {
    const app = createRunnerApp()
    const res = await app.inject({ method: "GET", url: "/health" })
    assert.equal(res.statusCode, 200)
    const body = res.json()
    assert.equal(body.status, "ok")
    assert.equal(body.activity.canRelease, true)
    await app.close()
  })
})
