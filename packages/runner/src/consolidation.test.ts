import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DEFAULT_HARNESSES, type RunnerTurnRequest } from "@moyai/shared"
import { ActivityTracker } from "./activity.js"
import { JobManager } from "./jobs.js"
import { prepareVmWorkspace } from "./vm-setup.js"
import {
  createWorkspaceBundleFile,
  downloadBundleToFile,
  extractWorkspaceBundleFile,
  uploadBundleFile,
} from "./workspace.js"

function sampleTurnRequest(overrides: Partial<RunnerTurnRequest> = {}): RunnerTurnRequest {
  return {
    sessionId: "sess-test-1",
    runId: "run-test-1",
    writerEpoch: 1,
    prompt: "hello",
    history: [],
    harness: {
      ...DEFAULT_HARNESSES[0],
      installScript: "echo installed-once >> .moyai/install-count.txt",
    },
    modelId: "claude-opus-4-6",
    nativeSessionId: null,
    gatewayBaseUrl: "http://127.0.0.1:4000/v1",
    gatewayApiKey: "test-key",
    attribution: {
      "x-moyai-user-id": "user-1",
      "x-moyai-session-id": "sess-test-1",
      "x-moyai-run-id": "run-test-1",
      "x-moyai-harness-id": "claude-code",
    },
    restoreUrl: null,
    workspaceFiles: {},
    env: {},
    ...overrides,
  }
}

test("prepareVmWorkspace runs install and setup scripts once per hash, compiles instructions, and disables native subagents", async () => {
  const dir = await mkdtemp(join(tmpdir(), "moyai-vm-setup-"))
  try {
    const req = sampleTurnRequest({
      setupScripts: {
        organization: 'echo "# Org Rule" > "$HOME/.moyai/instructions.d/10-org.md"\necho org >> .moyai/setup-count.txt',
        personal: 'echo "# Personal Rule" > "$HOME/.moyai/instructions.d/20-personal.md"\necho personal >> .moyai/setup-count.txt',
      },
    })
    const events: string[] = []
    const ac = new AbortController()
    const first = await prepareVmWorkspace(req, dir, ac.signal, (ev) => {
      if (ev.type === "status") events.push(ev.message)
    })

    assert.ok(existsSync(join(dir, ".moyai/bin/moyai")))
    assert.ok(existsSync(join(dir, ".factory")))
    assert.match(first.instructionsText, /# Org Rule/)
    assert.match(first.instructionsText, /# Personal Rule/)
    const claudeSettings = JSON.parse(await readFile(join(dir, ".claude/settings.json"), "utf8"))
    assert.equal(claudeSettings.disableAgentView, true)
    assert.deepEqual(claudeSettings.permissions.deny, ["Task", "Agent"])

    // Second run with identical scripts must skip re-running install and setup.
    await prepareVmWorkspace(req, dir, ac.signal, () => {})
    const installCount = (await readFile(join(dir, ".moyai/install-count.txt"), "utf8")).trim().split("\n")
    const setupCount = (await readFile(join(dir, ".moyai/setup-count.txt"), "utf8")).trim().split("\n")
    assert.equal(installCount.length, 1)
    assert.equal(setupCount.length, 2)

    // Failing setup script reports failing line and stops immediately.
    await assert.rejects(
      () =>
        prepareVmWorkspace(
          sampleTurnRequest({
            setupScripts: { organization: "true\nfalse\necho never-reached", personal: "" },
          }),
          dir,
          ac.signal,
          () => {},
        ),
      /line 2 failed/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("JobManager tracks keep-awake jobs in ActivityTracker and resumes wanted jobs after restore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "moyai-jobs-"))
  const activity = new ActivityTracker()
  const jobs = new JobManager(dir, activity)
  try {
    const started = await jobs.start(
      { name: "watcher", command: "sleep 30", keepAwake: true },
      {},
    )
    assert.equal(started.job.state, "running")
    assert.equal(jobs.keepAwakeCount(), 1)
    assert.equal(activity.getActivity().canRelease, false)

    // Simulate checkpoint/restore into a fresh JobManager instance.
    await jobs.stopAll()
    assert.equal(activity.getActivity().canRelease, true)

    const restored = new JobManager(dir, activity)
    const notice = await restored.resumeAfterRestore({})
    assert.ok(notice && notice.includes("watcher"))
    assert.equal(restored.keepAwakeCount(), 1)
    await restored.stopAll()
  } finally {
    await jobs.stopAll()
    await rm(dir, { recursive: true, force: true })
  }
})

test("streaming workspace bundle create, upload, download, and extract round-trips cleanly", async () => {
  const src = await mkdtemp(join(tmpdir(), "moyai-stream-src-"))
  const dst = await mkdtemp(join(tmpdir(), "moyai-stream-dst-"))
  const store = await mkdtemp(join(tmpdir(), "moyai-stream-store-"))
  try {
    await writeFile(join(src, "hello.txt"), "streaming checkpoint payload", "utf8")
    const bundle = await createWorkspaceBundleFile(src)
    const url = `file://${join(store, "chk.tar.gz")}`
    try {
      await uploadBundleFile(url, bundle.filePath, bundle.bytes)
    } finally {
      await bundle.cleanup()
    }
    const downloaded = await downloadBundleToFile(url)
    try {
      await extractWorkspaceBundleFile(dst, downloaded.filePath)
    } finally {
      await downloaded.cleanup()
    }
    assert.equal(await readFile(join(dst, "hello.txt"), "utf8"), "streaming checkpoint payload")
  } finally {
    await rm(src, { recursive: true, force: true })
    await rm(dst, { recursive: true, force: true })
    await rm(store, { recursive: true, force: true })
  }
})
