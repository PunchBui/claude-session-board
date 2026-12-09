import test from 'node:test'
import assert from 'node:assert/strict'
import { InvalidMrUrlError, GITLAB_HOST, MAX_FOCUSED, isMrUrl, toggleFocus, withFocus, resolveGlabBin, normalizeMr, verdictOf, needsAction, withLabel, addLabel, closeMr, setAutoMerge, mrState, withAutoMerge, loadMergeRequests, withSessions, createMrCache, isSavedMrData, autoFocusNew, recordPing, withPings, pingDueFor, withPingDue, PING_AFTER_MS, pingKey, MAX_PINGS } from '../lib/mrs.js'

const NOW = Date.parse('2026-11-03T12:00:00Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const ago = (ms) => new Date(NOW - ms).toISOString()

const node = (over = {}) => ({
  iid: '1',
  reference: '!1',
  title: 'Add thing',
  webUrl: `https://${GITLAB_HOST}/team/repo/-/merge_requests/1`,
  draft: false,
  createdAt: ago(5 * DAY),
  updatedAt: ago(HOUR),
  sourceBranch: 'feat',
  targetBranch: 'main',
  conflicts: false,
  detailedMergeStatus: 'NOT_APPROVED',
  approved: false,
  userNotesCount: 0,
  author: { username: 'dkunweeroj', name: 'D K' },
  reviewers: { nodes: [{ username: 'sam', name: 'Sam' }] },
  approvedBy: { nodes: [] },
  headPipeline: { status: 'SUCCESS' },
  project: { fullPath: 'team/repo' },
  ...over,
})

const payload = ({ authored = [], reviewing = [] } = {}) =>
  JSON.stringify({ data: { currentUser: { username: 'dkunweeroj', authoredMergeRequests: { nodes: authored }, reviewRequestedMergeRequests: { nodes: reviewing } } } })

const verdict = (over, role = 'authored') => verdictOf(normalizeMr(node(over), 'dkunweeroj'), role, NOW).code

test('queries only the configured GitLab host', async () => {
  let args
  await loadMergeRequests({ run: async (a) => { args ??= a; return payload() }, now: NOW })
  assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'gitlab.example.com', 'graphql'])
  assert.ok(!args.join(' ').includes('gitlab.com'))
})

test('drops merge requests that are not on the configured host', async () => {
  const foreign = node({ webUrl: 'https://gitlab.com/someone/repo/-/merge_requests/9' })
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node(), foreign], reviewing: [foreign] }), now: NOW })
  assert.equal(data.authored.length, 1)
  assert.equal(data.reviewing.length, 0)
})

test('normalizes pipeline status, reviewers and project reference', () => {
  const mr = normalizeMr(node({ headPipeline: { status: 'RUNNING' }, approvedBy: { nodes: [{ username: 'dkunweeroj' }] } }), 'dkunweeroj')
  assert.equal(mr.pipeline, 'running')
  assert.deepEqual(mr.reviewers, ['sam'])
  assert.equal(mr.ref, 'team/repo!1')
  assert.equal(mr.approvedByMe, true)
  assert.equal(normalizeMr(node({ headPipeline: null }), 'x').pipeline, null)
})

test('ready verdict takes its wording from the repo ready label', () => {
  const label = (over) => verdictOf(normalizeMr(node({ approved: true, ...over }), 'dkunweeroj'), 'authored', NOW).label
  assert.equal(label({}), 'Approved')
  assert.equal(label({ labels: { nodes: [{ title: 'bug' }, { title: 'Ready to deploy' }] } }), 'Ready to deploy')
  assert.equal(label({ labels: { nodes: [{ title: 'ready to merge' }] } }), 'ready to merge')
})

test('approval counts come from a second query so the main one stays under the complexity limit', async () => {
  const queries = []
  const run = async (a) => {
    queries.push(a.join(' '))
    if (queries.length === 1) return payload({ authored: [node({ webUrl: 'https://gitlab.example.com/team/repo/-/merge_requests/1', approved: true })] })
    return JSON.stringify({ data: { currentUser: { authoredMergeRequests: { nodes: [{ webUrl: 'https://gitlab.example.com/team/repo/-/merge_requests/1', approvalsRequired: 2, approvalsLeft: 1 }] } } } })
  }
  const data = await loadMergeRequests({ run, now: NOW })
  assert.ok(!queries[0].includes('approvalsRequired'))
  assert.ok(queries[1].includes('approvalsRequired approvalsLeft'))
  assert.equal(data.authored[0].approved, false)
  assert.equal(data.authored[0].approvalsGiven, 1)
})

const approvalRun = ({ nodes, checks }) => async (a) => {
  const text = a.join(' ')
  if (text.includes('status_checks')) {
    if (checks instanceof Error) throw checks
    return JSON.stringify(checks)
  }
  if (text.includes('approvalsRequired')) return JSON.stringify({ data: { currentUser: { authoredMergeRequests: { nodes } } } })
  return payload({ authored: [node({ approved: true, detailedMergeStatus: 'EXTERNAL_STATUS_CHECKS' })] })
}

const counted = (over) => ({
  webUrl: `https://${GITLAB_HOST}/team/repo/-/merge_requests/1`,
  iid: '1',
  project: { fullPath: 'team/repo' },
  detailedMergeStatus: 'EXTERNAL_STATUS_CHECKS',
  approvalsRequired: 1,
  approvalsLeft: 0,
  ...over,
})

