import test from 'node:test'
import assert from 'node:assert/strict'
import { contextWindow, contextRing, contextRingTip, STANDARD_WINDOW, LONG_WINDOW } from '../public/contextring.js'

test('contextWindow is the standard window unless the model asks for 1M or usage already passed it', () => {
  assert.equal(contextWindow('claude-opus-5-5', 50_000), STANDARD_WINDOW)
  assert.equal(contextWindow('opus[1m]', 10), LONG_WINDOW)
  assert.equal(contextWindow(null, 250_000), LONG_WINDOW)
  assert.equal(contextWindow(undefined), STANDARD_WINDOW)
})

test('contextRing gives the percent, level and room left', () => {
  assert.deepEqual(contextRing({ context: 50_000 }), { used: 50_000, limit: 200_000, percent: 25, level: 'ok', left: 150_000 })
  assert.equal(contextRing({ context: 100_000 }).level, 'caution')
  assert.equal(contextRing({ context: 170_000 }).level, 'danger')
  assert.equal(contextRing({ context: 500_000, model: 'sonnet[1m]' }).percent, 50)
  assert.deepEqual(contextRing(null), { used: 0, limit: 200_000, percent: 0, level: 'ok', left: 200_000 })
})

test('contextRingTip lists used, window, left, model and responses', () => {
  const tip = contextRingTip({ context: 123_456, model: 'claude-opus-5-5', responses: 7 })
  assert.equal(tip.heading, 'Context 62% used')
  assert.match(tip.text, /compacting/)
  assert.deepEqual(tip.rows, [
    ['Used', '123,456 tokens'],
    ['Window', '200,000 tokens'],
    ['Left', '76,544 tokens'],
    ['Model', 'opus-5-5'],
    ['Responses', '7'],
  ])
})

test('contextRingTip falls back to the session model and skips missing rows', () => {
  const tip = contextRingTip({ context: 0 }, 'opus')
  assert.deepEqual(tip.rows.map(([label]) => label), ['Used', 'Window', 'Left', 'Model'])
  assert.equal(contextRingTip({ context: 0 }).rows.length, 3)
})
