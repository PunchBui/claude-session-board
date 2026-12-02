export function setBounded(map, key, value, max) {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value)
  return value
}

export function memoizeFor(fn, keyOf, ttlMs, { now = Date.now, limit = 500 } = {}) {
  const seen = new Map()
  return (arg) => {
    const key = keyOf(arg)
    const hit = seen.get(key)
    if (hit && now() - hit.at < ttlMs) return hit.value
    const value = fn(arg)
    setBounded(seen, key, { at: now(), value }, limit)
    return value
  }
}