test('a failed authorized approval check counts as one more required approval', async () => {
  const checks = [{ name: 'Authorized Approval Required', status: 'failed' }, { name: 'Unit Test Availability', status: 'passed' }]
  const data = await loadMergeRequests({ run: approvalRun({ nodes: [counted()], checks }), now: NOW })
  assert.equal(data.authored[0].approved, false)
  assert.equal(data.authored[0].approvalsGiven, 1)
  assert.equal(data.authored[0].approvalsRequired, 2)
  assert.notEqual(data.authored[0].verdict.code, 'approved')
})

test('a passed authorized approval check leaves the merge request approved', async () => {
  const checks = [{ name: 'Authorized Approval Required', status: 'passed' }]
  const data = await loadMergeRequests({ run: approvalRun({ nodes: [counted()], checks }), now: NOW })
  assert.equal(data.authored[0].approved, true)
  assert.equal(data.authored[0].approvalsRequired, 1)
})

test('status checks are only read for approved merge requests that are not yet mergeable', async () => {
  const calls = []
  const run = async (a) => {
    calls.push(a.join(' '))
    return approvalRun({ nodes: [counted({ detailedMergeStatus: 'MERGEABLE' }), counted({ iid: '2', webUrl: 'x', approvalsLeft: 1 })], checks: [] })(a)
  }
  await loadMergeRequests({ run, now: NOW })
  assert.equal(calls.filter((call) => call.includes('status_checks')).length, 0)
})

test('an unreadable status check list keeps the GitLab approval counts', async () => {
  const data = await loadMergeRequests({ run: approvalRun({ nodes: [counted()], checks: new Error('boom') }), now: NOW })
  assert.equal(data.authored[0].approved, true)
  assert.equal(data.authored[0].approvalsRequired, 1)
})

test('a failing approval query leaves the list loading with GitLab\'s own approved flag', async () => {
  let calls = 0
  const run = async () => {
    calls += 1
    if (calls === 2) throw new Error('complexity')
    return payload({ authored: [node({ approved: true })] })
  }
  const data = await loadMergeRequests({ run, now: NOW })
  assert.equal(data.authored[0].approved, true)
})

test('a merge request is approved only once every required approval is in', () => {
  const mr = (over) => normalizeMr(node({ approvalsRequired: 2, ...over }), 'dkunweeroj')
  const partial = mr({ approved: true, approvalsLeft: 1 })
  assert.equal(partial.approved, false)
  assert.equal(partial.approvalsGiven, 1)
  assert.equal(partial.approvalsRequired, 2)
  assert.equal(verdictOf(partial, 'authored', NOW).code, 'waiting')
  const full = mr({ approved: true, approvalsLeft: 0 })
  assert.equal(full.approved, true)
  assert.equal(full.approvalsGiven, 2)
  assert.equal(verdictOf(full, 'authored', NOW).code, 'approved')
})

test('ready and review labels match whatever spacing or wording the repo uses', () => {
  const ready = (title) => normalizeMr(node({ labels: { nodes: [{ title }] } }), 'x').readyLabel
  const review = (title) => normalizeMr(node({ labels: { nodes: [{ title }] } }), 'x').reviewLabel
  for (const title of ['Ready to merge', 'ready for merge', 'ready for deploy', 'ready-to-deploy', 'Ready_To_Merge']) assert.equal(ready(title), title)
  for (const title of ['Ready for review', 'ready-for-review', 'ready to review']) assert.equal(review(title), title)
  for (const title of ['Ready for review after CI', 'DO NOT USE ready to review', 'bug', 'ready']) {
    assert.equal(ready(title), null)
    assert.equal(review(title), null)
  }
})

test('a ready or auto-merging MR with a live pipeline is merge CI running', () => {
  const running = { headPipeline: { status: 'RUNNING' } }
  assert.equal(verdict({ ...running, labels: { nodes: [{ title: 'Ready to merge' }] } }), 'merge-ci-running')
  assert.equal(verdict({ ...running, autoMergeEnabled: true }), 'merge-ci-running')
  assert.equal(verdict({ ...running, approved: true }), 'ci-running')
  assert.equal(verdict({ autoMergeEnabled: true }), 'waiting')
})

test('authored verdicts follow the most urgent blocker first', () => {
  assert.equal(verdict({ headPipeline: { status: 'FAILED' }, conflicts: true }), 'ci-failed')
  assert.equal(verdict({ conflicts: true, detailedMergeStatus: 'DISCUSSIONS_NOT_RESOLVED' }), 'conflicts')
  assert.equal(verdict({ detailedMergeStatus: 'DISCUSSIONS_NOT_RESOLVED' }), 'threads')
  assert.equal(verdict({ approved: true }), 'approved')
  assert.equal(verdict({ labels: { nodes: [{ title: 'Ready to merge' }] } }), 'ready')
  assert.equal(verdict({ draft: true }), 'draft')
  assert.equal(verdict({ headPipeline: { status: 'RUNNING' } }), 'ci-running')
  assert.equal(verdict({ reviewers: { nodes: [] } }), 'no-reviewer')
  assert.equal(verdict({ updatedAt: ago(4 * DAY) }), 'stale')
  assert.equal(verdict({}), 'waiting')
})

test('a ready-for-review label on an MR without reviewers keeps its wording and stops asking for action', () => {
  const noReviewers = { reviewers: { nodes: [] } }
  const labelled = (title) => ({ ...noReviewers, labels: { nodes: [{ title }] } })
  const result = (over) => verdictOf(normalizeMr(node(over), 'dkunweeroj'), 'authored', NOW)
  assert.equal(result(labelled('Ready for review')).label, 'Ready for review')
  assert.equal(result(labelled('ready to review')).label, 'ready to review')
  assert.equal(result(labelled('Ready for review')).code, 'review-requested')
  assert.equal(needsAction(result(labelled('Ready for review'))), false)
  assert.equal(result(noReviewers).code, 'no-reviewer')
  assert.equal(result({ labels: { nodes: [{ title: 'Ready for review' }] } }).code, 'waiting')
})

