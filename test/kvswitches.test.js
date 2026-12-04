import test from 'node:test'
import assert from 'node:assert/strict'
import { kvRepoPattern, isValuePath, fileValue, kvFromDiff, envOf, valueView, valueHash, needsValue, staleSwitches, loadValue, refreshValues, buildSwitches, switchId, VALUE_TTL_MS, ERROR_RETRY_MS } from '../lib/kvswitches.js'
import { needsScan, scanMrs, SCAN_VERSION } from '../lib/experiments.js'

const PROD = 'ops/consul-kv/consul-kv-prod'
const QA = 'ops/consul-kv/consul-kv-qa'
const MR = (iid, over = {}) => ({ url: `https://gitlab.example.com/${PROD}/-/merge_requests/${iid}`, ref: `${PROD}!${iid}`, project: PROD, title: `ABC-${iid} switch`, state: 'merged', createdAt: iid * 100, mergedAt: iid * 100 + 50, updatedAt: iid * 100 + 50, ...over })

test('KV repositories are matched by name, and the pattern can be replaced', () => {
  const pattern = kvRepoPattern(undefined)
  assert.equal(pattern.test(PROD), true)
  assert.equal(pattern.test(QA), true)
  assert.equal(pattern.test('team/consul-kv-tools/app'), false)
  assert.equal(pattern.test('team/app'), false)
  assert.equal(kvRepoPattern('(^|/)flags$').test('team/flags'), true)
  assert.equal(kvRepoPattern('(').test(PROD), true)
})

test('only value files count, not schemas, scripts or docs', () => {
  assert.equal(isValuePath('global/team/cpapi/feature-switches/enabled'), true)
  assert.equal(isValuePath('validations/team/cpapi/feature-switches/enabled'), false)
  assert.equal(isValuePath('validations/.base_schemas/boolean.json'), false)
  assert.equal(isValuePath('.gitlab-ci.yml'), false)
  assert.equal(isValuePath('README.md'), false)
  assert.equal(isValuePath('scripts/check.sh'), false)
  assert.equal(isValuePath(''), false)
})

test('a one-hunk diff with no context gives the whole value', () => {
  assert.deepEqual(fileValue('@@ -0,0 +1 @@\n+true\n\\ No newline at end of file'), { value: 'true', previous: '', whole: true })
  assert.deepEqual(fileValue('@@ -1 +1 @@\n-false\n\\ No newline at end of file\n+true\n\\ No newline at end of file'), { value: 'true', previous: 'false', whole: true })
  assert.equal(fileValue('@@ -1,3 +1,3 @@\n {\n-  "a": 1\n+  "a": 2\n }').whole, false)
  assert.equal(fileValue('').whole, false)
})

test('a KV diff lists each key with its action and new value', () => {
  const files = [
    { new_path: 'global/team/cpapi/feature-switches/new-flag', new_file: true, diff: '@@ -0,0 +1 @@\n+true' },
    { new_path: 'validations/team/cpapi/feature-switches/new-flag', new_file: true, diff: '@@ -0,0 +1,3 @@\n+{\n+}' },
    { new_path: 'global/team/cpapi/feature-switches/hotel-list', diff: '@@ -1 +1 @@\n-1,2\n+1,2,3' },
    { old_path: 'global/team/old-flag', new_path: 'global/team/old-flag', deleted_file: true, diff: '@@ -1 +0,0 @@\n-false' },
    { new_path: 'global/team/huge-list', diff: '' },
  ]
  const kv = kvFromDiff(files)
  assert.deepEqual(kv.map((item) => [item.path, item.action, item.value, item.whole]), [
    ['global/team/cpapi/feature-switches/new-flag', 'added', 'true', true],
    ['global/team/cpapi/feature-switches/hotel-list', 'changed', '1,2,3', true],
    ['global/team/old-flag', 'deleted', null, true],
    ['global/team/huge-list', 'changed', null, false],
  ])
  assert.deepEqual(kv[0].view, { label: 'On', tone: 'on' })
  assert.deepEqual(kv[1].previousView.label, '2 ids')
  assert.deepEqual(kv[2].view, { label: 'Deleted', tone: 'none' })
  assert.equal(kv[3].view, null)
})

