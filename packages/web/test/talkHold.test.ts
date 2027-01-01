import assert from "node:assert/strict"
import { it } from "node:test"
import { talkHoldProcessor } from "../src/components/talkHold"

type Posted = { spoke?: boolean; live?: boolean }

/** The processor as the audio thread runs it, fed one block at a time. */
function hold(rate = 48000) {
  const posted: Posted[] = []
  let made: (new () => { port: { onmessage: (event: { data: string }) => void }; process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean }) | undefined
  Object.assign(globalThis, {
    sampleRate: rate,
    AudioWorkletProcessor: class { port = { postMessage: (message: Posted) => posted.push(message) } },
    registerProcessor: (_: string, processor: typeof made) => { made = processor },
  })
  talkHoldProcessor()
  const node = new made!()
  const sent: number[] = []
  let fed = 0
  return {
    posted, sent, rate,
    get fed() { return fed },
    get live() { return posted.some(message => message.live) },
    release: () => node.port.onmessage({ data: "release" }),
    /** Feeds samples made by `signal` from the running sample count, in blocks of `size`. Returns what came out. */
    feed(seconds: number, signal: (at: number) => number, size = 128) {
      const from = sent.length
      for (const end = fed + Math.round(seconds * rate); fed < end;) {
        const input = Float32Array.from({ length: Math.min(size, end - fed) }, (_, i) => signal(fed + i))
        const output = new Float32Array(input.length)
        assert.equal(node.process([[input]], [[output]]), true)
        fed += input.length
        sent.push(...output)
      }
      return sent.slice(from)
    },
    starve: (size = 128) => {
      const output = new Float32Array(size)
      node.process([[]], [[output]])
      return [...output]
    },
  }
}

const silence = () => 0
/** Speech whose every sample says which sample it is, so what arrives can be checked for order and gaps. */
const speech = (at: number) => 0.1 + at * 1e-7
const said = (sample: number) => Math.round((sample - 0.1) / 1e-7)
const spoken = (samples: number[]) => samples.filter(sample => sample > 0.05).map(said)
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)
/** Speech for `on` seconds, then a pause for `off`, over and over. */
const phrases = (rate: number, on: number, off: number) => (at: number) => at % ((on + off) * rate) < on * rate ? speech(at) : 0
const noise = (at: number) => ((at * 2654435761 % 4294967296) / 4294967296 - 0.5) * 0.2

it("drops held silence and goes live at once", () => {
  const call = hold()
  assert.ok(call.feed(1.5, silence).every(sample => sample === 0))
  call.release()
  assert.deepEqual(call.posted, [{ spoke: false }, { live: true }])
  // Live adds nothing: a block comes out in the call that took it in.
  assert.deepEqual(spoken(call.feed(0.1, speech)), range(72000, 76800))
})

it("goes live at once when released before it heard anything", () => {
  const call = hold()
  call.release()
  call.release()
  assert.deepEqual(call.posted, [{ spoke: false }, { live: true }])
  assert.deepEqual(spoken(call.feed(0.1, speech)), range(0, 4800))
})

it("delivers held speech whole and in order, with the moment before it, then catches up in the pause", () => {
  const call = hold()
  const from = 0.5 * call.rate, to = 1.5 * call.rate
  const phrase = (at: number) => at >= from && at < to ? speech(at) : 0
  assert.ok(call.feed(2, phrase).every(sample => sample === 0), "nothing is sent while holding")
  call.release()
  assert.deepEqual(call.posted, [{ spoke: true }])
  const out = call.feed(1.6, phrase)
  assert.deepEqual(spoken(out), range(from, to))
  const before = out.findIndex(sample => sample > 0.05)
  assert.ok(before >= 0.2 * call.rate && before <= 0.3 * call.rate, `pre-roll was ${before} samples`)
  // The moment before, the phrase and its ending took a second and a half to play. The silence behind them was skipped.
  assert.deepEqual(call.posted, [{ spoke: true }, { live: true }])
  assert.deepEqual(spoken(call.feed(0.1, speech)), range(call.fed - 4800, call.fed))
})

it("sends what is said while it is catching up after what was held, none of it twice", () => {
  const call = hold()
  call.feed(1, silence)
  call.feed(1, speech)
  call.release()
  const out = call.feed(2, speech).concat(call.feed(3, silence))
  assert.deepEqual(spoken(out), range(1 * call.rate, 4 * call.rate))
  assert.ok(call.live)
})

