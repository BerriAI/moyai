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
    kept.api.trigger({ id: "ping", routes: routes => { routes.get("/ping", async () => ({ ok: true })) }, start: () => { seen.push("kept") } })
    const dropped = host.scope("dropped")
    dropped.api.trigger({ id: "pong", routes: routes => { routes.get("/pong", async () => ({ ok: true })) }, start: () => { seen.push("dropped") } })
    assert.throws(() => kept.api.trigger({ id: "ping" }), /Plugin 'kept' registered trigger 'ping', which plugin 'kept' already registered\./)
    try {
      await host.start()
      assert.deepEqual(seen, [])
      kept.commit()
      await host.start()
      assert.deepEqual(seen, ["kept"])
      assert.equal((await app.inject({ method: "GET", url: "/ping" })).statusCode, 200)
      assert.equal((await app.inject({ method: "GET", url: "/pong" })).statusCode, 404)
    } finally {
      await app.close()
    }
  })

  it("commits a scope all or nothing when another plugin took one of its trigger ids meanwhile", async () => {
    const seen: string[] = []
    const host = createPluginHost(Fastify())
    const late = host.scope("late")
    late.api.trigger({ id: "fresh", start: () => { seen.push("late:fresh") } })
    late.api.trigger({ id: "cron", start: () => { seen.push("late:cron") } })
    host.load({ id: "first", register: moyai => moyai.trigger({ id: "cron", start: () => { seen.push("first:cron") } }) })
    assert.throws(() => late.commit(), /Plugin 'late' registered trigger 'cron', which plugin 'first' already registered\./)
    await host.start()
    assert.deepEqual(seen, ["first:cron"])
  })
})
