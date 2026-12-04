import { createHash } from 'node:crypto'

const DEFAULT_KV_REPO = '(^|/)consul-kv[^/]*$'
const SKIP_DIRS = new Set(['validations', 'validation', 'schemas', 'schema', 'scripts', 'docs', 'ci', 'tests', 'test'])
const SKIP_FILE = /^(readme|codeowners|changelog|license|makefile|dockerfile)(\.|$)|\.(md|ya?ml|sh|py|js|ts|lock|txt)$/i
const NO_NEWLINE = '\\ No newline at end of file'
const MAX_VALUE = 4000
const VALUE_CONCURRENCY = 4
export const VALUE_TTL_MS = 30 * 60_000
export const ERROR_RETRY_MS = 2 * 60_000
const MAX_VALUES = 600
const TOKEN = /^[\w.:-]+$/

export function kvRepoPattern(source = process.env.KV_REPO_PATTERN) {
  try {
    return new RegExp(source || DEFAULT_KV_REPO, 'i')
  } catch {
    return new RegExp(DEFAULT_KV_REPO, 'i')
  }
}

export function isValuePath(path) {
  const parts = String(path ?? '').split('/').filter(Boolean)
  if (!parts.length) return false
  if (SKIP_DIRS.has(parts[0].toLowerCase())) return false
  if (parts.some((part) => part.startsWith('.'))) return false
  return !SKIP_FILE.test(parts.at(-1))
}

export function fileValue(diff) {
  const added = []
  const removed = []
  let context = 0
  let hunks = 0
  for (const line of String(diff ?? '').split('\n')) {
    if (line.startsWith('@@')) hunks += 1
    else if (line === NO_NEWLINE || line.startsWith('+++') || line.startsWith('---')) continue
    else if (line.startsWith('+')) added.push(line.slice(1))
    else if (line.startsWith('-')) removed.push(line.slice(1))
    else if (line.startsWith(' ')) context += 1
  }
  const whole = hunks === 1 && context === 0
  return { value: whole ? added.join('\n') : null, previous: whole ? removed.join('\n') : null, whole }
}

export const valueHash = (value) => (value == null ? null : createHash('sha1').update(String(value).trim()).digest('hex').slice(0, 16))

const stored = (value) => (value == null ? null : String(value).slice(0, MAX_VALUE))

export function kvFromDiff(files) {
  const out = []
  for (const file of files ?? []) {
    const path = file.new_path ?? file.old_path
    if (!isValuePath(path)) continue
    const action = file.deleted_file ? 'deleted' : file.new_file ? 'added' : 'changed'
    const { value, previous, whole } = fileValue(file.diff)
    const next = action === 'deleted' ? null : value
    const before = action === 'added' ? null : previous
    out.push({ path, action, value: stored(next), hash: valueHash(next), view: action === 'deleted' ? valueView(null, false) : whole ? valueView(next) : null, previous: stored(before), previousView: whole && before != null ? valueView(before) : null, whole: whole || action === 'deleted' })
  }
  return out
}

export function envOf(project) {
  const name = String(project ?? '').split('/').pop().toLowerCase()
  if (/prod|live/.test(name)) return 'prod'
  if (/qa|uat|stag|test|dev/.test(name)) return 'qa'
  return name || '?'
}

export const switchId = (project, path) => `${project}:${path}`

export function valueView(value, exists = true) {
  if (!exists) return { label: 'Deleted', tone: 'none' }
  if (value == null) return { label: 'Unknown', tone: 'none' }
  const text = String(value).trim()
  if (/^(true|on|enabled|yes)$/i.test(text)) return { label: 'On', tone: 'on' }
  if (/^(false|off|disabled|no)$/i.test(text)) return { label: 'Off', tone: 'off' }
  if (!text) return { label: 'Empty', tone: 'empty' }
  if (/^-?\d+(\.\d+)?%?$/.test(text)) return { label: text, tone: 'number' }
  const items = /[,\n]/.test(text) ? text.split(/[,\n]/).map((item) => item.trim()).filter(Boolean) : []
  if (items.length && items.every((item) => TOKEN.test(item))) {
    return { label: `${items.length} id${items.length === 1 ? '' : 's'}`, tone: 'list', detail: items.slice(0, 30).join(', ') + (items.length > 30 ? ', …' : '') }
  }
  return { label: text.length > 40 ? `${text.slice(0, 39)}…` : text, tone: 'text', detail: text.length > 40 ? text.slice(0, 600) : null }
}

