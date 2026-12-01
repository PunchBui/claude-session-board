import test from 'node:test'
import assert from 'node:assert/strict'
import { isExperimentKey, isTestPath, keysInLine, keysFromDiff, needsScan, scanMrs, createExperimentScanner, parseStatusReport, parseStatusItem, recordStatus, applyPrefs, storeOf, platformPhase, nextStep, codeState, stageOf, buildExperiments, keysToCheck, experimentMilestones, reportTime, trimScans } from '../lib/experiments.js'

const MR = (iid, over = {}) => ({ url: `https://gitlab.example.com/team/app/-/merge_requests/${iid}`, ref: `team/app!${iid}`, title: `ABC-${iid} change`, branch: `abc-${iid}-change`, state: 'merged', createdAt: iid * 1000, mergedAt: iid * 1000 + 500, updatedAt: iid * 1000 + 500, ...over })
const DAY = 86_400_000

test('experiment keys look like a project key with a number and optional suffixes', () => {
  for (const key of ['ABC-1274', 'ABC-1218-JP', 'ABC-1049-DIRECT', 'X1-2-A-B']) assert.equal(isExperimentKey(key), true, key)
  for (const key of ['abc-1', 'ABC', 'ABC-', 'A-1', 'ABC-12345678', 42]) assert.equal(isExperimentKey(key), false, String(key))
})

test('test, spec and feature files are skipped', () => {
  for (const path of ['src/test/scala/FooSpec.scala', 'app/__tests__/a.js', 'a/b.test.ts', 'Foo.Tests/BarTests.cs', 'e2e-functional-test/x.feature', 'pkg/a_test.go']) assert.equal(isTestPath(path), true, path)
  for (const path of ['src/main/scala/YplExperiments.scala', 'CrossCutting/ExperimentIds.cs', 'lib/latest.js']) assert.equal(isTestPath(path), false, path)
})

test('a quoted key is found with the name it is assigned to', () => {
  assert.deepEqual(keysInLine('        public const string ChildPricePercentageTypeFix = "ABC-1274";'), [{ key: 'ABC-1274', name: 'ChildPricePercentageTypeFix' }])
  assert.deepEqual(keysInLine("  val FIX_GAP = 'ABC-1141'"), [{ key: 'ABC-1141', name: 'FIX_GAP' }])
  assert.deepEqual(keysInLine('  FixAge: `ABC-9-JP`,'), [{ key: 'ABC-9-JP', name: 'FixAge' }])
  assert.deepEqual(keysInLine('  isUserB("ABC-7")'), [{ key: 'ABC-7', name: null }])
  assert.deepEqual(keysInLine('  log("ABC-7 children above age")'), [])
  assert.deepEqual(keysInLine('// ABC-7 fixes the thing'), [])
  assert.deepEqual(keysInLine('  val encoding = "UTF-8"'), [])
})

test('a diff gives the keys it adds and removes, skipping tests and moved constants', () => {
  const files = [
    { new_path: 'src/Ids.cs', diff: '@@ -1 +1 @@\n+    public const string KillSwitchNewOcc = "ABC-588";\n-    public const string Old = "ABC-100";\n+    const Moved = "ABC-5"\n-    const Moved = "ABC-5"\n context "ABC-9"' },
    { new_path: 'src/test/FooSpec.scala', diff: '+  "ABC-777"' },
    { new_path: 'src/other.js', diff: '--- a/src/other.js\n+++ b/src/other.js\n+  isB("ABC-588")' },
  ]
  const { added, removed } = keysFromDiff(files)
  assert.deepEqual(added, [{ key: 'ABC-588', name: 'KillSwitchNewOcc', file: 'src/Ids.cs', killSwitch: true }])
  assert.deepEqual(removed, [{ key: 'ABC-100', name: 'Old', file: 'src/Ids.cs', killSwitch: false }])
})

test('merged MRs are scanned once, open ones again when they change, closed ones never', () => {
  assert.equal(needsScan(MR(1), undefined), true)
  assert.equal(needsScan(MR(1), { state: 'merged', updatedAt: 1 }), false)
  assert.equal(needsScan(MR(1, { state: 'opened', updatedAt: 10 }), { state: 'opened', updatedAt: 10 }), false)
  assert.equal(needsScan(MR(1, { state: 'opened', updatedAt: 11 }), { state: 'opened', updatedAt: 10 }), true)
  assert.equal(needsScan(MR(1, { state: 'merged', updatedAt: 10 }), { state: 'opened', updatedAt: 10 }), true)
  assert.equal(needsScan(MR(1, { state: 'closed' }), undefined), false)
  assert.equal(needsScan(MR(1), { state: 'merged', error: 'timeout' }), true)
})

