import test from 'node:test'
import assert from 'node:assert/strict'
import { isBabysitState, isBabysitActive, isBabysitPrompt, watchAction, PAUSED_NOTE, babysitCaller, createBabysitStore, watchBabysits, KICK_GRACE_MS, KICK_RETRY_MS, recordBabysit, replyPlanReady, approveReplyPlan, resumeAfterAnswer, APPROVE_REPLIES_PROMPT, REPLIES_APPROVED_NOTE, settleMerged, settleLooked, lookupCandidates, MERGED_WINDOW_MS, MAX_LOOKUPS, LOOKUP_RECHECK_MS, withBabysit, babysitSessions, MAX_BABYSIT, MAX_NOTE, MAX_ATTEMPTS, neverStarted, NEVER_STARTED_MS, NEVER_STARTED_NOTE, isBabysitFinal, withoutBabysitChecks } from '../lib/babysit.js'

const URL_1 = 'https://gitlab.example.com/t/r/-/merge_requests/1'
const URL_2 = 'https://gitlab.example.com/t/r/-/merge_requests/2'
const URL_3 = 'https://gitlab.example.com/t/r/-/merge_requests/3'
const SESSION = 'local_5dd7e1f0-0000-4000-8000-000000000001'

test('only the known states are accepted', () => {
  assert.equal(isBabysitState('watching'), true)
  assert.equal(isBabysitState('needs-you'), true)
  assert.equal(isBabysitState('merged'), false)
  assert.equal(isBabysitState(undefined), false)
})

test('starting records the session and a fresh start time', () => {
  const store = recordBabysit({}, URL_1, { state: 'starting', sessionId: SESSION }, 1000)
  assert.deepEqual(store[URL_1], { state: 'starting', note: '', attempts: 0, sessionId: SESSION, cliSessionId: null, startedAt: 1000, at: 1000 })
})

test('later updates keep the session, the start time and the attempts while the babysit is active', () => {
  let store = recordBabysit({}, URL_1, { state: 'starting', sessionId: SESSION }, 1000)
  store = recordBabysit(store, URL_1, { state: 'fixing', note: 'Fixing lint', attempts: 1 }, 2000)
  store = recordBabysit(store, URL_1, { state: 'watching', note: 'Pipeline 9 running' }, 3000)
  assert.deepEqual(store[URL_1], { state: 'watching', note: 'Pipeline 9 running', attempts: 1, sessionId: SESSION, cliSessionId: null, startedAt: 1000, at: 3000 })
})

test('clicking Babysit again after a stop starts over', () => {
  let store = recordBabysit({}, URL_1, { state: 'fixing', attempts: 3 }, 1000)
  store = recordBabysit(store, URL_1, { state: 'needs-you', note: 'Runner is down' }, 2000)
  store = recordBabysit(store, URL_1, { state: 'starting', sessionId: SESSION }, 3000)
  assert.equal(store[URL_1].attempts, 0)
  assert.equal(store[URL_1].startedAt, 3000)
})

test('notes are trimmed and capped, attempts are clamped, bad attempts are ignored', () => {
  const long = recordBabysit({}, URL_1, { state: 'needs-you', note: `  ${'x'.repeat(MAX_NOTE + 50)}  `, attempts: 999 }, 1)
  assert.equal(long[URL_1].note.length, MAX_NOTE)
  assert.equal(long[URL_1].attempts, MAX_ATTEMPTS)
  const bad = recordBabysit({}, URL_1, { state: 'watching', note: 42, attempts: 'two' }, 1)
  assert.equal(bad[URL_1].note, '')
  assert.equal(bad[URL_1].attempts, 0)
})

test('the store keeps only the most recently updated entries', () => {
  let store = {}
  for (let i = 0; i < MAX_BABYSIT + 5; i++) store = recordBabysit(store, `https://gitlab.example.com/t/r/-/merge_requests/${i + 1}`, { state: 'watching' }, i)
  assert.equal(Object.keys(store).length, MAX_BABYSIT)
  assert.equal(store['https://gitlab.example.com/t/r/-/merge_requests/1'], undefined)
})

const mr = (url, over = {}) => ({ url, role: 'authored', mergedAt: null, ...over })