test('adding the review label to an MR without reviewers moves it out of no-reviewer', () => {
  const mr = normalizeMr(node({ reviewers: { nodes: [] } }), 'dkunweeroj')
  const next = withLabel({ ...mr, verdict: verdictOf(mr, 'authored', NOW) }, 'Ready for review', NOW)
  assert.equal(next.verdict.code, 'review-requested')
  assert.equal(next.actionable, false)
})

test('an approved merge request with CI still running is not ready yet', () => {
  assert.equal(verdict({ approved: true, headPipeline: { status: 'RUNNING' } }), 'ci-running')
})

test('review verdicts distinguish approved, draft and awaiting review', () => {
  assert.equal(verdict({ approvedBy: { nodes: [{ username: 'dkunweeroj' }] } }, 'reviewing'), 'approved')
  assert.equal(verdict({ draft: true }, 'reviewing'), 'draft')
  assert.equal(verdict({}, 'reviewing'), 'needs-review')
})

test('sorts newest update first and counts actionable ones', async () => {
  const data = await loadMergeRequests({
    run: async () => payload({
      authored: [
        node({ webUrl: `https://${GITLAB_HOST}/t/r/-/merge_requests/1`, updatedAt: ago(HOUR) }),
        node({ webUrl: `https://${GITLAB_HOST}/t/r/-/merge_requests/2`, headPipeline: { status: 'FAILED' }, updatedAt: ago(2 * HOUR) }),
        node({ webUrl: `https://${GITLAB_HOST}/t/r/-/merge_requests/3`, headPipeline: { status: 'FAILED' }, updatedAt: ago(DAY) }),
      ],
      reviewing: [node({ webUrl: `https://${GITLAB_HOST}/t/r/-/merge_requests/4` })],
    }),
    now: NOW,
  })
  assert.deepEqual(data.authored.map((mr) => mr.url.split('/').pop()), ['1', '2', '3'])
  assert.equal(data.actionable, 3)
})

test('lists the sessions of a merge request with the most recently active first', async () => {
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node()] }), now: NOW })
  const url = data.authored[0].url
  const linked = new Map([[url, [
    { sessionId: 'old', lastActivityAt: 1000 },
    { sessionId: 'unknown' },
    { sessionId: 'new', lastActivityAt: 3000 },
    { sessionId: 'mid', lastActivityAt: 2000 },
  ]]])
  assert.deepEqual(withSessions(data, linked).authored[0].sessions.map((s) => s.sessionId), ['new', 'mid', 'old', 'unknown'])
})

test('attaches the sessions that mentioned each merge request', async () => {
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node()] }), now: NOW })
  const url = data.authored[0].url
  const linked = new Map([[url, [{ sessionId: 's1', title: 'Fix it' }]]])
  assert.deepEqual(withSessions(data, linked).authored[0].sessions, [{ sessionId: 's1', title: 'Fix it' }])
  assert.deepEqual(withSessions(data, new Map()).authored[0].sessions, [])
})

test('reports an error when glab is not signed in', async () => {
  await assert.rejects(loadMergeRequests({ run: async () => JSON.stringify({ data: { currentUser: null } }), now: NOW }), /not signed in to gitlab.example.com/)
})

test('cache serves within the ttl, refetches when forced, and shares one in-flight load', async () => {
  let clock = 0
  let calls = 0
  const load = async () => ({ host: GITLAB_HOST, authored: [], reviewing: [], actionable: 0, n: ++calls })
  const get = createMrCache({ load, ttlMs: 60_000, now: () => clock })
  const [a, b] = await Promise.all([get(), get()])
  assert.equal(a.n, 1)
  assert.equal(b.n, 1)
  clock = 30_000
  assert.equal((await get()).n, 1)
  assert.equal((await get({ force: true })).n, 2)
  clock = 200_000
  assert.equal((await get()).n, 3)
})

test('cache keeps the last good data and flags the error when a refresh fails', async () => {
  let fail = false
  const load = async () => {
    if (fail) throw new Error('boom')
    return { host: GITLAB_HOST, authored: [{ url: 'x' }], reviewing: [], actionable: 0 }
  }
  const get = createMrCache({ load, ttlMs: 0, now: () => 0 })
  await get()
  fail = true
  const stale = await get()
  assert.equal(stale.error, 'boom')
  assert.equal(stale.authored.length, 1)
})

test('cache with no prior data returns an empty result carrying the error', async () => {
  const get = createMrCache({ load: async () => { throw new Error('not signed in') }, now: () => 0 })
  const out = await get()
  assert.equal(out.error, 'not signed in')
  assert.deepEqual(out.authored, [])
})

const saved = (extra = {}) => ({ host: GITLAB_HOST, me: 'me', fetchedAt: 1000, authored: [{ url: 'old' }], reviewing: [], merged: [], actionable: 0, ...extra })

test('cache serves the saved list at once after a restart while a fresh load runs', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const persisted = []
  const load = async () => {
    await gate
    return saved({ fetchedAt: 5000, authored: [{ url: 'new' }] })
  }
  const get = createMrCache({ load, now: () => 5000, restore: async () => saved(), persist: (data) => persisted.push(data) })
  const first = await get()
  assert.equal(first.refreshing, true)
  assert.equal(first.authored[0].url, 'old')
  release()
  await new Promise((resolve) => setImmediate(resolve))
  const next = await get()
  assert.equal(next.authored[0].url, 'new')
  assert.equal(next.refreshing, undefined)
  assert.equal(persisted.length, 1)
})

