import test from 'node:test'
import assert from 'node:assert/strict'
import { newSessionIds, forgetIds } from '../public/autofocus.js'

const session = (id, over = {}) => ({ id, archived: false, ...over })

test('the first load only records a baseline', () => {
  const { fresh, next } = newSessionIds(null, [session('a'), session('b')], [])
  assert.deepEqual(fresh, [])
  assert.deepEqual([...next], ['a', 'b'])
})

test('a session that appears after the baseline is reported once', () => {
  const first = newSessionIds(null, [session('a')], []).next
  const second = newSessionIds(first, [session('a'), session('b')], [])
  assert.deepEqual(second.fresh, ['b'])
  assert.deepEqual(newSessionIds(second.next, [session('a'), session('b')], []).fresh, [])
})

test('archived and already focused sessions are skipped', () => {
  const known = new Set(['a'])
  const { fresh } = newSessionIds(known, [session('a'), session('b', { archived: true }), session('c'), session('d')], ['c'])
  assert.deepEqual(fresh, ['d'])
})

test('a session the user unfocused is not added again', () => {
  const known = newSessionIds(null, [session('a')], ['a']).next
  assert.deepEqual(newSessionIds(known, [session('a')], []).fresh, [])
})

test('a session started unfocused is not added to Focus', () => {
  const known = newSessionIds(null, [session('a')], []).next
  const { fresh } = newSessionIds(known, [session('a'), session('b', { unfocused: true }), session('c')], [])
  assert.deepEqual(fresh, ['c'])
})

test('a session that drops out of one poll and comes back is not reported again', () => {
  const baseline = newSessionIds(null, [session('a'), session('b')], ['a']).next
  const dropped = newSessionIds(baseline, [session('a')], ['a'])
  assert.deepEqual(dropped.fresh, [])
  assert.deepEqual(newSessionIds(dropped.next, [session('a'), session('b')], ['a']).fresh, [])
})

test('forgetIds drops ids whose focus request failed so the next refresh retries them', () => {
  const next = forgetIds(new Set(['a', 'b', 'c']), ['b'])
  assert.deepEqual([...next], ['a', 'c'])
  assert.deepEqual(newSessionIds(next, [session('a'), session('b'), session('c')], []).fresh, ['b'])
})
