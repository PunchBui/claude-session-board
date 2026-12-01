import test from 'node:test'
import assert from 'node:assert/strict'
import { visibleItems, filterCounts, stageIndex, runBadge, outcomeBadge, recommendationText, platformTitle, checkView, checkPrompt, scanLine, shortRef, CHECK_STALL_MS } from '../public/experiments.js'

const item = (key, over = {}) => ({ key, kind: 'experiment', name: null, file: null, stage: 'running', phase: 'running', next: { tone: 'wait', text: 'Running 2d' }, created: [], removed: [], hidden: false, status: null, ...over })

const ITEMS = [
  item('ABC-1', { next: { tone: 'act', text: 'Integrate: keep B' }, stage: 'decided', kind: 'killswitch', name: 'NewOccKill' }),
  item('ABC-2'),
  item('ABC-3', { stage: 'merged', created: [{ ref: 'team/app!12', title: 'Add the price fix' }] }),
  item('ABC-4', { stage: 'cleaned', next: null }),
  item('ABC-5', { hidden: true, stage: null }),
]

test('the filters split the list by stage and hide hidden keys outside the Hidden filter', () => {
  const keys = (options) => visibleItems(ITEMS, options).map((entry) => entry.key)
  assert.deepEqual(keys({ filter: 'open' }), ['ABC-1', 'ABC-2', 'ABC-3'])
  assert.deepEqual(keys({ filter: 'needs' }), ['ABC-1'])
  assert.deepEqual(keys({ filter: 'running' }), ['ABC-2'])
  assert.deepEqual(keys({ filter: 'code' }), ['ABC-3'])
  assert.deepEqual(keys({ filter: 'cleaned' }), ['ABC-4'])
  assert.deepEqual(keys({ filter: 'hidden' }), ['ABC-5'])
  assert.deepEqual(keys({ filter: 'all' }).length, 5)
  assert.deepEqual(keys({ filter: 'nonsense' }), ['ABC-1', 'ABC-2', 'ABC-3'])
})

test('kind and text narrow the list', () => {
  assert.deepEqual(visibleItems(ITEMS, { filter: 'all', kind: 'killswitch' }).map((entry) => entry.key), ['ABC-1'])
  assert.deepEqual(visibleItems(ITEMS, { filter: 'all', query: 'price fix' }).map((entry) => entry.key), ['ABC-3'])
  assert.deepEqual(visibleItems(ITEMS, { filter: 'all', query: 'newocc' }).map((entry) => entry.key), ['ABC-1'])
  assert.deepEqual(visibleItems(ITEMS, { filter: 'all', query: 'app!12' }).map((entry) => entry.key), ['ABC-3'])
})

test('counts follow the chosen kind', () => {
  const all = filterCounts(ITEMS)
  assert.deepEqual([all.open, all.needs, all.running, all.code, all.cleaned, all.hidden, all.all], [3, 1, 1, 1, 1, 1, 5])
  assert.equal(filterCounts(ITEMS, 'killswitch').open, 1)
})

test('stages are ordered', () => {
  assert.deepEqual(['review', 'merged', 'live', 'running', 'decided', 'cleaned', null].map(stageIndex), [0, 1, 2, 3, 4, 5, -1])
})

test('the run badge names the platform run state', () => {
  const badge = (status) => runBadge(item('A-1', { status }))
  assert.deepEqual(badge(null), { label: 'Not checked', tone: 'none' })
  assert.deepEqual(badge({ found: false }), { label: 'Not found', tone: 'none' })
  assert.deepEqual(badge({ found: true, status: 'in main run' }), { label: 'Main run', tone: 'running' })
  assert.deepEqual(badge({ found: true, status: 'in eval run' }), { label: 'Eval run', tone: 'running' })
  assert.deepEqual(badge({ found: true, status: 'B set to 100%' }), { label: 'B 100%', tone: 'shipped' })
  assert.deepEqual(badge({ found: true, status: 'stopped' }), { label: 'Stopped', tone: 'stopped' })
  assert.deepEqual(badge({ found: true, status: 'no runs' }), { label: 'Not started', tone: 'idle' })
  assert.deepEqual(badge({ found: true, status: 'ramping', isActive: true }), { label: 'ramping', tone: 'running' })
  assert.deepEqual(badge({ found: true }), { label: 'Unknown', tone: 'idle' })
})

test('the outcome badge is coloured by result and a blank recommendation is dropped', () => {
  assert.deepEqual(outcomeBadge('Flat - B'), { label: 'Flat - B', tone: 'flat' })
  assert.deepEqual(outcomeBadge('Flat - OFF'), { label: 'Flat - OFF', tone: 'flat' })
  assert.deepEqual(outcomeBadge('Statistical win'), { label: 'Statistical win', tone: 'win' })
  assert.deepEqual(outcomeBadge('Panic stop'), { label: 'Panic stop', tone: 'loss' })
  assert.deepEqual(outcomeBadge('Control'), { label: 'Control', tone: 'other' })
  assert.equal(outcomeBadge(null), null)
  assert.equal(recommendationText('NO RESULT'), null)
  assert.equal(recommendationText('INTEGRATE'), 'INTEGRATE')
  assert.equal(recommendationText(undefined), null)
})

test('the column is named after the platform that reported', () => {
  assert.equal(platformTitle([item('A-1'), item('A-2', { status: { platform: 'lab' } })]), 'Lab')
  assert.equal(platformTitle([item('A-1')]), 'Platform')
})

test('the text filter also matches the platform status and outcome', () => {
  const items = [item('A-1', { status: { status: 'in main run', outcome: null } }), item('A-2', { status: { status: 'stopped', outcome: 'Flat - B' } })]
  assert.deepEqual(visibleItems(items, { filter: 'all', query: 'main run' }).map((entry) => entry.key), ['A-1'])
  assert.deepEqual(visibleItems(items, { filter: 'all', query: 'flat - b' }).map((entry) => entry.key), ['A-2'])
})

test('a check that stops reporting is shown as stalled', () => {
  const now = 10 * CHECK_STALL_MS
  assert.equal(checkView(null).state, 'never')
  assert.equal(checkView({ state: 'checking', at: now - 1000 }, now).active, true)
  assert.equal(checkView({ state: 'checking', at: now - CHECK_STALL_MS - 1 }, now).state, 'stalled')
  assert.equal(checkView({ state: 'done', at: now }, now).label, null)
  assert.equal(checkView({ state: 'failed', note: 'no access' }, now).label, 'Status check failed: no access')
})

test('the check prompt names the keys when only some are checked', () => {
  assert.equal(checkPrompt(), '/csb-experiments')
  assert.equal(checkPrompt(['ABC-1', 'ABC-2']), '/csb-experiments ABC-1 ABC-2')
})

test('the scan line explains what was read', () => {
  assert.match(scanLine({ gitlab: false }), /GITLAB_HOST/)
  assert.equal(scanLine({ gitlab: true, mrsLoading: true }), 'Loading your merge requests…')
  assert.equal(scanLine({ gitlab: true, mrs: 10, scanned: 4, scan: { running: true, done: 2, total: 6 } }), 'Read 4 of 10 merge requests you opened in the last 180 days · reading diffs 2/6…')
  assert.equal(scanLine({ gitlab: true, mrs: 10, scanned: 10, scan: { running: false } }), 'Read 10 of 10 merge requests you opened in the last 180 days')
  assert.equal(shortRef('group/sub/app!42'), 'app!42')
})