test('attaches the entry to authored merge requests only', () => {
  const store = recordBabysit({}, URL_1, { state: 'watching' }, 5)
  const data = withBabysit({ authored: [mr(URL_1), mr(URL_2)], reviewing: [mr(URL_1, { role: 'reviewing' })], merged: [] }, store)
  assert.equal(data.authored[0].babysit.state, 'watching')
  assert.equal(data.authored[1].babysit, undefined)
  assert.equal(data.reviewing[0].babysit, undefined)
})

test('a babysat merge request that merged shows as merged with no note', () => {
  const store = recordBabysit({}, URL_1, { state: 'ready-to-merge', note: 'Approved' }, 5)
  const data = withBabysit({ authored: [], reviewing: [], merged: [mr(URL_1, { mergedAt: 9 })] }, store)
  assert.equal(data.merged[0].babysit.state, 'merged')
  assert.equal(data.merged[0].babysit.note, '')
})

test('a stopped babysit stays stopped after the merge request merges', () => {
  const store = recordBabysit({}, URL_1, { state: 'stopped', note: 'Closed' }, 5)
  const data = withBabysit({ authored: [], reviewing: [], merged: [mr(URL_1, { mergedAt: 9 })] }, store)
  assert.equal(data.merged[0].babysit.state, 'stopped')
})

test('babysit sessions map a session id to its merge request and latest state', () => {
  let store = recordBabysit({}, URL_1, { state: 'watching', note: 'CI running', sessionId: SESSION }, 10)
  store = recordBabysit(store, URL_2, { state: 'starting' }, 20)
  const map = babysitSessions(store)
  assert.deepEqual([...map.keys()], [SESSION])
  assert.deepEqual(map.get(SESSION), { url: URL_1, state: 'watching', note: 'CI running', at: 10 })
})

test('when two merge requests name the same session the most recent one wins', () => {
  let store = recordBabysit({}, URL_1, { state: 'watching', sessionId: SESSION }, 10)
  store = recordBabysit(store, URL_2, { state: 'fixing', sessionId: SESSION }, 20)
  assert.equal(babysitSessions(store).get(SESSION).url, URL_2)
})

test('only the live states are active', () => {
  assert.deepEqual(['starting', 'watching', 'fixing', 'in-review'].map(isBabysitActive), [true, true, true, true])
  assert.deepEqual(['ready-to-merge', 'needs-you', 'stopped', 'merged'].map(isBabysitActive), [false, false, false, false])
})

test('babysit prompts are recognised by their command', () => {
  assert.equal(isBabysitPrompt('/csb-babysit https://gitlab.example.com/t/r/-/merge_requests/1'), true)
  assert.equal(isBabysitPrompt('  /csb-babysit'), true)
  assert.equal(isBabysitPrompt('/csb-babysit-other x'), false)
  assert.equal(isBabysitPrompt('please /csb-babysit'), false)
  assert.equal(isBabysitPrompt(undefined), false)
})

test('a stopped babysit ignores later updates from a check that was already running', () => {
  let store = recordBabysit({}, URL_1, { state: 'watching', sessionId: SESSION }, 10)
  store = recordBabysit(store, URL_1, { state: 'stopped', note: 'Stopped by you' }, 20)
  const late = recordBabysit(store, URL_1, { state: 'in-review', note: 'late' }, 30)
  assert.equal(late, store)
  assert.equal(late[URL_1].state, 'stopped')
  assert.equal(recordBabysit(store, URL_1, { state: 'starting', sessionId: SESSION }, 40)[URL_1].state, 'starting')
})

const idleCtx = (over = {}) => ({ now: 100 * 60_000, running: false, scheduled: false, queued: false, kickedAt: 0, ...over })
const live = (over = {}) => ({ state: 'watching', sessionId: SESSION, at: 100 * 60_000 - KICK_GRACE_MS - 1, ...over })

test('a live babysit with nothing running, scheduled or queued is kicked after a short grace', () => {
  assert.equal(watchAction(live(), idleCtx()), 'kick')
  assert.equal(watchAction(live({ state: 'in-review' }), idleCtx()), 'kick')
  assert.equal(watchAction(live({ at: 100 * 60_000 - KICK_GRACE_MS + 1 }), idleCtx()), null)
})

test('a babysit that has a run, a schedule or a queued check is left alone', () => {
  assert.equal(watchAction(live(), idleCtx({ running: true })), null)
  assert.equal(watchAction(live(), idleCtx({ scheduled: true })), null)
  assert.equal(watchAction(live(), idleCtx({ queued: true })), null)
})

