import test from 'node:test'
import assert from 'node:assert/strict'
import { newScanState, absorbLine } from '../lib/scan.js'
import { loopOf, loopRecords } from '../lib/loops.js'
import { nextCronAt, parseCron } from '../lib/cron.js'
import { drivesLoops, dueTicks, pendingTicks } from '../lib/loopdriver.js'
import { refusalFor } from '../lib/guard.js'

const WAKE_SET = Date.parse('2026-12-01T04:35:41.000Z')
const CRON_SET = Date.parse('2026-11-27T09:18:29.000Z')
const minutes = (from, n) => from + n * 60_000
const iso = (ms) => new Date(ms).toISOString()
const feed = (state, entry) => absorbLine(state, JSON.stringify(entry))
const toolUse = (id, name, input, ms) => ({ type: 'assistant', timestamp: iso(ms), message: { id: `m${id}`, content: [{ type: 'tool_use', id, name, input }] } })
const toolResult = (id, content, ms) => ({ type: 'user', timestamp: iso(ms), message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
const prompted = (text, ms, turnOrigin = 'sdk') => ({ type: 'user', turnOrigin, timestamp: iso(ms), message: { role: 'user', content: text } })

const WAKE_PROMPT = 'Check jtb-batch-06b live migrate: read /tmp/run06b/status.txt'
const SLACK_PROMPT = 'watch this Slack thread for an answer and report any new replies'

function wakeSession() {
  const state = newScanState()
  feed(state, toolUse('w1', 'ScheduleWakeup', { delaySeconds: 300, prompt: WAKE_PROMPT, reason: 'watch' }, WAKE_SET))
  feed(state, toolResult('w1', 'Next wakeup scheduled for 11:40:00 (in 258s).', WAKE_SET))
  return state
}

function cronSession(prompt = SLACK_PROMPT, every = 10, id = 'c1', at = CRON_SET) {
  const state = newScanState()
  addCron(state, prompt, every, id, at)
  return state
}

function addCron(state, prompt, every, id, at) {
  feed(state, toolUse(id, 'CronCreate', { cron: `*/${every} * * * *`, prompt, recurring: true }, at))
  feed(state, toolResult(id, `Scheduled recurring job job${id} (Every ${every} minutes). Next run: soon.`, at))
}

const drivenView = (state, nowMs, over = {}) => loopOf(state.loops, { nowMs, working: false, idleMs: 600_000, driven: true, ...over })

test('cron expressions find their next match', () => {
  const base = new Date(2026, 11, 1, 10, 3, 20).getTime()
  assert.equal(nextCronAt('*/10 * * * *', base), new Date(2026, 11, 1, 10, 10).getTime())
  assert.equal(nextCronAt('0 9 * * *', base), new Date(2026, 11, 2, 9, 0).getTime())
  assert.equal(nextCronAt('30 14 * * 1-5', new Date(2026, 11, 4, 15, 0).getTime()), new Date(2026, 11, 7, 14, 30).getTime())
  assert.equal(nextCronAt('0,30 * * * *', base), new Date(2026, 11, 1, 10, 30).getTime())
  assert.equal(nextCronAt('5 0 * * 7', base), new Date(2026, 11, 6, 0, 5).getTime())
})

test('invalid cron expressions have no next run', () => {
  for (const bad of ['', 'nonsense', '* * * *', '61 * * * *', '*/0 * * * *', '5-1 * * * *']) {
    assert.equal(parseCron(bad), null)
    assert.equal(nextCronAt(bad, Date.now()), null)
  }
})

test('a wakeup that came due is fired by the board once, with its own prompt', () => {
  const state = wakeSession()
  assert.deepEqual(dueTicks(state.loops, { nowMs: minutes(WAKE_SET, 4) }), [])
  const [tick] = dueTicks(state.loops, { nowMs: minutes(WAKE_SET, 6) })
  assert.equal(tick.prompt, WAKE_PROMPT)
  assert.equal(tick.dueAt, minutes(WAKE_SET, 5))
})

test('a wakeup the board fires is recorded as fired and not driven again', () => {
  const state = wakeSession()
  feed(state, prompted(WAKE_PROMPT, minutes(WAKE_SET, 7)))
  assert.equal(state.loops.wakeup.firedAt, minutes(WAKE_SET, 7))
  assert.deepEqual(dueTicks(state.loops, { nowMs: minutes(WAKE_SET, 8) }), [])
})

test('the same text typed before the wakeup is due does not count as the wakeup firing', () => {
  const state = wakeSession()
  feed(state, prompted(WAKE_PROMPT, minutes(WAKE_SET, 1)))
  assert.equal(state.loops.wakeup.firedAt, null)
  assert.equal(dueTicks(state.loops, { nowMs: minutes(WAKE_SET, 6) }).length, 1)
})

test('a resumed turn that schedules the next wakeup keeps the loop going', () => {
  const state = wakeSession()
  feed(state, prompted(WAKE_PROMPT, minutes(WAKE_SET, 7)))
  feed(state, toolUse('w2', 'ScheduleWakeup', { delaySeconds: 300, prompt: WAKE_PROMPT }, minutes(WAKE_SET, 8)))
  feed(state, toolResult('w2', 'Next wakeup scheduled', minutes(WAKE_SET, 8)))
  assert.deepEqual(dueTicks(state.loops, { nowMs: minutes(WAKE_SET, 10) }), [])
  assert.equal(dueTicks(state.loops, { nowMs: minutes(WAKE_SET, 14) }).length, 1)
  assert.equal(drivenView(state, minutes(WAKE_SET, 10)).state, 'looping')
})

test('session ee93863b: a wakeup nobody fired for nearly two hours is dropped, not shown as stalled', () => {
  const state = wakeSession()
  const now = minutes(WAKE_SET, 113)
  assert.deepEqual(dueTicks(state.loops, { nowMs: now }), [])
  const loop = drivenView(state, now)
  assert.equal(loop.state, 'ended')
  assert.equal(loop.endReason, 'lapsed')
  const [record] = loopRecords(state.loops, { nowMs: now, working: false, idleMs: 600_000, driven: true })
  assert.equal(record.status, 'ended')
  assert.equal(record.endReason, 'lapsed')
})

test('a wakeup only a little overdue is still caught up, and reads as stalled until then', () => {
  const state = wakeSession()
  const now = minutes(WAKE_SET, 30)
  assert.equal(dueTicks(state.loops, { nowMs: now }).length, 1)
  assert.equal(drivenView(state, now).state, 'stalled')
  assert.equal(drivenView(state, now).driven, true)
})

test('sessions 0b73c2eb and ec349294: crons from four days ago are dropped and no longer shown', () => {
  const state = cronSession()
  const now = minutes(CRON_SET, 4 * 24 * 60)
  assert.deepEqual(dueTicks(state.loops, { nowMs: now }), [])
  assert.equal(drivenView(state, now), null)
  const [record] = loopRecords(state.loops, { nowMs: now, working: false, idleMs: 600_000, driven: true })
  assert.equal(record.status, 'ended')
  assert.equal(record.endReason, 'lapsed')
})

test('a cron the board was down for fires once, not once per missed interval', () => {
  const state = cronSession()
  const now = minutes(CRON_SET, 40)
  const ticks = dueTicks(state.loops, { nowMs: now })
  assert.equal(ticks.length, 1)
  feed(state, prompted(SLACK_PROMPT, now))
  assert.deepEqual(dueTicks(state.loops, { nowMs: minutes(CRON_SET, 41) }), [])
  assert.equal(state.loops.jobs.get('jobc1').lastFiredAt, now)
  assert.equal(dueTicks(state.loops, { nowMs: minutes(CRON_SET, 51) }).length, 1)
})

test('a cron is not due before its interval has passed', () => {
  const state = cronSession()
  assert.deepEqual(dueTicks(state.loops, { nowMs: minutes(CRON_SET, 9) }), [])
})

test('two jobs with the same prompt are driven as one', () => {
  const state = cronSession()
  addCron(state, SLACK_PROMPT, 10, 'c2', minutes(CRON_SET, 2))
  const ticks = dueTicks(state.loops, { nowMs: minutes(CRON_SET, 20) })
  assert.equal(ticks.length, 1)
  assert.match(ticks[0].key, /jobc2/)
})

test('a deleted cron and an expired cron are not driven', () => {
  const deleted = cronSession()
  feed(deleted, toolUse('d1', 'CronDelete', { id: 'jobc1' }, minutes(CRON_SET, 5)))
  assert.deepEqual(dueTicks(deleted.loops, { nowMs: minutes(CRON_SET, 20) }), [])

  const expired = cronSession()
  feed(expired, prompted(SLACK_PROMPT, minutes(CRON_SET, 7 * 24 * 60 - 5)))
  assert.deepEqual(dueTicks(expired.loops, { nowMs: minutes(CRON_SET, 7 * 24 * 60 + 3) }), [])
})

test('a stopped self-paced loop is not driven', () => {
  const state = wakeSession()
  feed(state, toolUse('w9', 'ScheduleWakeup', { stop: true }, minutes(WAKE_SET, 2)))
  assert.deepEqual(dueTicks(state.loops, { nowMs: minutes(WAKE_SET, 6) }), [])
})

test('non-interval cron expressions are driven at their own time', () => {
  const state = newScanState()
  const created = new Date(2026, 11, 1, 8, 0).getTime()
  feed(state, toolUse('n1', 'CronCreate', { cron: '0 9 * * *', prompt: 'morning check', recurring: true }, created))
  feed(state, toolResult('n1', 'Scheduled recurring job nine (At 9:00). Next run: soon.', created))
  assert.deepEqual(dueTicks(state.loops, { nowMs: new Date(2026, 11, 1, 8, 59).getTime() }), [])
  assert.equal(dueTicks(state.loops, { nowMs: new Date(2026, 11, 1, 9, 1).getTime() }).length, 1)
  assert.equal(drivenView(state, new Date(2026, 11, 1, 8, 30).getTime()).nextAt, new Date(2026, 11, 1, 9, 0).getTime())
})

test('ticks already fired or already queued are held back', () => {
  const state = cronSession()
  const ticks = dueTicks(state.loops, { nowMs: minutes(CRON_SET, 12) })
  assert.equal(pendingTicks(ticks, { fired: new Map(), queuedPrompts: [] }).length, 1)
  assert.equal(pendingTicks(ticks, { fired: new Map([[ticks[0].key, 1]]), queuedPrompts: [] }).length, 0)
  assert.equal(pendingTicks(ticks, { fired: new Map(), queuedPrompts: [`  ${SLACK_PROMPT}\n`] }).length, 0)
})

test('only live, unarchived board sessions that own their loops are driven', () => {
  assert.equal(drivesLoops({ source: 'board' }), true)
  assert.equal(drivesLoops({ source: 'board', isArchived: true }), false)
  assert.equal(drivesLoops({ source: 'board', sideChatOf: 'local_board-8e6b1c1e-6b8f-4b2a-9d3a-0123456789ab' }), false)
  assert.equal(drivesLoops({ source: 'desktop' }), false)
  assert.equal(drivesLoops({}), false)
})

test('a desktop session with a loop long overdue reads as ended, not stalled forever', () => {
  const state = wakeSession()
  const view = (minutesLater) => loopOf(state.loops, { nowMs: minutes(WAKE_SET, minutesLater), working: false, idleMs: 600_000 })
  assert.equal(view(60).state, 'stalled')
  assert.equal(view(60).driven, false)
  assert.equal(view(7 * 60).state, 'ended')
  assert.equal(view(7 * 60).endReason, 'lapsed')
})

test('a session that is working right now is never called lapsed', () => {
  const state = wakeSession()
  const loop = loopOf(state.loops, { nowMs: minutes(WAKE_SET, 600), working: true, idleMs: 0, driven: true })
  assert.notEqual(loop?.endReason, 'lapsed')
})

test('a loop the board drives does not block the board from firing its own tick', () => {
  const card = (driven) => ({ live: null, active: false, touchedAt: 0, loop: { state: 'looping', nextAt: 1000, driven } })
  assert.equal(refusalFor({ card: card(false), run: null, nowMs: 1000, lookaheadMs: 60_000 })?.code, 'loop')
  assert.equal(refusalFor({ card: card(true), run: null, nowMs: 1000, lookaheadMs: 60_000 }), null)
})