test('cache ignores a saved list that is for another host or malformed', async () => {
  for (const bad of [null, {}, saved({ host: 'other.example' }), saved({ me: null }), saved({ authored: 'x' })]) {
    let loads = 0
    const get = createMrCache({ load: async () => { loads++; return saved({ authored: [] }) }, restore: async () => bad, now: () => 2000 })
    const out = await get()
    assert.equal(out.refreshing, undefined)
    assert.equal(loads, 1)
  }
  assert.equal(isSavedMrData(saved()), true)
})

test('cache force skips the saved list and waits for the live load', async () => {
  const get = createMrCache({ load: async () => saved({ authored: [{ url: 'live' }] }), restore: async () => saved(), now: () => 2000 })
  const out = await get({ force: true })
  assert.equal(out.authored[0].url, 'live')
  assert.equal(out.refreshing, undefined)
})

test('cache reports the error once a refresh over the saved list fails', async () => {
  const get = createMrCache({ load: async () => { throw new Error('not signed in') }, restore: async () => saved(), now: () => 2000 })
  assert.equal((await get()).refreshing, true)
  await new Promise((resolve) => setImmediate(resolve))
  const next = await get()
  assert.equal(next.error, 'not signed in')
  assert.equal(next.authored[0].url, 'old')
})

test('finds glab in Homebrew even when launchd gives a bare PATH', () => {
  const exists = (path) => path === '/opt/homebrew/bin/glab'
  assert.equal(resolveGlabBin({ pathEnv: '/usr/bin:/bin', home: '/Users/x', exists }), '/opt/homebrew/bin/glab')
  assert.equal(resolveGlabBin({ pathEnv: '/usr/bin', home: '/Users/x', exists: () => false }), 'glab')
})

test('accepts only configured merge request URLs for focus', () => {
  assert.equal(isMrUrl(`https://${GITLAB_HOST}/team/sub/repo/-/merge_requests/12`), true)
  assert.equal(isMrUrl('https://gitlab.com/team/repo/-/merge_requests/12'), false)
  assert.equal(isMrUrl(`https://${GITLAB_HOST}/team/repo/-/issues/12`), false)
  assert.equal(isMrUrl(`https://${GITLAB_HOST}/team/repo/-/merge_requests/12?x=1`), false)
  assert.equal(isMrUrl(`https://gitlabXexampleYio/team/repo/-/merge_requests/12`), false)
  assert.equal(isMrUrl(null), false)
})

test('toggleFocus adds once, removes, and caps the stored list', () => {
  assert.deepEqual(toggleFocus(['a'], 'b', true), ['a', 'b'])
  assert.deepEqual(toggleFocus(['a', 'b'], 'a', true), ['b', 'a'])
  assert.deepEqual(toggleFocus(['a', 'b'], 'a', false), ['b'])
  const many = Array.from({ length: MAX_FOCUSED }, (_, i) => `u${i}`)
  const next = toggleFocus(many, 'new', true)
  assert.equal(next.length, MAX_FOCUSED)
  assert.equal(next.at(-1), 'new')
  assert.equal(next[0], 'u1')
})

test('withFocus marks merge requests whose URL is focused', async () => {
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node()], reviewing: [node({ webUrl: `https://${GITLAB_HOST}/t/r/-/merge_requests/2` })] }), now: NOW })
  const marked = withFocus(data, [data.reviewing[0].url])
  assert.equal(marked.authored[0].focused, false)
  assert.equal(marked.reviewing[0].focused, true)
})

test('autoFocusNew seeds seen on first run without focusing existing merge requests', async () => {
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node()] }), now: NOW })
  const out = autoFocusNew(data, { urls: [], seen: null })
  assert.deepEqual(out.urls, [])
  assert.deepEqual(out.seen, [data.authored[0].url])
  assert.equal(out.changed, true)
})

test('autoFocusNew focuses merge requests it has not seen before, once', async () => {
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node(), node({ webUrl: `https://${GITLAB_HOST}/t/r/-/merge_requests/2` })] }), now: NOW })
  const [old, fresh] = data.authored.map((mr) => mr.url).sort()
  const out = autoFocusNew(data, { urls: [], seen: [old] })
  assert.deepEqual(out.urls, [fresh])
  assert.deepEqual(autoFocusNew(data, { urls: [], seen: out.seen }).changed, false)
  const unfocused = autoFocusNew(data, { urls: [], seen: out.seen })
  assert.deepEqual(unfocused.urls, [])
})

test('autoFocusNew ignores failed loads', () => {
  const out = autoFocusNew({ error: 'boom', me: null, authored: [], reviewing: [] }, { urls: [], seen: ['x'] })
  assert.equal(out.changed, false)
})

test('the ready label also adds every ready to merge or deploy label the repo defines', async () => {
  const calls = []
  const run = async (a) => {
    calls.push(a)
    return a[0] === 'api' ? JSON.stringify([{ name: 'Ready to deploy' }, { name: 'bug' }, { name: 'Ready to merge' }, { name: 'ready for review' }, { name: 'ready-to-deploy' }, { name: 'ready for merge' }, { name: 'DO NOT USE ready to review' }]) : ''
  }
  const added = await addLabel(`https://${GITLAB_HOST}/team/repo/-/merge_requests/7`, 'Ready to merge', run)
  assert.deepEqual(added, ['Ready to merge', 'Ready to deploy', 'ready-to-deploy', 'ready for merge'])
  assert.deepEqual(calls[0].slice(0, 4), ['api', '--hostname', GITLAB_HOST, 'projects/team%2Frepo/labels?search=ready&per_page=100'])
  assert.deepEqual(calls[1], ['mr', 'update', '7', '--label', 'Ready to merge', '--label', 'Ready to deploy', '--label', 'ready-to-deploy', '--label', 'ready for merge', '--repo', `${GITLAB_HOST}/team/repo`])
})