test('final states, missing sessions and recently kicked babysits are not kicked', () => {
  for (const state of ['needs-you', 'stopped', 'ready-to-merge']) assert.equal(watchAction(live({ state }), idleCtx()), null)
  assert.equal(watchAction(live({ sessionId: null }), idleCtx()), null)
  assert.equal(watchAction(undefined, idleCtx()), null)
  assert.equal(watchAction(live(), idleCtx({ kickedAt: 100 * 60_000 - KICK_RETRY_MS + 1 })), null)
  assert.equal(watchAction(live(), idleCtx({ kickedAt: 100 * 60_000 - KICK_RETRY_MS - 1 })), 'kick')
})

test('a live babysit whose merge request merged is stopped as merged', () => {
  const store = recordBabysit({}, URL_1, { state: 'watching', note: 'Approved; pipeline running', sessionId: SESSION }, 10)
  const settled = settleMerged(store, [mr(URL_1, { mergedAt: 9 })], 500)
  assert.equal(settled[URL_1].state, 'stopped')
  assert.equal(settled[URL_1].note, 'Merged')
  assert.equal(settled[URL_1].sessionId, SESSION)
  assert.equal(watchAction(settled[URL_1], idleCtx()), null)
})

test('a ready-to-merge or needs-you babysit whose merge request merged is stopped as merged', () => {
  let store = recordBabysit({}, URL_1, { state: 'ready-to-merge', sessionId: SESSION }, 10)
  store = recordBabysit(store, URL_2, { state: 'needs-you', note: '2 review threads: reply plan ready', sessionId: SESSION_2 }, 20)
  const settled = settleMerged(store, [mr(URL_1, { mergedAt: 9 }), mr(URL_2, { mergedAt: 9 })], 500)
  assert.equal(settled[URL_1].state, 'stopped')
  assert.equal(settled[URL_1].note, 'Merged')
  assert.equal(settled[URL_2].state, 'stopped')
  assert.equal(settled[URL_2].sessionId, SESSION_2)
})

test('settling leaves open, stopped and unrelated entries alone and is idempotent', () => {
  let store = recordBabysit({}, URL_1, { state: 'watching', sessionId: SESSION }, 10)
  store = recordBabysit(store, URL_2, { state: 'stopped', note: 'Stopped by you' }, 20)
  assert.equal(settleMerged(store, [mr(URL_1, { mergedAt: null })], 500), store)
  assert.equal(settleMerged(store, [mr(URL_2, { mergedAt: 9 })], 500), store)
  assert.equal(settleMerged(store, [], 500), store)
  const once = settleMerged(store, [mr(URL_1, { mergedAt: 9 })], 500)
  assert.equal(settleMerged(once, [mr(URL_1, { mergedAt: 9 })], 600), once)
})

const SESSION_2 = 'local_board-5dd7e1f0-0000-4000-8000-000000000002'
const CLI_A = '5dd7e1f0-0000-4000-8000-00000000000a'
const CLI_B = '5dd7e1f0-0000-4000-8000-00000000000b'

function stoppedByBoard() {
  let store = recordBabysit({}, URL_1, { state: 'starting', sessionId: SESSION, cliSessionId: CLI_A }, 1000)
  store = recordBabysit(store, URL_1, { state: 'fixing', attempts: 2, cliSessionId: CLI_A }, 2000)
  return recordBabysit(store, URL_1, { state: 'stopped', note: 'Stopped by you' }, 3000)
}

test('a run by hand in another session restarts a babysit the board stopped, under its own session', () => {
  const store = recordBabysit(stoppedByBoard(), URL_1, { state: 'watching', note: 'Pipeline 7 running', sessionId: null, cliSessionId: CLI_B }, 4000)
  assert.deepEqual(store[URL_1], { state: 'watching', note: 'Pipeline 7 running', attempts: 0, sessionId: null, cliSessionId: CLI_B, startedAt: 4000, at: 4000 })
})

test('after a stop, late updates from the stopped session or from an unknown caller are still ignored', () => {
  const stopped = stoppedByBoard()
  assert.equal(recordBabysit(stopped, URL_1, { state: 'watching', sessionId: SESSION, cliSessionId: CLI_A }, 4000), stopped)
  assert.equal(recordBabysit(stopped, URL_1, { state: 'watching' }, 4000), stopped)
  assert.equal(stopped[URL_1].cliSessionId, CLI_A)
})