export function needsValue(entry, now = Date.now(), ttl = VALUE_TTL_MS) {
  if (!entry) return true
  return now - (entry.at ?? 0) > (entry.error ? Math.min(ttl, ERROR_RETRY_MS) : ttl)
}

export async function loadValue({ run, host, project, path }) {
  try {
    const raw = await run(['api', '--hostname', host, `projects/${encodeURIComponent(project)}/repository/files/${encodeURIComponent(path)}/raw?ref=HEAD`])
    return { value: stored(raw), hash: valueHash(raw), view: valueView(raw), exists: true }
  } catch (error) {
    const message = String(error.message ?? error)
    if (/404/.test(message)) return { value: null, exists: false }
    return { error: message.slice(0, 200) }
  }
}

export const staleSwitches = (switches, cache, { now = Date.now(), ttl = VALUE_TTL_MS, force = false } = {}) => switches.filter((item) => force || needsValue(cache[item.id], now, ttl))

function trimValues(values, max = MAX_VALUES) {
  const entries = Object.entries(values)
  if (entries.length <= max) return values
  return Object.fromEntries(entries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0)).slice(0, max))
}

export async function refreshValues({ run, host, switches, cache, now = Date.now(), ttl = VALUE_TTL_MS, force = false }) {
  const next = { ...cache }
  const todo = staleSwitches(switches, cache, { now, ttl, force })
  let index = 0
  await Promise.all(Array.from({ length: Math.min(VALUE_CONCURRENCY, todo.length) }, async () => {
    while (index < todo.length) {
      const item = todo[index++]
      const result = await loadValue({ run, host, project: item.project, path: item.path })
      const previous = cache[item.id] ?? {}
      next[item.id] = result.error ? { ...previous, error: result.error, at: now, ...('exists' in previous ? { valueAt: previous.valueAt ?? previous.at } : {}) } : { ...result, at: now, valueAt: now }
    }
  }))
  return trimValues(next)
}


export function buildSwitches({ mrs = [], scans = {}, values = {} }) {
  const byUrl = new Map(mrs.map((mr) => [mr.url, mr]))
  const groups = new Map()
  for (const [url, scan] of Object.entries(scans)) {
    const mr = byUrl.get(url)
    if (!mr || mr.state === 'closed') continue
    for (const change of scan.kv ?? []) {
      const id = switchId(mr.project, change.path)
      if (!groups.has(id)) groups.set(id, { id, project: mr.project, path: change.path, changes: [] })
      groups.get(id).changes.push({ ...change, url: mr.url, ref: mr.ref, title: mr.title, state: mr.state, createdAt: mr.createdAt ?? null, mergedAt: mr.mergedAt ?? null })
    }
  }
  const items = [...groups.values()].map((group) => {
    const changes = group.changes.sort((a, b) => (a.mergedAt ?? a.createdAt ?? 0) - (b.mergedAt ?? b.createdAt ?? 0))
    const merged = changes.filter((change) => change.state === 'merged')
    const last = merged.at(-1) ?? null
    const pending = changes.filter((change) => change.state === 'opened')
    const current = values[group.id] ?? null
    const known = Boolean(current) && 'exists' in current
    let drift = null
    if (known && last) {
      if (last.action === 'deleted') drift = current.exists ? 'back' : null
      else if (!current.exists) drift = 'deleted'
      else if (last.whole && last.hash && current.hash && current.hash !== last.hash) drift = 'changed'
    }
    const segments = group.path.split('/')
    return {
      id: group.id,
      project: group.project,
      env: envOf(group.project),
      path: group.path,
      name: segments.slice(-2).join('/'),
      folder: segments.slice(0, -1).join('/'),
      current: known ? { value: current.value, exists: current.exists, at: current.valueAt ?? current.at, stale: Boolean(current.error) } : null,
      error: current?.error ?? null,
      view: known ? (current.exists ? current.view ?? valueView(current.value) : valueView(null, false)) : null,
      yours: last ? { action: last.action, view: last.view ?? null, url: last.url, ref: last.ref, mergedAt: last.mergedAt } : null,
      pending: pending.map((change) => ({ url: change.url, ref: change.ref, title: change.title, view: change.view ?? null })),
      changes: changes.map(({ url, ref, title, state, action, view, previousView, whole, mergedAt, createdAt }) => ({ url, ref, title, state, action, view: view ?? null, previousView: previousView ?? null, whole, mergedAt, createdAt })),
      drift,
      activityAt: Math.max(...changes.map((change) => change.mergedAt ?? change.createdAt ?? 0)),
    }
  })
  return items.sort((a, b) => b.activityAt - a.activityAt || a.id.localeCompare(b.id))
}
