export const STANDARD_WINDOW = 200_000
export const LONG_WINDOW = 1_000_000

const fmt = (n) => n.toLocaleString('en-US')

export function contextWindow(model, used = 0) {
  if (/\[1m\]/i.test(model ?? '') || used > STANDARD_WINDOW) return LONG_WINDOW
  return STANDARD_WINDOW
}

export function contextRing(usage, model) {
  const used = usage?.context ?? 0
  const limit = contextWindow(usage?.model ?? model, used)
  const percent = Math.min(100, Math.round((used / limit) * 100))
  const level = percent >= 80 ? 'danger' : percent >= 50 ? 'caution' : 'ok'
  return { used, limit, percent, level, left: Math.max(0, limit - used) }
}

const ADVICE = {
  ok: 'Plenty of room left in the context window.',
  caution: 'Half the context window is used. Consider compacting soon.',
  danger: 'The context window is nearly full. Compact or start a new session.',
}

export function contextRingTip(usage, model) {
  const ring = contextRing(usage, model)
  const rows = [
    ['Used', `${fmt(ring.used)} tokens`],
    ['Window', `${fmt(ring.limit)} tokens`],
    ['Left', `${fmt(ring.left)} tokens`],
  ]
  const shown = usage?.model ?? model
  if (shown) rows.push(['Model', String(shown).replace(/^claude-/, '')])
  if (usage?.responses) rows.push(['Responses', String(usage.responses)])
  return { heading: `Context ${ring.percent}% used`, text: ADVICE[ring.level], rows, wide: true }
}
