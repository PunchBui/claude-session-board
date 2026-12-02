import test from 'node:test'
import assert from 'node:assert/strict'
import { parseProcesses, sessionProcessOf } from '../lib/procs.js'
import { healthOf } from '../lib/health.js'

const SID = '365879ef-c370-4f5c-9eb2-ad75404b9be4'
const table = (java) => parseProcesses([
  `  100     1   0.2 /Users/me/.local/bin/claude -p --session-id ${SID} --input-format stream-json`,
  '  101   100   0.0 /bin/zsh -c sbt test',
  `  102   101 ${java} /usr/bin/java -Xmx8G -jar sbt-launch.jar`,
  '  200     1  12.0 /Users/me/.local/bin/claude -p --session-id aaaaaaaa-0000-0000-0000-000000000000',
  '  300     1   1.0 /usr/bin/ssh host',
].join('\n'))

test('parseProcesses reads pid, parent, cpu and the full command', () => {
  const [first] = table('0.0')
  assert.deepEqual(first, { pid: 100, ppid: 1, cpu: 0.2, command: `/Users/me/.local/bin/claude -p --session-id ${SID} --input-format stream-json` })
})

test('the session process is found by its session id and its descendants are summed', () => {
  const proc = sessionProcessOf(table('713.5'), SID)
  assert.equal(proc.pid, 100)
  assert.equal(proc.children, 2)
  assert.equal(proc.busy, true)
  assert.equal(proc.cpu, 713.5)
})

test('descendants using no cpu make the session process not busy', () => {
  const proc = sessionProcessOf(table('0.0'), SID)
  assert.equal(proc.children, 2)
  assert.equal(proc.busy, false)
})

test('an unknown session id or a missing one has no process', () => {
  assert.equal(sessionProcessOf(table('0.0'), 'bbbbbbbb-0000-0000-0000-000000000000'), null)
  assert.equal(sessionProcessOf(table('0.0'), null), null)
})

test('a process id that mentions the session only in a non-claude command is ignored', () => {
  const rows = parseProcesses(`  9  1 0.0 /usr/bin/grep ${SID}`)
  assert.equal(sessionProcessOf(rows, SID), null)
})

const NOW = 50_000_000
const base = { nowMs: NOW, mtimeMs: NOW - 11 * 60_000, working: true, live: { attention: null, subagents: [] }, otherBackground: false }

test('a quiet session whose process has busy children is busy, not stalled', () => {
  const health = healthOf({ ...base, proc: { busy: true, children: 2 } })
  assert.equal(health.kind, 'busy')
  assert.equal(health.quietMs, 11 * 60_000)
})

test('a session quiet for 10 minutes with nothing busy under its process is stalled', () => {
  assert.equal(healthOf({ ...base, proc: { busy: false, children: 0 } }).kind, 'stalled')
  assert.equal(healthOf({ ...base, proc: { busy: false, children: 2 } }).kind, 'stalled')
})

test('under 10 minutes quiet and idle is ok', () => {
  assert.equal(healthOf({ ...base, mtimeMs: NOW - 9 * 60_000, proc: { busy: false, children: 0 } }).kind, 'ok')
})

test('no process, not working, a question, subagents or another background task give no verdict', () => {
  const proc = { busy: false, children: 0 }
  assert.equal(healthOf({ ...base, proc: null }), null)
  assert.equal(healthOf({ ...base, working: false, proc }), null)
  assert.equal(healthOf({ ...base, live: { attention: { kind: 'question' }, subagents: [] }, proc }), null)
  assert.equal(healthOf({ ...base, live: { attention: null, subagents: [{}] }, proc }), null)
  assert.equal(healthOf({ ...base, otherBackground: true, proc }), null)
})
