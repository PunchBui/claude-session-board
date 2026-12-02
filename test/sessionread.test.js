import test from 'node:test'
import assert from 'node:assert/strict'
import { readSessionFiles } from '../lib/sessionread.js'

const files = { a: '{"sessionId":"s1"}', b: '{"sessionId":"s2"}', none: '{"x":1}' }
const read = async (name) => {
  if (!(name in files)) throw new Error('ENOENT')
  return files[name]
}

test('every session file read cleanly is a complete read', async () => {
  const result = await readSessionFiles(['a', 'b'], read)
  assert.deepEqual(result.raws.map((raw) => raw.sessionId), ['s1', 's2'])
  assert.equal(result.complete, true)
})

test('a file that cannot be read or parsed makes the read incomplete but keeps the others', async () => {
  const unreadable = await readSessionFiles(['a', 'gone'], read)
  assert.deepEqual(unreadable.raws.map((raw) => raw.sessionId), ['s1'])
  assert.equal(unreadable.complete, false)
  const broken = await readSessionFiles(['a'], async () => '{oops')
  assert.equal(broken.complete, false)
})

test('a file without a session id is skipped without making the read incomplete', async () => {
  const result = await readSessionFiles(['a', 'none'], read)
  assert.equal(result.raws.length, 1)
  assert.equal(result.complete, true)
})
