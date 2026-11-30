export const MAX_REVIEWS = 200

export function recordReview(store, url, sessionId, now) {
  const entries = Object.entries({ ...store, [url]: { sessionId, at: now } }).sort((a, b) => b[1].at - a[1].at)
  return Object.fromEntries(entries.slice(0, MAX_REVIEWS))
}

export function withReviews(data, store) {
  const mark = (mrs) => (mrs ?? []).map((mr) => (store[mr.url] ? { ...mr, review: store[mr.url] } : mr))
  return { ...data, authored: mark(data.authored), reviewing: mark(data.reviewing), merged: mark(data.merged) }
}
