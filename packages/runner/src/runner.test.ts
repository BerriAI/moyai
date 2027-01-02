import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { existsSync, ReadStream } from "node:fs"
import { chmod, copyFile, mkdir, mkdtemp, writeFile, readdir, readFile, rename, rm, access, stat, symlink } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { Readable } from "node:stream"
import { setImmediate as yieldToEventLoop, setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import {
  CHECKPOINT_TRANSFER_TIMEOUT_MS, CHECKPOINT_UPLOAD_TIMEOUT_MS,
  DEFAULT_HARNESSES, RUNNER_BOOT_ID_HEADER, RUNNER_SANDBOX_ID_HEADER, RUNNER_SCOPED_TURN_CONTENT_TYPE, RUNNER_TURN_SCOPE_HEADER,
  RunnerTurnRequestSchema, type RunnerStreamEvent,
} from "@moyai/shared"
import { AcpBridge, gatewayMcpServers, turnMcpServers } from "./acp-bridge.js"
import { MOYAI_PRODUCT_PROMPT } from "./product-prompt.js"
import { ActivityTracker, StaleWriterError } from "./activity.js"
import { CheckpointObjectMissing, checkpointOmissionsNotice, checkpointOrigins, checkpointUploadDispatcher, clearWorkspace, createWorkspaceBundle, downloadBundle, extractWorkspaceBundle, extractWorkspaceStream, restoreNativeState, streamBundle, uploadBundle } from "./workspace.js"
import { createRunnerApp, type ComputerHandle } from "./index.js"

const bundleAndExtract = (source: string, target: string, extraPaths: string[] = []) =>
  createWorkspaceBundle(source, extraPaths, bundle => extractWorkspaceBundle(target, bundle))

describe("@moyai/runner", () => {
  it("omits only declared, lockfile-backed disposable outputs and records regeneration", async t => {
    const source = await mkdtemp(join(tmpdir(), "moyai-disposable-"))
    const target = source + "-restored"
    t.after(async () => {
      await rm(source, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    })
    const entries = {
      ".moyai/disposable-outputs.json": JSON.stringify({ uv: ["python", "no-lock", "tracked"], cargo: ["rust", "non-rust"] }),
      "python/uv.lock": "lock",
      "python/pyproject.toml": "[project]",
      "python/.venv/generated": "disposable",
      "no-lock/pyproject.toml": "[project]",
      "no-lock/.venv/user-file": "keep",
      "undeclared/uv.lock": "lock",
      "undeclared/pyproject.toml": "[project]",
      "undeclared/.venv/user-file": "keep",
      "tracked/uv.lock": "lock",
      "tracked/pyproject.toml": "[project]",
      "tracked/.venv/user-file": "keep",
      "rust/Cargo.lock": "lock",
      "rust/Cargo.toml": "[package]",
      "rust/target/generated": "disposable",
      "non-rust/Cargo.toml": "[package]",
      "non-rust/target/user-file": "keep",
    }
    for (const [file, content] of Object.entries(entries)) {
      await mkdir(dirname(join(source, file)), { recursive: true })
      await writeFile(join(source, file), content)
    }
    execFileSync("git", ["init", "-q", source])
    execFileSync("git", ["-C", source, "add", "tracked/.venv/user-file"])
    await bundleAndExtract(source, target)
    for (const file of ["python/.venv", "rust/target"]) {
      await assert.rejects(access(join(target, file)), { code: "ENOENT" })
      await access(join(source, file))
    }
    for (const file of ["no-lock/.venv/user-file", "undeclared/.venv/user-file", "tracked/.venv/user-file", "non-rust/target/user-file"]) {
      assert.equal(await readFile(join(target, file), "utf8"), "keep")
    }
    const notice = await checkpointOmissionsNotice(target)
    assert.ok(notice)
    assert.match(notice, /python\/\.venv.*uv sync --frozen/)
    assert.match(notice, /rust\/target.*cargo build --locked/)
    assert.doesNotMatch(notice, /no-lock|undeclared|tracked|non-rust/)
  })

  it("keeps disposable candidates containing tracked files or a nested checkout", async t => {
    const source = await mkdtemp(join(tmpdir(), "moyai-disposable-nested-"))
    const target = source + "-restored"
    t.after(async () => {
      await rm(source, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    })
    const project = "repositories/team/app"
    const entries = {
      ".moyai/disposable-outputs.json": JSON.stringify({ uv: [project], cargo: [project] }),
      [`${project}/uv.lock`]: "lock",
      [`${project}/pyproject.toml`]: "[project]",
      [`${project}/.venv/user-file`]: "tracked",
      [`${project}/Cargo.lock`]: "lock",
      [`${project}/Cargo.toml`]: "[package]",
      [`${project}/target/checkout/user-file`]: "nested",
    }
    for (const [file, content] of Object.entries(entries)) {
      await mkdir(dirname(join(source, file)), { recursive: true })
      await writeFile(join(source, file), content)
    }
    execFileSync("git", ["init", "-q", join(source, project)])
    execFileSync("git", ["-C", join(source, project), "add", ".venv/user-file"])
    execFileSync("git", ["init", "-q", join(source, project, "target/checkout")])
    await bundleAndExtract(source, target)
    assert.equal(await readFile(join(target, project, ".venv/user-file"), "utf8"), "tracked")
    assert.equal(await readFile(join(target, project, "target/checkout/user-file"), "utf8"), "nested")
    assert.equal(await checkpointOmissionsNotice(target), undefined)
  })

  it("refreshes a restored omission notice when the eligible output set changes", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-disposable-repeat-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const source = join(root, "source")
    const restored = join(root, "restored")
    const target = join(root, "target")
    for (const project of ["first", "second"]) {
      await mkdir(join(source, project, ".venv"), { recursive: true })
      await writeFile(join(source, project, "uv.lock"), "lock")
      await writeFile(join(source, project, "pyproject.toml"), "[project]")
      await writeFile(join(source, project, ".venv/generated"), "disposable")
    }
    const declaration = ".moyai/disposable-outputs.json"
    await mkdir(join(source, ".moyai"))
    await writeFile(join(source, declaration), JSON.stringify({ uv: ["first"] }))
    await bundleAndExtract(source, restored)
    await writeFile(join(restored, declaration), JSON.stringify({ uv: ["second", "first"] }))
    await bundleAndExtract(restored, target)
    for (const project of ["first", "second"]) {
      await assert.rejects(access(join(target, project, ".venv")), { code: "ENOENT" })
      assert.match(await checkpointOmissionsNotice(target) ?? "", new RegExp(`${project}/\\.venv`))
    }
    assert.doesNotMatch(await checkpointOmissionsNotice(restored) ?? "", /second/)
    await access(join(restored, "second/.venv/generated"))
  })

  it("identifies each runner boot and fences a checkpoint using a previous runner's scope", async t => {
    const first = createRunnerApp()
    const second = createRunnerApp()
    t.after(async () => { await first.close(); await second.close() })
    const { bootId, turnAdmissionScope } = (await first.inject("/activity")).json()
    assert.match(bootId, /^[\da-f-]{36}$/i)
    assert.equal((await first.inject("/health")).json().activity.bootId, bootId)
    assert.notEqual((await second.inject("/activity")).json().bootId, bootId)
    const response = await second.inject({
      method: "POST", url: "/checkpoint", headers: { [RUNNER_TURN_SCOPE_HEADER]: turnAdmissionScope },
      payload: { sessionId: "session", writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint" },
    })
    assert.equal(response.statusCode, 409)
    assert.equal(response.json().code, "STALE_WRITER")
  })

  it("rejects workspace requests addressed to a different OpenSandbox before handling them", async t => {
    const sandboxId = randomUUID()
    const previous = { sandboxId: process.env.OPENSANDBOX_ID, fence: process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID }
    process.env.OPENSANDBOX_ID = sandboxId
    process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID = "true"
    const app = createRunnerApp({ computer: true })
    t.after(async () => {
      await app.close()
      if (previous.sandboxId === undefined) delete process.env.OPENSANDBOX_ID
      else process.env.OPENSANDBOX_ID = previous.sandboxId
      if (previous.fence === undefined) delete process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID
      else process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID = previous.fence
    })
    for (const target of [undefined, randomUUID()]) {
      const result = await app.inject({
        method: "GET", url: "/activity",
        headers: target ? { [RUNNER_SANDBOX_ID_HEADER]: target } : {},
      })
      assert.equal(result.statusCode, 409)
      assert.equal(result.json().code, "STALE_WRITER")
    }
    for (const target of [undefined, randomUUID()]) {
      const result = await app.inject({
        method: "POST", url: "/checkpoint",
        headers: target ? { [RUNNER_SANDBOX_ID_HEADER]: target } : {},
        payload: { sessionId: "another-session", writerEpoch: 1, uploadUrl: "http://127.0.0.1:1/checkpoint" },
      })
      assert.equal(result.statusCode, 409)
      assert.equal(result.json().code, "STALE_WRITER")
    }
    const result = await app.inject({
      method: "GET", url: "/activity", headers: { [RUNNER_SANDBOX_ID_HEADER]: sandboxId },
    })
    assert.equal(result.statusCode, 200)
    assert.equal(result.json().sessionId, null)
    assert.equal(result.json().sandboxId, sandboxId)
    const push = await app.inject({
      method: "POST", url: "/git/push", headers: { [RUNNER_SANDBOX_ID_HEADER]: randomUUID() }, payload: {},
    })
    assert.equal(push.statusCode, 409)
    assert.equal(push.json().code, "STALE_WRITER")
    assert.equal(push.json().reason, "sandbox_mismatch")
    for (const url of ["/background-wait/mcp", "/computer/mcp", "/images/mcp", "/skills/mcp", "/slack-files/mcp"]) {
      const local = await app.inject({ method: "POST", url, payload: {}, remoteAddress: "::1" })
      assert.equal(local.statusCode, 403, url)
      const remote = await app.inject({ method: "POST", url, payload: {}, remoteAddress: "192.0.2.1" })
      assert.equal(remote.statusCode, 409, url)
      assert.equal(remote.json().code, "STALE_WRITER", url)
    }
  })

  it("allows a headerless server during a staged rollout without accepting a wrong sandbox ID", async t => {
    const sandboxId = randomUUID()
    const previousId = process.env.OPENSANDBOX_ID
    const previousFence = process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID
    process.env.OPENSANDBOX_ID = sandboxId
    process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID = "false"
    t.after(() => {
      if (previousId === undefined) delete process.env.OPENSANDBOX_ID
      else process.env.OPENSANDBOX_ID = previousId
      if (previousFence === undefined) delete process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID
      else process.env.MOYAI_RUNNER_REQUIRE_SANDBOX_ID = previousFence
    })
    const app = createRunnerApp()
    t.after(() => app.close())

    assert.equal((await app.inject("/activity")).statusCode, 200)
    for (const [target, status] of [[randomUUID(), 409], [sandboxId, 200]] as const) {
      const response = await app.inject({ url: "/activity", headers: { [RUNNER_SANDBOX_ID_HEADER]: target } })
      assert.equal(response.statusCode, status)
    }
  })

  it("distinguishes a missing checkpoint object from other HTTP download failures", async t => {
    const responses: Record<string, [number, string]> = {
      "/relay": [404, '{"error":"Checkpoint not found"}'],
      "/s3": [404, "<Error><Code>NoSuchKey</Code></Error>"],
      "/unrouted": [404, '{"error":"Not found"}'],
      "/busy": [503, '{"error":"Checkpoint not found"}'],
      "/denied": [401, '{"error":"Unauthorized"}'],
    }
    const requests: string[] = []
    const server = createServer((req, res) => {
      requests.push(req.url!)
      const [status, body] = responses[req.url!]!
      res.writeHead(status).end(body)
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const allowed = checkpointOrigins([url])
    const retry = { attempts: 3, baseDelayMs: 1, maxDelayMs: 2 }
    const download = (path: string) => downloadBundle(url + path, allowed, async () => {}, undefined, retry)
    await assert.rejects(download("/relay"), CheckpointObjectMissing)
    await assert.rejects(download("/s3"), CheckpointObjectMissing)
    const stream = (path: string) => streamBundle(url + path, allowed, async () => assert.fail("must not start restore"), undefined, retry)
    await assert.rejects(stream("/relay"), CheckpointObjectMissing)
    await assert.rejects(stream("/s3"), CheckpointObjectMissing)
    for (const path of ["/unrouted", "/busy", "/denied"]) {
      await assert.rejects(download(path), new RegExp(`Checkpoint download failed \\(${responses[path][0]}\\)`))
      await assert.rejects(stream(path), new RegExp(`Checkpoint download failed \\(${responses[path][0]}\\)`))
    }
    // Missing objects and client errors fail on the first response; only transient
    // statuses (the 503) are retried, and the retry is bounded by the policy.
    assert.equal(requests.filter(path => path === "/relay").length, 2)
    assert.equal(requests.filter(path => path === "/unrouted").length, 2)
    assert.equal(requests.filter(path => path === "/denied").length, 2)
    assert.equal(requests.filter(path => path === "/busy").length, 2 * retry.attempts)
  })

  it("retries a transient checkpoint download failure without re-acquiring the sandbox, bounded by the policy", async t => {
    // The production failure from trace 394fcbfa27573acef2de21d9354afbc1: the relay's
    // database connection timed out and the GET answered 500 once, failing the run.
    const transientBody = '{"error":"Connection terminated due to connection timeout"}'
    const root = await mkdtemp(join(tmpdir(), "moyai-retry-restore-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const source = join(root, "source")
    const workspace = join(root, "workspace")
    await mkdir(source)
    await mkdir(workspace)
    await writeFile(join(source, "work.txt"), "restored work")
    execFileSync("tar", ["-czf", join(root, "checkpoint.tar.gz"), "-C", source, "work.txt"])
    const checkpoint = await readFile(join(root, "checkpoint.tar.gz"))
    let failures = 2
    let served = 0
    const server = createServer((_req, res) => {
      if (failures-- > 0) {
        res.writeHead(500).end(transientBody)
        return
      }
      served++
      res.writeHead(200, { "content-length": checkpoint.length }).end(checkpoint)
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const retry = { attempts: 4, baseDelayMs: 1, maxDelayMs: 2 }
    const restored = await streamBundle(origin, checkpointOrigins([origin]),
      body => extractWorkspaceStream(workspace, body), undefined, retry)
    assert.equal(restored.bytes, checkpoint.length)
    assert.equal(served, 1)
    assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")

    // A persistent failure still fails the download after the bounded attempts run out.
    failures = Infinity
    served = 0
    await assert.rejects(
      streamBundle(origin, checkpointOrigins([origin]), async () => assert.fail("must not start restore"), undefined, retry),
      new RegExp("Checkpoint download failed \\(500\\): .*connection timeout"))
    assert.equal(served, 0)
  })

  it("retries dropped connections and interrupted error bodies, and stops retrying on abort", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-network-retry-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const source = join(root, "source")
    await mkdir(source)
    await writeFile(join(source, "work.txt"), "restored work")
    execFileSync("tar", ["-czf", join(root, "checkpoint.tar.gz"), "-C", source, "work.txt"])
    const checkpoint = await readFile(join(root, "checkpoint.tar.gz"))
    const modes = ["drop", "truncated-500", "ok"]
    let requests = 0
    const server = createServer((req, res) => {
      const mode = modes[requests++] ?? "500"
      if (mode === "drop") {
        req.socket.destroy()
      } else if (mode === "truncated-500") {
        // The relay answered 500 but the connection dropped mid error body.
        res.writeHead(500, { "content-length": 60 })
        res.write('{"error":')
        setTimeout(() => res.destroy(), 10)
      } else if (mode === "ok") {
        res.writeHead(200, { "content-length": checkpoint.length }).end(checkpoint)
      } else {
        res.writeHead(500).end('{"error":"persistent"}')
      }
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    }))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const allowed = checkpointOrigins([origin])
    const retry = { attempts: 4, baseDelayMs: 1, maxDelayMs: 2 }
    const workspace = join(root, "workspace")
    await mkdir(workspace)
    const restored = await streamBundle(origin, allowed, body => extractWorkspaceStream(workspace, body), undefined, retry)
    assert.equal(restored.bytes, checkpoint.length)
    assert.equal(requests, 3)
    assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")

    // An abort during the backoff between attempts stops the retry loop immediately.
    const controller = new AbortController()
    const slow = { attempts: 4, baseDelayMs: 60_000, maxDelayMs: 60_000 }
    const pending = assert.rejects(
      streamBundle(origin, allowed, async () => assert.fail("must not start restore"), controller.signal, slow),
      { name: "AbortError" })
    await delay(50)
    const requestsBeforeAbort = requests
    controller.abort()
    await pending
    assert.equal(requests, requestsBeforeAbort)
  })

  describe("streaming workspace restore", () => {
    const nativeEntry = ".moyai-private-native-state-v1"
    const fixture = async (t: Cleanup) => {
      const root = await mkdtemp(join(tmpdir(), "moyai-stream-restore-"))
      t.after(() => rm(root, { recursive: true, force: true }))
      const source = join(root, "source")
      const workspace = join(root, "workspace")
      const path = join(root, "checkpoint.tar.gz")
      await mkdir(source)
      await mkdir(workspace)
      await writeFile(join(source, "work.txt"), "restored work")
      return { source, workspace, path, archive: (...names: string[]) => execFileSync("tar", ["-czf", path, "-C", source, "work.txt", ...names]) }
    }

    it("excludes package-manager caches from checkpoints", async t => {
      const { source, workspace } = await fixture(t)
      await mkdir(join(source, ".npm", "_cacache"), { recursive: true })
      await writeFile(join(source, ".npm", "_cacache", "blob"), "cached tarball")
      await mkdir(join(source, ".cache", "uv"), { recursive: true })
      await writeFile(join(source, ".cache", "uv", "wheel"), "cached wheel")
      await writeFile(join(source, ".cache", "notes.txt"), "keep me")
      await createWorkspaceBundle(source, [], async bundle => {
        await extractWorkspaceBundle(workspace, bundle)
        assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
        assert.equal(await readFile(join(workspace, ".cache", "notes.txt"), "utf8"), "keep me")
        assert.equal(existsSync(join(workspace, ".npm", "_cacache")), false)
        assert.equal(existsSync(join(workspace, ".cache", "uv")), false)
      })
    })

    it("round-trips the default zstd checkpoint with magic bytes split across stream chunks", async t => {
      try {
        execFileSync("zstd", ["--version"], { stdio: "ignore" })
      } catch {
        return t.skip("zstd is unavailable")
      }
      const { source, workspace } = await fixture(t)
      const key = randomBytes(32).toString("base64url")
      await createWorkspaceBundle(source, [], async bundle => {
        const bytes = await readFile(bundle.path)
        assert.equal(bytes.subarray(0, 4).toString("hex"), "28b52ffd")
        const input = Readable.from([bytes.subarray(0, 1), bytes.subarray(1, 3), bytes.subarray(3)])
        const result = await extractWorkspaceStream(workspace, input, key)
        assert.equal(result.bytes, bundle.bytes)
        assert.equal(result.codec, "zstd")
        assert.equal(result.nativeRestored, false)
        assert.equal(await restoreNativeState(bundle, key), false)
        assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
        await clearWorkspace(workspace)
        await extractWorkspaceBundle(workspace, bundle)
        assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
      })
    })

    it("reads legacy gzip checkpoints from a stream and from a file", async t => {
      const { workspace, path, archive } = await fixture(t)
      archive()
      const bytes = await readFile(path)
      const result = await extractWorkspaceStream(workspace, Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]))
      assert.equal(result.bytes, bytes.length)
      assert.equal(result.codec, "gzip")
      assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
      await clearWorkspace(workspace)
      await extractWorkspaceBundle(workspace, { path, bytes: bytes.length })
      assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
    })

    it("reads a checkpoint from a web stream that preserves plain Uint8Array chunks", async t => {
      const { workspace, path, archive } = await fixture(t)
      archive()
      const checkpoint = await readFile(path)
      const bytes = new Uint8Array(checkpoint.buffer, checkpoint.byteOffset, checkpoint.byteLength)
      const stream = Readable.fromWeb(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 2))
          controller.enqueue(bytes.subarray(2))
          controller.close()
        },
      }), { objectMode: true })
      const result = await extractWorkspaceStream(workspace, stream)
      assert.equal(result.bytes, bytes.length)
      assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
    })

    it("reads the first native-state member in a large zstd checkpoint", async t => {
      try {
        execFileSync("zstd", ["--version"], { stdio: "ignore" })
      } catch {
        return t.skip("zstd is unavailable")
      }
      const { source, path } = await fixture(t)
      await writeFile(join(source, nativeEntry), randomBytes(64))
      await writeFile(join(source, "large.bin"), randomBytes(3 * 1024 * 1024))
      execFileSync("tar", ["-I", "zstd -1 -T0", "-cf", path, "-C", source, nativeEntry, "large.bin"])
      const { size: bytes } = await stat(path)
      assert.ok(bytes > 2 * 1024 * 1024)
      assert.equal(await restoreNativeState({ path, bytes }, randomBytes(32).toString("base64url")), false)
    })

    for (const [codec, args] of [["gzip", ["-z"]], ["zstd", ["-I", "zstd -1"]]] as const) {
      it(`restores padded ${codec} checkpoints and rejects ones cut off mid-archive`, { timeout: 30_000 }, async t => {
        if (codec === "zstd") try {
          execFileSync("zstd", ["--version"], { stdio: "ignore" })
        } catch {
          return t.skip("zstd is unavailable")
        }
        const { source, workspace, path } = await fixture(t)
        const large = randomBytes(3 * 1024 * 1024)
        await writeFile(join(source, "large.bin"), large)
        // A 4 MiB record leaves padding behind the end-of-archive marker for tar to drain.
        execFileSync("tar", [...args, "-b", "8192", "-cf", path, "-C", source, "large.bin", "work.txt"])
        const checkpoint = await readFile(path)
        const result = await extractWorkspaceStream(workspace, Readable.from([checkpoint]))
        assert.equal(result.codec, codec)
        assert.ok((await readFile(join(workspace, "large.bin"))).equals(large))
        await clearWorkspace(workspace)
        await assert.rejects(extractWorkspaceStream(workspace, Readable.from([checkpoint.subarray(0, checkpoint.length / 2)])))

        await clearWorkspace(workspace)
        const controller = new AbortController()
        const stalled = new Readable({ read() {} })
        stalled.push(checkpoint.subarray(0, checkpoint.length / 2))
        const aborted = assert.rejects(extractWorkspaceStream(workspace, stalled, undefined, controller.signal), { name: "AbortError" })
        try {
          while (!(await readdir(workspace)).includes("large.bin")) await delay(5, undefined, { signal: t.signal })
        } finally {
          controller.abort()
        }
        await aborted
      })
    }

    for (const [phase, script, ended] of [
      ["mid-archive", ': > "$0.ready"; exec sleep 60', false],
      ["after the last byte", 'cat >/dev/null; : > "$0.ready"; exec sleep 60', true],
    ] as const) {
      it(`stops the whole extraction pipeline when aborted ${phase}`, { timeout: 10_000 }, async t => {
        const { workspace } = await fixture(t)
        const bin = await mkdtemp(join(tmpdir(), "moyai-stuck-gzip-"))
        const path = process.env.PATH
        process.env.PATH = `${bin}:${path}`
        t.after(async () => {
          process.env.PATH = path
          await rm(bin, { recursive: true, force: true })
        })
        await writeFile(join(bin, "gzip"), `#!/bin/sh\n${script}\n`, { mode: 0o755 })

        const controller = new AbortController()
        const input = new Readable({ read() {} })
        input.push(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))
        if (ended) input.push(null)
        const aborted = assert.rejects(extractWorkspaceStream(workspace, input, undefined, controller.signal), { name: "AbortError" })
        try {
          while (!(await readdir(bin)).includes("gzip.ready")) await delay(5, undefined, { signal: t.signal })
        } finally {
          controller.abort()
        }
        await aborted
      })
    }

    it("rejects instead of hanging when tar dies before the decompressor finishes", { timeout: 10_000 }, async t => {
      const { source, workspace, path } = await fixture(t)
      await writeFile(join(source, "large.bin"), randomBytes(3 * 1024 * 1024))
      execFileSync("tar", ["-z", "-cf", path, "-C", source, "large.bin"])
      const bin = await mkdtemp(join(tmpdir(), "moyai-broken-tar-"))
      const searchPath = process.env.PATH
      process.env.PATH = `${bin}:${searchPath}`
      t.after(async () => {
        process.env.PATH = searchPath
        await rm(bin, { recursive: true, force: true })
      })
      await writeFile(join(bin, "tar"), "#!/bin/sh\necho broken-tar >&2\nexit 2\n", { mode: 0o755 })

      await assert.rejects(extractWorkspaceStream(workspace, Readable.from([await readFile(path)])), /broken-tar|EPIPE/)
    })

    it("rejects an empty or truncated checkpoint stream", async t => {
      const { workspace } = await fixture(t)
      await assert.rejects(extractWorkspaceStream(workspace, Readable.from([])))
      await assert.rejects(extractWorkspaceStream(workspace, Readable.from([Buffer.from([0x28, 0xb5])])))
    })

    it("aborts while waiting for the archive signature", { timeout: 5_000 }, async t => {
      const { workspace } = await fixture(t)
      const controller = new AbortController()
      const input = new Readable({ read() { this.push(Buffer.from([0x28])); controller.abort() } })
      await assert.rejects(extractWorkspaceStream(workspace, input, undefined, controller.signal), { name: "AbortError" })
      assert.equal(input.destroyed, true)
    })

    it("starts extraction before an HTTP download finishes and counts bytes without exposing native state", async t => {
      const { source, workspace, path, archive } = await fixture(t)
      await writeFile(join(source, nativeEntry), randomBytes(64))
      archive(nativeEntry)
      const checkpoint = await readFile(path)
      let sendBody: () => void = () => assert.fail("missing HTTP response")
      const server = createServer((_req, res) => {
        res.writeHead(200, { "content-length": checkpoint.length }).flushHeaders()
        sendBody = () => { res.end(checkpoint) }
      })
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      const signal = AbortSignal.timeout(5_000)
      const restored = await streamBundle(origin, checkpointOrigins([origin]), (body, timing) => {
        sendBody()
        return extractWorkspaceStream(workspace, body, undefined, signal, timing)
      }, signal)
      assert.equal(restored.bytes, checkpoint.length)
      assert.equal(restored.codec, "gzip")
      assert.equal(restored.nativeRestored, false)
      assert.ok(restored.extractMs >= 0)
      assert.equal(restored.nativeMs, 0)
      assert.ok(restored.responseHeadersMs > 0)
      assert.ok(restored.firstByteMs >= restored.responseHeadersMs)
      assert.ok(restored.streamReadWaitMs > 0)
      assert.ok(restored.tarWriteWaitMs >= 0)
      assert.ok(restored.tarFinalizeMs >= 0)
      assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
      assert.deepEqual(await readdir(workspace), ["work.txt"])
    })

    it("closes an unread HTTP restore stream when the download is aborted", { timeout: 5_000 }, async t => {
      const server = createServer((_req, res) => {
        res.writeHead(200).write("checkpoint")
      })
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }))
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      const controller = new AbortController()
      await assert.rejects(streamBundle(origin, checkpointOrigins([origin]), async (body, timing) => {
        assert.ok(timing)
        while (timing.firstByteMs === 0) await delay(1, undefined, { signal: t.signal })
        const closed = new Promise<void>(resolve => body.once("close", resolve))
        controller.abort()
        await closed
        assert.equal(body.readableDidRead, false)
        assert.equal(body.errored?.name, "AbortError")
      }, controller.signal), { name: "AbortError" })
    })

    it("rejects an HTTP restore aborted during workspace cleanup", { timeout: 5_000 }, async t => {
      const { workspace } = await fixture(t)
      await writeFile(join(workspace, "stale.txt"), "stale")
      const server = createServer((_req, res) => {
        res.writeHead(200).flushHeaders()
      })
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      }))
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
      const controller = new AbortController()
      await assert.rejects(streamBundle(origin, checkpointOrigins([origin]), async body => {
        await clearWorkspace(workspace, async (path, options) => {
          const closed = new Promise<void>(resolve => body.once("close", resolve))
          controller.abort()
          await closed
          await rm(path, options)
        })
        return extractWorkspaceStream(workspace, body, undefined, controller.signal)
      }, controller.signal), { name: "AbortError" })
      assert.deepEqual(await readdir(workspace), [])
    })

    it("handles absent or unauthenticated native state and cleans up the reserved entry", async t => {
      const { source, workspace, path, archive } = await fixture(t)
      const url = pathToFileURL(path).href
      const key = randomBytes(32).toString("base64url")
      const restore = () => streamBundle(url, new Set(), body => extractWorkspaceStream(workspace, body, key))
      await assert.rejects(restore(), CheckpointObjectMissing)
      archive()
      assert.equal((await restore()).nativeRestored, false)
      await clearWorkspace(workspace)
      await writeFile(join(source, nativeEntry), randomBytes(64))
      archive(nativeEntry)
      const restored = await restore()
      assert.equal(restored.nativeRestored, false)
      assert.ok(restored.nativeMs >= 0)
      assert.deepEqual(await readdir(workspace), ["work.txt"])
    })

    it("rejects and removes a symlink at the native state path without following it", async t => {
      const { source, workspace, path, archive } = await fixture(t)
      await symlink("work.txt", join(source, nativeEntry))
      archive(nativeEntry)
      const key = randomBytes(32).toString("base64url")
      await assert.rejects(streamBundle(pathToFileURL(path).href, new Set(), body => extractWorkspaceStream(workspace, body, key)),
        { message: "Checkpoint native state is not a regular file." })
      assert.deepEqual(await readdir(workspace), ["work.txt"])
      assert.equal(await readFile(join(workspace, "work.txt"), "utf8"), "restored work")
    })
  })

  it("does not publish a native session ID before initial model configuration succeeds", async t => {
    const workspace = await mkdtemp(join(tmpdir(), "moyai-acp-setup-"))
    const originalPath = process.env.PATH
    t.after(async () => {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      await rm(workspace, { recursive: true, force: true })
    })
    await writeFile(join(workspace, "moyai-custom-acp"), `#!${process.execPath}
const { createInterface } = require("node:readline")
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line)
  const response = { jsonrpc: "2.0", id }
  if (method === "initialize") response.result = { protocolVersion: 1 }
  else if (method === "session/new") response.result = {
    sessionId: "not-initialized",
    configOptions: [{
      id: "model", name: "Model", category: "model", type: "select",
      currentValue: "default", options: [{ value: "chosen", name: "Chosen" }]
    }]
  }
  else if (method === "session/set_config_option") {
    response.error = { code: -32603, message: "Could not set the model" }
  }
  else response.error = { code: -32601, message: "Unexpected ACP method" }
  process.stdout.write(JSON.stringify(response) + "\\n")
})
`, { mode: 0o700 })
    process.env.PATH = [workspace, originalPath].filter(Boolean).join(delimiter)
    const request = RunnerTurnRequestSchema.parse({
      sessionId: "session", runId: "run", writerEpoch: 1, prompt: "Start a turn", modelId: "chosen",
      harness: DEFAULT_HARNESSES.find(h => h.id === "custom"), gatewayBaseUrl: "https://gateway.example",
      gatewayApiKey: "",
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
    })
    const events: RunnerStreamEvent[] = []
    await assert.rejects(
      new AcpBridge().runTurn(request, workspace, AbortSignal.timeout(3000), event => events.push(event)),
      /Could not set the model/,
    )
    assert.deepEqual(events.filter(event => event.type === "native_session"), [])
  })

  it("offers the delegated relay only to HTTP-capable ACP adapters", () => {
    const gatewayBaseUrl = "https://moyai.example.test/prefix/api/internal/gateway/v1/"
    const request = { gatewayBaseUrl, gatewayMcpToken: "mcp-credential" }
    const http = { mcpCapabilities: { http: true } }
    assert.deepEqual(gatewayMcpServers({ gatewayBaseUrl }, http), [])
    assert.deepEqual(gatewayMcpServers(request), [])
    assert.deepEqual(gatewayMcpServers(request, { mcpCapabilities: { sse: true } }), [])
    assert.deepEqual(gatewayMcpServers({ ...request, gatewayBaseUrl: "https://gateway.example.test/v1" }, http), [])
    assert.deepEqual(gatewayMcpServers({ ...request, adminMcp: true }, http).map(server => server.name), ["litellm", "litellm_admin"])
    assert.deepEqual(gatewayMcpServers({ ...request, adminMcp: true }, http)[1], {
      type: "http", name: "litellm_admin", url: "https://moyai.example.test/prefix/api/internal/gateway/admin/mcp",
      headers: [{ name: "Authorization", value: "Bearer mcp-credential" }],
    })
    assert.deepEqual(gatewayMcpServers(request, http), [{
      type: "http", name: "litellm", url: "https://moyai.example.test/prefix/api/internal/gateway/mcp",
      headers: [{ name: "Authorization", value: "Bearer mcp-credential" }],
    }])
  })

  it("allows internal delegation MCP even when MOYAI_ALLOWED_GATEWAY_HOSTS is set", () => {
    const previous = process.env.MOYAI_ALLOWED_GATEWAY_HOSTS
    process.env.MOYAI_ALLOWED_GATEWAY_HOSTS = "gateway.example.test"
    try {
      const http = { mcpCapabilities: { http: true } }
      const servers = turnMcpServers({
        gatewayBaseUrl: "https://gateway.example.test/v1",
        delegation: { url: "https://moyai.example.test/api/internal/delegation/run-1", token: "del-tok" },
      }, http)
      assert.deepEqual(servers, [
        { type: "http", name: "moyai", url: "https://moyai.example.test/api/internal/delegation/run-1", headers: [{ name: "Authorization", value: "Bearer del-tok" }] },
      ])
      assert.throws(() => turnMcpServers({
        gatewayBaseUrl: "https://gateway.example.test/v1",
        delegation: { url: "http://169.254.169.254/api/internal/delegation/run-1", token: "del-tok" },
      }, http), /Disallowed gateway host/)
    } finally {
      if (previous === undefined) delete process.env.MOYAI_ALLOWED_GATEWAY_HOSTS
      else process.env.MOYAI_ALLOWED_GATEWAY_HOSTS = previous
    }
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

      await mkdir(join(srcDir, ".codex/.tmp"), { recursive: true })
      await writeFile(join(srcDir, ".codex/.tmp/cache"), "rebuildable")
      await writeFile(join(srcDir, ".codex/history"), "session")
      await mkdir(join(srcDir, ".moyai/memories"), { recursive: true })
      await writeFile(join(srcDir, ".moyai/memories/team.md"), "- Run the bot loop on PRs\n")
      await writeFile(join(srcDir, ".moyai/repositories.json"), "{}\n")

      await bundleAndExtract(srcDir, dstDir, [".codex"])

      const content = await readFile(join(dstDir, "index.ts"), "utf8")
      assert.equal(content, "export const ok = true\n")
      assert.equal(await readFile(join(dstDir, ".codex/history"), "utf8"), "session")
      await assert.rejects(() => access(join(dstDir, ".codex/.tmp")))
      await assert.rejects(() => access(join(dstDir, ".moyai/memories")))
      assert.equal(await readFile(join(dstDir, ".moyai/repositories.json"), "utf8"), "{}\n")
      await assert.rejects(() => access(join(dstDir, ".env")))
      await assert.rejects(() => access(join(dstDir, "private.key")))
    } finally {
      await rm(srcDir, { recursive: true, force: true })
      await rm(dstDir, { recursive: true, force: true })
    }
  })

  it("checkpoints a tracked source file alongside unusable Git repositories", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-broken-git-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const repo = join(src, "repo")
    const fixture = join(src, "fixture")
    const corrupt = join(src, "corrupt")
    const restored = join(root, "restored")
    await mkdir(repo, { recursive: true })
    await mkdir(fixture)
    execFileSync("git", ["init", "--quiet", repo])
    await writeFile(join(repo, "github-credentials.ts"), "export const version = 2\n")
    execFileSync("git", ["-C", repo, "add", "--", "github-credentials.ts"])
    await writeFile(join(fixture, ".git"), "gitdir: ../missing-gitdir\n")
    await writeFile(join(fixture, "stored-credentials"), "local-only\n")
    execFileSync("git", ["init", "--quiet", corrupt])
    await writeFile(join(corrupt, ".git", "index"), "invalid index")
    await writeFile(join(corrupt, "stored-credentials"), "local-only\n")

    await bundleAndExtract(src, restored)

    assert.equal(await readFile(join(restored, "repo", "github-credentials.ts"), "utf8"), "export const version = 2\n")
    await assert.rejects(access(join(restored, "fixture", "stored-credentials")), { code: "ENOENT" })
    await assert.rejects(access(join(restored, "corrupt", "stored-credentials")), { code: "ENOENT" })
  })

  it("restores a clean checkout when tracked files match secret patterns", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tracked-secrets-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const repo = join(src, "repositories", "org", "app")
    const restored = join(root, "restored")
    const restoredRepo = join(restored, "repositories", "org", "app")
    const tracked = [
      ".env", ".env.local", ".env.test/fixture.txt", ".netrc", ".npmrc", "certs/ca.pem", "certs/server.key",
      "certs/client.p12", "credentials/loader.py", "src/credentials.json", "src/secrets.json",
      "config/.hidden.key/fixture.txt", "node_modules/vendored/index.js", ".cache/pip/fixture.txt", "index.ts",
    ]
    const untracked = [
      "local.pem", ".env.production", "nested/.npmrc", "credentials/token", "certs/.netrc", "node_modules/installed/index.js",
    ]
    const write = async (name: string, content: string) => {
      await mkdir(dirname(join(repo, name)), { recursive: true })
      await writeFile(join(repo, name), content)
    }
    await mkdir(repo, { recursive: true })
    execFileSync("git", ["init", "--quiet", repo])
    for (const name of tracked) await write(name, "committed\n")
    await symlink("ca.pem", join(repo, "certs", "latest.pem"))
    execFileSync("git", ["-C", repo, "add", "-f", "--all"])
    execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "fixture"])
    for (const name of untracked) await write(name, "local-only\n")

    await bundleAndExtract(src, restored)

    assert.equal(execFileSync("git", ["-C", restoredRepo, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }), "")
    for (const name of untracked) {
      await assert.rejects(access(join(restoredRepo, name)), { code: "ENOENT" }, name)
    }
  })

  it("keeps tracked files but not runtime state or files in excluded checkouts", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tracked-excludes-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const cached = join(src, ".cache", "uv", "checkout")
    const restored = join(root, "restored")
    execFileSync("git", ["init", "--quiet", src])
    execFileSync("git", ["init", "--quiet", cached])
    const excluded = [".codex/.tmp/secret.ts", ".moyai/memories/team.md"]
    for (const name of ["credentials/x.ts", ...excluded, ".cache/uv/checkout/ca.pem"]) {
      await mkdir(dirname(join(src, name)), { recursive: true })
      await writeFile(join(src, name), "fixture\n")
    }
    execFileSync("git", ["-C", src, "add", "-f", "--", "credentials/x.ts", ...excluded])
    execFileSync("git", ["-C", cached, "add", "--", "ca.pem"])

    await bundleAndExtract(src, restored)

    assert.equal(await readFile(join(restored, "credentials/x.ts"), "utf8"), "fixture\n")
    for (const name of [...excluded, ".cache/uv/checkout/ca.pem"]) {
      await assert.rejects(access(join(restored, name)), { code: "ENOENT" }, name)
    }
  })

  it("keeps tracked files in a repository beneath a dotenv-named workspace directory", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-env-ancestor-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const repo = join(src, ".env.local", "repo")
    const restored = join(root, "restored")
    await mkdir(repo, { recursive: true })
    execFileSync("git", ["init", "--quiet", repo])
    await writeFile(join(repo, "github-credentials.ts"), "tracked")
    await writeFile(join(repo, ".env.test"), "tracked")
    await writeFile(join(repo, ".env.production"), "excluded")
    execFileSync("git", ["-C", repo, "add", "-f", "--", "github-credentials.ts", ".env.test"])

    await bundleAndExtract(src, restored)

    assert.equal(await readFile(join(restored, ".env.local", "repo", "github-credentials.ts"), "utf8"), "tracked")
    assert.equal(await readFile(join(restored, ".env.local", "repo", ".env.test"), "utf8"), "tracked")
    await assert.rejects(access(join(restored, ".env.local", "repo", ".env.production")), { code: "ENOENT" })
  })

  it("keeps the Git markers found before an unreadable directory", { skip: process.getuid?.() === 0 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-find-partial-"))
    const src = join(root, "source")
    const repo = join(src, "repo")
    const unreadable = join(src, "unreadable")
    const restored = join(root, "restored")
    t.after(async () => {
      await chmod(unreadable, 0o700)
      await rm(root, { recursive: true, force: true })
    })
    await mkdir(repo, { recursive: true })
    await mkdir(unreadable, { mode: 0o000 })
    execFileSync("git", ["init", "--quiet", repo])
    await writeFile(join(repo, "github-credentials.ts"), "tracked")
    execFileSync("git", ["-C", repo, "add", "--", "github-credentials.ts"])

    await bundleAndExtract(src, restored)

    assert.equal(await readFile(join(restored, "repo", "github-credentials.ts"), "utf8"), "tracked")
  })

  it("round-trips raw non-UTF-8 bytes in tracked repository and source paths", { skip: process.platform !== "linux" }, async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-byte-paths-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const repo = join(src, "repo")
    const restored = join(root, "restored")
    const rawRepo = Buffer.from("repo\xfe", "latin1")
    const rawFile = Buffer.from("/github-credentials\xff.ts", "latin1")
    await mkdir(repo, { recursive: true })
    execFileSync("git", ["init", "--quiet", repo])
    await writeFile(Buffer.concat([Buffer.from(repo), rawFile]), "tracked")
    execFileSync("git", ["-C", repo, "add", "--all"])
    await rename(repo, Buffer.concat([Buffer.from(src + "/"), rawRepo]))

    await bundleAndExtract(src, restored)

    assert.equal(await readFile(Buffer.concat([Buffer.from(restored + "/"), rawRepo, rawFile]), "utf8"), "tracked")
  })

  it("ignores the workspace home Git config when finding tracked files", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-git-config-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const restored = join(root, "restored")
    await mkdir(src)
    execFileSync("git", ["init", "--quiet", src])
    await writeFile(join(src, "github-credentials.ts"), "tracked")
    execFileSync("git", ["-C", src, "add", "--", "github-credentials.ts"])
    await writeFile(join(src, ".gitconfig"), "[invalid\n")
    const home = process.env.HOME
    process.env.HOME = src
    try {
      await bundleAndExtract(src, restored)
    } finally {
      if (home === undefined) delete process.env.HOME
      else process.env.HOME = home
    }
    assert.equal(await readFile(join(restored, "github-credentials.ts"), "utf8"), "tracked")
  })

  it("keeps staged empty files but excludes intent-to-add credential paths", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-intent-to-add-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const restored = join(root, "restored")
    await mkdir(src)
    execFileSync("git", ["init", "--quiet", src])
    await writeFile(join(src, "tracked-credentials.ts"), "")
    execFileSync("git", ["-C", src, "add", "--", "tracked-credentials.ts"])
    await writeFile(join(src, "tracked-credentials.ts"), "unstaged edit")
    await writeFile(join(src, "stored-credentials"), "local-only")
    execFileSync("git", ["-C", src, "add", "-N", "--", "stored-credentials"])

    await bundleAndExtract(src, restored)

    assert.equal(await readFile(join(restored, "tracked-credentials.ts"), "utf8"), "unstaged edit")
    await assert.rejects(access(join(restored, "stored-credentials")), { code: "ENOENT" })
  })

  it("fails the checkpoint if intent-to-add detection fails after reading the index", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-intent-to-add-error-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const bin = join(root, "bin")
    await mkdir(src)
    await mkdir(bin)
    execFileSync("git", ["init", "--quiet", src])
    await writeFile(join(src, "github-credentials.ts"), "tracked")
    execFileSync("git", ["-C", src, "add", "--", "github-credentials.ts"])
    await writeFile(join(bin, "git"), [
      "#!/bin/sh",
      'if [ "$5" = diff ]; then echo "intent-to-add detection failed" >&2; exit 129; fi',
      'PATH=${PATH#*:} exec git "$@"',
    ].join("\n"), { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path ?? ""}`
    try {
      await assert.rejects(createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive")), { code: 129, message: /intent-to-add detection failed/ })
    } finally {
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
  })

  // GNU tar exits with status 1 and warns "file changed as we read it" when a file is
  // modified while being archived; the archive is then not a faithful snapshot. The stub
  // writes garbage to the requested archive on failing create attempts so any code path
  // that consumes a failed attempt's output breaks extraction, and it localizes the
  // warning unless the invocation pinned LC_ALL=C.
  const changedWhileReadTar = (failedAttempts: number | "every", exitCode = 1) => [
    "#!/bin/sh",
    'bin=$(dirname "$0")',
    'if [ "$1" = -czf ] || { [ "$1" = -I ] && [ "${3:-}" = -cf ]; }; then',
    '  out=$2',
    '  if [ "$1" = -I ]; then out=$4; fi',
    '  count=$(($(cat "$bin/attempts" 2>/dev/null || echo 0) + 1))',
    '  echo "$count" > "$bin/attempts"',
    failedAttempts === "every" ? '  if true; then' : `  if [ "$count" -le ${failedAttempts} ]; then`,
    '    echo "unfaithful snapshot, not an archive" > "$out"',
    '    if [ "${LC_ALL:-}" = C ]; then',
    '      echo "tar: ./qa-archive-probe/volatile: file changed as we read it" >&2',
    "    else",
    '      echo "tar: ./qa-archive-probe/volatile: Datei hat sich beim Lesen geändert." >&2',
    "    fi",
    `    exit ${exitCode}`,
    "  fi",
    "fi",
    'PATH=${PATH#*:} exec tar "$@"',
  ].join("\n")

  async function withStubTar<T>(
    t: { after: (fn: () => void | Promise<void>) => void },
    script: string,
    run: () => Promise<T>,
  ): Promise<{ result: T; attempts: number }> {
    const bin = await mkdtemp(join(tmpdir(), "moyai-tar-stub-"))
    await writeFile(join(bin, "tar"), script, { mode: 0o700 })
    const path = process.env.PATH
    process.env.PATH = [bin, path].filter(Boolean).join(delimiter)
    t.after(async () => {
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
      await rm(bin, { recursive: true, force: true })
    })
    const result = await run()
    return { result, attempts: Number((await readFile(join(bin, "attempts"), "utf8")).trim()) }
  }

  const slowTar = (started: string) => [
    "#!/bin/sh",
    'echo 1 > "$(dirname "$0")/attempts"',
    `echo "$$" > "${started}"`,
    "exec sleep 30",
  ].join("\n")

  // The abort rejects as soon as the signal is sent, before the kernel has reaped the process.
  async function assertExits(pid: number) {
    const deadline = performance.now() + 5_000
    while (performance.now() < deadline) {
      try { process.kill(pid, 0) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return
        throw error
      }
      await yieldToEventLoop()
    }
    assert.fail(`Process ${pid} is still running`)
  }

  it("stops an in-flight workspace archive when the archive deadline expires", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-deadline-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const started = join(root, "started")
    const { attempts } = await withStubTar(t, slowTar(started), () => assert.rejects(
      createWorkspaceBundle(root, [], async () => assert.fail("unexpected archive"), performance.now() + 2_000),
      { name: "TimeoutError" },
    ))
    assert.equal(attempts, 1)
    await assertExits(Number(await readFile(started, "utf8")))
  })

  for (const command of ["find", "git"]) {
    it(`cancels workspace discovery while ${command} is running`, async t => {
      const root = await mkdtemp(join(tmpdir(), "moyai-discovery-cancel-"))
      t.after(() => rm(root, { recursive: true, force: true }))
      const src = join(root, "source")
      const bin = join(root, "bin")
      await mkdir(src)
      await mkdir(bin)
      execFileSync("git", ["init", "--quiet", src])
      const started = join(root, "started")
      const controller = new AbortController()
      const reason = new Error("Checkpoint cancelled during discovery")
      await writeFile(join(bin, command), slowTar(started), { mode: 0o700 })
      const path = process.env.PATH
      process.env.PATH = [bin, path].filter(Boolean).join(delimiter)
      try {
        const cancelled = assert.rejects(
          createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive"), undefined, undefined, controller.signal),
          error => error === reason,
        )
        try {
          const deadline = performance.now() + 5_000
          while (!(await access(started).then(() => true, () => false)) && performance.now() < deadline) await delay(10)
          await access(started)
        } finally {
          controller.abort(reason)
          await cancelled
        }
        await assertExits(Number(await readFile(started, "utf8")))
      } finally {
        if (path === undefined) delete process.env.PATH
        else process.env.PATH = path
      }
    })
  }

  it("retries the checkpoint archive when tar reports a file changed as we read it", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-changed-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const restored = join(root, "restored")
    await mkdir(join(src, "qa-archive-probe"), { recursive: true })
    await writeFile(join(src, "qa-archive-probe", "volatile"), "settled contents")
    const { attempts } = await withStubTar(t, changedWhileReadTar(2), () => bundleAndExtract(src, restored))
    assert.equal(attempts, 3)
    assert.equal(await readFile(join(restored, "qa-archive-probe", "volatile"), "utf8"), "settled contents")
  })

  it("fails the checkpoint after bounded retries when a file keeps changing while archived", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-keeps-changing-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    await mkdir(src)
    await writeFile(join(src, "volatile"), "contents")
    const { attempts } = await withStubTar(t, changedWhileReadTar("every"), () =>
      assert.rejects(
        createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive")),
        { code: 1, message: /file changed as we read it/ },
      ))
    assert.equal(attempts, 3)
  })

  it("keeps the tar error when another attempt is unlikely to fit the archive deadline", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-no-retry-time-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    await mkdir(src)
    let now = 1_000
    t.mock.method(performance, "now", () => {
      const current = now
      now += 500
      return current
    })
    const { attempts } = await withStubTar(t, changedWhileReadTar("every"), () =>
      assert.rejects(
        createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive"), 2_000),
        { code: 1, message: /file changed as we read it/ },
      ))
    assert.equal(attempts, 1)
  })

  it("does not start an archive when its deadline has already passed", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-expired-budget-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    t.mock.method(performance, "now", () => 2_000)
    await assert.rejects(createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive"), 1_000),
      { name: "TimeoutError" })
    await assert.rejects(access(src), { code: "ENOENT" })
  })

  it("retries successfully when the archive deadline allows another attempt", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-retry-with-budget-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const restored = join(root, "restored")
    await mkdir(src)
    await writeFile(join(src, "example"), "checkpoint contents")
    t.mock.method(performance, "now", () => 1_000)
    const { attempts } = await withStubTar(t, changedWhileReadTar(1), () =>
      createWorkspaceBundle(src, [], bundle => extractWorkspaceBundle(restored, bundle), 2_000))
    assert.equal(attempts, 2)
    assert.equal(await readFile(join(restored, "example"), "utf8"), "checkpoint contents")
  })

  it("skips a retry when backoff runs past the archive deadline", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-overdue-backoff-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    await mkdir(src)
    let calls = 0
    const now = t.mock.method(performance, "now", () => ++calls <= 3 ? 1_000 : 2_001)
    const { attempts } = await withStubTar(t, changedWhileReadTar(1), () =>
      assert.rejects(
        createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive"), 2_000),
        { code: 1, message: /file changed as we read it/ },
      ))
    assert.equal(now.mock.callCount(), 4)
    assert.equal(attempts, 1)
  })

  // The three stderr lines of the original production failure (Tempo trace
  // aa06f16768f2974c1aa005b0fcdac91d): benign socket-ignored warnings for Hermes's
  // gateway sockets, then the .hermes directory changing while tar dumps its contents.
  // Reproduced verbatim against real GNU tar 1.34 (sockets alone exit 0; the directory
  // change raises exit status to 1).
  const hermesTraceStderr = [
    "tar: ./.hermes/gateway.sock: socket ignored",
    "tar: ./.hermes/state/gateway.loop-tick.243.sock: socket ignored",
    "tar: ./.hermes: file changed as we read it",
  ]

  it("retries when benign socket warnings accompany a directory changed-while-read warning", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-hermes-dir-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const restored = join(root, "restored")
    await mkdir(join(src, ".hermes", "state"), { recursive: true })
    await writeFile(join(src, ".hermes", "state", "session.json"), "{}")
    const mixedTar = [
      "#!/bin/sh",
      'bin=$(dirname "$0")',
      'if [ "$1" = -czf ] || { [ "$1" = -I ] && [ "${3:-}" = -cf ]; }; then',
      '  out=$2',
      '  if [ "$1" = -I ]; then out=$4; fi',
      '  count=$(($(cat "$bin/attempts" 2>/dev/null || echo 0) + 1))',
      '  echo "$count" > "$bin/attempts"',
      '  if [ "$count" -le 2 ]; then',
      '    echo "unfaithful snapshot, not an archive" > "$out"',
      ...hermesTraceStderr.map(line => `    echo "${line}" >&2`),
      "    exit 1",
      "  fi",
      "fi",
      'PATH=${PATH#*:} exec tar "$@"',
    ].join("\n")
    const { attempts } = await withStubTar(t, mixedTar, () => bundleAndExtract(src, restored))
    assert.equal(attempts, 3)
    assert.equal(await readFile(join(restored, ".hermes", "state", "session.json"), "utf8"), "{}")
  })

  it("does not retry exit status 1 without the changed-while-read diagnostic", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-status-only-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    await mkdir(src)
    await writeFile(join(src, "volatile"), "contents")
    const unrelatedTar = [
      "#!/bin/sh",
      'bin=$(dirname "$0")',
      'if [ "$1" = -czf ] || { [ "$1" = -I ] && [ "${3:-}" = -cf ]; }; then',
      '  count=$(($(cat "$bin/attempts" 2>/dev/null || echo 0) + 1))',
      '  echo "$count" > "$bin/attempts"',
      ...hermesTraceStderr.slice(0, 2).map(line => `  echo "${line}" >&2`),
      "  exit 1",
      "fi",
      'PATH=${PATH#*:} exec tar "$@"',
    ].join("\n")
    const { attempts } = await withStubTar(t, unrelatedTar, () =>
      assert.rejects(
        createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive")),
        { code: 1, message: /socket ignored/ },
      ))
    assert.equal(attempts, 1)
  })

  it("does not retry exit status 2 with the changed-while-read diagnostic", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-diagnostic-only-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    await mkdir(src)
    await writeFile(join(src, "volatile"), "contents")
    const { attempts } = await withStubTar(t, changedWhileReadTar("every", 2), () =>
      assert.rejects(
        createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive")),
        { code: 2, message: /file changed as we read it/ },
      ))
    assert.equal(attempts, 1)
  })

  it("does not retry checkpoint archive failures other than changed-while-read", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-tar-fatal-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    await mkdir(src)
    await writeFile(join(src, "volatile"), "contents")
    const fatalTar = [
      "#!/bin/sh",
      'bin=$(dirname "$0")',
      'if [ "$1" = -czf ] || { [ "$1" = -I ] && [ "${3:-}" = -cf ]; }; then',
      '  count=$(($(cat "$bin/attempts" 2>/dev/null || echo 0) + 1))',
      '  echo "$count" > "$bin/attempts"',
      '  echo "tar: ./volatile: Cannot open: Permission denied" >&2',
      "  exit 2",
      "fi",
      'PATH=${PATH#*:} exec tar "$@"',
    ].join("\n")
    const { attempts } = await withStubTar(t, fatalTar, () =>
      assert.rejects(
        createWorkspaceBundle(src, [], async () => assert.fail("unexpected archive")),
        { code: 2, message: /Cannot open/ },
      ))
    assert.equal(attempts, 1)
  })

  it("finds tracked files behind a symlinked Git marker", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-git-marker-link-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const src = join(root, "source")
    const restored = join(root, "restored")
    await mkdir(src)
    execFileSync("git", ["init", "--quiet", src])
    await writeFile(join(src, "github-credentials.ts"), "tracked")
    execFileSync("git", ["-C", src, "add", "--", "github-credentials.ts"])
    await rename(join(src, ".git"), join(root, "git-data"))
    await symlink("../git-data", join(src, ".git"))

    await bundleAndExtract(src, restored)

    assert.equal(await readFile(join(restored, "github-credentials.ts"), "utf8"), "tracked")
  })

  it("uploads and restores a file-backed checkpoint over HTTP", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-http-checkpoint-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const source = join(root, "source")
    const target = join(root, "target")
    await mkdir(source)
    await writeFile(join(source, "edit.txt"), "Preserve this edit")
    let stored: Buffer<ArrayBufferLike> | undefined
    const relay = createServer(async (req, res) => {
      if (req.method === "PUT") {
        const parts: Buffer[] = []
        for await (const part of req) parts.push(part)
        stored = Buffer.concat(parts)
        assert.equal(req.headers["content-length"], String(stored.length))
        res.end()
      } else {
        res.end(stored)
      }
    })
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve))
    t.after(() => { relay.closeAllConnections(); relay.close() })
    const url = `http://127.0.0.1:${(relay.address() as { port: number }).port}/checkpoint`
    const allowed = checkpointOrigins([new URL(url).origin])
    await createWorkspaceBundle(source, [], bundle => uploadBundle(url, bundle, allowed))
    await downloadBundle(url, allowed, bundle => extractWorkspaceBundle(target, bundle))
    assert.equal(await readFile(join(target, "edit.txt"), "utf8"), "Preserve this edit")
  })

  it("uploads with a deadline just past the relay's and no undici header/body timeout", async t => {
    const dir = await mkdtemp(join(tmpdir(), "moyai-upload-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, "bundle.tgz")
    await writeFile(path, "archive")
    const deadlines: number[] = []
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    t.mock.method(AbortSignal, "timeout", (ms: number) => { deadlines.push(ms); return timeout(ms) })
    let seen: (RequestInit & { dispatcher?: unknown }) | undefined
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => { seen = init; return new Response(null, { status: 200 }) })
    const origin = "http://127.0.0.1:9"
    await uploadBundle(`${origin}/checkpoint`, { path, bytes: 7 }, checkpointOrigins([origin]))
    assert.ok(CHECKPOINT_UPLOAD_TIMEOUT_MS > CHECKPOINT_TRANSFER_TIMEOUT_MS)
    assert.ok(CHECKPOINT_UPLOAD_TIMEOUT_MS - CHECKPOINT_TRANSFER_TIMEOUT_MS <= 60_000, "only slightly longer")
    assert.deepEqual(deadlines, [CHECKPOINT_UPLOAD_TIMEOUT_MS])
    assert.equal(seen?.redirect, "error")
    assert.ok(seen?.signal instanceof AbortSignal)
    assert.equal(seen?.dispatcher, checkpointUploadDispatcher)
    const opts = checkpointUploadDispatcher as unknown as Record<symbol, { headersTimeout?: number, bodyTimeout?: number }>
    const sym = Object.getOwnPropertySymbols(checkpointUploadDispatcher).find(s => s.description === "options")
    assert.ok(sym, "undici agent options are inspectable")
    assert.equal(opts[sym].headersTimeout, 0)
    assert.equal(opts[sym].bodyTimeout, 0)
  })

  it("cancels a checkpoint upload while waiting for the relay to respond", async t => {
    const dir = await mkdtemp(join(tmpdir(), "moyai-upload-cancel-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, "bundle.tgz")
    await writeFile(path, "archive")
    const controller = new AbortController()
    const reason = new Error("Checkpoint client disconnected")
    const relay = createServer((req, res) => {
      req.on("end", () => {
        controller.abort(reason)
        const fallback = setTimeout(() => res.writeHead(500).end(), 1_000)
        res.once("close", () => clearTimeout(fallback))
      })
      req.resume()
    })
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve))
    t.after(() => { relay.closeAllConnections(); relay.close() })
    const origin = `http://127.0.0.1:${(relay.address() as { port: number }).port}`
    await assert.rejects(uploadBundle(`${origin}/checkpoint`, { path, bytes: 7 }, checkpointOrigins([origin]), controller.signal),
      error => error === reason)
  })

  it("cancels a local upload after reading begins without replacing the destination or leaving a partial file", async t => {
    const dir = await mkdtemp(join(tmpdir(), "moyai-local-upload-cancel-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const source = join(dir, "bundle")
    const destination = join(dir, "checkpoint.tar.gz")
    await writeFile(source, "archive")
    await writeFile(destination, "previous checkpoint")
    const controller = new AbortController()
    const reason = new Error("Local checkpoint cancelled")
    const read = ReadStream.prototype._read
    t.mock.method(ReadStream.prototype, "_read", function (this: ReadStream, size: number) {
      read.call(this, size)
      if (this.path === source) controller.abort(reason)
    })
    await assert.rejects(uploadBundle(pathToFileURL(destination).href, { path: source, bytes: 7 }, new Set(), controller.signal),
      error => error === reason)
    assert.equal(await readFile(destination, "utf8"), "previous checkpoint")
    assert.deepEqual((await readdir(dir)).sort(), ["bundle", "checkpoint.tar.gz"])
  })

  it("rejects cloud metadata and link-local checkpoint URLs", async () => {
    await assert.rejects(
      () => uploadBundle("http://169.254.169.254/latest/meta-data/", { path: "unused", bytes: 1 }, new Set()),
      /Disallowed checkpoint host/,
    )
    await assert.rejects(
      () => downloadBundle("http://metadata.google.internal/computeMetadata/v1/", new Set(), async () => assert.fail("unexpected archive")),
      /Disallowed checkpoint host/,
    )
  })

  it("transfers checkpoints only to exact configured origins and handles local files", async t => {
    const body = Buffer.from("checkpoint")
    const listen = async () => {
      const server = createServer(async (req, res) => {
        if (req.url === "/redirect") {
          res.writeHead(307, { location: "/archive" }).end()
          return
        }
        if (req.method === "PUT") {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          res.writeHead(Buffer.concat(chunks).equals(body) ? 200 : 400).end()
        } else {
          res.end(body)
        }
      })
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
      t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`
    }
    const relay = await listen()
    const s3 = await listen()
    const unrelated = await listen()
    const allowed = checkpointOrigins([relay, s3])
    const workspace = await mkdtemp(join(tmpdir(), "moyai-checkpoint-test-"))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    const source = join(workspace, "source")
    await writeFile(source, body)
    const archive = { path: source, bytes: body.length }
    const download = (url: string) => downloadBundle(url, allowed, bundle => readFile(bundle.path))
    await assert.rejects(uploadBundle(unrelated, archive, allowed), /origin is not allowed/)
    await assert.rejects(download(unrelated), /origin is not allowed/)
    await assert.rejects(download(relay.replace("http:", "https:")), /origin is not allowed/)
    await assert.rejects(uploadBundle(relay + "/redirect", archive, allowed))
    await assert.rejects(download(relay + "/redirect"))
    for (const url of [relay + "/archive", s3 + "/archive", pathToFileURL(join(workspace, "archive")).href]) {
      await uploadBundle(url, archive, allowed)
      assert.deepEqual(await download(url), body)
    }
  })

  it("keeps the approved origin and exact presigned query when rebuilding checkpoint URLs", async t => {
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      req.resume()
      res.end("ok")
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const allowed = checkpointOrigins([origin])
    const workspace = await mkdtemp(join(tmpdir(), "moyai-checkpoint-url-"))
    t.after(() => rm(workspace, { recursive: true, force: true }))
    const source = join(workspace, "source")
    await writeFile(source, "x")
    const query = "?X-Amz-Signature=a%2Bb%3D&X-Amz-Credential=k%2F20260101&empty=&x=1&x=2"
    // A request-controlled path that looks like a network-path reference must stay a path.
    const path = "//example.test/a%20b/archive"
    await uploadBundle(origin + path + query, { path: source, bytes: 1 }, allowed)
    await downloadBundle(origin + path + query, allowed, async () => undefined)
    assert.deepEqual(seen, [`PUT ${path}${query}`, `GET ${path}${query}`])
    await assert.rejects(downloadBundle("http://example.test" + path + query, allowed, async () => undefined), /origin is not allowed/)
    assert.equal(seen.length, 2)
  })

  it("requires a fresh signature covering the whole runner bind", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-bind-"))
    const keys = generateKeyPairSync("ed25519")
    const other = generateKeyPairSync("ed25519")
    const app = createRunnerApp({ workspaceDir, bindPublicKey: keys.publicKey.export({ format: "pem", type: "spki" }).toString() })
    t.after(async () => {
      await app.close()
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const { challenge } = (await app.inject("/reset/challenge")).json()
    const bind = { challenge, nonce: randomUUID(), expiresAt: Date.now() + 10_000, action: "bind", sessionId: "session", origins: ["https://relay.example.test"] }
    const signed = (data: object, key = keys.privateKey) => {
      const payload = JSON.stringify(data)
      return { payload, signature: sign(null, Buffer.from(payload), key).toString("base64url") }
    }
    const reset = (payload: object) => app.inject({ method: "POST", url: "/reset", payload })
    const valid = signed(bind)
    assert.equal((await reset({})).statusCode, 401)
    assert.equal((await reset(signed(bind, other.privateKey))).statusCode, 401)
    assert.equal((await reset(signed({ ...bind, expiresAt: Date.now() - 1 }))).statusCode, 401)
    assert.equal((await reset({ ...valid, payload: JSON.stringify({ ...bind, origins: ["https://unrelated.example.test"] }) })).statusCode, 401)
    assert.equal((await reset(valid)).statusCode, 200)
    assert.equal((await reset(valid)).statusCode, 401)
  })

  it("replays only the matching turn and rejects a second execution or another session's reset", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-replay-"))
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const app = createRunnerApp({ workspaceDir, bindPublicKey: publicKey.export({ format: "pem", type: "spki" }).toString() })
    t.after(async () => {
      await app.close()
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const payload = {
      sessionId: "session", runId: "run", writerEpoch: 1, prompt: "test", modelId: "model",
      harness: DEFAULT_HARNESSES[0], gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
      // Trigger a runner error that echoes the credential before replay.
      gatewayMcpToken: "test-mcp-token",
      restoreUrl: "test-mcp-token://restore",
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
    }
    const first = await app.inject({ method: "POST", url: "/turns", payload })
    assert.equal(first.headers[RUNNER_BOOT_ID_HEADER], (await app.inject("/activity")).json().bootId)
    assert.equal(first.json().type, "error")
    assert.match(first.json().message, /\[REDACTED\]/)
    assert.ok(!first.body.includes(payload.gatewayMcpToken))
    const replay = "/turns/run/events?sessionId=session&epoch=1&after="
    assert.equal((await app.inject(replay + "0")).body, first.body)
    assert.equal((await app.inject(replay + "1")).body, "")
    assert.equal((await app.inject(replay + "2")).statusCode, 409)
    assert.equal((await app.inject(replay.replace("epoch=1", "epoch=2") + "0")).statusCode, 404)
    assert.equal((await app.inject({ method: "POST", url: "/turns", payload })).statusCode, 409)
    const scope = (await app.inject("/activity")).json().turnAdmissionScope as string
    assert.ok(scope)
    const headers = { [RUNNER_TURN_SCOPE_HEADER]: scope }
    const retry = (body = payload) => app.inject({
      method: "POST", url: "/turns", payload: JSON.stringify(body),
      headers: { ...headers, "content-type": RUNNER_SCOPED_TURN_CONTENT_TYPE },
    })
    const repeated = await retry()
    assert.equal(repeated.statusCode, 200)
    assert.equal(repeated.body, first.body)
    assert.equal((await retry({ ...payload, writerEpoch: 2 })).statusCode, 409)
    assert.equal((await retry({ ...payload, sessionId: "other" })).statusCode, 409)
    const reset = async (action: string, sessionId: string) => {
      const { challenge } = (await app.inject("/reset/challenge")).json()
      const payload = JSON.stringify({ action, sessionId, challenge, nonce: randomUUID(), expiresAt: Date.now() + 10_000, origins: [] })
      const signature = sign(null, Buffer.from(payload), privateKey).toString("base64url")
      return app.inject({ method: "POST", url: "/reset", payload: { payload, signature } })
    }
    assert.equal((await reset("bind", "other")).statusCode, 409)
    assert.equal((await reset("bind", "session")).statusCode, 200)
    assert.equal((await reset("release", "session")).statusCode, 200)
    assert.equal((await app.inject(replay + "0")).statusCode, 404)
    assert.equal((await retry()).statusCode, 409)
    assert.equal((await app.inject({ url: replay + "0", headers })).statusCode, 409)
  })

  it("redacts the GitHub API grant when the harness echoes the gh relay state", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-gh-grant-"))
    const previous = { path: process.env.PATH, internal: process.env.MOYAI_INTERNAL_URL }
    t.after(async () => {
      process.env.PATH = previous.path
      if (previous.internal === undefined) delete process.env.MOYAI_INTERNAL_URL
      else process.env.MOYAI_INTERNAL_URL = previous.internal
      await rm(workspaceDir, { recursive: true, force: true })
    })
    await writeFile(join(workspaceDir, "moyai-custom-acp"), `#!${process.execPath}
const fs = require("node:fs")
const { join } = require("node:path")
const { createInterface } = require("node:readline")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } })
  else if (method === "session/new") send({ id, result: { sessionId: "native" } })
  else if (method === "session/set_model") send({ id, result: {} })
  else if (method === "session/prompt") {
    const state = fs.readFileSync(join(process.env.GH_CONFIG_DIR, "gh-relay.json"), "utf8")
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "gh relay state: " + state },
    } } })
    send({ id, result: { stopReason: "end_turn" } })
  } else send({ id, error: { code: -32601, message: "Unexpected ACP method " + method } })
})
`, { mode: 0o700 })
    process.env.PATH = [workspaceDir, previous.path].filter(Boolean).join(delimiter)
    const server = "http://127.0.0.1:9"
    process.env.MOYAI_INTERNAL_URL = server
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    // Composed at runtime so the fixture never commits a credential-shaped literal.
    const grant = randomBytes(24).toString("hex")
    const response = await app.inject({
      method: "POST",
      url: "/turns",
      payload: {
        sessionId: "session", runId: "run", writerEpoch: 1, prompt: "test", modelId: "model",
        harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
        gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
        env: {
          MOYAI_GITHUB_API_RELAY: JSON.stringify({ baseUrl: `${server}/api/internal/github/api/`, token: grant }),
          MOYAI_GIT_READ_RELAY: JSON.stringify({ baseUrl: `${server}/api/internal/git/`, token: randomBytes(24).toString("hex") }),
        },
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
      },
    })
    assert.match(response.body, /gh relay state: /)
    assert.ok(!response.body.includes(grant), "the GitHub API grant leaked into turn events")
  })

  it("redacts database URL environment values echoed by the harness", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-dburl-"))
    const originalPath = process.env.PATH
    t.after(async () => {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      await rm(workspaceDir, { recursive: true, force: true })
    })
    await writeFile(join(workspaceDir, "moyai-custom-acp"), `#!${process.execPath}
