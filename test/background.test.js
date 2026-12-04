import test from 'node:test'
import assert from 'node:assert/strict'
import { newScanState, absorbLine } from '../lib/scan.js'
import { backgroundTasks, backgroundCounts, sessionBackground, safeOutputPath, readableOutputPath, sleepWaitOf } from '../lib/background.js'
import { diffBackground, diffDetached } from '../public/loops.js'

const T0 = Date.parse('2026-10-30T03:00:00.000Z')
const iso = (minutes) => new Date(T0 + minutes * 60_000).toISOString()
const feed = (state, entry) => absorbLine(state, JSON.stringify(entry))
const use = (id, name, input, at) => ({ type: 'assistant', timestamp: iso(at), message: { id: `m${id}`, content: [{ type: 'tool_use', id, name, input }] } })
const result = (id, content, toolUseResult, at) => ({ type: 'user', timestamp: iso(at), toolUseResult, message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
const notify = (body, at) => ({ type: 'user', timestamp: iso(at), origin: { kind: 'task-notification' }, message: { content: `<task-notification>${body}</task-notification>` } })
const tasks = (state, minutes = 0, idleMs = 0) => backgroundTasks(state.background, { nowMs: T0 + minutes * 60_000, idleMs })

function startCommand(state, id = 'bg1', at = 0) {
  feed(state, use(`t-${id}`, 'Bash', { command: 'node server.js', description: 'Start the board server', run_in_background: true }, at))
  feed(state, result(`t-${id}`, `Command running in background with ID: ${id}. Output is being written to: /private/tmp/claude-502/proj/sess/tasks/${id}.output. You will be notified.`, { backgroundTaskId: id }, at))
}

test('a background command is running until its notification arrives', () => {
  const state = newScanState()
  startCommand(state)
  const [task] = tasks(state, 5)
  assert.equal(task.status, 'running')
  assert.equal(task.kind, 'command')
  assert.equal(task.description, 'Start the board server')
  assert.equal(task.hasOutput, true)
  assert.equal(task.durationMs, 5 * 60_000)
})

test('a notification queued while the model was mid-tool-call still ends the task', () => {
  const state = newScanState()
  startCommand(state)
  const body = '<task-notification><task-id>bg1</task-id><status>completed</status><summary>Background command "Start the board server" completed (exit code 0)</summary></task-notification>'
  feed(state, { type: 'attachment', timestamp: iso(3), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: body } })
  const [task] = tasks(state, 5)
  assert.equal(task.status, 'completed')
  assert.equal(task.exitCode, 0)
})

test('queued attachments that are not task notifications are ignored', () => {
  const state = newScanState()
  startCommand(state)
  feed(state, { type: 'attachment', timestamp: iso(3), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>' } })
  assert.equal(tasks(state, 5)[0].status, 'running')
})

test('foreground commands are ignored', () => {
  const state = newScanState()
  feed(state, use('t1', 'Bash', { command: 'ls' }, 0))
  feed(state, result('t1', 'file', {}, 0))
  assert.equal(tasks(state).length, 0)
})

test('a foreground sleep of 30 seconds or more shows as a wait until its result arrives', () => {
  const state = newScanState()
  feed(state, use('s1', 'Bash', { command: 'sleep 120 && gh run view', description: 'Wait for the deploy' }, 0))
  const [running] = tasks(state, 1)
  assert.equal(running.kind, 'wait')
  assert.equal(running.status, 'running')
  assert.equal(running.description, 'Wait for the deploy')
  assert.equal(running.timeoutMs, 120_000)
  feed(state, result('s1', 'ok', {}, 2))
  const [done] = tasks(state, 3)
  assert.equal(done.status, 'completed')
  assert.equal(done.endedAt, T0 + 2 * 60_000)
  assert.equal(done.durationMs, 2 * 60_000)
})

test('an interrupted wait is stopped', () => {
  const state = newScanState()
  feed(state, use('s1', 'Bash', { command: 'sleep 300' }, 0))
  feed(state, result('s1', 'interrupted', { interrupted: true }, 1))
  assert.equal(tasks(state, 2)[0].status, 'stopped')
})

test('short sleeps and commands without a sleep are not waits', () => {
  assert.equal(sleepWaitOf({ command: 'sleep 5 && ls' }), null)
  assert.equal(sleepWaitOf({ command: 'sleep 0.5' }), null)
  assert.equal(sleepWaitOf({ command: 'ls -la' }), null)
  assert.equal(sleepWaitOf({ command: 'echo "sleepy 90"' }), null)
  assert.deepEqual(sleepWaitOf({ command: 'sleep 2m' }), { ms: 120_000 })
  assert.deepEqual(sleepWaitOf({ command: 'sleep 20; sleep 20' }), { ms: 40_000 })
})

test('a sleep-and-poll loop is a wait whatever the sleep length, limited by the Bash timeout', () => {
  assert.deepEqual(sleepWaitOf({ command: 'until curl -sf localhost:4747; do sleep 2; done', timeout: 180000 }), { ms: 180000 })
  assert.deepEqual(sleepWaitOf({ command: 'while true; do check; sleep 5; done' }), { ms: null })
})

test('words inside a heredoc body or a different loop do not make a wait', () => {
  const script = "python3 - <<'E'\nwhile True:\n    print('sleep 90')\nE"
  assert.equal(sleepWaitOf({ command: script }), null)
  assert.equal(sleepWaitOf({ command: 'while read line; do echo $line; done < f' }), null)
  assert.deepEqual(sleepWaitOf({ command: "cat <<'E'\nx\nE\nuntil ping -c1 host; do sleep 3; done" }), { ms: null })
})

test('a wait whose result never arrives on a long-quiet session is unknown, not running', () => {
  const state = newScanState()
  feed(state, use('s1', 'Bash', { command: 'sleep 60' }, 0))
  assert.equal(tasks(state, 1, 30_000)[0].status, 'running')
  assert.equal(tasks(state, 30, 30 * 60_000)[0].status, 'unknown')
})

test('waits are listed on the session card but never counted for the finished alert', () => {
  const state = newScanState()
  feed(state, use('s1', 'Bash', { command: 'sleep 90' }, 0))
  const card = sessionBackground(state.background, { nowMs: T0 + 60_000, idleMs: 0 })
  assert.equal(card.running, 1)
  assert.equal(card.tasks[0].kind, 'wait')
  assert.deepEqual(backgroundCounts(state.background, { nowMs: T0 + 60_000, idleMs: 0 }), { running: 0, done: 0, failed: 0, lastEndedAt: null })
})

test('completion and failure notifications set status, exit code and end time', () => {
  const state = newScanState()
  startCommand(state, 'ok1')
  startCommand(state, 'bad1', 1)
  feed(state, notify('<task-id>ok1</task-id><status>completed</status><summary>Background command "x" completed (exit code 0)</summary>', 4))
  feed(state, notify('<task-id>bad1</task-id><status>failed</status><summary>Background command "x" failed with exit code 143</summary>', 6))
  const byId = Object.fromEntries(tasks(state, 10).map((t) => [t.id, t]))
  assert.deepEqual([byId.ok1.status, byId.ok1.exitCode, byId.ok1.durationMs], ['completed', 0, 4 * 60_000])
  assert.deepEqual([byId.bad1.status, byId.bad1.exitCode], ['failed', 143])
})

test('a time-limit kill and an orphaned stop are recorded', () => {
  const state = newScanState()
  startCommand(state, 'k1')
  startCommand(state, 's1')
  startCommand(state, 's2')
  feed(state, notify('<task-id>k1</task-id><status>killed</status><summary>stopped after reaching its background time limit</summary>', 10))
  feed(state, notify('<task-id>s1</task-id><task-id>s2</task-id><task-id>__orphan_summary__:shell</task-id><status>stopped</status><summary>2 tasks did not finish</summary>', 20))
  assert.deepEqual(tasks(state, 30).map((t) => t.status), ['killed', 'stopped', 'stopped'])
})

test('a monitor collects events and expires', () => {
  const state = newScanState()
  feed(state, use('m1', 'Monitor', { command: 'watch mr', description: 'MR 478', timeout_ms: 600000 }, 0))
  feed(state, result('m1', 'Monitor started (task mon1, expires in 10m)', { taskId: 'mon1', timeoutMs: 600000, persistent: false }, 0))
  feed(state, notify('<task-id>mon1</task-id><summary>Monitor event: "MR 478"</summary><event>state opened replies 0</event>', 3))
  feed(state, notify('<task-id>mon1</task-id><summary>Monitor event: "MR 478"</summary><event>state opened replies 1</event>', 6))
  let [monitor] = tasks(state, 7)
  assert.deepEqual([monitor.kind, monitor.status, monitor.eventCount, monitor.expiresAt], ['monitor', 'running', 2, T0 + 600_000])
  feed(state, notify('<task-id>mon1</task-id><summary>Monitor event: "MR 478"</summary><event>[Monitor expired after 10m with 2 events delivered. Re-arm it.]</event>', 10))
  ;[monitor] = tasks(state, 11)
  assert.equal(monitor.status, 'expired')
  assert.equal(monitor.events.length, 2)
})

test('a stream that ends is completed', () => {
  const state = newScanState()
  feed(state, use('m1', 'Monitor', { command: 'watch', description: 'w' }, 0))
  feed(state, result('m1', 'Monitor started (task mon2, expires in 10m)', { taskId: 'mon2' }, 0))
  feed(state, notify('<task-id>mon2</task-id><status>completed</status><summary>Monitor "w" stream ended</summary><event>ALL RESOLVED</event>', 5))
  const [monitor] = tasks(state, 6)
  assert.deepEqual([monitor.status, monitor.eventCount], ['completed', 1])
})

test('a task that never reports back on a long-quiet session is unknown', () => {
  const state = newScanState()
  startCommand(state)
  assert.equal(tasks(state, 5, 25 * 3_600_000)[0].status, 'unknown')
  assert.equal(tasks(state, 5, 1000)[0].status, 'running')
})

test('only task output files are readable', () => {
  assert.equal(safeOutputPath('/private/tmp/claude-502/-Users-me-repo/abc-123/tasks/bg1.output'), true)
  assert.equal(safeOutputPath('/etc/passwd'), false)
  assert.equal(safeOutputPath('/private/tmp/claude-502/x/tasks/../../../../etc/passwd'), false)
  assert.equal(safeOutputPath('/private/tmp/claude-502/x/tasks/a.txt'), false)
  assert.equal(safeOutputPath(null), false)
})

test('counts only recent finished tasks and ignores stale running ones', () => {
  const state = newScanState()
  startCommand(state, 'ok1')
  startCommand(state, 'bad1', 1)
  startCommand(state, 'run1', 2)
  feed(state, notify('<task-id>ok1</task-id><status>completed</status><summary>done</summary>', 4))
  feed(state, notify('<task-id>bad1</task-id><status>failed</status><summary>boom</summary>', 6))
  const now = T0 + 10 * 60_000
  assert.deepEqual(backgroundCounts(state.background, { nowMs: now, idleMs: 60_000 }), { running: 1, done: 2, failed: 1, lastEndedAt: T0 + 6 * 60_000 })
  assert.equal(backgroundCounts(state.background, { nowMs: now, idleMs: 2 * 24 * 3_600_000 }).running, 0)
  assert.equal(backgroundCounts(state.background, { nowMs: T0 + 3 * 3_600_000, idleMs: 60_000 }).done, 0)
})

test('diffBackground announces when a session runs out of running tasks', () => {
  const session = (running, over = {}) => ({ id: 's1', title: 'Deploy', background: { running, done: 2, failed: 0, lastEndedAt: 1, ...over } })
  assert.equal(diffBackground(null, [session(2)]).events.length, 0)
  const first = diffBackground(null, [session(2)]).next
  assert.equal(diffBackground(first, [session(1)]).events.length, 0)
  const done = diffBackground(first, [session(0)])
  assert.deepEqual(done.events.map((e) => [e.kind, e.message]), [['bgdone', '2 background tasks finished']])
  assert.equal(diffBackground(done.next, [session(0)]).events.length, 0)
  assert.equal(diffBackground(first, [session(0, { failed: 1 })]).events[0].kind, 'bgfailed')
})

test('diffBackground keeps the last running count while a session has no background counts', () => {
  const counted = (running) => ({ id: 's1', title: 'Deploy', background: { running, done: 2, failed: 0, lastEndedAt: 1 } })
  const unknown = { id: 's1', title: 'Deploy', background: null }
  const first = diffBackground(null, [counted(2)]).next
  const gap = diffBackground(first, [unknown])
  assert.deepEqual(gap.events, [])
  assert.equal(gap.next.get('s1'), 2)
  assert.deepEqual(diffBackground(gap.next, [counted(0)]).events.map((e) => e.kind), ['bgdone'])
  assert.equal(diffBackground(null, [unknown]).next.get('s1'), 0)
  assert.equal(diffBackground(gap.next, [{ id: 's1', title: 'Deploy' }]).events.length, 0)
})

test('sessionBackground lists running tasks first, keeps recent finishes, and drops old ones', () => {
  const state = newScanState()
  startCommand(state, 'old', 0)
  startCommand(state, 'bad', 1)
  startCommand(state, 'live', 2)
  feed(state, notify('<task-id>old</task-id><status>completed</status><summary>Background command finished (exit code 0)</summary>', 3))
  feed(state, notify('<task-id>bad</task-id><status>failed</status><summary>Background command failed (exit code 2)</summary>', 20))
  const view = sessionBackground(state.background, { nowMs: T0 + 25 * 60_000, idleMs: 60_000 })
  assert.equal(view.running, 1)
  assert.deepEqual(view.tasks.map((task) => [task.id, task.status]), [['live', 'running'], ['bad', 'failed']])
  assert.equal(view.tasks[0].label, 'Start the board server')
  assert.equal(view.tasks[1].exitCode, 2)
  assert.equal(view.hidden, 0)
})

test('sessionBackground caps the list and reports how many are hidden', () => {
  const state = newScanState()
  for (let i = 0; i < 5; i += 1) startCommand(state, `t${i}`, i)
  const view = sessionBackground(state.background, { nowMs: T0 + 10 * 60_000, idleMs: 0, limit: 3 })
  assert.equal(view.running, 5)
  assert.equal(view.tasks.length, 3)
  assert.equal(view.hidden, 2)
})

test('sessionBackground treats a long-quiet session as having nothing running', () => {
  const state = newScanState()
  startCommand(state, 'bg1', 0)
  const view = sessionBackground(state.background, { nowMs: T0 + 3 * 24 * 3_600_000, idleMs: 2 * 24 * 3_600_000 })
  assert.equal(view.running, 0)
  assert.deepEqual(view.tasks, [])
})

function startMonitor(state, id, timeoutMs, at = 0) {
  feed(state, use(`t-${id}`, 'Monitor', { command: 'tail -f x.log', description: 'Watch the log', timeout_ms: timeoutMs }, at))
  feed(state, result(`t-${id}`, `Monitor started (task ${id})`, { taskId: id, timeoutMs, persistent: false }, at))
}

test('a task ended with TaskStop is stopped even though no notification follows', () => {
  const state = newScanState()
  startMonitor(state, 'mon1', 30 * 60_000)
  feed(state, use('stop1', 'TaskStop', { task_id: 'mon1' }, 2))
  feed(state, result('stop1', '{"message":"Successfully stopped task: mon1 (tail -f x.log)","task_id":"mon1"}', { message: 'Successfully stopped task: mon1 (tail -f x.log)', task_id: 'mon1', task_type: 'local_bash' }, 2))
  const [task] = tasks(state, 600, 600 * 60_000)
  assert.equal(task.status, 'stopped')
  assert.equal(task.durationMs, 2 * 60_000)
  assert.equal(backgroundCounts(state.background, { nowMs: T0 + 3 * 60_000, idleMs: 0 }).running, 0)
})

test('a TaskStop on an unknown or already ended task changes nothing', () => {
  const state = newScanState()
  startCommand(state, 'bg1')
  feed(state, notify('<task-id>bg1</task-id><status>completed</status><summary>Background command "x" completed (exit code 0)</summary>', 3))
  feed(state, use('stop1', 'TaskStop', { task_id: 'bg1' }, 4))
  feed(state, result('stop1', 'ok', { message: 'Successfully stopped task: bg1 (x)', task_id: 'bg1' }, 4))
  feed(state, result('stop2', 'ok', { message: 'Successfully stopped task: nope (x)', task_id: 'nope' }, 5))
  assert.equal(tasks(state, 6)[0].status, 'completed')
  assert.equal(tasks(state, 6).length, 1)
})

test('a monitor past its timeout whose expiry notice never arrived shows as expired, not running', () => {
  const state = newScanState()
  startMonitor(state, 'mon2', 30 * 60_000)
  assert.equal(tasks(state, 31)[0].status, 'running')
  const [task] = tasks(state, 120, 60_000)
  assert.equal(task.status, 'expired')
  assert.equal(task.durationMs, 30 * 60_000)
  assert.equal(backgroundCounts(state.background, { nowMs: T0 + 120 * 60_000, idleMs: 60_000 }).running, 0)
  assert.equal(sessionBackground(state.background, { nowMs: T0 + 120 * 60_000, idleMs: 60_000 }).running, 0)
})

const card = (tasks) => ({ id: 'c1', title: 'Deploy', backgroundTasks: { running: 0, tasks } })
const job = (status, over = {}) => ({ id: 'j1', kind: 'detached', label: 'build', status, exitCode: null, ...over })

test('diffDetached announces a detached job that stops running', () => {
  const first = diffDetached(null, [card([job('running')])])
  assert.equal(first.events.length, 0)
  const done = diffDetached(first.next, [card([job('completed', { exitCode: 0 })])])
  assert.deepEqual(done.events.map((e) => [e.id, e.kind, e.message]), [['c1', 'bgdone', 'build finished']])
  assert.equal(diffDetached(done.next, [card([job('completed', { exitCode: 0 })])]).events.length, 0)
})

test('diffDetached reports a failed job and ignores transcript tasks and unseen jobs', () => {
  const first = diffDetached(null, [card([job('running'), { id: 't1', kind: 'shell', status: 'running' }])])
  const next = diffDetached(first.next, [card([job('failed', { exitCode: 2 }), { id: 't1', kind: 'shell', status: 'completed' }])])
  assert.deepEqual(next.events.map((e) => [e.kind, e.message]), [['bgfailed', 'build failed']])
  assert.equal(diffDetached(new Set(), [card([job('completed', { exitCode: 0 })])]).events.length, 0)
})

test('a foreground command with a timeout over two minutes shows as a wait until its result arrives', () => {
  const state = newScanState()
  feed(state, use('f1', 'Bash', { command: 'sbt test', description: 'Run the full suite', timeout: 900_000 }, 0))
  const [running] = tasks(state, 12)
  assert.equal(running.kind, 'wait')
  assert.equal(running.status, 'running')
  assert.equal(running.timeoutMs, 900_000)
  feed(state, result('f1', 'ok', {}, 13))
  assert.equal(tasks(state, 14)[0].status, 'completed')
})

test('a foreground command at the default two minute timeout or less is not a wait', () => {
  assert.equal(sleepWaitOf({ command: 'sbt test' }), null)
  assert.equal(sleepWaitOf({ command: 'sbt test', timeout: 120_000 }), null)
  assert.deepEqual(sleepWaitOf({ command: 'sleep 5 && sbt test', timeout: 600_000 }), { ms: 600_000 })
  assert.deepEqual(sleepWaitOf({ command: 'sleep 120 && gh run view' }), { ms: 120_000 })
})

test('a long foreground command past its own timeout and grace turns unknown', () => {
  const state = newScanState()
  feed(state, use('f2', 'Bash', { command: 'sbt test', timeout: 600_000 }, 0))
  assert.equal(tasks(state, 5, 5 * 60_000)[0].status, 'running')
  assert.equal(tasks(state, 20, 13 * 60_000)[0].status, 'unknown')
})

test('a task output path is readable only when its real path is still a task output file', () => {
  const good = '/private/tmp/claude-502/x/tasks/bg1.output'
  assert.equal(readableOutputPath(good, { real: (path) => path }), true)
  assert.equal(readableOutputPath(good, { real: () => '/etc/passwd' }), false)
  assert.equal(readableOutputPath(good, { real: () => '/Users/me/.ssh/bg1.output' }), false)
  assert.equal(readableOutputPath(good, { real: () => { throw new Error('ENOENT') } }), false)
  assert.equal(readableOutputPath('/etc/passwd', { real: (path) => path }), false)
})
