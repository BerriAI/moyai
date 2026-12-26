import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { existsSync, readFileSync, statSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "node:test"
import {
  buildStsBody, CliError, credentialProcessOutput, fetchIdentityToken, parseFlags, parseSubjectKeys,
  parseStsCredentials, readGrant, run, stsEndpoint, GRANT_FILE_ENV,
} from "./oidc-cli.js"
import { Secret } from "@moyai/shared"
import { WorkloadIdentityLease } from "./workload-identity.js"

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") return reject(new Error("no address"))
      resolve(`http://127.0.0.1:${address.port}/`)
    })
  })
}

describe("workload identity lease", () => {
  it("installs the CLI on PATH and maintains the grant file per turn", async t => {
    const lease = new WorkloadIdentityLease()
    t.after(() => lease.close())
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" }
    lease.install(env)
    const binDir = env.PATH!.split(":")[0]
    assert.match(binDir, /moyai-oidc-/)
    assert.equal(env.PATH, `${binDir}:/usr/bin:/bin`)
    const script = join(binDir, "moyai-oidc")
    assert.ok(statSync(script).mode & 0o100, "CLI is executable")
    assert.match(readFileSync(script, "utf8"), /^#!\/bin\/sh\nexec node '/)

    // Reinstalling does not stack PATH entries.
    lease.install(env)
    assert.equal(env.PATH, `${binDir}:/usr/bin:/bin`)

    const grantFile = env[GRANT_FILE_ENV]!
    assert.ok(grantFile)
    assert.equal(existsSync(grantFile), false)
    await lease.begin({ url: "https://moyai.example.test/api/internal/workload-identity/token", capability: new Secret("cap"), expiresAt: 123 })
    const written = readGrant({ [GRANT_FILE_ENV]: grantFile })
    assert.match(written.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    assert.notEqual(written.capability, "cap")
    assert.equal(written.expiresAt, 123)
    assert.equal(statSync(grantFile).mode & 0o777, 0o600)
    await lease.begin(undefined)
    assert.equal(existsSync(grantFile), false)
    assert.throws(() => readGrant({ [GRANT_FILE_ENV]: grantFile }), /no turn is active/)
    assert.throws(() => readGrant({}), /not enabled/)
  })

  it("reports a withheld grant during the turn without contacting the issuer", async t => {
    const lease = new WorkloadIdentityLease()
    t.after(() => lease.close())
    const env: NodeJS.ProcessEnv = {}
    lease.install(env)
    const fetch = t.mock.fn<typeof globalThis.fetch>()

    await lease.begin(undefined, "not_session_owner")
    await assert.rejects(run(["token", "--audience", "aud"], fetch, env),
      /grant withheld.*session owner must start.*start your own session/i)
    assert.equal(fetch.mock.callCount(), 0)

    await lease.begin(undefined, "unavailable_for_turn")
    assert.throws(() => readGrant(env), /no workload identity grant was issued for this turn/i)

    lease.end()
    assert.throws(() => readGrant(env), /no turn is active/)
  })

  it("reports an unreadable grant file instead of assuming the turn ended", t => {
    const lease = new WorkloadIdentityLease()
    t.after(() => lease.close())
    const env: NodeJS.ProcessEnv = {}
    lease.install(env)
    assert.throws(() => readGrant({ [GRANT_FILE_ENV]: env.PATH!.split(":")[0] }), /grant file.*could not be read/i)
  })
})

describe("moyai-oidc CLI", () => {
  it("parses flags and subject keys strictly", () => {
    assert.deepEqual(parseFlags(["--audience", "aud"], ["audience"]), { audience: "aud" })
    assert.throws(() => parseFlags(["--nope", "x"], ["audience"]), CliError)
    assert.throws(() => parseFlags(["--audience"], ["audience"]), CliError)
    assert.throws(() => parseFlags(["stray"], ["audience"]), CliError)
    assert.deepEqual(parseSubjectKeys("user_id  session_id"), ["user_id", "session_id"])
    assert.equal(parseSubjectKeys(undefined), undefined)
    assert.throws(() => parseSubjectKeys("  "), CliError)
  })

  it("validates STS request inputs", () => {
    const body = buildStsBody({
      roleArn: "arn:aws:iam::123456789012:role/moyai-sessions", token: "jwt", sessionName: "moyai", durationSeconds: 3600,
    })
    assert.equal(body.get("Action"), "AssumeRoleWithWebIdentity")
    assert.equal(body.get("Version"), "2011-06-15")
    assert.equal(body.get("RoleArn"), "arn:aws:iam::123456789012:role/moyai-sessions")
    assert.equal(body.get("WebIdentityToken"), "jwt")
    assert.throws(() => buildStsBody({ roleArn: "not-an-arn", token: "jwt", sessionName: "moyai", durationSeconds: 3600 }), CliError)
    assert.throws(() => buildStsBody({ roleArn: "arn:aws:iam::123456789012:role/x", token: "jwt", sessionName: "bad name", durationSeconds: 3600 }), CliError)
    assert.throws(() => buildStsBody({ roleArn: "arn:aws:iam::123456789012:role/x", token: "jwt", sessionName: "moyai", durationSeconds: 60 }), CliError)
    assert.equal(stsEndpoint(undefined, undefined), "https://sts.amazonaws.com/")
    assert.equal(stsEndpoint("eu-west-1", undefined), "https://sts.eu-west-1.amazonaws.com/")
    assert.equal(stsEndpoint("cn-north-1", undefined), "https://sts.cn-north-1.amazonaws.com.cn/")
    assert.throws(() => stsEndpoint("Bad_Region!", undefined), CliError)
  })

  it("parses the XML responses AWS STS actually returns", () => {
    const xml = `<AssumeRoleWithWebIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
      <AssumeRoleWithWebIdentityResult>
        <Credentials>
          <SessionToken>xml-session-token</SessionToken>
          <SecretAccessKey>xml-secret</SecretAccessKey>
          <Expiration>2026-12-17T07:00:00Z</Expiration>
          <AccessKeyId>ASIAXML</AccessKeyId>
        </Credentials>
      </AssumeRoleWithWebIdentityResult>
    </AssumeRoleWithWebIdentityResponse>`
    const output = JSON.parse(credentialProcessOutput(parseStsCredentials(xml)))
    assert.deepEqual(output, {
      Version: 1, AccessKeyId: "ASIAXML", SecretAccessKey: "xml-secret", SessionToken: "xml-session-token",
      Expiration: "2026-12-17T07:00:00Z",
    })
    assert.throws(() => parseStsCredentials("<AssumeRoleWithWebIdentityResponse/>"), CliError)
    assert.throws(() => parseStsCredentials("not json or xml"), CliError)
  })

  it("formats credential_process output with an ISO expiration from JSON responses", () => {
    const output = JSON.parse(credentialProcessOutput(parseStsCredentials(JSON.stringify({
      AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: {
        AccessKeyId: "AKIA", SecretAccessKey: "secret", SessionToken: "session", Expiration: 1700000000,
      } } },
    }))))
    assert.deepEqual(output, {
      Version: 1, AccessKeyId: "AKIA", SecretAccessKey: "secret", SessionToken: "session",
      Expiration: new Date(1700000000 * 1000).toISOString(),
    })
    assert.throws(() => parseStsCredentials("{}"), CliError)
  })

  it("exchanges the grant for a token and then for AWS credentials end to end", async t => {
    // The shim execs plain node, so point it at the built CLI (tsc -b runs before tests).
    const builtCli = fileURLToPath(new URL("../dist/oidc-cli.js", import.meta.url))
    const lease = new WorkloadIdentityLease(existsSync(builtCli) ? builtCli : undefined)
    t.after(() => lease.close())
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH }
    lease.install(env)

    const requests: Array<{ url: string; body: string }> = []
    const stub = createServer((req, res) => {
      let body = ""
      req.on("data", chunk => { body += chunk })
      req.on("end", () => {
        requests.push({ url: req.url ?? "", body })
        if (req.url === "/token") {
          const parsed = JSON.parse(body) as { capability: string; audience: string }
          if (parsed.capability !== "cap-1") {
            res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "denied" }))
            return
          }
          res.writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ token: `jwt-for-${parsed.audience}`, expiresAt: Date.now() + 300_000 }))
        } else if (req.url === "/sts") {
          // Real STS replies with the query API's XML envelope.
          res.writeHead(200, { "content-type": "text/xml" }).end(
            `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>` +
            `<AccessKeyId>AKIATEST</AccessKeyId><SecretAccessKey>secret</SecretAccessKey>` +
            `<SessionToken>token</SessionToken><Expiration>2026-12-17T07:00:00Z</Expiration>` +
            `</Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`)
        } else {
          res.writeHead(404).end()
        }
      })
    })
    const base = await listen(stub)
    t.after(() => new Promise(resolve => stub.close(resolve)))
    await lease.begin({ url: `${base}token`, capability: new Secret("cap-1"), expiresAt: Date.now() + 60_000 })

    const token = await run(["token", "--audience", "my-api", "--subject-keys", "user_id session_id"], fetch, env)
    assert.equal(token, "jwt-for-my-api")
    assert.deepEqual(JSON.parse(requests[0].body).subjectKeys, ["user_id", "session_id"])

    const credentials = JSON.parse(await run([
      "aws-credential-process", "--role-arn", "arn:aws:iam::123456789012:role/moyai-sessions",
      "--sts-endpoint", `${base}sts`,
    ], fetch, env))
    assert.equal(credentials.Version, 1)
    assert.equal(credentials.AccessKeyId, "AKIATEST")
    const stsBody = new URLSearchParams(requests.at(-1)!.body)
    assert.equal(stsBody.get("WebIdentityToken"), "jwt-for-sts.amazonaws.com")
    assert.equal(stsBody.get("RoleSessionName"), "moyai")
    assert.equal(stsBody.get("DurationSeconds"), "3600")

    // The installed shell shim runs the same flow through a real child process.
    // (Async exec: a sync child would block this process's stub HTTP server.)
    const viaPath = await promisify(execFile)("moyai-oidc", ["token", "--audience", "shell-api"], {
      env: { ...env, HOME: process.env.HOME }, encoding: "utf8",
    })
    assert.equal(viaPath.stdout.trim(), "jwt-for-shell-api")

    // Denied capability surfaces the server's error.
    await lease.begin({ url: `${base}token`, capability: new Secret("cap-stale"), expiresAt: Date.now() + 60_000 })
    await assert.rejects(run(["token", "--audience", "my-api"], fetch, env), /denied/)

    // After the turn ends the CLI reports that no turn is active.
    lease.end()
    await assert.rejects(run(["token", "--audience", "my-api"], fetch, env), /no turn is active/)
  })
})