test('the reporting session id wins over the one the entry had', () => {
  let store = recordBabysit({}, URL_1, { state: 'starting', sessionId: SESSION, cliSessionId: CLI_A }, 1000)
  store = recordBabysit(store, URL_1, { state: 'needs-you', note: 'Runner is down', cliSessionId: CLI_A }, 2000)
  const byHand = recordBabysit(store, URL_1, { state: 'watching', sessionId: null, cliSessionId: CLI_B }, 3000)
  assert.equal(byHand[URL_1].sessionId, null)
  assert.equal(babysitSessions(byHand).has(SESSION), false)
  assert.equal(watchAction(byHand[URL_1], idleCtx()), null)
  const otherBoard = recordBabysit(store, URL_1, { state: 'watching', sessionId: SESSION_2, cliSessionId: CLI_B }, 3000)
  assert.equal(otherBoard[URL_1].sessionId, SESSION_2)
})

test('attempts and the start time carry over a needs-you the user answers in the same session', () => {
  let store = recordBabysit({}, URL_1, { state: 'starting', sessionId: SESSION, cliSessionId: CLI_A }, 1000)
  store = recordBabysit(store, URL_1, { state: 'fixing', attempts: 2, cliSessionId: CLI_A }, 2000)
  store = recordBabysit(store, URL_1, { state: 'needs-you', note: '2 review threads: reply plan ready', cliSessionId: CLI_A }, 3000)
  store = recordBabysit(store, URL_1, { state: 'watching', cliSessionId: CLI_A }, 4000)
  assert.equal(store[URL_1].attempts, 2)
  assert.equal(store[URL_1].startedAt, 1000)
  assert.equal(store[URL_1].sessionId, SESSION)
  const legacy = recordBabysit(recordBabysit(store, URL_1, { state: 'needs-you' }, 5000), URL_1, { state: 'in-review' }, 6000)
  assert.equal(legacy[URL_1].attempts, 2)
  assert.equal(legacy[URL_1].startedAt, 1000)
  const again = recordBabysit(store, URL_1, { state: 'starting', sessionId: SESSION_2, cliSessionId: CLI_B }, 7000)
  assert.equal(again[URL_1].attempts, 0)
  assert.equal(again[URL_1].startedAt, 7000)
})

test('the caller is resolved from its CLI session id, and only board sessions get a session id', () => {
  const boards = new Map([[SESSION_2, { sessionId: SESSION_2, cliSessionId: '5dd7e1f0-0000-4000-8000-000000000002' }]])
  const find = (id) => boards.get(id) ?? null
  assert.deepEqual(babysitCaller({ cliSessionId: '5dd7e1f0-0000-4000-8000-000000000002' }, find), { cliSessionId: '5dd7e1f0-0000-4000-8000-000000000002', sessionId: SESSION_2 })
  assert.deepEqual(babysitCaller({ cliSessionId: CLI_B }, find), { cliSessionId: CLI_B, sessionId: null })
  assert.deepEqual(babysitCaller({ sessionId: SESSION_2 }, find), { cliSessionId: '5dd7e1f0-0000-4000-8000-000000000002', sessionId: SESSION_2 })
  assert.deepEqual(babysitCaller({ cliSessionId: '${CLAUDE_SESSION_ID}' }, find), { cliSessionId: undefined, sessionId: undefined })
  assert.deepEqual(babysitCaller({}, find), { cliSessionId: undefined, sessionId: undefined })
})

test('a babysit behind a paused queue is surfaced once its grace has passed, even with a check queued', () => {
  assert.equal(watchAction(live(), idleCtx({ paused: true })), 'paused')
  assert.equal(watchAction(live(), idleCtx({ paused: true, queued: true, scheduled: true, kickedAt: 100 * 60_000 })), 'paused')
  assert.equal(watchAction(live(), idleCtx({ paused: true, running: true })), null)
  assert.equal(watchAction(live({ at: 100 * 60_000 - KICK_GRACE_MS + 1 }), idleCtx({ paused: true })), null)
  assert.equal(watchAction(live({ state: 'needs-you' }), idleCtx({ paused: true })), null)
})