test('values read as on, off, numbers, id lists or text', () => {
  assert.deepEqual(valueView('true'), { label: 'On', tone: 'on' })
  assert.deepEqual(valueView('FALSE\n'), { label: 'Off', tone: 'off' })
  assert.deepEqual(valueView('25'), { label: '25', tone: 'number' })
  assert.deepEqual(valueView('96422930,'), { label: '1 id', tone: 'list', detail: '96422930' })
  assert.deepEqual(valueView('a b, c'), { label: 'a b, c', tone: 'text', detail: null })
  assert.deepEqual(valueView('8258504,8854098,8934302'), { label: '3 ids', tone: 'list', detail: '8258504, 8854098, 8934302' })
  assert.equal(valueView(Array.from({ length: 40 }, (_, i) => i + 1).join(',')).detail.endsWith(', …'), true)
  assert.deepEqual(valueView(''), { label: 'Empty', tone: 'empty' })
  assert.deepEqual(valueView(null, false), { label: 'Deleted', tone: 'none' })
  assert.equal(valueView('x'.repeat(60)).label.length, 40)
  assert.equal(valueHash(' true\n'), valueHash('true'))
  assert.equal(valueHash(null), null)
})

test('the environment comes from the repository name', () => {
  assert.equal(envOf(PROD), 'prod')
  assert.equal(envOf(QA), 'qa')
  assert.equal(envOf('ops/consul-kv-uat'), 'qa')
  assert.equal(envOf('ops/consul-kv'), 'consul-kv')
})

test('a current value is read from the default branch and a missing key is deleted', async () => {
  const calls = []
  const run = async (args) => {
    calls.push(args.at(-1))
    if (args.at(-1).includes('gone')) throw new Error('404 File Not Found')
    if (args.at(-1).includes('boom')) throw new Error('500 Internal Server Error')
    return 'true'
  }
  assert.deepEqual(await loadValue({ run, host: 'h', project: PROD, path: 'global/a/b' }), { value: 'true', hash: valueHash('true'), view: { label: 'On', tone: 'on' }, exists: true })
  assert.equal(calls[0], 'projects/ops%2Fconsul-kv%2Fconsul-kv-prod/repository/files/global%2Fa%2Fb/raw?ref=HEAD')
  assert.deepEqual(await loadValue({ run, host: 'h', project: PROD, path: 'global/gone' }), { value: null, exists: false })
  assert.match((await loadValue({ run, host: 'h', project: PROD, path: 'global/boom' })).error, /500/)
})

test('values are refreshed when stale, and a failed read keeps the last value', async () => {
  const now = 10 * VALUE_TTL_MS
  assert.equal(needsValue(undefined, now), true)
  assert.equal(needsValue({ at: now - 1000 }, now), false)
  assert.equal(needsValue({ at: now - VALUE_TTL_MS - 1 }, now), true)
  const switches = [{ id: 'a', project: PROD, path: 'global/fresh' }, { id: 'b', project: PROD, path: 'global/boom' }, { id: 'c', project: PROD, path: 'global/stale' }]
  const cache = { a: { value: 'false', exists: true, at: now - 10 }, b: { value: 'true', exists: true, at: 0 }, c: { value: '1', exists: true, at: 0 } }
  const run = async (args) => { if (args.at(-1).includes('boom')) throw new Error('timeout'); return '2' }
  const next = await refreshValues({ run, host: 'h', switches, cache, now })
  assert.equal(next.a.value, 'false')
  assert.deepEqual([next.b.value, next.b.error], ['true', 'timeout'])
  assert.deepEqual([next.c.value, next.c.at], ['2', now])
  assert.deepEqual(staleSwitches(switches, cache, { now }).map((item) => item.id), ['b', 'c'])
  assert.equal(staleSwitches(switches, cache, { now, force: true }).length, 3)
  const forced = await refreshValues({ run, host: 'h', switches: switches.slice(0, 1), cache, now, force: true })
  assert.equal(forced.a.value, '2')
})

test('KV MRs scanned before values were recorded are read again, others are not', () => {
  const isKv = (mr) => mr.project === PROD
  assert.equal(needsScan(MR(1), { state: 'merged', updatedAt: 1 }, isKv), true)
  assert.equal(needsScan(MR(1), { v: SCAN_VERSION, state: 'merged', updatedAt: 1 }, isKv), false)
  assert.equal(needsScan(MR(1, { project: 'team/app' }), { state: 'merged', updatedAt: 1 }, isKv), false)
})

test('the scan records KV changes for KV MRs only', async () => {
  const run = async () => JSON.stringify([{ new_path: 'global/team/flag', new_file: true, diff: '@@ -0,0 +1 @@\n+true' }])
  const isKv = (mr) => mr.project === PROD
  const result = await scanMrs({ run, host: 'h', mrs: [MR(1), MR(2, { project: 'team/app', url: 'https://gitlab.example.com/team/app/-/merge_requests/2' })], cache: {}, isKv })
  assert.equal(result[MR(1).url].kv[0].path, 'global/team/flag')
  assert.equal(result[MR(1).url].v, SCAN_VERSION)
  assert.equal(result['https://gitlab.example.com/team/app/-/merge_requests/2'].kv, undefined)
})