test('the ready label falls back to itself when the repo labels cannot be listed', async () => {
  const calls = []
  const run = async (a) => {
    calls.push(a)
    if (a[0] === 'api') throw new Error('boom')
  }
  assert.deepEqual(await addLabel(`https://${GITLAB_HOST}/a/b/-/merge_requests/1`, 'Ready to merge', run), ['Ready to merge'])
  assert.deepEqual(calls[1].slice(0, 4), ['mr', 'update', '1', '--label'])
})

test('adds an allowed label through glab on the configured host', async () => {
  let args
  await addLabel(`https://${GITLAB_HOST}/team/sub/repo/-/merge_requests/42`, 'Ready for review', async (a) => { args = a })
  assert.deepEqual(args, ['mr', 'update', '42', '--label', 'Ready for review', '--repo', `${GITLAB_HOST}/team/sub/repo`])
  await assert.rejects(() => addLabel(`https://${GITLAB_HOST}/a/b/-/merge_requests/1`, 'bug', async () => {}))
  await assert.rejects(() => addLabel('https://gitlab.com/a/b/-/merge_requests/1', 'Ready to merge', async () => {}))
})

test('withLabel re-derives the verdict without a refetch', () => {
  const mr = normalizeMr(node({ approved: true }), 'dkunweeroj')
  const before = { ...mr, verdict: verdictOf(mr, 'authored', NOW) }
  const after = withLabel(before, 'Ready to merge', NOW)
  assert.equal(before.verdict.code, 'approved')
  assert.equal(after.verdict.code, 'ready')
  assert.deepEqual(after.labels, ['Ready to merge'])
  assert.equal(withLabel(after, 'Ready to merge', NOW).labels.length, 1)
})

test('cache patchAuthored updates one MR and the actionable count in place', async () => {
  const mr = { ...normalizeMr(node({ approved: true }), 'dkunweeroj'), verdict: { code: 'approved' }, actionable: true }
  let loads = 0
  const get = createMrCache({ load: async () => { loads++; return { authored: [mr], reviewing: [], actionable: 1 } } })
  await get()
  const patched = get.patchAuthored(mr.url, (current) => ({ ...current, actionable: false }))
  assert.equal(patched.actionable, false)
  assert.equal((await get()).actionable, 0)
  assert.equal(loads, 1)
  assert.equal(get.patchAuthored('https://nope', (x) => x), null)
})

test('closes a merge request through glab on the configured host', async () => {
  let args
  await closeMr(`https://${GITLAB_HOST}/team/sub/repo/-/merge_requests/42`, async (a) => { args = a })
  assert.deepEqual(args, ['mr', 'close', '42', '--repo', `${GITLAB_HOST}/team/sub/repo`])
  await assert.rejects(() => closeMr('https://gitlab.com/a/b/-/merge_requests/1', async () => {}))
})

test('auto-merge is offered only when GitLab lists an available strategy and it is not already on', () => {
  const offered = (over) => normalizeMr(node(over), 'dkunweeroj').autoMergeAvailable
  assert.equal(offered({ availableAutoMergeStrategies: ['MERGE_WHEN_PIPELINE_SUCCEEDS'] }), true)
  assert.equal(offered({ availableAutoMergeStrategies: [] }), false)
  assert.equal(offered({}), false)
  assert.equal(offered({ autoMergeEnabled: true, availableAutoMergeStrategies: ['MERGE_WHEN_PIPELINE_SUCCEEDS'] }), false)
})

test('withAutoMerge marks the MR as auto-merging and recomputes the verdict', () => {
  const base = normalizeMr(node({ headPipeline: { status: 'RUNNING' }, availableAutoMergeStrategies: ['MERGE_WHEN_PIPELINE_SUCCEEDS'] }), 'dkunweeroj')
  const next = withAutoMerge(base, NOW)
  assert.equal(next.autoMerge, true)
  assert.equal(next.autoMergeAvailable, false)
  assert.equal(next.verdict.code, 'merge-ci-running')
})

test('setAutoMerge re-checks availability and merges with auto-merge through glab', async () => {
  const url = `https://${GITLAB_HOST}/team/sub/repo/-/merge_requests/42`
  const calls = []
  const live = (mergeRequest) => async (args) => {
    calls.push(args)
    return args[0] === 'api' ? JSON.stringify({ data: { project: { mergeRequest } } }) : ''
  }
  await setAutoMerge(url, live({ autoMergeEnabled: false, availableAutoMergeStrategies: ['MERGE_WHEN_PIPELINE_SUCCEEDS'] }))
  assert.match(calls[0].join(' '), /project\(fullPath: "team\/sub\/repo"\).*iid: "42"/)
  assert.deepEqual(calls[1], ['mr', 'merge', '42', '--auto-merge', '--yes', '--repo', `${GITLAB_HOST}/team/sub/repo`])
})

