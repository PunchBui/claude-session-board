import test from 'node:test'
import assert from 'node:assert/strict'
import { boardGuidance, guidanceArgs } from '../lib/guidance.js'

const paths = { node: '/usr/bin/node', script: '/board/scripts/csb-job.mjs' }

test('board runs get the guidance as an appended system prompt', () => {
  assert.deepEqual(guidanceArgs(paths), ['--append-system-prompt', boardGuidance(paths)])
})

test('the guidance asks for background tasks and points detached work at the launcher', () => {
  const text = boardGuidance(paths)
  assert.match(text, /run_in_background/)
  assert.match(text, /nohup/)
  assert.match(text, /\/usr\/bin\/node \/board\/scripts\/csb-job\.mjs --name/)
  assert.match(text, /--adopt <pid>/)
  assert.match(text, /where its log is/)
  assert.match(text, /stop scheduling/)
})

test('board runs are told not to wait on a foreground sleep', () => {
  assert.match(boardGuidance(paths), /long sleep or a sleep-and-poll loop in a foreground Bash call/)
})

test('board runs are told to build widgets that fit the chat column', () => {
  assert.match(boardGuidance(paths), /chat column about 700px wide/)
  assert.match(boardGuidance(paths), /overflow-wrap:anywhere/)
})