test('scanning reads each MR diff page by page and records a failure without stopping', async () => {
  const calls = []
  const run = async (args) => {
    const path = args.at(-1)
    calls.push(path)
    if (path.includes('/merge_requests/2/')) throw new Error('403 Forbidden')
    if (path.includes('page=1')) return JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ new_path: `src/f${i}.js`, diff: i === 0 ? '+ const A = "ABC-1"' : '' })))
    return JSON.stringify([{ new_path: 'src/z.js', diff: '- const B = "ABC-2"' }])
  }
  const batches = []
  const result = await scanMrs({ run, host: 'gitlab.example.com', mrs: [MR(1), MR(2), MR(3, { state: 'closed' })], cache: {}, now: 9, onBatch: async (next, step) => batches.push(step) })
  assert.deepEqual(result[MR(1).url].added.map((item) => item.key), ['ABC-1'])
  assert.deepEqual(result[MR(1).url].removed.map((item) => item.key), ['ABC-2'])
  assert.match(result[MR(2).url].error, /403/)
  assert.equal(result[MR(3).url], undefined)
  assert.ok(calls.some((path) => path === 'projects/team%2Fapp/merge_requests/1/diffs?per_page=50&page=2'))
  assert.deepEqual(batches, [{ done: 2, total: 2 }])
})

test('the scanner runs one scan at a time and does nothing without a GitLab host', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const written = []
  const scanner = createExperimentScanner({ readCache: async () => ({}), writeCache: async (data) => written.push(data), run: async () => { await gate; return '[]' }, host: 'gitlab.example.com', now: () => 5 })
  const first = scanner.start([MR(1)])
  assert.equal(scanner.start([MR(1)]), first)
  assert.equal(scanner.status().running, true)
  release()
  await first
  assert.deepEqual(scanner.status(), { running: false, done: 1, total: 1, error: null, finishedAt: 5 })
  assert.equal(written.length, 1)
  assert.equal(createExperimentScanner({ readCache: async () => ({}), writeCache: async () => {}, run: async () => '[]', host: '' }).start([MR(1)]), null)
})

test('platform times in local offset form are parsed and silly ones dropped', () => {
  assert.equal(reportTime('2026-12-01 14:37:00.000+0700'), Date.parse('2026-12-01T14:37:00.000+07:00'))
  assert.equal(reportTime('2026-12-01T07:37:00Z'), Date.parse('2026-12-01T07:37:00Z'))
  assert.equal(reportTime('1990-01-01T00:00:00Z'), null)
  assert.equal(reportTime('soon'), null)
  assert.equal(reportTime(null), null)
})

test('a status report is validated item by item', () => {
  const now = Date.parse('2026-12-02T00:00:00Z')
  const parsed = parseStatusReport({ state: 'done', sessionId: 'local_board-1', items: [
    { key: 'abc-1274', platformId: 1083819, platform: 'lab', category: 'Kill Switch', status: 'B set to 100%', isActive: false, outcome: 'Flat - B', url: 'https://lab.example.com/#/experiment/1', firstRunAt: '2026-11-26 17:49:00.000+0700', trafficRate: 'Hotel' },
    { key: 'ABC-9', found: false, note: 'no experiment by that name' },
  ] }, now)
  assert.equal(parsed.state, 'done')
  assert.equal(parsed.sessionId, 'local_board-1')
  assert.equal(parsed.items[0].key, 'ABC-1274')
  assert.equal(parsed.items[0].category, 'Kill Switch')
  assert.equal(parsed.items[0].firstRunAt, Date.parse('2026-11-26T17:49:00.000+07:00'))
  assert.equal(parsed.items[0].url, 'https://lab.example.com/#/experiment/1')
  assert.deepEqual(parsed.items[1], { key: 'ABC-9', found: false, note: 'no experiment by that name' })
  assert.match(parseStatusReport({ items: [{ key: 'nope' }] }).error, /nope/)
  assert.equal(parseStatusItem({ key: 'ABC-1', url: 'javascript:alert(1)' }).url, null)
  assert.deepEqual(parseStatusReport({ state: 'checking' }).items, [])
})

test('recording a status keeps the newest entries and the check state', () => {
  let store = recordStatus({}, { state: 'checking', sessionId: 'local_board-1', items: [] }, 10)
  assert.deepEqual(store.check, { state: 'checking', sessionId: 'local_board-1', note: null, at: 10, startedAt: 10 })
  store = recordStatus(store, { state: 'done', sessionId: null, note: 'checked 2', items: [{ key: 'ABC-1', found: true, status: 'in main run' }] }, 20)
  assert.deepEqual(store.check, { state: 'done', sessionId: 'local_board-1', note: 'checked 2', at: 20, startedAt: 10 })
  assert.deepEqual(store.status['ABC-1'], { key: 'ABC-1', found: true, status: 'in main run', at: 20 })
})