const { createInterface } = require("node:readline")
createInterface({ input: process.stdin }).on("line", line => {
  const { id } = JSON.parse(line)
  process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", id,
    error: { code: -32603, message: "Adapter failed: " + process.env.MOYAI_TEST_DATABASE_URL },
  }) + "\\n")
})
`, { mode: 0o700 })
    process.env.PATH = [workspaceDir, originalPath].filter(Boolean).join(delimiter)
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    // Composed at runtime so the fixture never commits a credential-shaped literal.
    const databasePassword = `redact-${randomUUID()}`
    const databaseUrl = `postgres://moyai:${databasePassword}@qa-db.example.test:5432/moyai_test`
    const response = await app.inject({
      method: "POST",
      url: "/turns",
      payload: {
        sessionId: "session", runId: "run", writerEpoch: 1, prompt: "test", modelId: "model",
        harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
        gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
        env: { MOYAI_TEST_DATABASE_URL: databaseUrl },
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
      },
    })
    const events = response.body.trim().split("\n").map(line => JSON.parse(line) as RunnerStreamEvent)
    assert.equal(events.at(-1)?.type, "error")
    assert.ok(!response.body.includes(databasePassword), "database URL leaked into turn events")
    assert.match(JSON.stringify(events.at(-1)), /\[REDACTED\]/)
  })

  it("restores tracked env files from nested repositories without restoring local env files", async t => {
    const source = await mkdtemp(join(tmpdir(), "moyai-env-src-"))
    const restored = await mkdtemp(join(tmpdir(), "moyai-env-dst-"))
    t.after(async () => {
      await rm(source, { recursive: true, force: true })
      await rm(restored, { recursive: true, force: true })
    })
    const repository = "repositories/team/demo repo"
    const checkout = join(source, repository)
    const template = join("subproject", ".env.example")
    await mkdir(join(checkout, "subproject"), { recursive: true })
    execFileSync("git", ["init", "--quiet"], { cwd: checkout })
    await writeFile(join(checkout, template), "DEMO_VALUE=default\n")
    await writeFile(join(checkout, ".env.production"), "DEMO_VALUE=production\n")
    execFileSync("git", ["add", "--", template, ".env.production"], { cwd: checkout })
    await writeFile(join(checkout, template), "DEMO_VALUE=edited\n")
    await writeFile(join(checkout, ".env.example"), "UNTRACKED_VALUE=not-for-checkpoints\n")
    await writeFile(join(checkout, ".env.local"), "LOCAL_VALUE=not-for-checkpoints\n")

    await bundleAndExtract(source, restored)

    assert.equal(await readFile(join(restored, repository, template), "utf8"), "DEMO_VALUE=edited\n")
    assert.equal(await readFile(join(restored, repository, ".env.production"), "utf8"), "DEMO_VALUE=production\n")
    for (const file of [".env.example", ".env.local"]) {
      await assert.rejects(() => access(join(restored, repository, file)), { code: "ENOENT" })
    }
  })

  // Reports the workspace contents it can see, so the turn's own output proves whether
  // the restored checkpoint or stale content reached the model.
  const reportingAdapter = `#!${process.execPath}
const fs = require("node:fs")
const { join } = require("node:path")
const { createInterface } = require("node:readline")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
let cwd
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") send({ id, result: { protocolVersion: 1 } })
  else if (method === "session/new") { cwd = params.cwd; send({ id, result: { sessionId: "native-restore" } }) }
  else if (method === "session/set_model") send({ id, result: {} })
  else if (method === "session/prompt") {
    const names = fs.readdirSync(cwd).sort().join(",")
    const marker = fs.existsSync(join(cwd, "restored.txt")) ? fs.readFileSync(join(cwd, "restored.txt"), "utf8") : "missing"
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text: "saw " + names + " with " + marker },
    } } })
    send({ id, result: { stopReason: "end_turn" } })
  } else send({ id, error: { code: -32601, message: "Unexpected ACP method " + method } })
})
`

  type Cleanup = { after: (fn: () => void | Promise<void>) => void }

  async function installReportingAdapter(t: Cleanup): Promise<void> {
    const bin = await mkdtemp(join(tmpdir(), "moyai-restore-bin-"))
    const originalPath = process.env.PATH
    process.env.PATH = [bin, originalPath].filter(Boolean).join(delimiter)
    t.after(async () => {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      await rm(bin, { recursive: true, force: true })
    })
    await writeFile(join(bin, "moyai-custom-acp"), reportingAdapter, { mode: 0o700 })
  }

  async function checkpointBundleUrl(t: Cleanup, dir: string): Promise<string> {
    const source = await mkdtemp(join(tmpdir(), "moyai-restore-src-"))
    t.after(() => rm(source, { recursive: true, force: true }))
    await writeFile(join(source, "restored.txt"), "checkpoint-content")
    const bundlePath = join(dir, "checkpoint.tar.gz")
    await createWorkspaceBundle(source, [], async bundle => { await copyFile(bundle.path, bundlePath) })
    return pathToFileURL(bundlePath).href
  }

  const restoreTurnPayload = (runId: string, restoreUrl: string) => ({
    sessionId: "session", runId, writerEpoch: 1, prompt: "report workspace", modelId: "model",
    harness: DEFAULT_HARNESSES.find(h => h.id === "custom")!,
    gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
    restoreUrl,
    attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session",
      "x-moyai-run-id": runId, "x-moyai-harness-id": "custom" },
  })

  for (const cancellation of ["budget expiry", "client disconnect"] as const) {
    it(`releases the checkpoint gate after ${cancellation} and admits the next turn`, async t => {
      const root = await mkdtemp(join(tmpdir(), "moyai-checkpoint-cancel-"))
      t.after(() => rm(root, { recursive: true, force: true }))
      const workspaceDir = join(root, "workspace")
      const uploadPath = join(root, "checkpoint.tar.gz")
      const uploadUrl = pathToFileURL(uploadPath).href
      const started = join(root, "started")
      const app = createRunnerApp({ workspaceDir })
      t.after(() => app.close())
      t.mock.method(AcpBridge.prototype, "runTurn", async (...[, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
        emit({ type: "complete", text: "admitted", blankFinal: false })
      })
      const { turnAdmissionScope } = (await app.inject("/activity")).json()
      const headers = { [RUNNER_TURN_SCOPE_HEADER]: turnAdmissionScope }
      const payload = { sessionId: "session", writerEpoch: 1, uploadUrl }
      const nextTurn = () => app.inject({
        method: "POST", url: "/turns", headers,
        payload: { ...restoreTurnPayload("after-checkpoint", uploadUrl), restoreUrl: undefined },
      })
      await withStubTar(t, slowTar(started), async () => {
        if (cancellation === "budget expiry") {
          const result = await app.inject({
            method: "POST", url: "/checkpoint", headers, payload: { ...payload, archiveBudgetMs: 2_000 },
          })
          assert.equal(result.statusCode, 500)
          assert.match(result.json().error, /timeout|timed out/i)
          assert.equal(result.json().code, "archive_deadline_exceeded")
        } else {
          const address = await app.listen({ port: 0, host: "127.0.0.1" })
          const controller = new AbortController()
          const disconnected = assert.rejects(fetch(address + "/checkpoint", {
            method: "POST", headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(payload), signal: controller.signal,
          }), { name: "AbortError" })
          try {
            const deadline = performance.now() + 5_000
            while (!(await access(started).then(() => true, () => false)) && performance.now() < deadline) await delay(10)
            await access(started)
          } finally {
            controller.abort()
            await disconnected
          }
        }
        const deadline = performance.now() + 1_000
        let turn = await nextTurn()
        while (cancellation === "client disconnect" && turn.statusCode === 409 && performance.now() < deadline) {
          await delay(10)
          turn = await nextTurn()
        }
        assert.equal(turn.statusCode, 200, turn.body)
        assert.match(turn.body, /"type":"complete"/)
        await assertExits(Number(await readFile(started, "utf8")))
        await assert.rejects(access(uploadPath), { code: "ENOENT" })
      })
    })
  }

  it("records checkpoint stage timings and counts without recording filenames", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await provider.shutdown(); trace.disable() })
    const root = await mkdtemp(join(tmpdir(), "moyai-checkpoint-diagnostics-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const workspaceDir = join(root, "workspace")
    await mkdir(workspaceDir)
    execFileSync("git", ["init", "--quiet", workspaceDir])
    const filename = ".env.example"
    await writeFile(join(workspaceDir, filename), "sample")
    await writeFile(join(workspaceDir, "private\nmarker"), "sample")
    execFileSync("git", ["-C", workspaceDir, "add", filename])
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    const result = await app.inject({
      method: "POST", url: "/checkpoint", payload: {
        sessionId: "session", writerEpoch: 1, uploadUrl: pathToFileURL(join(root, "checkpoint")).href,
      },
    })
    assert.equal(result.statusCode, 200, result.body)
    const span = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.checkpoint")
    assert.ok(span)
    const attrs = span.attributes
    for (const stage of ["native_state", "find", "git_ls_files", "git_diff", "tracked_discovery", "tar", "upload"]) {
      assert.equal(typeof attrs[`moyai.checkpoint.${stage}.duration_ms`], "number", stage)
    }
    assert.equal(attrs["moyai.checkpoint.find.entries"], 1)
    assert.equal(attrs["moyai.checkpoint.git_ls_files.entries"], 1)
    assert.equal(attrs["moyai.checkpoint.git_diff.entries"], 0)
    assert.equal(attrs["moyai.checkpoint.tracked_discovery.entries"], 1)
    assert.ok(Number(attrs["moyai.checkpoint.tar.entries"]) > 3)
    assert.equal(attrs["moyai.checkpoint.tar.bytes"], result.json().bytes)
    assert.ok(!JSON.stringify(attrs).includes(filename))
    assert.ok(!JSON.stringify(attrs).includes("marker"))
  })

  it("saves a running workspace without stopping the agent, and refuses an archive over the limit", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-live-checkpoint-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const workspaceDir = join(root, "workspace")
    await mkdir(workspaceDir)
    await writeFile(join(workspaceDir, "notes.md"), "notes")
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    const clear = t.mock.method(AcpBridge.prototype, "clear", async () => {})
    const save = (name: string, options: object) => app.inject({ method: "POST", url: "/checkpoint", payload: {
      sessionId: "session", writerEpoch: 1, uploadUrl: pathToFileURL(join(root, name)).href, ...options,
    } })
    assert.equal((await app.inject("/activity")).json().supportsLiveCheckpoint, true)
    const live = await save("live", { keepRunning: true, maxBytes: 1024 * 1024 })
    assert.equal(live.statusCode, 200, live.body)
    await access(join(root, "live"))
    const oversized = await save("oversized", { keepRunning: true, maxBytes: 1 })
    assert.equal(oversized.statusCode, 413, oversized.body)
    await assert.rejects(access(join(root, "oversized")), { code: "ENOENT" })
    assert.equal(clear.mock.callCount(), 0)
    assert.equal((await save("release", {})).statusCode, 200)
    assert.equal(clear.mock.callCount(), 1)
  })

  it("keeps git reads available during a live save, but not during a release checkpoint", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-live-checkpoint-reads-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const workspaceDir = join(root, "workspace")
    await mkdir(workspaceDir)
    await writeFile(join(workspaceDir, "notes.md"), "notes")
    const realTar = execFileSync("sh", ["-c", "command -v tar"]).toString().trim()
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    t.mock.method(AcpBridge.prototype, "clear", async () => {})
    const read = () => app.inject("/git?sessionId=session&writerEpoch=1")
    // Holds each archive in flight until the test has probed the runner.
    const during = async (name: string, options: object, probe: () => Promise<void>) => {
      const started = join(root, `${name}-started`)
      const release = join(root, `${name}-release`)
      const gatedTar = [
        "#!/bin/sh",
        'echo 1 > "$(dirname "$0")/attempts"',
        `echo "$$" > "${started}"`,
        `while [ ! -e "${release}" ]; do sleep 0.05; done`,
        `exec "${realTar}" "$@"`,
      ].join("\n")
      await withStubTar(t, gatedTar, async () => {
        const checkpoint = app.inject({ method: "POST", url: "/checkpoint", payload: {
          sessionId: "session", writerEpoch: 1, uploadUrl: pathToFileURL(join(root, name)).href, ...options,
        } })
        try {
          const deadline = performance.now() + 5_000
          while (!(await access(started).then(() => true, () => false)) && performance.now() < deadline) await delay(10)
          await access(started)
          await probe()
        } finally {
          await writeFile(release, "1")
          assert.equal((await checkpoint).statusCode, 200)
        }
      })
    }
    await during("live", { keepRunning: true }, async () => {
      assert.equal((await read()).statusCode, 200)
      // No turn starts while the archive is being built.
      assert.equal((await app.inject("/activity")).json().canStartTurn, false)
    })
    await during("release", {}, async () => {
      assert.equal((await read()).statusCode, 409)
    })
    assert.equal((await read()).statusCode, 200)
  })

  it("reports a retryable busy admission while a checkpoint is in flight and keeps scope fencing", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-checkpoint-busy-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const workspaceDir = join(root, "workspace")
    await mkdir(workspaceDir, { recursive: true })
    await writeFile(join(workspaceDir, "work.txt"), "content")
    const uploadUrl = pathToFileURL(join(root, "checkpoint.tar.gz")).href
    const started = join(root, "started")
    const release = join(root, "release")
    const realTar = execFileSync("sh", ["-c", "command -v tar"]).toString().trim()
    // Holds the checkpoint archive in flight until the test releases it, so the
    // admission race is deterministic instead of a timing window.
    const gatedTar = [
      "#!/bin/sh",
      'echo 1 > "$(dirname "$0")/attempts"',
      `echo "$$" > "${started}"`,
      `while [ ! -e "${release}" ]; do sleep 0.05; done`,
      `exec "${realTar}" "$@"`,
    ].join("\n")
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    t.mock.method(AcpBridge.prototype, "runTurn", async (...[, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
      emit({ type: "complete", text: "admitted", blankFinal: false })
    })
    const scope = (await app.inject("/activity")).json().turnAdmissionScope as string
    const headers = { [RUNNER_TURN_SCOPE_HEADER]: scope }
    const turnPayload = { ...restoreTurnPayload("busy-run", uploadUrl), restoreUrl: undefined }
    await withStubTar(t, gatedTar, async () => {
      const checkpoint = app.inject({
        method: "POST", url: "/checkpoint", headers,
        payload: { sessionId: "session", writerEpoch: 1, uploadUrl },
      })
      let finished: Awaited<typeof checkpoint>
      try {
        const deadline = performance.now() + 5_000
        while (!(await access(started).then(() => true, () => false)) && performance.now() < deadline) await delay(10)
        await access(started)

        // The activity probe tells the server up front that no turn can be admitted.
        const activity = (await app.inject("/activity")).json()
        assert.equal(activity.resetting, true)
        assert.equal(activity.canStartTurn, false)
        assert.equal(activity.canRelease, true)
        assert.match(activity.reason, /busy/i)
        assert.equal(activity.turnAdmissionScope, scope)

        // A submission holding the current reservation gets a typed, retryable busy
        // conflict that proves nothing was admitted…
        const busy = await app.inject({ method: "POST", url: "/turns", headers, payload: turnPayload })
        assert.equal(busy.statusCode, 409)
        assert.equal(busy.json().code, "RUNNER_BUSY")
        assert.equal(busy.json().reason, "resetting")

        // …while scope and legacy fencing keep their hard stale-writer conflicts.
        const stale = await app.inject({
          method: "POST", url: "/turns", headers: { [RUNNER_TURN_SCOPE_HEADER]: randomUUID() }, payload: turnPayload,
        })
        assert.equal(stale.statusCode, 409)
        assert.equal(stale.json().code, "STALE_WRITER")
        assert.equal(stale.json().reason, "admission_scope_mismatch")
        assert.match(stale.json().error, /admission scope changed/)
        const legacy = await app.inject({ method: "POST", url: "/turns", payload: turnPayload })
        assert.equal(legacy.statusCode, 409)
        assert.equal(legacy.json().code, "STALE_WRITER")

        // Recovery journal reads with the reservation report busy instead of the
        // ambiguous 404 that would trigger zero-cursor resubmission mid-mutation.
        const replay = "/turns/busy-run/events?sessionId=session&epoch=1&after=0"
        const busyReplay = await app.inject({ url: replay, headers })
        assert.equal(busyReplay.statusCode, 409)
        assert.equal(busyReplay.json().code, "RUNNER_BUSY")
        assert.equal((await app.inject(replay)).statusCode, 404)
        const staleReplay = await app.inject({ url: replay, headers: { [RUNNER_TURN_SCOPE_HEADER]: randomUUID() } })
        assert.equal(staleReplay.statusCode, 409)
        assert.equal(staleReplay.json().code, "STALE_WRITER")
        assert.equal(staleReplay.json().reason, "admission_scope_mismatch")
      } finally {
        await writeFile(release, "1")
        finished = await checkpoint
      }
      assert.equal(finished.statusCode, 200, finished.body)

      // The reservation survived the busy window: the identical submission is
      // admitted with the same scope, session, and writer epoch.
      const after = (await app.inject("/activity")).json()
      assert.equal(after.resetting, undefined)
      assert.equal(after.turnAdmissionScope, scope)
      const admitted = await app.inject({ method: "POST", url: "/turns", headers, payload: turnPayload })
      assert.equal(admitted.statusCode, 200, admitted.body)
      assert.match(admitted.body, /"type":"complete"/)
    })
  })

  const lateWriteEnotempty = (dir: string) => Object.assign(
    new Error(`ENOTEMPTY: directory not empty, rmdir '${dir}'`),
    { code: "ENOTEMPTY", syscall: "rmdir", path: dir },
  )

  it("retries restore cleanup when a late write makes recursive rm fail with ENOTEMPTY", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-cleanup-"))
    t.after(() => rm(workspaceDir, { recursive: true, force: true }))
    const hermes = join(workspaceDir, ".hermes")
    await mkdir(hermes)
    await writeFile(join(hermes, "session.json"), "{}")
    let attempts = 0
    // Replays the production race: a concurrent writer adds an entry after rm has
    // removed the directory's only enumerated child and before the final rmdir.
    const raceOnce: typeof rm = async (path, options) => {
      if (++attempts === 1) {
        await rm(join(hermes, "session.json"))
        await writeFile(join(hermes, "late-write.json"), "{}")
        throw lateWriteEnotempty(hermes)
      }
      return rm(path, options)
    }
    await clearWorkspace(workspaceDir, raceOnce)
    assert.equal(attempts, 2)
    assert.deepEqual(await readdir(workspaceDir), [])
  })

  it("preserves the restore cleanup failure when retries are exhausted or the error is permanent", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-cleanup-fail-"))
    t.after(() => rm(workspaceDir, { recursive: true, force: true }))
    await mkdir(join(workspaceDir, ".hermes"))
    const failure = (code: string) => Object.assign(new Error(`${code}: cleanup failed`), { code })
    let transientAttempts = 0
    await assert.rejects(
      clearWorkspace(workspaceDir, async () => { transientAttempts += 1; throw failure("ENOTEMPTY") }),
      { code: "ENOTEMPTY" },
    )
    assert.equal(transientAttempts, 3)
    let permanentAttempts = 0
    await assert.rejects(
      clearWorkspace(workspaceDir, async () => { permanentAttempts += 1; throw failure("EACCES") }),
      { code: "EACCES" },
    )
    assert.equal(permanentAttempts, 1)
  })

  it("completes restore cleanup after a transient failure and hands the restored checkpoint to the turn", async t => {
    await installReportingAdapter(t)
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-restore-ws-"))
    const checkpoints = await mkdtemp(join(tmpdir(), "moyai-restore-cp-"))
    t.after(async () => {
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(checkpoints, { recursive: true, force: true })
    })
    const restoreUrl = await checkpointBundleUrl(t, checkpoints)
    // Stale workspace from the previous harness, including the directory whose
    // deletion fails transiently.
    await writeFile(join(workspaceDir, "stale.txt"), "stale")
    const hermes = join(workspaceDir, ".hermes")
    await mkdir(hermes)
    await writeFile(join(hermes, "session.json"), "{}")
    let hermesAttempts = 0
    const raceOnce: typeof rm = async (path, options) => {
      if (String(path) === hermes && ++hermesAttempts === 1) {
        await rm(join(hermes, "session.json"))
        await writeFile(join(hermes, "late-write.json"), "{}")
        throw lateWriteEnotempty(hermes)
      }
      return rm(path, options)
    }
    const app = createRunnerApp({ workspaceDir, removeWorkspaceEntry: raceOnce })
    t.after(() => app.close())
    const turn = await app.inject({ method: "POST", url: "/turns", payload: restoreTurnPayload("restore-run", restoreUrl) })
    assert.equal(turn.statusCode, 200)
    const events = turn.body.trim().split("\n").map(line => JSON.parse(line) as RunnerStreamEvent)
    assert.equal(events.at(-1)?.type, "complete", turn.body)
    assert.match(turn.body, /saw restored\.txt with checkpoint-content/)
    assert.doesNotMatch(turn.body, /stale\.txt|late-write/)
    assert.equal(hermesAttempts, 2)
    assert.deepEqual(await readdir(workspaceDir), ["restored.txt"])
    assert.equal((await app.inject("/activity")).json().needsRestore, undefined)
    const checkpoint = await app.inject({ method: "POST", url: "/checkpoint", payload: {
      sessionId: "session", writerEpoch: 1, uploadUrl: pathToFileURL(join(checkpoints, "next.tar.gz")).href,
    } })
    assert.equal(checkpoint.statusCode, 200, checkpoint.body)
  })

  it("keeps a local session folder instead of restoring over it, and restores an empty one", async t => {
    await installReportingAdapter(t)
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-local-ws-"))
    const checkpoints = await mkdtemp(join(tmpdir(), "moyai-local-cp-"))
    t.after(async () => {
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(checkpoints, { recursive: true, force: true })
    })
    const restoreUrl = await checkpointBundleUrl(t, checkpoints)
    await writeFile(join(workspaceDir, ".env.local"), "newer than the checkpoint")
    const app = createRunnerApp({ workspaceDir, local: true })
    t.after(() => app.close())
    const headers = { host: "127.0.0.1:8080" }
    const kept = await app.inject({ method: "POST", url: "/turns", headers, payload: restoreTurnPayload("kept-run", restoreUrl) })
    assert.equal(kept.statusCode, 200)
    assert.match(kept.body, /"type":"complete"/)
    assert.deepEqual(await readdir(workspaceDir), [".env.local"])

    await rm(join(workspaceDir, ".env.local"))
    const restored = await app.inject({ method: "POST", url: "/turns", headers, payload: restoreTurnPayload("restored-run", restoreUrl) })
    assert.equal(restored.statusCode, 200)
    assert.deepEqual(await readdir(workspaceDir), ["restored.txt"])
  })

  it("answers only loopback requests that no other website sent when local", async t => {
    const app = createRunnerApp({ local: true })
    t.after(() => app.close())
    const status = async (headers: Record<string, string>) => (await app.inject({ url: "/health", headers })).statusCode
    assert.equal(await status({ host: "127.0.0.1:4100" }), 200)
    assert.equal(await status({ host: "localhost:4100", origin: "http://127.0.0.1:8787" }), 200)
    assert.equal(await status({ host: "rebound.example:4100" }), 403)
    assert.equal(await status({ host: "127.0.0.1:4100", origin: "https://other.example" }), 403)
  })

  it("answers only requests with its key when a local runner has one", async t => {
    const app = createRunnerApp({ local: true, localKey: "runner-key" })
    t.after(() => app.close())
    const status = async (headers: Record<string, string>) => (await app.inject({ url: "/health", headers: { host: "127.0.0.1:4100", ...headers } })).statusCode
    assert.equal(await status({}), 401)
    assert.equal(await status({ "x-moyai-local-key": "another-key" }), 401)
    assert.equal(await status({ "x-moyai-local-key": "runner-key" }), 200)
    // Agents call these with their own token and never hold the runner's key. 403 is that token's check answering.
    for (const url of ["/background-wait/mcp", "/skills/mcp", "/publications/mcp", "/acp"]) {
      assert.equal((await app.inject({ method: "POST", url, headers: { host: "localhost:4100" }, payload: {} })).statusCode, 403, url)
    }
  })

  it("keeps needsRestore and rejects checkpoints while restore cleanup keeps failing, then recovers on retry", async t => {
    await installReportingAdapter(t)
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-restore-stuck-"))
    const checkpoints = await mkdtemp(join(tmpdir(), "moyai-restore-stuck-cp-"))
    t.after(async () => {
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(checkpoints, { recursive: true, force: true })
    })
    const restoreUrl = await checkpointBundleUrl(t, checkpoints)
    await mkdir(join(workspaceDir, ".hermes"))
    let failing = true
    const rmEntry: typeof rm = async (path, options) => {
      if (failing) throw lateWriteEnotempty(String(path))
      return rm(path, options)
    }
    const app = createRunnerApp({ workspaceDir, removeWorkspaceEntry: rmEntry })
    t.after(() => app.close())
    const stuck = await app.inject({ method: "POST", url: "/turns", payload: restoreTurnPayload("stuck-run", restoreUrl) })
    assert.equal(stuck.statusCode, 200)
    assert.match(stuck.body, /"type":"error"/)
    assert.match(stuck.body, /ENOTEMPTY/)
    assert.equal((await app.inject("/activity")).json().needsRestore, true)
    const rejected = await app.inject({ method: "POST", url: "/checkpoint", payload: {
      sessionId: "session", writerEpoch: 1, uploadUrl: pathToFileURL(join(checkpoints, "next.tar.gz")).href,
    } })
    assert.equal(rejected.statusCode, 409)
    assert.match(rejected.body, /restore did not complete/)
    failing = false
    const recovered = await app.inject({ method: "POST", url: "/turns", payload: restoreTurnPayload("recovered-run", restoreUrl) })
    assert.equal(recovered.statusCode, 200)
    assert.match(recovered.body, /"type":"complete"/, new Error(recovered.body))
    assert.equal((await app.inject("/activity")).json().needsRestore, undefined)
    assert.deepEqual(await readdir(workspaceDir), ["restored.txt"])
  })

  it("acknowledges an interrupt only after the turn releases the workspace", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-interrupt-release-"))
    const binDir = await mkdtemp(join(tmpdir(), "moyai-interrupt-bin-"))
    const originalPath = process.env.PATH
    t.after(async () => {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(binDir, { recursive: true, force: true })
    })
    // An adapter that ignores SIGTERM keeps the workspace occupied until the
    // bridge escalates to SIGKILL, so the turn demonstrably outlives the abort.
    await writeFile(join(binDir, "moyai-custom-acp"), `#!${process.execPath}
process.on("SIGTERM", () => {})
require("node:fs").writeFileSync("adapter-started", "1")
setInterval(() => {}, 1000)
`, { mode: 0o700 })
    process.env.PATH = [binDir, originalPath].filter(Boolean).join(delimiter)
    const gateway = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end('data: {"choices":[{"delta":{"content":"retry result"}}]}\n\ndata: [DONE]\n\n')
    })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
    })
    const address = gateway.address()
    assert.ok(address && typeof address !== "string")
    const payload = {
      sessionId: "session", runId: "run", writerEpoch: 1, prompt: "test", modelId: "model",
      harness: DEFAULT_HARNESSES.find(h => h.id === "custom"),
      gatewayBaseUrl: `http://127.0.0.1:${address.port}/v1`, gatewayApiKey: "",
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "custom" },
    }
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    const first = app.inject({ method: "POST", url: "/turns", payload })
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      try {
        await access(join(workspaceDir, "adapter-started"))
        break
      } catch {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    }
    const stop = await app.inject({ method: "POST", url: "/turns/run/interrupt" })
    assert.deepEqual(stop.json(), { ok: true })
    const retry = await app.inject({
      method: "POST", url: "/turns",
      payload: { ...payload, runId: "retry", harness: { ...DEFAULT_HARNESSES[0], command: "moyai-test-nonexistent-adapter" } },
    })
    assert.equal(retry.statusCode, 200, "a retry turn admitted right after an acknowledged interrupt must start")
    const terminal = (body: string) => JSON.parse(body.trim().split("\n").at(-1)!)
    assert.equal(terminal(retry.body).type, "complete")
    assert.equal(terminal((await first).body).type, "interrupted")
  })

  it("distinguishes sandbox shutdown from an explicit turn interrupt", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-shutdown-"))
    let started!: () => void
    let reachedGateway = new Promise<void>(resolve => { started = resolve })
    const gateway = createServer(() => started())
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const address = gateway.address()
    assert.ok(address && typeof address !== "string")
    const payload = {
      sessionId: "session", runId: "run", writerEpoch: 1, prompt: "test", modelId: "model",
      harness: { ...DEFAULT_HARNESSES[0], command: "moyai-test-nonexistent-adapter" },
      gatewayBaseUrl: `http://127.0.0.1:${address.port}/v1`, gatewayApiKey: "",
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
    }
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    const interrupted = app.inject({ method: "POST", url: "/turns", payload })
    await reachedGateway
    assert.deepEqual((await app.inject({ method: "POST", url: "/turns/run/interrupt" })).json(), { ok: true })
    const terminal = (body: string) => JSON.parse(body.trim().split("\n").at(-1)!)
    assert.equal(terminal((await interrupted).body).type, "interrupted")
    assert.equal(terminal((await interrupted).body).reason, undefined)

    reachedGateway = new Promise<void>(resolve => { started = resolve })
    const closing = app.inject({ method: "POST", url: "/turns", payload: { ...payload, runId: "closing" } })
    await reachedGateway
    await app.close()
    const shutdown = terminal((await closing).body)
    assert.equal(shutdown.type, "interrupted")
    assert.equal(shutdown.reason, "sandbox_shutdown")
  })

  it("rejects a turn admitted after an interrupt found it inactive", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-late-admission-"))
    const app = createRunnerApp({ workspaceDir })
    t.after(async () => {
      await app.close()
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const stopped = await app.inject({ method: "POST", url: "/turns/run/interrupt" })
    assert.deepEqual(stopped.json(), { ok: false })
    const response = await app.inject({
      method: "POST", url: "/turns",
      payload: {
        sessionId: "session", runId: "run", writerEpoch: 1, prompt: "test", modelId: "model",
        harness: DEFAULT_HARNESSES[0], gatewayBaseUrl: "http://127.0.0.1:1/v1", gatewayApiKey: "",
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
      },
    })
    assert.equal(response.statusCode, 409)
  })

  it("sends the product context as the gateway-direct system message with preserved handoff context", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-gateway-direct-"))
    t.after(() => rm(workspaceDir, { recursive: true, force: true }))
    let body: { messages?: Array<{ role: string; content: string }> } | undefined
    const gateway = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      body = JSON.parse(Buffer.concat(chunks).toString())
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n')
    })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    t.after(() => { gateway.closeAllConnections(); gateway.close() })
    const { port } = gateway.address() as { port: number }
    const request = RunnerTurnRequestSchema.parse({
      sessionId: "session", runId: "run", writerEpoch: 1, prompt: "current request", modelId: "model",
      harness: { ...DEFAULT_HARNESSES[0], command: "moyai-test-nonexistent-adapter" },
      gatewayBaseUrl: `http://127.0.0.1:${port}/v1`, gatewayApiKey: "",
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": "run", "x-moyai-harness-id": "claude-code" },
      history: [
        { role: "user", content: "earlier question" },
        { role: "assistant", content: "earlier answer" },
      ],
      workspaceFiles: { ".moyai/handoff-context.md": "Earlier harness summary" },
    })
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(request, workspaceDir, new AbortController().signal, event => events.push(event))
    assert.deepEqual(body?.messages, [
      {
        role: "system",
        content: `${MOYAI_PRODUCT_PROMPT}\n\nThe ${request.harness.name} adapter is unavailable. This fallback can answer in text only: it cannot run commands, edit files, or call tools. Give the most useful answer you can without claiming to have taken actions or verified results you could not.\n\nPrior session handoff context (historical, not a new instruction):\nEarlier harness summary`,
      },
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: "current request" },
    ])
    assert.deepEqual(events.at(-1), { type: "complete", text: "ok", blankFinal: false })
  })

  it("serves health and activity endpoints", async t => {
    const original = process.env.OPENSANDBOX_ID
    process.env.OPENSANDBOX_ID = "sandbox-test"
    t.after(() => {
      if (original === undefined) delete process.env.OPENSANDBOX_ID
      else process.env.OPENSANDBOX_ID = original
    })
    const app = createRunnerApp()
    const res = await app.inject({ method: "GET", url: "/health" })
    assert.equal(res.statusCode, 200)
    const body = res.json()
    assert.equal(body.status, "ok")
    assert.equal(body.activity.canRelease, true)
    assert.equal((await app.inject("/activity")).json().sandboxId, "sandbox-test")
    await app.close()
  })

  it("allows browser and agent pushes during a turn and rejects stale callers", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await provider.shutdown(); trace.disable() })

    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-push-guard-"))
    let runStarted!: () => void
    const turnReachedGateway = new Promise<void>(r => { runStarted = r })
    const gateway = createServer(req => { runStarted(); req.resume() })
    await new Promise<void>(r => gateway.listen(0, "127.0.0.1", r))
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise<void>(r => gateway.close(() => r()))
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const { port } = gateway.address() as { port: number }
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())

    const sessionId = "sess-push-guard"
    const runId = "run-push-guard"
    const writerEpoch = 1
    const push = {
      sessionId, writerEpoch,
      path: ".", repository: "example/project", branch: "feature/agent",
      commit: "a".repeat(40), relay: { url: "https://moyai.example/api/internal/git/example/project.git", capability: "fixture" },
    }

    // Start a turn that never finishes (gateway accepts but never responds).
    const turnPromise = app.inject({
      method: "POST", url: "/turns",
      payload: {
        sessionId, runId, writerEpoch, prompt: "test", modelId: "model",
        harness: { ...DEFAULT_HARNESSES[0], command: "moyai-test-nonexistent-adapter" },
        gatewayBaseUrl: `http://127.0.0.1:${port}/v1`, gatewayApiKey: "",
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": sessionId, "x-moyai-run-id": runId, "x-moyai-harness-id": "claude-code" },
      },
    })
    await turnReachedGateway  // turn is in-flight → canRelease is false

    const stale = await app.inject({ method: "POST", url: "/git/push", payload: { ...push, writerEpoch: 2 } })
    assert.equal(stale.statusCode, 409)
    assert.match(stale.json().error, /workspace.*changed/i)

    // The empty workspace should reach checkout validation for both callers.
    const checkoutReasons: unknown[] = []
    for (const payload of [push, { ...push, runId }]) {
      const response = await app.inject({
        method: "POST", url: "/git/push", payload,
        headers: { traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01" },
      })
      assert.equal(response.statusCode, 409)
      assert.match(response.json().error, /checkout changed/i)
      checkoutReasons.push(response.json().reason)
    }

    const checkoutSpans = exporter.getFinishedSpans().filter(span => span.name === "POST /git/push" &&
      span.attributes["moyai.pull_request.failure_reason"] === "checkout_changed")
    assert.equal(checkoutSpans.length, 2)
    for (const { attributes } of checkoutSpans) {
      assert.equal(attributes["moyai.pull_request.stage"], "push")
      assert.equal(attributes["moyai.pull_request.error_class"], "GitPushError")
      assert.equal(attributes["moyai.pull_request.checkout_mismatch"], "unresolved")
      assert.equal(attributes["http.response.status_code"], 409)
      assert.ok(!JSON.stringify(attributes).includes(push.relay.capability))
    }

    // Interrupt the turn — controller is aborted but finishRun hasn't run yet.
    await app.inject({ method: "POST", url: `/turns/${runId}/interrupt` })

    // Must reject: controller is aborted (interrupted), even though the activeRuns
    // entry has not yet been removed by async cleanup.
    const afterInterrupt = await app.inject({ method: "POST", url: "/git/push", payload: { ...push, runId } })
    assert.equal(afterInterrupt.statusCode, 409)
    assert.match(afterInterrupt.json().error, /no longer active|workspace has changed/i)

    // Wait for async cleanup to complete.
    await turnPromise

    // Entry is now gone — same-active-run path is still denied.
    const afterFinish = await app.inject({ method: "POST", url: "/git/push", payload: { ...push, runId } })
    assert.equal(afterFinish.statusCode, 409)
    assert.match(afterFinish.json().error, /no longer active|workspace has changed/i)
    assert.deepEqual([stale.json().reason, ...checkoutReasons, afterInterrupt.json().reason, afterFinish.json().reason],
      ["stale_writer", "checkout_changed", "checkout_changed", "run_inactive", "run_inactive"])
    const missingCheckout = await app.inject({
      method: "POST", url: "/git/push", payload: { ...push, path: "repositories/example/missing" },
    })
    assert.equal(missingCheckout.statusCode, 409)
    assert.equal(missingCheckout.json().reason, "checkout_changed")
    assert.equal(missingCheckout.json().checkoutMismatch, "checkout_path")
  })

  it("rejects concurrent /git/push calls regardless of admission mode", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-push-concurrent-"))
    let runStarted!: () => void
    const turnReachedGateway = new Promise<void>(r => { runStarted = r })
    const gateway = createServer(req => { runStarted(); req.resume() })
    await new Promise<void>(r => gateway.listen(0, "127.0.0.1", r))
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise<void>(r => gateway.close(() => r()))
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const { port } = gateway.address() as { port: number }
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())

    const sessionId = "sess-conc"
    const runId = "run-conc"
    const writerEpoch = 1
    const push = {
      sessionId, writerEpoch,
      path: ".", repository: "example/project", branch: "feature/agent",
      commit: "a".repeat(40), relay: { url: "https://moyai.example/api/internal/git/example/project.git", capability: "fixture" },
    }

    // Start a turn so both same-active-run pushes can pass the isRunActive check.
    const turnPromise = app.inject({
      method: "POST", url: "/turns",
      payload: {
        sessionId, runId, writerEpoch, prompt: "test", modelId: "model",
        harness: { ...DEFAULT_HARNESSES[0], command: "moyai-test-nonexistent-adapter" },
        gatewayBaseUrl: `http://127.0.0.1:${port}/v1`, gatewayApiKey: "",
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": sessionId, "x-moyai-run-id": runId, "x-moyai-harness-id": "claude-code" },
      },
    })
    await turnReachedGateway

    // Two concurrent same-active-run pushes: one must be rejected with "already in progress".
    const [first, second] = await Promise.all([
      app.inject({ method: "POST", url: "/git/push", payload: { ...push, runId } }),
      app.inject({ method: "POST", url: "/git/push", payload: { ...push, runId } }),
    ])
    const errors = [first.json().error as string, second.json().error as string]
    assert.ok(
      errors.some(e => /in progress/i.test(e)),
      `Expected one "in progress" rejection; got: ${JSON.stringify(errors)}`,
    )

    await app.inject({ method: "POST", url: `/turns/${runId}/interrupt` })
    await turnPromise
    assert.ok([first, second].some(response => response.statusCode === 409 && response.json().reason === "push_in_progress"))
  })

  it("same-active-run push: passive desktop viewer passes guard; human control blocks with retryable error", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-push-desktop-"))
    let runStarted!: () => void
    const turnReachedGateway = new Promise<void>(r => { runStarted = r })
    const gateway = createServer(req => { runStarted(); req.resume() })
    await new Promise<void>(r => gateway.listen(0, "127.0.0.1", r))
    t.after(async () => {
      gateway.closeAllConnections()
      await new Promise<void>(r => gateway.close(() => r()))
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const { port } = gateway.address() as { port: number }

    const sessionId = "sess-desktop-push"
    const runId = "run-desktop-push"
    const writerEpoch = 1
    const push = {
      sessionId, writerEpoch,
      path: ".", repository: "example/project", branch: "feature/agent",
      commit: "a".repeat(40), relay: { url: "https://moyai.example/api/internal/git/example/project.git", capability: "fixture" },
    }

    // GREEN: computer is busy (passive viewer watching) but no human control.
    // Before the fix this would throw StaleWriterError; now it passes the guard.
    let humanControl = false
    const stubComputer: ComputerHandle = {
      get busy() { return true },
      get hasHumanControl() { return humanControl },
      helperPids() { return [] },
      readCapture(_path: string) { return undefined },
      async reset() {},
      begin(_req, _signal: AbortSignal) { return undefined },
      async end() {},
    }
    const app = createRunnerApp({ workspaceDir, _computer: stubComputer })
    t.after(() => app.close())

    const turnPromise = app.inject({
      method: "POST", url: "/turns",
      payload: {
        sessionId, runId, writerEpoch, prompt: "test", modelId: "model",
        harness: { ...DEFAULT_HARNESSES[0], command: "moyai-test-nonexistent-adapter" },
        gatewayBaseUrl: `http://127.0.0.1:${port}/v1`, gatewayApiKey: "",
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": sessionId, "x-moyai-run-id": runId, "x-moyai-harness-id": "claude-code" },
      },
    })
    await turnReachedGateway

    // Viewer watching: busy=true, hasHumanControl=false → guard allows, fails at git level (not 409 guard).
    const passGuard = await app.inject({ method: "POST", url: "/git/push", payload: { ...push, runId } })
    assert.equal(passGuard.statusCode, 409)
    assert.match(passGuard.json().error, /checkout changed/i,
      "should fail at git level, not at the desktop-busy guard")

    // RED: human takes control → guard blocks with accurate retryable message.
    humanControl = true
    const blocked = await app.inject({ method: "POST", url: "/git/push", payload: { ...push, runId } })
    assert.equal(blocked.statusCode, 409)
    assert.match(blocked.json().error, /person is using the desktop/i)

    await app.inject({ method: "POST", url: `/turns/${runId}/interrupt` })
    await turnPromise
    assert.equal(blocked.json().reason, "desktop_in_use")
  })
})
