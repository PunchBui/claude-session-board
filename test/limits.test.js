import test from 'node:test'
import assert from 'node:assert/strict'
import { shapeLimits, tokenFromCredentials, createLimitsReader } from '../lib/limits.js'

test('shapeLimits keeps percent and reset for both windows', () => {
  const out = shapeLimits({ five_hour: { utilization: 28.6, resets_at: 'a' }, seven_day: { utilization: 3, resets_at: 'b' } })
  assert.deepEqual(out, { fiveHour: { percent: 29, resetsAt: 'a' }, weekly: { percent: 3, resetsAt: 'b' } })
  assert.deepEqual(shapeLimits({}), { fiveHour: null, weekly: null })
})

test('tokenFromCredentials tolerates junk', () => {
  assert.equal(tokenFromCredentials('{"claudeAiOauth":{"accessToken":"t"}}'), 't')
  assert.equal(tokenFromCredentials('nope'), '')
})

test('reader caches, and reports unavailable without a token', async () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; return { ok: true, json: async () => ({ five_hour: { utilization: 10, resets_at: 'x' } }) } }
  const read = createLimitsReader({ getToken: async () => 't', fetchImpl, now: () => 1000 })
  await read(); const second = await read()
  assert.equal(calls, 1)
  assert.equal(second.fiveHour.percent, 10)
  const none = await createLimitsReader({ getToken: async () => '' })()
  assert.equal(none.available, false)
})

test('a failed fetch backs off for the retry window and serves the stale cache meanwhile', async () => {
  let clock = 0
  let calls = 0
  let fail = false
  const fetchImpl = async () => {
    calls += 1
    if (fail) throw new Error('offline')
    return { ok: true, json: async () => ({ five_hour: { utilization: 10, resets_at: 'x' } }) }
  }
  const read = createLimitsReader({ getToken: async () => 't', fetchImpl, now: () => clock, retryMs: 15_000 })
  await read()
  fail = true
  clock = 61_000
  assert.equal((await read()).fiveHour.percent, 10)
  assert.equal(calls, 2)
  clock = 70_000
  await read()
  await read()
  assert.equal(calls, 2)
  clock = 77_000
  await read()
  assert.equal(calls, 3)
})

test('a failure with no cache is also backed off, and concurrent reads share one fetch', async () => {
  let clock = 0
  let calls = 0
  const fetchImpl = async () => { calls += 1; throw new Error('offline') }
  const read = createLimitsReader({ getToken: async () => 't', fetchImpl, now: () => clock, retryMs: 15_000 })
  const [a, b] = await Promise.all([read(), read()])
  assert.equal(calls, 1)
  assert.equal(a.available, false)
  assert.equal(b.reason, 'offline')
  clock = 5000
  assert.equal((await read()).available, false)
  assert.equal(calls, 1)
  clock = 16_000
  await read()
  assert.equal(calls, 2)
})
