import test from 'node:test'
import assert from 'node:assert/strict'
import { recordReview, withReviews, MAX_REVIEWS } from '../lib/reviewlog.js'

const URL_1 = 'https://gitlab.example.com/group/app/-/merge_requests/1'
const URL_2 = 'https://gitlab.example.com/group/app/-/merge_requests/2'

test('records the session that reviews a merge request', () => {
  assert.deepEqual(recordReview({}, URL_1, 'local_a', 10), { [URL_1]: { sessionId: 'local_a', at: 10 } })
})

test('a second review replaces the first and keeps the other merge requests', () => {
  const store = recordReview(recordReview({}, URL_1, 'local_a', 10), URL_2, 'local_b', 20)
  const again = recordReview(store, URL_1, 'local_c', 30)
  assert.deepEqual(again[URL_1], { sessionId: 'local_c', at: 30 })
  assert.deepEqual(again[URL_2], { sessionId: 'local_b', at: 20 })
})

test('keeps only the newest reviews', () => {
  let store = {}
  for (let i = 0; i <= MAX_REVIEWS; i += 1) store = recordReview(store, `${URL_1}/${i}`, 'local_a', i)
  assert.equal(Object.keys(store).length, MAX_REVIEWS)
  assert.equal(store[`${URL_1}/0`], undefined)
})

test('marks authored, reviewing and merged merge requests with their review', () => {
  const store = { [URL_1]: { sessionId: 'local_a', at: 10 } }
  const data = withReviews({ authored: [{ url: URL_1 }], reviewing: [{ url: URL_1 }, { url: URL_2 }], merged: [{ url: URL_1, mergedAt: 9 }] }, store)
  assert.deepEqual(data.authored[0].review, store[URL_1])
  assert.deepEqual(data.reviewing[0].review, store[URL_1])
  assert.equal(data.reviewing[1].review, undefined)
  assert.deepEqual(data.merged[0].review, store[URL_1])
})

test('tolerates a response without a merged list', () => {
  assert.deepEqual(withReviews({ authored: [], reviewing: [] }, {}).merged, [])
})