test('setAutoMerge never calls merge when auto-merge is unavailable, already on, or the URL is foreign', async () => {
  const url = `https://${GITLAB_HOST}/team/repo/-/merge_requests/7`
  const run = (mergeRequest, calls) => async (args) => {
    calls.push(args[0])
    return JSON.stringify({ data: { project: { mergeRequest } } })
  }
  let calls = []
  await assert.rejects(() => setAutoMerge(url, run({ autoMergeEnabled: false, availableAutoMergeStrategies: [] }, calls)), /not available/)
  assert.deepEqual(calls, ['api'])
  calls = []
  await setAutoMerge(url, run({ autoMergeEnabled: true, availableAutoMergeStrategies: [] }, calls))
  assert.deepEqual(calls, ['api'])
  calls = []
  await assert.rejects(() => setAutoMerge(url, run(null, calls)), /not found/)
  await assert.rejects(() => setAutoMerge('https://gitlab.com/a/b/-/merge_requests/1', async () => ''))
})

test('cache removeAuthored drops one MR and recounts the actionable ones', async () => {
  const mr = { ...normalizeMr(node({ approved: true }), 'dkunweeroj'), verdict: { code: 'approved' }, actionable: true }
  let loads = 0
  const get = createMrCache({ load: async () => { loads++; return { authored: [mr], reviewing: [], actionable: 1 } } })
  await get()
  assert.equal(get.removeAuthored(mr.url), true)
  const data = await get()
  assert.deepEqual(data.authored, [])
  assert.equal(data.actionable, 0)
  assert.equal(loads, 1)
  assert.equal(get.removeAuthored(mr.url), false)
})

test('requests recently merged merge requests within the last week', async () => {
  let query
  await loadMergeRequests({ run: async (a) => { query ??= a.join(' '); return payload() }, now: NOW })
  assert.match(query, /state: merged/)
  assert.match(query, /sort: MERGED_AT_DESC/)
  assert.ok(query.includes(`mergedAfter: "${new Date(NOW - 7 * 24 * 3_600_000).toISOString()}"`))
})

test('returns merged merge requests newest first without counting them as actionable', async () => {
  const merged = (id, hoursAgo, over = {}) => node({ webUrl: `https://${GITLAB_HOST}/t/r/-/merge_requests/${id}`, mergedAt: ago(hoursAgo * HOUR), ...over })
  const run = async () => JSON.stringify({ data: { currentUser: { username: 'me', authoredMergeRequests: { nodes: [] }, reviewRequestedMergeRequests: { nodes: [] }, mergedAuthored: { nodes: [merged(1, 5), merged(2, 2)] }, mergedReviewing: { nodes: [merged(2, 2), merged(3, 1)] } } } })
  const data = await loadMergeRequests({ run, now: NOW })
  assert.deepEqual(data.merged.map((mr) => [mr.url.split('/').pop(), mr.role]), [['3', 'reviewing'], ['2', 'authored'], ['1', 'authored']])
  assert.equal(data.merged[0].verdict.code, 'merged')
  assert.equal(data.actionable, 0)
})

test('pinging a reviewer sends the review request message and reports the Slack reply', async () => {
  const { pingReviewer, pingMessage } = await import('../lib/ping.js')
  const mr = normalizeMr(node({ title: 'Fix it', reviewers: { nodes: [{ username: 'sam', name: 'Sam Lee' }] } }), 'me')
  let prompt
  const sent = await pingReviewer({ mr, username: 'sam', bin: 'claude', run: async (bin, p) => { prompt = p; return 'SENT' } })
  assert.equal(sent.message, pingMessage('Sam Lee', 'Fix it', mr.url))
  assert.equal(sent.message, `Hi Sam Lee, Please help review Fix it, ${mr.url}`)
  assert.ok(prompt.includes(JSON.stringify(sent.message)))
  await assert.rejects(() => pingReviewer({ mr, username: 'sam', run: async () => 'NOT_FOUND' }), /no Slack user found for Sam Lee/)
  await assert.rejects(() => pingReviewer({ mr, username: 'sam', run: async () => 'AMBIGUOUS' }), /more than one/)
  await assert.rejects(() => pingReviewer({ mr, username: 'sam', run: async () => 'hmm' }), /did not confirm/)
  await assert.rejects(() => pingReviewer({ mr, username: 'other', run: async () => 'SENT' }), /not a reviewer/)
})

test('asking the team posts the review request to the configured channel', async () => {
  const { pingChannel, channelPingMessage, reviewChannelFrom } = await import('../lib/ping.js')
  const mr = normalizeMr(node({ title: 'Fix it' }), 'me')
  let prompt
  let tools
  const sent = await pingChannel({ mr, channel: '#team-x', bin: 'claude', run: async (bin, p, env, t) => { prompt = p; tools = t; return 'SENT' } })
  assert.equal(sent.channel, 'team-x')
  assert.equal(sent.message, `Hi team, Please help review Fix it, ${mr.url}`)
  assert.equal(sent.message, channelPingMessage('Fix it', mr.url))
  assert.ok(prompt.includes(JSON.stringify(sent.message)) && prompt.includes('"team-x"') && prompt.includes('public_channel,private_channel'))
  assert.ok(tools.includes('mcp__slack__slack_search_channels') && tools.includes('mcp__slack__slack_send_message'))
  await assert.rejects(() => pingChannel({ mr, channel: 'team-x', run: async () => 'NOT_FOUND' }), /no Slack channel named #team-x/)
  await assert.rejects(() => pingChannel({ mr, channel: 'team-x', run: async () => 'hmm' }), /did not confirm/)
  await assert.rejects(() => pingChannel({ mr, channel: '', run: async () => 'SENT' }), /no review channel/)
  await assert.rejects(() => pingChannel({ mr: { ...mr, mergedAt: 1 }, channel: 'team-x', run: async () => 'SENT' }), /open merge requests/)
  assert.equal(reviewChannelFrom(' #Bad Name '), '')
  assert.equal(reviewChannelFrom('#team-x'), 'team-x')
  assert.equal(reviewChannelFrom(undefined), '')
})

test('the review channel comes from the environment first, then the saved setting', async () => {
  const { resolveReviewChannel } = await import('../lib/ping.js')
  assert.equal(resolveReviewChannel({ env: 'from-env', saved: { channel: 'from-file' } }), 'from-env')
  assert.equal(resolveReviewChannel({ env: '', saved: { channel: 'from-file' } }), 'from-file')
  assert.equal(resolveReviewChannel({ env: undefined, saved: { channel: 'Bad Name' } }), '')
  assert.equal(resolveReviewChannel({ env: undefined, saved: null }), '')
})

test('withPings marks when the configured channel was asked for each merge request', async () => {
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node({})] }), now: NOW })
  const url = data.authored[0].url
  const asked = recordPing({}, url, '#team-x', 500)
  assert.equal(withPings(data, asked, 'team-x').authored[0].channelPinged, 500)
  assert.equal(withPings(data, asked, 'other').authored[0].channelPinged, null)
  assert.equal(withPings(data, asked).authored[0].channelPinged, null)
})