let virtualFiles = 0

function memoryStore(initial) {
  const file = `/virtual/mr-babysit-${virtualFiles++}.json`
  const files = { [file]: structuredClone(initial) }
  const tick = () => new Promise((resolve) => setImmediate(resolve))
  const store = createBabysitStore({
    file,
    readJson: async (path, fallback) => { await tick(); return structuredClone(files[path] ?? fallback) },
    writeJson: async (path, value) => { await tick(); files[path] = structuredClone(value) },
  })
  return { store, saved: () => files[file] }
}

const quiet = { running: false, scheduled: false, queued: false, paused: false, kickedAt: 0 }
const wait = () => new Promise((resolve) => setTimeout(resolve, 10))

function watchOptions(over = {}) {
  const kicks = []
  return {
    kicks,
    options: {
      loadMerged: async () => [],
      now: () => 100 * 60_000,
      contextFor: () => quiet,
      exists: async () => true,
      enqueueCheck: async (sid, url) => { kicks.push(url); return true },
      ...over,
    },
  }
}

test('the watchdog kicks an idle babysit and settles merged ones', async () => {
  let seed = recordBabysit({}, URL_1, { state: 'watching', sessionId: SESSION }, 1)
  seed = recordBabysit(seed, URL_2, { state: 'watching', sessionId: SESSION_2 }, 2)
  const { store, saved } = memoryStore(seed)
  const { kicks, options } = watchOptions({ loadMerged: async () => [mr(URL_1, { mergedAt: 9 })] })
  assert.equal(await watchBabysits(store, options), true)
  assert.deepEqual(kicks, [URL_2])
  assert.equal(saved()[URL_1].note, 'Merged')
  assert.equal(saved()[URL_2].state, 'watching')
})

test('a stop pressed while the watchdog waits for GitLab is neither overwritten nor kicked', async () => {
  let seed = recordBabysit({}, URL_1, { state: 'watching', sessionId: SESSION }, 1)
  seed = recordBabysit(seed, URL_2, { state: 'watching', sessionId: SESSION_2 }, 2)
  const { store, saved } = memoryStore(seed)
  let release
  const merged = new Promise((resolve) => { release = resolve })
  const { kicks, options } = watchOptions({ loadMerged: () => merged })
  const watching = watchBabysits(store, options)
  await store.update((current) => recordBabysit(current, URL_2, { state: 'stopped', note: 'Stopped by you' }, 100 * 60_000 - 1))
  release([mr(URL_1, { mergedAt: 9 })])
  assert.equal(await watching, false)
  assert.deepEqual(kicks, [])
  assert.equal(saved()[URL_2].state, 'stopped')
  assert.equal(saved()[URL_2].note, 'Stopped by you')
  assert.equal(saved()[URL_1].note, 'Merged')
})

test('a status posted while the watchdog is deciding waits for it and lands on top of its write', async () => {
  let seed = recordBabysit({}, URL_1, { state: 'watching', sessionId: SESSION }, 1)
  seed = recordBabysit(seed, URL_2, { state: 'watching', sessionId: SESSION_2 }, 2)
  const { store, saved } = memoryStore(seed)
  let unblock
  const blocked = new Promise((resolve) => { unblock = resolve })
  const { kicks, options } = watchOptions({
    loadMerged: async () => [mr(URL_1, { mergedAt: 9 })],
    exists: async (sid) => { if (sid === SESSION_2) await blocked; return true },
  })
  const watching = watchBabysits(store, options)
  await wait()
  let landed = false
  const posted = store.update((current) => recordBabysit(current, URL_2, { state: 'needs-you', note: 'MR is a draft' }, 100 * 60_000 + 1)).then(() => { landed = true })
  await wait()
  assert.equal(landed, false)
  unblock()
  await watching
  await posted
  assert.deepEqual(kicks, [URL_2])
  assert.equal(saved()[URL_1].note, 'Merged')
  assert.equal(saved()[URL_2].state, 'needs-you')
  assert.equal(saved()[URL_2].note, 'MR is a draft')
})