test('switches join your changes with the current value and flag drift', () => {
  const first = MR(1)
  const second = MR(2)
  const open = MR(3, { state: 'opened', mergedAt: null })
  const qa = MR(4, { project: QA, url: `https://gitlab.example.com/${QA}/-/merge_requests/4`, ref: `${QA}!4` })
  const change = (path, value, action = 'changed') => ({ path, action, value, hash: valueHash(value), view: valueView(value), whole: true })
  const scans = {
    [first.url]: { kv: [change('global/team/a/enabled', 'false', 'added'), change('global/team/a/percent', '10', 'added')] },
    [second.url]: { kv: [change('global/team/a/enabled', 'true')] },
    [open.url]: { kv: [change('global/team/a/percent', '50')] },
    [qa.url]: { kv: [{ path: 'global/team/a/enabled', action: 'deleted', value: null, hash: null, view: valueView(null, false), whole: true }] },
  }
  const values = {
    [switchId(PROD, 'global/team/a/enabled')]: { value: 'true', hash: valueHash('true'), view: valueView('true'), exists: true, at: 5 },
    [switchId(PROD, 'global/team/a/percent')]: { value: '20', hash: valueHash('20'), view: valueView('20'), exists: true, at: 5 },
    [switchId(QA, 'global/team/a/enabled')]: { value: 'true', hash: valueHash('true'), view: valueView('true'), exists: true, at: 5 },
  }
  const items = buildSwitches({ mrs: [first, second, open, qa], scans, values })
  const byId = Object.fromEntries(items.map((item) => [item.id, item]))
  const enabled = byId[switchId(PROD, 'global/team/a/enabled')]
  assert.equal(enabled.env, 'prod')
  assert.equal(enabled.name, 'a/enabled')
  assert.deepEqual(enabled.view, { label: 'On', tone: 'on' })
  assert.deepEqual(enabled.yours.view, { label: 'On', tone: 'on' })
  assert.equal(enabled.yours.ref, second.ref)
  assert.equal(enabled.drift, null)
  assert.equal(enabled.changes.length, 2)
  const percent = byId[switchId(PROD, 'global/team/a/percent')]
  assert.equal(percent.drift, 'changed')
  assert.deepEqual(percent.pending.map((item) => item.view.label), ['50'])
  assert.equal(byId[switchId(QA, 'global/team/a/enabled')].drift, 'back')
  assert.equal(byId[switchId(QA, 'global/team/a/enabled')].env, 'qa')
  assert.equal(items[0].id, switchId(QA, 'global/team/a/enabled'))
})

test('a switch with no value read yet has no view and no drift', () => {
  const mr = MR(1)
  const items = buildSwitches({ mrs: [mr], scans: { [mr.url]: { kv: [{ path: 'global/x', action: 'added', value: 'true', hash: valueHash('true'), view: valueView('true'), whole: true }] } } })
  assert.equal(items[0].view, null)
  assert.equal(items[0].drift, null)
  const failed = buildSwitches({ mrs: [mr], scans: { [mr.url]: { kv: [{ path: 'global/x', action: 'added', whole: true }] } }, values: { [switchId(PROD, 'global/x')]: { error: 'timeout', at: 1 } } })
  assert.equal(failed[0].error, 'timeout')
  assert.equal(failed[0].current, null)
})

test('a failed refresh keeps showing the last known value and marks it stale', async () => {
  const mr = MR(1)
  const id = switchId(PROD, 'global/x')
  const scans = { [mr.url]: { kv: [{ path: 'global/x', action: 'added', whole: true }] } }
  const switches = [{ id, project: PROD, path: 'global/x' }]
  const good = await refreshValues({ run: async () => 'true', host: 'h', switches, cache: {}, now: 1000, force: true })
  const failed = await refreshValues({ run: async () => { throw new Error('timeout') }, host: 'h', switches, cache: good, now: 5000, force: true })
  assert.equal(failed[id].error, 'timeout')
  const [item] = buildSwitches({ mrs: [mr], scans, values: failed })
  assert.equal(item.current.value, 'true')
  assert.equal(item.current.at, 1000)
  assert.equal(item.current.stale, true)
  assert.equal(item.error, 'timeout')
  assert.equal(item.view.label, 'On')
  const [fresh] = buildSwitches({ mrs: [mr], scans, values: good })
  assert.equal(fresh.current.stale, false)
})

test('a failed lookup is retried after the short error window, not the full value window', () => {
  const now = 10 * VALUE_TTL_MS
  assert.equal(needsValue({ error: 'timeout', at: now - 1000 }, now), false)
  assert.equal(needsValue({ error: 'timeout', at: now - ERROR_RETRY_MS - 1 }, now), true)
  assert.equal(needsValue({ value: 'x', exists: true, at: now - ERROR_RETRY_MS - 1 }, now), false)
  assert.equal(needsValue({ error: 'timeout', at: now - 1000 }, now, 500), true)
})
