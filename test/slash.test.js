import test from 'node:test'
import assert from 'node:assert/strict'
import { applySlash, freshCommand, sideCommand, slashToken } from '../public/slash.js'

test('the fresh-chat command needs whitespace or the end after it', () => {
  assert.equal(freshCommand('/new'), '')
  assert.equal(freshCommand('/new x'), 'x')
  assert.equal(freshCommand('/clear'), '')
  assert.equal(freshCommand('/RESET  now\nplease'), 'now\nplease')
  assert.equal(freshCommand('/new-feature add login'), null)
  assert.equal(freshCommand('/reset-db'), null)
  assert.equal(freshCommand('/clear-cache'), null)
  assert.equal(freshCommand('please /new'), null)
})

test('the side-chat command needs whitespace or the end after it', () => {
  assert.equal(sideCommand('/btw y'), 'y')
  assert.equal(sideCommand('/side'), '')
  assert.equal(sideCommand('/side-effects x'), null)
  assert.equal(sideCommand('/btw-notes y'), null)
  assert.equal(sideCommand('/new x'), null)
})

test('a slash token is found at the caret, at the start or after whitespace', () => {
  assert.deepEqual(slashToken('/ab', 3), { start: 0, end: 3, query: 'ab' })
  assert.deepEqual(slashToken('fix this /ab', 12), { start: 9, end: 12, query: 'ab' })
  assert.deepEqual(slashToken('fix\n/', 5), { start: 4, end: 5, query: '' })
  assert.deepEqual(slashToken('use /ab now', 7), { start: 4, end: 7, query: 'ab' })
  assert.equal(slashToken('see src/ab', 10), null)
  assert.equal(slashToken('/ab done', 8), null)
  assert.equal(slashToken('hello', 5), null)
})

test('accepting a suggestion replaces only the token at the caret', () => {
  assert.deepEqual(applySlash('/ab', slashToken('/ab', 3), 'abc'), { value: '/abc ', caret: 5 })
  assert.deepEqual(applySlash('fix /ab now', slashToken('fix /ab now', 7), 'abc'), { value: 'fix /abc now', caret: 9 })
  assert.deepEqual(applySlash('fix /a', slashToken('fix /a', 6), 'abc'), { value: 'fix /abc ', caret: 9 })
})
