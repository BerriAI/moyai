// Started by smoke.test.mjs in a process of its own, so nothing from the machine's environment reaches it.
import { generateKeyPairSync } from "node:crypto"
import { join } from "node:path"
import { createRunnerApp } from "@moyai/runner"
import { createServer } from "@moyai/server"

const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
})
// One runner serves one session at a time, and the test keeps two sessions.
const runners = ["one", "two"].map(name => createRunnerApp({ workspaceDir: join(process.env.HOME, name), computer: false, bindPublicKey: publicKey }))
const endpoints = []
for (const runner of runners) {
  // No machine running this has a harness by this name, so the runner answers from the model gateway itself.
  runner.addHook("preHandler", async request => {
    if (request.method === "POST" && request.url === "/turns") request.body.harness.command = "moyai-smoke-no-harness"
  })
  endpoints.push(await runner.listen({ port: 0, host: "127.0.0.1" }))
}
Object.assign(process.env, { MOYAI_SANDBOX_ENDPOINTS: endpoints.join(","), MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey })
// Without a database address the server keeps everything in memory.
const server = await createServer()
console.log(`Open ${await server.app.listen({ port: 0, host: "127.0.0.1" })}`)
process.on("SIGTERM", async () => {
  await Promise.allSettled([server.close(), ...runners.map(runner => runner.close())])
  process.exit(0)
})