test('a babysit stuck behind a paused queue turns into needs-you, with a check queued for Resume to send', async () => {
  let seed = recordBabysit({}, URL_1, { state: 'fixing', attempts: 1, sessionId: SESSION }, 1)
  seed = recordBabysit(seed, URL_2, { state: 'watching', sessionId: SESSION_2 }, 2)
  const { store, saved } = memoryStore(seed)
  const contexts = { [SESSION]: { ...quiet, paused: true, queued: true }, [SESSION_2]: { ...quiet, paused: true } }
  const { kicks, options } = watchOptions({ contextFor: (sid) => contexts[sid] })
  await watchBabysits(store, options)
  assert.deepEqual(kicks, [URL_2])
  for (const url of [URL_1, URL_2]) {
    assert.equal(saved()[url].state, 'needs-you')
    assert.equal(saved()[url].note, PAUSED_NOTE)
  }
  assert.equal(saved()[URL_1].sessionId, SESSION)
  assert.equal(saved()[URL_1].attempts, 1)
  await watchBabysits(store, options)
  assert.deepEqual(kicks, [URL_2])
})

const DAY = 24 * 60 * 60_000

test('only unsettled babysits older than the merged window and missing from it are looked up', () => {
  const now = 100 * DAY
  const old = now - MERGED_WINDOW_MS - 1
  let store = recordBabysit({}, URL_1, { state: 'ready-to-merge' }, old)
  store = recordBabysit(store, URL_2, { state: 'needs-you' }, now - DAY)
  store = recordBabysit(store, URL_3, { state: 'stopped' }, old)
  assert.deepEqual(lookupCandidates(store, { now, merged: [] }), [URL_1])
  assert.deepEqual(lookupCandidates(store, { now, merged: [mr(URL_1, { mergedAt: 9 })] }), [])
  assert.deepEqual(lookupCandidates(store, { now, merged: [], checkedAt: new Map([[URL_1, now - LOOKUP_RECHECK_MS + 1]]) }), [])
  assert.deepEqual(lookupCandidates(store, { now, merged: [], checkedAt: new Map([[URL_1, now - LOOKUP_RECHECK_MS - 1]]) }), [URL_1])
})

test('lookups are capped per pass and take the oldest first', () => {
  const now = 100 * DAY
  let store = {}
  for (let i = 0; i < MAX_LOOKUPS + 3; i += 1) store = recordBabysit(store, `https://gitlab.example.com/t/r/-/merge_requests/${i + 10}`, { state: 'ready-to-merge' }, now - 20 * DAY + i)
  const picked = lookupCandidates(store, { now, merged: [] })
  assert.equal(picked.length, MAX_LOOKUPS)
  assert.equal(picked[0].endsWith('/10'), true)
})

test('a looked-up merged or closed merge request stops its babysit, an open one is left alone', () => {
  let store = recordBabysit({}, URL_1, { state: 'ready-to-merge' }, 1)
  store = recordBabysit(store, URL_2, { state: 'needs-you' }, 2)
  store = recordBabysit(store, URL_3, { state: 'ready-to-merge' }, 3)
  const settled = settleLooked(store, new Map([[URL_1, 'merged'], [URL_2, 'closed']]), 900)
  assert.equal(settled[URL_1].note, 'Merged')
  assert.equal(settled[URL_2].note, 'Closed')
  assert.equal(settled[URL_3].state, 'ready-to-merge')
  assert.equal(settleLooked(store, new Map([[URL_3, 'opened']]), 900), store)
  assert.equal(settleLooked(settled, new Map([[URL_1, 'merged']]), 950), settled)
})

test('the watchdog looks up old babysits once and stops the ones GitLab says are merged', async () => {
  const now = 100 * DAY
  let seed = recordBabysit({}, URL_1, { state: 'ready-to-merge' }, now - 20 * DAY)
  seed = recordBabysit(seed, URL_2, { state: 'ready-to-merge' }, now - 20 * DAY + 1)
  const { store, saved } = memoryStore(seed)
  const asked = []
  const checkedAt = new Map()
  const { options } = watchOptions({
    now: () => now,
    checkedAt,
    lookup: async (url) => { asked.push(url); return url === URL_1 ? 'merged' : 'opened' },
  })
  await watchBabysits(store, options)
  assert.deepEqual(asked, [URL_1, URL_2])
  assert.equal(saved()[URL_1].note, 'Merged')
  assert.equal(saved()[URL_2].state, 'ready-to-merge')
  await watchBabysits(store, options)
  assert.deepEqual(asked, [URL_1, URL_2])
})

