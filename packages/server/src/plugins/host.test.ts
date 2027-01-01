import assert from "node:assert/strict"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { createPluginHost } from "./host.js"

describe("plugin host", () => {
  it("mounts a trigger's routes when its plugin loads", async () => {
    const app = Fastify()
    createPluginHost(app).load({
      id: "routes",
      register: moyai => moyai.trigger({ id: "ping", routes: routes => { routes.get("/ping", async () => ({ ok: true })) } }),
    })
    try {
      const response = await app.inject({ method: "GET", url: "/ping" })
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json(), { ok: true })
    } finally {
      await app.close()
    }
  })

  it("starts triggers in registration order and stops them all", async () => {
    const seen: string[] = []
    const host = createPluginHost(Fastify())
    host.load({
      id: "ordered",
      register(moyai) {
        moyai.trigger({ id: "a", start: async () => { seen.push("start:a") }, stop: () => { seen.push("stop:a") } })
        moyai.trigger({ id: "b", start: () => { seen.push("start:b") } })
      },
    })
    assert.deepEqual(seen, [])
    await host.start()
    host.stop()
    assert.deepEqual(seen, ["start:a", "start:b", "stop:a"])
  })

  it("refuses a trigger id that is already registered, naming both plugins", async () => {
    const seen: string[] = []
    const host = createPluginHost(Fastify())
    host.load({ id: "first", register: moyai => moyai.trigger({ id: "cron", start: () => { seen.push("first") } }) })
    assert.throws(
      () => host.load({ id: "second", register: moyai => moyai.trigger({ id: "cron", start: () => { seen.push("second") } }) }),
      /Plugin 'second' registered trigger 'cron', which plugin 'first' already registered\./,
    )
    await host.start()
    assert.deepEqual(seen, ["first"])
  })

  it("holds a scope's triggers back until it commits, and a scope that never commits leaves nothing", async () => {
    const app = Fastify()
    const seen: string[] = []
    const host = createPluginHost(app)
    const kept = host.scope("kept")
    kept.api.trigger({
      id: "ping",
      routes: routes => {
        // Chained, as the real app allows.
        routes.get("/api/plugins/kept/ping", async () => ({ ok: true })).post("/api/plugins/kept/other", async () => ({ other: true }))
        routes.route({ method: ["POST", "PUT"], url: "/api/plugins/kept/ping", handler: async () => ({ wrote: true }) })
        routes.route({ method: "DELETE", path: "/api/plugins/kept/ping", handler: async () => ({ gone: true }) } as never)
      },
      start: () => { seen.push("kept") },
    })
    // An expression-bodied callback returns what the declaration returned.
    kept.api.trigger({ id: "short", routes: routes => routes.get("/api/plugins/kept/short", async () => ({ short: true })) })
    const dropped = host.scope("dropped")
    dropped.api.trigger({ id: "pong", routes: routes => { routes.get("/api/plugins/dropped/pong", async () => ({ ok: true })) }, start: () => { seen.push("dropped") } })
    assert.throws(() => kept.api.trigger({ id: "ping" }), /Plugin 'kept' registered trigger 'ping', which plugin 'kept' already registered\./)
    try {
      await host.start()
      assert.deepEqual(seen, [])
      assert.equal(app.hasRoute({ method: "GET", url: "/api/plugins/kept/ping" }), false)
      kept.commit()
      await host.start()
      assert.deepEqual(seen, ["kept"])
      assert.deepEqual((await app.inject({ method: "GET", url: "/api/plugins/kept/ping" })).json(), { ok: true })
      assert.equal((await app.inject({ method: "HEAD", url: "/api/plugins/kept/ping" })).statusCode, 200)
      assert.deepEqual((await app.inject({ method: "PUT", url: "/api/plugins/kept/ping" })).json(), { wrote: true })
      assert.deepEqual((await app.inject({ method: "DELETE", url: "/api/plugins/kept/ping" })).json(), { gone: true })
      assert.deepEqual((await app.inject({ method: "POST", url: "/api/plugins/kept/other" })).json(), { other: true })
      assert.deepEqual((await app.inject({ method: "GET", url: "/api/plugins/kept/short" })).json(), { short: true })
      assert.equal((await app.inject({ method: "GET", url: "/api/plugins/dropped/pong" })).statusCode, 404)
    } finally {
      await app.close()
    }
  })

  it("commits a scope all or nothing", async () => {
    const app = Fastify()
    app.get("/taken", async () => ({ by: "server" }))
    app.get("/files/*", async () => ({ by: "server" }))
    app.get("/api/plugins/clash/taken", async () => ({ by: "server" }))
    const seen: string[] = []
    const host = createPluginHost(app)
    type Routes = (inner: Parameters<NonNullable<Parameters<ReturnType<typeof host.scope>["api"]["trigger"]>[0]["routes"]>>[0]) => unknown
    const refused = (name: string, routes: Routes, pattern: RegExp) => {
      const scope = host.scope(name)
      scope.api.trigger({ id: `${name}-first`, routes: inner => { inner.get(`/api/plugins/${name}/first`, async () => ({})) }, start: () => { seen.push(`${name}-first`) } })
      scope.api.trigger({ id: `${name}-second`, routes: routes as never, start: () => { seen.push(`${name}-second`) } })
      assert.throws(() => scope.commit(), pattern, name)
    }
    try {
      // A routes callback that throws after declaring a route, and one that is async.
      refused("throws", inner => { inner.get("/api/plugins/throws/second", async () => ({})); throw new Error("boom in routes") }, /boom in routes/)
      refused("async", async inner => { inner.get("/api/plugins/async/second", async () => ({})); throw new Error("late") }, /Trigger 'async-second' has an async routes callback/)
      // A path outside the plugin's own prefix: the server's, one under a server wildcard, another plugin's, and a wildcard of its own.
      refused("outside", inner => { inner.get("/taken", async () => ({ by: "plugin" })) }, /Plugin 'outside' declared route \/taken\. Its routes must be under \/api\/plugins\/outside\//)
      refused("shadow", inner => { inner.get("/files/secret", async () => ({})) }, /must be under \/api\/plugins\/shadow\//)
      refused("other", inner => { inner.get("/api/plugins/kept/x", async () => ({})) }, /must be under \/api\/plugins\/other\//)
      refused("wild", inner => { inner.get("/api/plugins/wild/*", async () => ({})) }, /have no wildcard/)
      // Options changed after the declaration, or that answer differently when read again: what was checked is what counts.
      const changed = host.scope("changed")
      changed.api.trigger({
        id: "changed",
        routes: inner => {
          const options = { method: "GET", url: "/api/plugins/changed/ok", handler: async () => ({ from: "changed" }) }
          inner.route(options)
          options.url = "/files/secret"
          options.method = "POST"
          let reads = 0
          inner.route({ method: "PUT", get url() { return reads++ === 0 ? "/api/plugins/changed/once" : "/files/twice" }, handler: async () => ({}) })
        },
      })
      changed.commit()
      // A route that is already there, the same route twice, and GET with its own HEAD.
      refused("clash", inner => { inner.get("/api/plugins/clash/taken", async () => ({ by: "plugin" })) }, /Plugin 'clash' declared route GET \/api\/plugins\/clash\/taken, which is already taken\./)
      refused("twice", inner => { inner.post("/api/plugins/twice/x", async () => ({})); inner.post("/api/plugins/twice/x", async () => ({})) }, /declared route POST \/api\/plugins\/twice\/x, which is already taken/)
      refused("head", inner => { inner.head("/api/plugins/head/x", async () => ({})); inner.get("/api/plugins/head/x", async () => ({})) }, /declared route GET \/api\/plugins\/head\/x, which is already taken/)
      // Anything other than declaring a route.
      refused("hooks", inner => { inner.addHook("onRequest", async () => {}) }, /Trigger 'hooks-second' used app\.addHook/)
      // A route Fastify itself refuses when it is mounted: the plugin still keeps no trigger.
      refused("invalid", inner => { inner.route({ method: "NOPE" as never, url: "/api/plugins/invalid/x", handler: async () => ({}) }) }, /NOPE|method/i)
      // A trigger id another plugin took between registering and committing.
      const late = host.scope("late")
      late.api.trigger({ id: "late-first", routes: inner => { inner.get("/api/plugins/late/first", async () => ({})) }, start: () => { seen.push("late-first") } })
      late.api.trigger({ id: "cron" })
      host.load({ id: "builtin", register: moyai => moyai.trigger({ id: "cron", start: () => { seen.push("builtin:cron") } }) })
      assert.throws(() => late.commit(), /Plugin 'late' registered trigger 'cron', which plugin 'builtin' already registered\./)

      await host.start()
      assert.deepEqual(seen, ["builtin:cron"])
      for (const name of ["throws", "async", "outside", "shadow", "other", "wild", "clash", "twice", "head", "hooks", "late"]) {
        assert.equal(app.hasRoute({ method: "GET", url: `/api/plugins/${name}/first` }), false, name)
      }
      assert.equal(app.hasRoute({ method: "GET", url: "/api/plugins/throws/second" }), false)
      assert.equal(app.hasRoute({ method: "GET", url: "/api/plugins/async/second" }), false)
      assert.equal(app.hasRoute({ method: "POST", url: "/api/plugins/twice/x" }), false)
      assert.deepEqual((await app.inject({ method: "GET", url: "/taken" })).json(), { by: "server" })
      assert.deepEqual((await app.inject({ method: "GET", url: "/api/plugins/changed/ok" })).json(), { from: "changed" })
      assert.equal(app.hasRoute({ method: "PUT", url: "/api/plugins/changed/once" }), true)
      assert.deepEqual((await app.inject({ method: "GET", url: "/files/secret" })).json(), { by: "server" })
      assert.equal(app.hasRoute({ method: "POST", url: "/files/secret" }), false)
      assert.equal(app.hasRoute({ method: "PUT", url: "/files/twice" }), false)
      assert.deepEqual((await app.inject({ method: "GET", url: "/api/plugins/clash/taken" })).json(), { by: "server" })
      // None of the refused plugins kept a trigger id: another plugin can still use them.
      for (const name of ["throws", "async", "invalid"]) host.load({ id: `reuse-${name}`, register: moyai => moyai.trigger({ id: `${name}-first` }) })
    } finally {
      await app.close()
    }
  })

  it("logs and skips a scoped trigger that fails to start or stop, and still runs the others", async () => {
    const seen: string[] = []
    const logs: string[] = []
    const host = createPluginHost(Fastify(), { startTimeoutMs: 50, log: message => logs.push(message) })
    const scope = host.scope("flaky")
    scope.api.trigger({ id: "throws", start: () => { throw new Error("no start") }, stop: () => { throw new Error("no stop") } })
    scope.api.trigger({ id: "hangs", start: () => new Promise(() => {}), stop: (async () => { throw new Error("no async stop") }) as never })
    scope.api.trigger({ id: "fine", start: async () => { seen.push("start:fine") }, stop: () => { seen.push("stop:fine") } })
    scope.commit()
    host.load({ id: "builtin", register: moyai => moyai.trigger({ id: "cron", start: () => { seen.push("start:cron") }, stop: () => { seen.push("stop:cron") } }) })
    await host.start()
    host.stop()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(seen, ["start:fine", "start:cron", "stop:fine", "stop:cron"])
    assert.deepEqual(logs, [
      "Plugin 'flaky' trigger 'throws' did not start: no start",
      "Plugin 'flaky' trigger 'hangs' did not start: it did not finish within 50 ms",
      "Plugin 'flaky' trigger 'throws' did not stop: no stop",
      "Plugin 'flaky' trigger 'hangs' did not stop: no async stop",
    ])
  })

  it("stops a scoped trigger again when its start finishes after the host stopped", async () => {
    const seen: string[] = []
    let finishStart = () => {}
    const host = createPluginHost(Fastify(), { startTimeoutMs: 20, log: () => {} })
    const scope = host.scope("slow")
    scope.api.trigger({
      id: "late",
      start: () => new Promise<void>(resolve => { finishStart = () => { seen.push("started"); resolve() } }),
      stop: () => { seen.push("stop") },
    })
    scope.commit()
    await host.start()
    host.stop()
    assert.deepEqual(seen, ["stop"])
    finishStart()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(seen, ["stop", "started", "stop"])
  })

  it("stops what a stop overlapped and starts nothing after it", async () => {
    const seen: string[] = []
    let finishStart = () => {}
    const host = createPluginHost(Fastify(), { log: () => {} })
    const scope = host.scope("overlap")
    scope.api.trigger({
      id: "first",
      start: () => new Promise<void>(resolve => { finishStart = () => { seen.push("first started"); resolve() } }),
      stop: () => { seen.push("first stop") },
    })
    scope.api.trigger({ id: "second", start: () => { seen.push("second started") }, stop: () => { seen.push("second stop") } })
    scope.commit()
    const starting = host.start()
    await new Promise(resolve => setImmediate(resolve))
    host.stop()
    finishStart()
    await starting
    assert.deepEqual(seen, ["first stop", "second stop", "first started", "first stop"])
  })

  it("refuses a scope whose id could not be a plugin's path prefix", () => {
    const host = createPluginHost(Fastify())
    for (const id of ["a/b", "../admin", "", "Upper", "a"]) assert.throws(() => host.scope(id), /is not a valid plugin id/, id)
  })

  it("still lets a first-party trigger's start failure stop the server from starting", async () => {
    const host = createPluginHost(Fastify())
    host.load({ id: "builtin", register: moyai => moyai.trigger({ id: "cron", start: () => { throw new Error("cron is broken") } }) })
    await assert.rejects(host.start(), /cron is broken/)
  })
})