test('tracking and hiding a key are independent toggles', () => {
  let store = applyPrefs({}, { key: 'ABC-1', track: true })
  store = applyPrefs(store, { key: 'ABC-2', hide: true })
  assert.deepEqual([store.tracked, store.hidden], [['ABC-1'], ['ABC-2']])
  store = applyPrefs(store, { key: 'ABC-1', track: false, hide: true })
  assert.deepEqual([store.tracked, store.hidden], [[], ['ABC-1', 'ABC-2']])
  assert.deepEqual(storeOf({ tracked: ['bad', 'ABC-3'], hidden: 'x' }).tracked, ['ABC-3'])
})

test('the platform status maps to a phase', () => {
  assert.equal(platformPhase(null), 'unchecked')
  assert.equal(platformPhase({ found: false }), 'missing')
  assert.equal(platformPhase({ found: true, status: 'B set to 100%' }), 'shipped')
  assert.equal(platformPhase({ found: true, status: 'in eval run' }), 'running')
  assert.equal(platformPhase({ found: true, status: 'in main run' }), 'running')
  assert.equal(platformPhase({ found: true, status: 'stopped' }), 'stopped')
  assert.equal(platformPhase({ found: true, status: 'no runs' }), 'notStarted')
  assert.equal(platformPhase({ found: true, status: 'not started' }), 'notStarted')
  assert.equal(platformPhase({ found: true, status: 'weird', isActive: true }), 'running')
  assert.equal(platformPhase({ found: true, status: 'weird' }), 'unknown')
})

test('the code state follows the adding and removing MRs and the deploy check', () => {
  const add = MR(1)
  assert.equal(codeState([MR(1, { state: 'opened' })], []), 'review')
  assert.equal(codeState([add], []), 'merged')
  assert.equal(codeState([add], [], { [add.url]: { state: 'live' } }), 'live')
  assert.equal(codeState([add], [MR(2, { state: 'opened' })]), 'removing')
  assert.equal(codeState([add], [MR(2)]), 'removed')
  assert.equal(codeState([MR(3)], [MR(2)]), 'merged')
  assert.equal(codeState([], []), 'none')
})

test('the stage joins code and platform', () => {
  assert.equal(stageOf('review', 'unchecked'), 'review')
  assert.equal(stageOf('merged', 'notStarted'), 'merged')
  assert.equal(stageOf('live', 'notStarted'), 'live')
  assert.equal(stageOf('live', 'running'), 'running')
  assert.equal(stageOf('live', 'shipped'), 'decided')
  assert.equal(stageOf('removing', 'stopped'), 'decided')
  assert.equal(stageOf('removed', 'running'), 'cleaned')
  assert.equal(stageOf('none', 'unchecked'), null)
})

test('the next step says what the user has to do', () => {
  const now = 10 * DAY
  const step = (code, phase, status = {}, killSwitch = false) => nextStep({ code, phase, status, killSwitch, now })
  assert.deepEqual(step('live', 'shipped', {}, true), { tone: 'act', text: 'Remove the kill switch: keep B' })
  assert.deepEqual(step('live', 'shipped'), { tone: 'act', text: 'Integrate: keep B' })
  assert.deepEqual(step('live', 'stopped', { outcome: 'Statistical win' }), { tone: 'act', text: 'Integrate: keep B' })
  assert.deepEqual(step('live', 'stopped', { outcome: 'Flat - OFF' }), { tone: 'act', text: 'De-integrate: keep A' })
  assert.deepEqual(step('live', 'stopped', { outcome: 'Control' }), { tone: 'act', text: 'Stopped: integrate or de-integrate' })
  assert.deepEqual(step('live', 'running', { startedAt: 7 * DAY }), { tone: 'wait', text: 'Running 3d' })
  assert.deepEqual(step('live', 'running', { recommendation: 'STOP' }), { tone: 'act', text: 'Platform says stop' })
  assert.deepEqual(step('live', 'notStarted'), { tone: 'act', text: 'Deployed: start the run' })
  assert.deepEqual(step('merged', 'notStarted'), { tone: 'wait', text: 'Waiting for deploy' })
  assert.deepEqual(step('removing', 'stopped'), { tone: 'wait', text: 'Cleanup MR open' })
  assert.deepEqual(step('removed', 'running'), { tone: 'act', text: 'Stop the run: the code is gone' })
  assert.equal(step('removed', 'stopped'), null)
  assert.deepEqual(step('live', 'missing'), { tone: 'dim', text: 'Not found on the platform' })
  assert.deepEqual(step('merged', 'unchecked'), { tone: 'wait', text: 'Merged: check the status' })
  assert.deepEqual(step('live', 'unchecked'), { tone: 'wait', text: 'Deployed: check the status' })
  assert.deepEqual(step('none', 'unchecked'), { tone: 'wait', text: 'Status not checked yet' })
})