test('a failing lookup is skipped and does not stop the watchdog', async () => {
  const now = 100 * DAY
  const { store, saved } = memoryStore(recordBabysit({}, URL_1, { state: 'ready-to-merge' }, now - 20 * DAY))
  const { options } = watchOptions({ now: () => now, lookup: async () => { throw new Error('glab down') } })
  await watchBabysits(store, options)
  assert.equal(saved()[URL_1].state, 'ready-to-merge')
})

test('a reply plan is ready only for a needs-you babysit with a session and that note', () => {
  const plan = { state: 'needs-you', note: '2 review threads: reply plan ready', sessionId: SESSION }
  assert.equal(replyPlanReady(plan), true)
  assert.equal(replyPlanReady({ ...plan, note: '4 Review Threads: Reply Plan Ready' }), true)
  assert.equal(replyPlanReady({ ...plan, sessionId: null }), false)
  assert.equal(replyPlanReady({ ...plan, state: 'watching' }), false)
  assert.equal(replyPlanReady({ ...plan, note: 'Merge conflicts with main' }), false)
  assert.equal(replyPlanReady(undefined), false)
  assert.equal(APPROVE_REPLIES_PROMPT.startsWith('/'), false)
  assert.equal(isBabysitPrompt(APPROVE_REPLIES_PROMPT), false)
  assert.equal(isBabysitActive('watching'), true)
  assert.equal(REPLIES_APPROVED_NOTE.length < MAX_NOTE, true)
})

const PLAN_URL = 'https://gitlab.example.com/t/r/-/merge_requests/5'
const planEntry = (over = {}) => ({ state: 'needs-you', note: 'Reply plan ready', sessionId: 'local_a', cliSessionId: null, attempts: 0, startedAt: 1, at: 1, ...over })

test('two approvals at once queue one reply and the second is refused', async () => {
  const { store, saved } = memoryStore({ [PLAN_URL]: planEntry() })
  const queued = []
  const approve = () => approveReplyPlan(store, PLAN_URL, { now: () => 5000, exists: async () => true, enqueue: async (sid, prompt) => { queued.push([sid, prompt]); return true } })
  const results = await Promise.all([approve(), approve()])
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409])
  assert.deepEqual(queued, [['local_a', APPROVE_REPLIES_PROMPT]])
  assert.equal(saved()[PLAN_URL].state, 'watching')
  assert.equal(saved()[PLAN_URL].note, REPLIES_APPROVED_NOTE)
})

test('an approval that cannot be queued puts the reply plan back', async () => {
  const waiting = planEntry()
  const { store, saved } = memoryStore({ [PLAN_URL]: waiting })
  const result = await approveReplyPlan(store, PLAN_URL, { exists: async () => true, enqueue: async () => false })
  assert.equal(result.status, 429)
  assert.deepEqual(saved()[PLAN_URL], waiting)
})

test('approving without a waiting plan or without the session changes nothing', async () => {
  const { store, saved } = memoryStore({ [PLAN_URL]: planEntry({ state: 'watching', note: '' }) })
  const never = async () => { throw new Error('should not queue') }
  assert.equal((await approveReplyPlan(store, PLAN_URL, { exists: async () => true, enqueue: never })).status, 409)
  const gone = memoryStore({ [PLAN_URL]: planEntry() })
  assert.equal((await approveReplyPlan(gone.store, PLAN_URL, { exists: async () => false, enqueue: never })).status, 404)
  assert.equal(gone.saved()[PLAN_URL].state, 'needs-you')
  assert.equal(saved()[PLAN_URL].state, 'watching')
})

test('an answer typed into a needs-you babysit session moves it to fixing and keeps its start time', () => {
  const waiting = recordBabysit({}, URL_1, { state: 'needs-you', note: '5 review threads: reply plan ready', sessionId: 'local_board-a' }, 1000)
  const resumed = resumeAfterAnswer(waiting, 'local_board-a', 'Yes, fix 1 and 2, reply to 3', 5000)
  assert.equal(resumed[URL_1].state, 'fixing')
  assert.equal(resumed[URL_1].note, 'Working on your answer')
  assert.equal(resumed[URL_1].sessionId, 'local_board-a')
  assert.equal(resumed[URL_1].startedAt, 1000)
})

