import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import {
  DEFAULT_HARNESSES, RUNNER_SCOPED_TURN_CONTENT_TYPE, RUNNER_TURN_SCOPE_HEADER,
  WORKSPACE_PREPARATION_TTL_MS, workspacePreparationPayload, type RunnerStreamEvent,
} from "@moyai/shared"
import { AcpBridge } from "./acp-bridge.js"
import { createRunnerApp } from "./index.js"
import { workspacePreparationState } from "./workspace-preparation.js"
import { createWorkspaceBundle, extractWorkspaceBundle } from "./workspace.js"

it("runs signed preparation before the agent and versions the result in the bound workspace", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-prepare-test-"))
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const app = createRunnerApp({ workspaceDir: root, bindPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString() })
  const prewarm = process.env.MOYAI_ACP_PREWARM
  process.env.MOYAI_ACP_PREWARM = "true"
  t.after(async () => {
    if (prewarm === undefined) delete process.env.MOYAI_ACP_PREWARM
    else process.env.MOYAI_ACP_PREWARM = prewarm
    await app.close()
    await rm(root, { recursive: true, force: true })
  })
  t.mock.method(AcpBridge.prototype, "prewarm", async () => true)
  const mock = t.mock.method(AcpBridge.prototype, "runTurn", async (...[, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
    emit({ type: "complete", text: await readFile(join(root, "prepared"), "utf8") })
  })
  assert.equal((await app.inject({ method: "POST", url: "/acp/prewarm" })).json().prewarmed, true)
  const activity = (await app.inject("/activity")).json()
  assert.equal(activity.supportsWorkspacePreparation, true)
  assert.equal((await app.inject("/health")).json().activity.supportsWorkspacePreparation, true)
  assert.equal(activity.sessionId, null)
  assert.equal(mock.mock.callCount(), 0)
  await assert.rejects(stat(join(root, workspacePreparationState)), { code: "ENOENT" })

  const scope = activity.turnAdmissionScope as string
  const sessionId = "bound-session"
  const commands = ["test -f .moyai/repositories.json", "printf a >> prepared", "printf 'first log\n'", 'printf "%s" "$HOME" > setup-home']
  const submit = (version: string[], tamper = false, env?: Record<string, string>, expiresAt = Date.now() + 10_000) => {
    const turn = { sessionId, runId: randomUUID(), writerEpoch: 1 }
    const signature = sign(null, workspacePreparationPayload(turn, scope, version, expiresAt), privateKey).toString("base64url")
    return app.inject({
      method: "POST", url: "/turns",
      headers: { [RUNNER_TURN_SCOPE_HEADER]: scope, "content-type": RUNNER_SCOPED_TURN_CONTENT_TYPE },
      payload: JSON.stringify({
        ...turn, prompt: "Work on this task.", harness: DEFAULT_HARNESSES[0], modelId: "model",
        gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "", env,
        workspaceFiles: { ".moyai/repositories.json": "{}" },
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": sessionId, "x-moyai-run-id": turn.runId, "x-moyai-harness-id": "claude-code" },
        workspacePreparation: { commands: tamper ? ["printf bad >> prepared"] : version, expiresAt, signature },
      }),
    })
  }
  assert.equal((await submit(commands, true)).statusCode, 401)
  assert.equal((await submit(commands, false, undefined, Date.now() - 1)).statusCode, 401)
  assert.equal((await submit(commands, false, undefined, Date.now() + WORKSPACE_PREPARATION_TTL_MS + 10_000)).statusCode, 401)
  assert.equal((await app.inject("/activity")).json().sessionId, null)
  const events = (body: string): RunnerStreamEvent[] => body.trim().split("\n").map(line => JSON.parse(line))
  const slightlyAhead = Date.now() + WORKSPACE_PREPARATION_TTL_MS + 4_000
  assert.deepEqual(events((await submit(commands, false, undefined, slightlyAhead)).body), [
    { type: "status", message: "Running workspace preparation." },
    { type: "status", message: "Workspace preparation completed.\nfirst log" },
    { type: "complete", text: "a" },
  ])
  assert.equal(await readFile(join(root, "setup-home"), "utf8"), process.env.HOME ?? "")
  assert.deepEqual(events((await submit(commands)).body), [{ type: "complete", text: "a" }])
  const failed = events((await submit([`test ! -e ${workspacePreparationState}`, ": > prepared", "exit 7"])).body)
  assert.ok(failed.some(event => event.type === "status" && /Workspace preparation failed \(exit code 7\)/.test(event.message)))
  await assert.rejects(stat(join(root, workspacePreparationState)), { code: "ENOENT" })
  assert.deepEqual(events((await submit(commands)).body), [
    { type: "status", message: "Running workspace preparation." },
    { type: "status", message: "Workspace preparation completed.\nfirst log" },
    { type: "complete", text: "a" },
  ])
  const changed = ["printf b >> prepared", 'printf "%s" "$HOME" > setup-home',
    'printf "%s\n" "$HTTPS_PROXY" "$NODE_EXTRA_CA_CERTS" "$QA_BLUEPRINT_ENV" "${TEST_API_KEY-unset}" > setup-env']
  const harnessHome = join(root, "harness-home")
  const oldCa = process.env.NODE_EXTRA_CA_CERTS
  process.env.NODE_EXTRA_CA_CERTS = "/qa/runner-root-ca.pem"
  try {
    assert.deepEqual(events((await submit(changed, false, {
      HOME: harnessHome, HTTPS_PROXY: "http://proxy.example", QA_BLUEPRINT_ENV: "enabled", TEST_API_KEY: randomUUID(),
    })).body).at(-1), { type: "complete", text: "ab" })
  } finally {
    if (oldCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS
    else process.env.NODE_EXTRA_CA_CERTS = oldCa
  }
  assert.equal(await readFile(join(root, "setup-home"), "utf8"), harnessHome)
  assert.equal(await readFile(join(root, "setup-env"), "utf8"), "http://proxy.example\n/qa/runner-root-ca.pem\nenabled\nunset\n")
  assert.deepEqual(JSON.parse(await readFile(join(root, workspacePreparationState), "utf8")), {
    sessionId, hash: createHash("sha256").update(JSON.stringify(changed)).digest("hex"), result: "success",
  })
  const restored = await mkdtemp(join(tmpdir(), "moyai-prepare-restore-"))
  t.after(() => rm(restored, { recursive: true, force: true }))
  await createWorkspaceBundle(root, [], bundle => extractWorkspaceBundle(restored, bundle))
  assert.equal(await readFile(join(restored, "prepared"), "utf8"), "ab")
  await assert.rejects(stat(join(restored, workspacePreparationState)), { code: "ENOENT" })

  const relayUrl = "https://moyai.example/api/internal/git/"
  const relayToken = randomUUID()
  // Git reaches the relay through a loopback address, and the header it sends is not the grant.
  const rewritten = (url: string) => `$(git ls-remote --get-url ${url})`
  const withRelay = await submit([
    `case "${rewritten("https://github.com/acme/demo.git")}" in http://127.0.0.1:*/acme/demo.git) ;; *) exit 1 ;; esac`,
    'test -z "$MOYAI_GIT_READ_RELAY" || exit 1',
    `git config --get-urlmatch http.extraheader "${rewritten("https://github.com/acme/demo.git")}"`,
  ], false, { MOYAI_GIT_READ_RELAY: JSON.stringify({ baseUrl: relayUrl, token: relayToken }) })
  assert.ok(events(withRelay.body).some(event => event.type === "status" && /Workspace preparation completed/.test(event.message)))
  assert.ok(!withRelay.body.includes(relayToken))

  // GitLab hosts are rewritten into the same relay, keeping the host as the first path segment.
  const withGitLab = await submit([
    `case "${rewritten("https://github.com/acme/demo.git")}" in http://127.0.0.1:*/acme/demo.git) ;; *) exit 1 ;; esac`,
    `case "${rewritten("https://gitlab.example.com/acme/demo.git")}" in http://127.0.0.1:*/gitlab.example.com/acme/demo.git) ;; *) exit 1 ;; esac`,
  ], false, { MOYAI_GIT_READ_RELAY: JSON.stringify({ baseUrl: relayUrl, token: relayToken, hosts: ["gitlab.example.com"] }) })
  assert.ok(events(withGitLab.body).some(event => event.type === "status" && /Workspace preparation completed/.test(event.message)))
})

it("reports failure and timeout without blocking the agent or leaking turn credentials", async t => {
  const root = await mkdtemp(join(tmpdir(), "moyai-prepare-failure-"))
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  const app = createRunnerApp({
    workspaceDir: root, bindPublicKey: publicKey.export({ type: "spki", format: "pem" }).toString(), preparationTimeoutMs: 500,
  })
  t.after(async () => {
    await app.close()
    await rm(root, { recursive: true, force: true })
  })
  const prompts: string[] = []
  t.mock.method(AcpBridge.prototype, "runTurn", async (...[req, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
    prompts.push(req.prompt)
    emit({ type: "complete", text: "Agent continued." })
  })
  const scope = (await app.inject("/activity")).json().turnAdmissionScope as string
  const token = randomUUID()
  const submit = async (commands: string[], credential = token) => {
    const turn = { sessionId: "failure-session", runId: randomUUID(), writerEpoch: 1 }
    const expiresAt = Date.now() + 10_000
    const signature = sign(null, workspacePreparationPayload(turn, scope, commands, expiresAt), privateKey).toString("base64url")
    const response = await app.inject({
      method: "POST", url: "/turns",
      headers: { [RUNNER_TURN_SCOPE_HEADER]: scope, "content-type": RUNNER_SCOPED_TURN_CONTENT_TYPE },
      payload: JSON.stringify({
        ...turn, prompt: "Continue my work.", harness: DEFAULT_HARNESSES[0], modelId: "model",
        gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "", env: { GH_TOKEN: credential },
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": turn.sessionId, "x-moyai-run-id": turn.runId, "x-moyai-harness-id": "claude-code" },
        workspacePreparation: { commands, expiresAt, signature },
      }),
    })
    assert.equal(response.statusCode, 200)
    assert.doesNotMatch(response.body, new RegExp(token))
    assert.doesNotMatch(prompts.at(-1)!, new RegExp(token))
    assert.match(response.body, /Agent continued/)
    return response.body
  }
  const fail = ["if ! test -f retry-ready; then touch retry-ready; printf 'missing tool: %s\n' \"$GH_TOKEN\" >&2; exit 7; fi",
    "printf recovered"]
  assert.match(await submit(fail), /exit code 7.*missing tool: \[REDACTED\]/)
  assert.match(prompts.at(-1)!, /untrusted diagnostic output[\s\S]*missing tool: \[REDACTED\][\s\S]*Continue my work/)
  await assert.rejects(stat(join(root, workspacePreparationState)), { code: "ENOENT" })
  assert.match(await submit(fail), /Workspace preparation completed.*recovered/)
  assert.doesNotMatch(await submit(fail), /Running workspace preparation/)
  assert.equal(prompts.at(-1), "Continue my work.")
  assert.match(await submit(["echo waiting; sleep 30", "touch unexpected"]), /timed out after 0\.5s.*waiting/)
  assert.match(prompts.at(-1)!, /timed out/)
  await assert.rejects(stat(join(root, "unexpected")), { code: "ENOENT" })
  const prefix = randomUUID()
  const label = "setup message: "
  const padding = 4096 - Buffer.byteLength(label + prefix) - 1
  const truncated = await submit([`printf '%${padding}s${label}%s' '' "$GH_TOKEN"; exit 7`], `${prefix}é-suffix`)
  for (const output of [truncated, prompts.at(-1)!]) {
    assert.ok(!output.includes(prefix))
    assert.match(output, /setup message: \[REDACTED\]/)
    assert.match(output, /\[output truncated\]/)
    assert.doesNotMatch(output, /\uFFFD/)
  }
})