test('recordPing stores the time per merge request and reviewer and keeps the newest', () => {
  const first = recordPing({}, 'u1', 'alice', 100)
  const second = recordPing(first, 'u1', 'alice', 200)
  assert.deepEqual(second, { [pingKey('u1', 'alice')]: 200 })
  const full = Object.fromEntries(Array.from({ length: MAX_PINGS }, (_, i) => [`k${i}`, i + 1]))
  const trimmed = recordPing(full, 'u2', 'bob', 10_000)
  assert.equal(Object.keys(trimmed).length, MAX_PINGS)
  assert.ok(pingKey('u2', 'bob') in trimmed)
  assert.ok(!('k0' in trimmed))
})

test('withPings attaches ping times only for current reviewers', async () => {
  const data = await loadMergeRequests({ run: async () => payload({ authored: [node({ reviewers: { nodes: [{ username: 'alice' }] } })] }), now: NOW })
  const mr = data.authored[0]
  const marked = withPings(data, { [pingKey(mr.url, 'alice')]: 123, [pingKey(mr.url, 'gone')]: 456 })
  assert.deepEqual(marked.authored[0].pinged, { alice: 123 })
  assert.deepEqual(withPings(data, {}).authored[0].pinged, {})
})

test('counts unresolved threads as resolvable minus resolved and never goes negative', () => {
  const unresolved = (over) => normalizeMr(node(over), 'dkunweeroj').unresolved
  assert.equal(unresolved({ resolvableDiscussionsCount: 5, resolvedDiscussionsCount: 2 }), 3)
  assert.equal(unresolved({ resolvableDiscussionsCount: 2, resolvedDiscussionsCount: 2 }), 0)
  assert.equal(unresolved({ resolvableDiscussionsCount: 1, resolvedDiscussionsCount: 3 }), 0)
  assert.equal(unresolved({}), 0)
})

test('asks GitLab for the discussion counts', async () => {
  let args
  await loadMergeRequests({ run: async (a) => { args ??= a; return payload() }, now: NOW })
  assert.ok(args.join(' ').includes('resolvableDiscussionsCount resolvedDiscussionsCount'))
})

test('flags conflicts from the merge status even when the conflicts field is false', () => {
  const conflicts = (over) => normalizeMr(node(over), 'dkunweeroj').conflicts
  assert.equal(conflicts({ conflicts: true }), true)
  assert.equal(conflicts({ conflicts: false, detailedMergeStatus: 'CONFLICT' }), true)
  assert.equal(conflicts({ conflicts: false, detailedMergeStatus: 'MERGEABLE' }), false)
})

test('conflicts stay visible on the MR while a higher-priority verdict wins', () => {
  const result = verdictOf(normalizeMr(node({ conflicts: true, headPipeline: { status: 'FAILED' } }), 'dkunweeroj'), 'authored', NOW)
  assert.equal(result.code, 'ci-failed')
  assert.equal(normalizeMr(node({ conflicts: true, headPipeline: { status: 'FAILED' } }), 'dkunweeroj').conflicts, true)
})

test('mrState reads the merge request state through the project API', async () => {
  let args
  const run = async (a) => { args = a; return JSON.stringify({ state: 'merged' }) }
  assert.equal(await mrState(`https://${GITLAB_HOST}/team/sub/repo/-/merge_requests/42`, run), 'merged')
  assert.deepEqual(args, ['api', '--hostname', GITLAB_HOST, 'projects/team%2Fsub%2Frepo/merge_requests/42'])
  assert.equal(await mrState(`https://${GITLAB_HOST}/a/b/-/merge_requests/1`, async () => JSON.stringify({ state: 'closed' })), 'closed')
  assert.equal(await mrState(`https://${GITLAB_HOST}/a/b/-/merge_requests/1`, async () => JSON.stringify({ state: 'locked' })), null)
  await assert.rejects(() => mrState('https://elsewhere.example/a/b/-/merge_requests/1', async () => '{}'))
})

const waiting = (over = {}) => ({
  url: `https://${GITLAB_HOST}/a/b/-/merge_requests/1`,
  reviewers: ['ann', 'bob'],
  approvedBy: [],
  approved: false,
  draft: false,
  conflicts: false,
  pipeline: 'success',
  reviewLabel: 'Ready for review',
  createdAt: 0,
  mergedAt: null,
  pinged: {},
  channelPinged: null,
  ...over,
})