test('only a needs-you babysit of that session resumes on a prompt, and a babysit prompt never does', () => {
  const store = {
    ...recordBabysit({}, URL_1, { state: 'needs-you', note: 'Runner is down', sessionId: 'local_board-a' }, 1000),
    ...recordBabysit({}, URL_2, { state: 'watching', note: 'Pipeline running', sessionId: 'local_board-b' }, 1000),
  }
  assert.equal(resumeAfterAnswer(store, 'local_board-b', 'hello', 5000), store)
  assert.equal(resumeAfterAnswer(store, 'local_board-c', 'hello', 5000), store)
  assert.equal(resumeAfterAnswer(store, 'local_board-a', `/csb-babysit ${URL_1}`, 5000), store)
})

test('a babysit that never produced a transcript is flagged after the grace period, not before', () => {
  const entry = { state: 'starting', sessionId: 'local_board-a', at: 1000 }
  assert.equal(neverStarted(entry, { now: 1000 + NEVER_STARTED_MS, running: false }), false)
  assert.equal(neverStarted(entry, { now: 1001 + NEVER_STARTED_MS, running: false }), true)
  assert.equal(neverStarted(entry, { now: 1001 + NEVER_STARTED_MS, running: true }), false)
  assert.equal(neverStarted({ ...entry, state: 'needs-you' }, { now: 1001 + NEVER_STARTED_MS, running: false }), false)
  assert.equal(neverStarted({ ...entry, sessionId: null }, { now: 1001 + NEVER_STARTED_MS, running: false }), false)
})

test('the watcher marks a session with no transcript as needs-you and does not kick it', async () => {
  const kicked = []
  const STORED = { [URL_1]: { state: 'starting', note: '', attempts: 0, sessionId: 'local_board-a', cliSessionId: null, startedAt: 1000, at: 1000 } }
  let written = null
  const writing = { read: async () => STORED, update: async (change) => { written = await change(STORED); return { after: written } } }
  await watchBabysits(writing, {
    loadMerged: async () => [],
    now: () => 1000 + NEVER_STARTED_MS + 10,
    contextFor: () => ({ running: false, scheduled: false, queued: false, paused: false, kickedAt: 0 }),
    exists: async () => true,
    hasTranscript: async () => false,
    enqueueCheck: async (sid) => { kicked.push(sid); return true },
  })
  assert.equal(written[URL_1].state, 'needs-you')
  assert.equal(written[URL_1].note, NEVER_STARTED_NOTE)
  assert.deepEqual(kicked, [])
})

test('a session with a transcript is not flagged as never started', async () => {
  const STORED = { [URL_1]: { state: 'watching', note: '', attempts: 0, sessionId: 'local_board-a', cliSessionId: null, startedAt: 1000, at: 1000 } }
  let written = null
  const writing = { read: async () => STORED, update: async (change) => { written = await change(STORED); return { after: written } } }
  await watchBabysits(writing, {
    loadMerged: async () => [],
    now: () => 1000 + NEVER_STARTED_MS + 10,
    contextFor: () => ({ running: false, scheduled: true, queued: false, paused: false, kickedAt: 0 }),
    exists: async () => true,
    hasTranscript: async () => true,
    enqueueCheck: async () => true,
  })
  assert.equal(written[URL_1].state, 'watching')
})

test('final babysit states are recognised and only checks for that merge request are dropped', () => {
  assert.deepEqual(['watching', 'fixing', 'in-review', 'ready-to-merge', 'needs-you', 'stopped'].map(isBabysitFinal), [false, false, false, true, true, true])
  const items = [
    { id: 'local_board-a', prompt: `/csb-babysit ${URL_1}` },
    { id: 'local_board-a', prompt: `/csb-babysit ${URL_2}` },
    { id: 'local_board-b', prompt: `/csb-babysit ${URL_1}` },
    { id: 'local_board-a', prompt: 'something else' },
  ]
  assert.deepEqual(withoutBabysitChecks(items, { url: URL_1, sessionId: 'local_board-a' }).map((i) => i.prompt), [`/csb-babysit ${URL_2}`, `/csb-babysit ${URL_1}`, 'something else'])
  assert.deepEqual(withoutBabysitChecks([{ qid: 1, prompt: `/csb-babysit ${URL_1}` }, { qid: 2, prompt: 'hello' }], { url: URL_1 }).map((i) => i.qid), [2])
})
