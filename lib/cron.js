const MINUTE_MS = 60_000
const SEARCH_MINUTES = 8 * 24 * 60
const RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]]

function parseField(field, [low, high], wrapSeven) {
  const values = new Set()
  for (const part of field.split(',')) {
    const [range, stepText] = part.split('/')
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1) return null
    let from = low
    let to = high
    if (range !== '*') {
      const [start, end] = range.split('-')
      from = Number(start)
      to = end === undefined ? (stepText === undefined ? from : high) : Number(end)
      if (!Number.isInteger(from) || !Number.isInteger(to)) return null
    }
    const top = wrapSeven ? 7 : high
    if (from < low || to > top || from > to) return null
    for (let value = from; value <= to; value += step) values.add(wrapSeven && value === 7 ? 0 : value)
  }
  return values
}

export function parseCron(expression) {
  const fields = String(expression ?? '').trim().split(/\s+/)
  if (fields.length !== 5) return null
  const sets = fields.map((field, index) => parseField(field, RANGES[index], index === 4))
  if (sets.some((set) => !set || set.size === 0)) return null
  return { sets, dayOfMonthAny: fields[2].startsWith('*'), dayOfWeekAny: fields[4].startsWith('*') }
}

function matches(cron, date) {
  const [minutes, hours, days, months, weekdays] = cron.sets
  if (!minutes.has(date.getMinutes()) || !hours.has(date.getHours()) || !months.has(date.getMonth() + 1)) return false
  const dayOfMonth = days.has(date.getDate())
  const dayOfWeek = weekdays.has(date.getDay())
  if (cron.dayOfMonthAny && cron.dayOfWeekAny) return true
  if (cron.dayOfMonthAny) return dayOfWeek
  if (cron.dayOfWeekAny) return dayOfMonth
  return dayOfMonth || dayOfWeek
}

export function nextCronAt(expression, afterMs) {
  const cron = parseCron(expression)
  if (!cron || !Number.isFinite(afterMs)) return null
  const start = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  for (let i = 0; i < SEARCH_MINUTES; i++) {
    const at = start + i * MINUTE_MS
    if (matches(cron, new Date(at))) return at
  }
  return null
}