test('a ping is due once a reviewer has had a day with no ping and no approval', () => {
  const now = 30 * HOUR
  assert.deepEqual(pingDueFor(waiting(), { waitingSince: 2 * HOUR, now }), { reviewers: ['ann', 'bob'], team: false })
  assert.deepEqual(pingDueFor(waiting(), { waitingSince: 7 * HOUR, now }), { reviewers: [], team: false })
  assert.deepEqual(pingDueFor(waiting(), { now: 23 * HOUR }), { reviewers: [], team: false })
  assert.deepEqual(pingDueFor(waiting(), { now: 24 * HOUR }), { reviewers: ['ann', 'bob'], team: false })
  assert.equal(PING_AFTER_MS, 24 * HOUR)
})

test('a recent ping or an approval takes that reviewer off the due list', () => {
  const now = 60 * HOUR
  const mr = waiting({ approvedBy: ['ann'], pinged: { bob: 50 * HOUR } })
  assert.deepEqual(pingDueFor(mr, { now }), { reviewers: [], team: false })
  assert.deepEqual(pingDueFor(waiting({ pinged: { bob: 30 * HOUR } }), { now }), { reviewers: ['ann', 'bob'], team: false })
  assert.deepEqual(pingDueFor(waiting({ pinged: { bob: 20 * HOUR } }), { now: 40 * HOUR }), { reviewers: ['ann'], team: false })
})

test('nothing is due on a merged, draft, approved, conflicted or failing merge request', () => {
  const now = 100 * HOUR
  for (const over of [{ mergedAt: 1 }, { draft: true }, { approved: true }, { conflicts: true }, { pipeline: 'failed' }]) {
    assert.deepEqual(pingDueFor(waiting(over), { now }), { reviewers: [], team: false })
  }
})

test('the team ask is due only without reviewers, with a review label and no recent ask', () => {
  const now = 100 * HOUR
  assert.equal(pingDueFor(waiting({ reviewers: [] }), { now }).team, true)
  assert.equal(pingDueFor(waiting({ reviewers: [], reviewLabel: null }), { now }).team, false)
  assert.equal(pingDueFor(waiting({ reviewers: [], channelPinged: 90 * HOUR }), { now }).team, false)
  assert.equal(pingDueFor(waiting(), { now }).team, false)
})

test('withPingDue marks authored merge requests using the review label time from events', () => {
  const a = waiting()
  const data = { authored: [a], reviewing: [waiting({ url: 'x' })], merged: [] }
  const out = withPingDue(data, { events: { [a.url]: { reviewLabelAt: 80 * HOUR } }, now: 90 * HOUR })
  assert.deepEqual(out.authored[0].pingDue, { reviewers: [], team: false })
  assert.equal('pingDue' in out.reviewing[0], false)
  assert.deepEqual(withPingDue(data, { now: 90 * HOUR }).authored[0].pingDue.reviewers, ['ann', 'bob'])
  assert.deepEqual(withPingDue(data, { now: 90 * HOUR, afterMs: 100 * HOUR }).authored[0].pingDue.reviewers, [])
})

test('a merge request link that passes the pattern but has no project path is a typed bad request', async () => {
  const run = async () => { throw new Error('should not run') }
  const dotted = `https://${GITLAB_HOST}/team/../-/merge_requests/1`
  for (const call of [() => addLabel(dotted, 'Ready for review', run), () => closeMr(dotted, run), () => setAutoMerge(dotted, run), () => addLabel('nope', 'Ready for review', run)]) {
    await assert.rejects(call(), (error) => error instanceof InvalidMrUrlError)
  }
})

test('the review mention accepts a user group id in any common form and posts a real subteam mention', async () => {
  const { reviewMentionFrom, resolveReviewMention, channelPingMessage, pingChannel } = await import('../lib/ping.js')
  for (const form of ['S0123ABCDEF', 's0123abcdef', ' <!subteam^S0123ABCDEF> ', '<!subteam^S0123ABCDEF|@some-group>', '<@S0123ABCDEF>', '@S0123ABCDEF']) {
    assert.equal(reviewMentionFrom(form), '<!subteam^S0123ABCDEF>', form)
  }
  for (const form of ['@some-group', 'some-group', 'U0123ABCDEF', '', undefined, 'S1']) assert.equal(reviewMentionFrom(form), '', String(form))
  assert.equal(resolveReviewMention({ env: 'S0AAAAAAA', saved: { mention: 'S0BBBBBBB' } }), '<!subteam^S0AAAAAAA>')
  assert.equal(resolveReviewMention({ env: '', saved: { mention: 'S0BBBBBBB' } }), '<!subteam^S0BBBBBBB>')
  assert.equal(resolveReviewMention({ env: '', saved: null }), '')
  assert.equal(channelPingMessage('Fix it', 'https://x/1'), 'Hi team, Please help review Fix it, https://x/1')
  assert.equal(channelPingMessage('Fix it', 'https://x/1', '<!subteam^S0AAAAAAA>'), 'Hi team <!subteam^S0AAAAAAA>, Please help review Fix it, https://x/1')
  let prompt = ''
  const sent = await pingChannel({ mr: { title: 'Fix it', url: 'https://x/1' }, channel: 'team-x', mention: '<!subteam^S0AAAAAAA>', run: async (bin, p) => { prompt = p; return 'SENT' } })
  assert.equal(sent.message, 'Hi team <!subteam^S0AAAAAAA>, Please help review Fix it, https://x/1')
  assert.ok(prompt.includes(JSON.stringify(sent.message)))
})

