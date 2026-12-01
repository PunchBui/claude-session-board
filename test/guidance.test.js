import test from 'node:test'
import assert from 'node:assert/strict'
import { BOARD_GUIDANCE, guidanceArgs } from '../lib/guidance.js'

test('board runs get the guidance as an appended system prompt', () => {
  assert.deepEqual(guidanceArgs(), ['--append-system-prompt', BOARD_GUIDANCE])
})

test('the guidance asks for background tasks and allows a stated, deliberate detach', () => {
  assert.match(BOARD_GUIDANCE, /run_in_background/)
  assert.match(BOARD_GUIDANCE, /nohup/)
  assert.match(BOARD_GUIDANCE, /say so in your reply/)
})