test('the page list joins scans, MRs, deploys and reported status', () => {
  const created = MR(1, { title: 'ABC-10 add kill switch', branch: 'abc-10-kill' })
  const integrate = MR(5, { title: 'ABC-11 integrate ABC-2 (keep B)', branch: 'abc-11' })
  const open = MR(7, { state: 'opened', mergedAt: null })
  const closed = MR(8, { state: 'closed' })
  const scans = {
    [created.url]: { state: 'merged', added: [{ key: 'ABC-1', name: 'NewOccKill', file: 'src/Ids.cs', killSwitch: true }], removed: [] },
    [integrate.url]: { state: 'merged', added: [], removed: [{ key: 'ABC-2', name: 'OldFix', file: 'src/Ids.cs', killSwitch: false }] },
    [open.url]: { state: 'opened', added: [{ key: 'ABC-3', name: 'Draft', file: 'src/a.js' }], removed: [] },
    [closed.url]: { state: 'closed', added: [{ key: 'ABC-4' }], removed: [] },
  }
  const store = { status: { 'ABC-1': { key: 'ABC-1', found: true, category: 'Experiment', status: 'in main run', recommendation: 'INTEGRATE', startedAt: 100, at: 1 } }, tracked: ['ABC-9'], hidden: ['ABC-3'] }
  const items = buildExperiments({ mrs: [created, integrate, open, closed], scans, deploys: { [created.url]: { state: 'live' } }, store, now: 2000 })
  assert.deepEqual(items.map((item) => item.key), ['ABC-1', 'ABC-3', 'ABC-9', 'ABC-2'])
  const [first, third, tracked, cleaned] = items
  assert.equal(first.kind, 'experiment')
  assert.equal(first.code, 'live')
  assert.equal(first.stage, 'running')
  assert.deepEqual(first.next, { tone: 'act', text: 'Platform says integrate' })
  assert.equal(first.ticket, 'ABC-10')
  assert.equal(first.created[0].deploy, 'live')
  assert.equal(first.mine, true)
  assert.equal(third.hidden, true)
  assert.equal(third.stage, 'review')
  assert.equal(tracked.tracked, true)
  assert.equal(tracked.mine, false)
  assert.equal(cleaned.stage, 'cleaned')
  assert.equal(cleaned.removed[0].ref, integrate.ref)
  assert.equal(items.some((item) => item.key === 'ABC-4'), false)
  assert.deepEqual(keysToCheck(items), ['ABC-1', 'ABC-9', 'ABC-2'])
})

test('a kill switch hint from the code is used until the platform says otherwise', () => {
  const mr = MR(1)
  const scans = { [mr.url]: { added: [{ key: 'ABC-1', killSwitch: true }], removed: [] } }
  assert.equal(buildExperiments({ mrs: [mr], scans })[0].kind, 'killswitch')
  assert.equal(buildExperiments({ mrs: [mr], scans, store: { status: { 'ABC-1': { found: true, category: 'Experiment' } } } })[0].kind, 'experiment')
  const plain = { [mr.url]: { added: [{ key: 'ABC-1', killSwitch: false }], removed: [] } }
  assert.equal(buildExperiments({ mrs: [mr], scans: plain, store: { status: { 'ABC-1': { found: true, category: 'Kill Switch' } } } })[0].kind, 'killswitch')
})

test('a started run becomes the ticket experiment milestone once', () => {
  const items = [
    { key: 'ABC-1', ticket: 'ABC-10', phase: 'running', status: { firstRunAt: 500 } },
    { key: 'ABC-2', ticket: 'ABC-20', phase: 'running', status: { firstRunAt: 600 } },
    { key: 'ABC-3', ticket: 'ABC-30', phase: 'notStarted', status: { firstRunAt: 700 } },
    { key: 'ABC-4', ticket: null, phase: 'running', status: { firstRunAt: 800 } },
  ]
  assert.deepEqual(experimentMilestones(items, { 'ABC-20': { experiment: { at: 1 } } }), [{ key: 'ABC-10', step: 'experiment', value: { at: 500, note: 'ABC-1 run started', source: 'skill' } }])
})

test('the scan cache keeps the most recent entries', () => {
  const scans = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`u${i}`, { at: i }]))
  assert.deepEqual(Object.keys(trimScans(scans, 2)), ['u4', 'u3'])
})