it("sends a first word that the release cut short, and counts it as spoken so it is not greeted over", () => {
  const call = hold()
  call.feed(1, silence)
  call.feed(0.05, speech)
  call.release()
  assert.deepEqual(call.posted, [{ spoke: true }])
  assert.deepEqual(spoken(call.feed(0.5, speech).concat(call.feed(1, silence))), range(48000, 48000 + 0.55 * 48000))
  assert.ok(call.live)
})

it("does not take a click long before the release for speech", () => {
  const call = hold()
  call.feed(0.01, speech)
  call.feed(1, silence)
  call.release()
  assert.deepEqual(call.posted, [{ spoke: false }, { live: true }])
})

it("catches up through the pauses between phrases without losing a word", () => {
  const call = hold()
  const talk = phrases(call.rate, 0.8, 0.7)
  call.feed(2.25, talk)
  call.release()
  const delays: number[] = []
  while (!call.live) {
    const at = call.fed
    const heard = spoken(call.feed(0.1, talk))
    if (heard.length) delays.push(at - heard[0])
    assert.ok(call.fed < 8 * call.rate, "caught up before the limit")
  }
  for (let i = 1; i < delays.length; i++) assert.ok(delays[i] <= delays[i - 1] + 4800, "the delay only shrinks")
  assert.ok(delays[0] > 2 * call.rate && delays.at(-1)! < delays[0] / 2)
  const all = spoken(call.sent)
  assert.deepEqual(all, range(0, call.fed).filter(at => talk(at) > 0).slice(0, all.length))
  assert.equal(talk(call.fed - 1), 0, "it went live in a pause")
})

it("gives up on catching up when there is never a pause", () => {
  for (const [signal, limit] of [[noise, 8.5], [(at: number) => 0.3 * Math.sin(at / 20), 10.01]] as const) {
    const call = hold()
    call.feed(2, signal)
    call.release()
    assert.deepEqual(call.posted, [{ spoke: true }])
    const from = call.fed
    while (!call.live) {
      call.feed(0.1, signal)
      assert.ok(call.fed - from <= limit * call.rate + 4800, `live within ${limit} s`)
    }
    assert.ok(call.fed - from > 8 * call.rate, "not before 8 seconds")
    const at = call.fed
    assert.deepEqual(call.feed(0.1, signal), range(at, at + 4800).map(i => Math.fround(signal(i))))
  }
})

it("keeps the newest 15 seconds when more than that is held", () => {
  const call = hold()
  call.feed(20, speech)
  call.release()
  const out = spoken(call.feed(1, speech))
  assert.equal(out[0], 5 * call.rate + 128)
  assert.deepEqual(out, range(out[0], out[0] + call.rate))
})

it("sends words said more softly than the first ones, not skipping them as a pause", () => {
  const call = hold()
  call.feed(0.5, () => 0.5)
  call.release()
  // They go on talking, much more quietly, then stop.
  const out = call.feed(1, () => 0.03).concat(call.feed(3, silence))
  assert.equal(out.filter(sample => sample > 0.02 && sample < 0.04).length, call.rate)
  assert.ok(call.live)
})

it("does not count words it no longer holds, when the line took longer than it keeps", () => {
  const call = hold()
  call.feed(1, speech)
  call.feed(16, silence)
  call.release()
  // Nothing of what was said is left to send, so the person is greeted as if they had not spoken.
  assert.deepEqual(call.posted, [{ spoke: false }, { live: true }])
  assert.deepEqual(spoken(call.feed(0.1, speech)), range(call.fed - 4800, call.fed))
})

it("works with blocks of any size, at any rate, and with no input", () => {
  for (const [rate, size] of [[48000, 1], [44100, 100], [16000, 441], [22050, 1024], [48000, 4096]] as const) {
    const call = hold(rate)
    const phrase = (at: number) => at >= 0.5 * rate && at < 1.5 * rate ? speech(at) : 0
    call.feed(2, phrase, size)
    assert.ok(call.starve(size).every(sample => sample === 0))
    call.release()
    assert.deepEqual(call.posted, [{ spoke: true }], `${rate} ${size}`)
    call.starve(size)
    const out = call.sent.concat(call.feed(2, phrase, size))
    assert.ok(call.live, `${rate} ${size}`)
    const heard = spoken(call.sent)
    // A starved block plays from the backlog, so its samples are not in `sent`. The rest is whole and in order.
    assert.ok(heard.length >= rate - size && heard.every((at, i) => i === 0 || at === heard[i - 1] + 1 || at === heard[i - 1] + size + 1), `${rate} ${size}`)
    assert.equal(heard.at(-1), Math.ceil(1.5 * rate) - 1)
    assert.ok(out.length)
  }
})
