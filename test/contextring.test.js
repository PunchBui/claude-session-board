import test from 'node:test'
import assert from 'node:assert/strict'
import { contextWindow, contextRing, contextRingTip, STANDARD_WINDOW, LONG_WINDOW } from '../public/contextring.js'

test('contextWindow is the standard window unless the model asks for 1M or usage already passed it', () => {
  assert.equal(contextWindow('opus[1m]', 10), LONG_WINDOW)
  for (const model of ['claude-sonnet-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-opus-5-5']) assert.equal(contextWindow(model, 10), LONG_WINDOW)
  for (const model of ['claude-opus-4-8', 'claude-haiku-5-5', 'claude-sonnet-4-5']) assert.equal(contextWindow(model, 10), STANDARD_WINDOW)
  assert.equal(contextWindow(null, 250_000), LONG_WINDOW)
  assert.equal(contextWindow(undefined), STANDARD_WINDOW)
})

test('contextRing gives the percent, level and room left', () => {
  assert.deepEqual(contextRing({ context: 50_000 }), { used: 50_000, limit: 200_000, percent: 25, level: 'ok', left: 150_000, caution: 100_000, danger: 160_000 })
  assert.deepEqual(contextRing({ context: 50_000, model: 'claude-sonnet-5-5' }), { used: 50_000, limit: 1_000_000, percent: 5, level: 'ok', left: 950_000, caution: 500_000, danger: 800_000 })
  assert.equal(contextRing({ context: 100_000 }).level, 'caution')
  assert.equal(contextRing({ context: 170_000 }).level, 'danger')
  assert.equal(contextRing({ context: 500_000, model: 'sonnet[1m]' }).percent, 50)
  assert.deepEqual(contextRing(null), { used: 0, limit: 200_000, percent: 0, level: 'ok', left: 200_000, caution: 100_000, danger: 160_000 })
})

test('contextRingTip lists used, window, left, model and responses', () => {
  const tip = contextRingTip({ context: 123_456, model: 'claude-opus-4-8', responses: 7 })
  assert.equal(tip.heading, 'Context 62% used')
  assert.match(tip.text, /compacting/)
  assert.deepEqual(tip.rows, [
    ['Used', '123,456 tokens'],
    ['Window', '200,000 tokens'],
    ['Left', '76,544 tokens'],
    ['Model', 'opus-4-8'],
    ['Responses', '7'],
  ])
})

test('contextRingTip reports the 1M window for a Claude 5 model', () => {
  const tip = contextRingTip({ context: 123_456, model: 'claude-opus-5-5' })
  assert.equal(tip.heading, 'Context 12% used')
  assert.deepEqual(tip.rows.slice(0, 3), [['Used', '123,456 tokens'], ['Window', '1,000,000 tokens'], ['Left', '876,544 tokens']])
})

test('contextRingTip falls back to the session model and skips missing rows', () => {
  const tip = contextRingTip({ context: 0 }, 'opus')
  assert.deepEqual(tip.rows.map(([label]) => label), ['Used', 'Window', 'Left', 'Model'])
  assert.equal(contextRingTip({ context: 0 }).rows.length, 3)
})
