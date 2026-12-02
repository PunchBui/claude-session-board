import test from 'node:test'
import assert from 'node:assert/strict'
import { setBounded, memoizeFor } from '../lib/cache.js'

test('a bounded map drops its oldest entries and a rewritten key counts as newest', () => {
  const map = new Map()
  for (const key of ['a', 'b', 'c']) setBounded(map, key, key.toUpperCase(), 3)
  setBounded(map, 'a', 'A2', 3)
  setBounded(map, 'd', 'D', 3)
  assert.deepEqual([...map.keys()], ['c', 'a', 'd'])
  assert.equal(map.get('a'), 'A2')
  for (let n = 0; n < 100; n++) setBounded(map, `k${n}`, n, 3)
  assert.equal(map.size, 3)
})

test('a memoized function is called again only after its time is up', () => {
  let clock = 0
  let calls = 0
  const read = memoizeFor((n) => { calls += 1; return n * 2 }, (n) => n, 1000, { now: () => clock })
  assert.equal(read(2), 4)
  assert.equal(read(2), 4)
  assert.equal(calls, 1)
  assert.equal(read(3), 6)
  clock = 1500
  assert.equal(read(2), 4)
  assert.equal(calls, 3)
})
