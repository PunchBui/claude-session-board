import { ticketKeys, branchKeys } from './flow.js'
import { TICKET_IGNORE } from './scan.js'
import { kvFromDiff } from './kvswitches.js'

export const KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}(?:-[A-Z0-9]{1,20}){0,3}$/
const QUOTED_KEY = /(["'`])([A-Z][A-Z0-9]{1,9}-\d{1,7}(?:-[A-Z0-9]{1,20}){0,3})\1/g
const KILL_SWITCH = /kill[\s_-]?switch/i
const TEST_PATH = /(^|\/)(tests?|specs?|__tests__|__mocks__|fixtures?|e2e[^/]*|it|testdata)\/|\.(test|spec|stories)\.[a-z]+$|_test\.(go|py)$|\.feature$/i
const TEST_CLASS = /[a-z0-9](Spec|Specs|Test|Tests|IT)\.(scala|java|kt|cs|ts|tsx|js|go|py)$/
const DIFF_PAGES = 5
const DIFF_PAGE_SIZE = 50
const SCAN_CONCURRENCY = 4
const SCAN_BATCH = 20
export const MAX_SCANS = 800
export const MAX_STATUS = 400
export const MAX_PREFS = 200
const MAX_TEXT = 200
const MAX_NOTE = 300
const MAX_REPORT_ITEMS = 200
const DAY_MS = 86_400_000
export const SCAN_VERSION = 2
const never = () => false

export const STAGES = [
  { id: 'review', label: 'In review' },
  { id: 'merged', label: 'Merged' },
  { id: 'live', label: 'Deployed' },
  { id: 'running', label: 'Running' },
  { id: 'decided', label: 'Decided' },
  { id: 'cleaned', label: 'Cleaned up' },
]

export const isExperimentKey = (value) => typeof value === 'string' && KEY_PATTERN.test(value)
export const isTestPath = (path) => TEST_PATH.test(String(path ?? '')) || TEST_CLASS.test(String(path ?? ''))

const nameBefore = (line, index) => {
  const match = /([A-Za-z_$][\w$]*)\s*(?::\s*[\w.<>[\]?]+\s*)?[:=]\s*$/.exec(line.slice(0, index))
  return match ? match[1] : null
}

export function keysInLine(line) {
  const found = []
  for (const match of line.matchAll(QUOTED_KEY)) {
    if (!TICKET_IGNORE.has(match[2].split('-')[0])) found.push({ key: match[2], name: nameBefore(line, match.index) })
  }
  return found
}

export function keysFromDiff(files) {
  const added = new Map()
  const removed = new Map()
  for (const file of files ?? []) {
    const path = file.new_path ?? file.old_path ?? ''
    if (isTestPath(path)) continue
    for (const line of String(file.diff ?? '').split('\n')) {
      const sign = line[0]
      if ((sign !== '+' && sign !== '-') || line.startsWith('+++') || line.startsWith('---')) continue
      const target = sign === '+' ? added : removed
      for (const { key, name } of keysInLine(line.slice(1))) {
        const hint = KILL_SWITCH.test(line) || KILL_SWITCH.test(path) || KILL_SWITCH.test(name ?? '')
        const previous = target.get(key)
        if (!previous) target.set(key, { key, name, file: path, killSwitch: hint })
        else target.set(key, { ...previous, name: previous.name ?? name, killSwitch: previous.killSwitch || hint })
      }
    }
  }
  const moved = [...added.keys()].filter((key) => removed.has(key))
  for (const key of moved) {
    added.delete(key)
    removed.delete(key)
  }
  return { added: [...added.values()], removed: [...removed.values()] }
}

export function needsScan(mr, cached, isKv = never) {
  if (mr.state === 'closed') return false
  if (!cached || cached.error) return true
  if (isKv(mr) && (cached.v ?? 1) < SCAN_VERSION) return true
  if (cached.state === 'merged') return false
  return (mr.updatedAt ?? 0) > (cached.updatedAt ?? 0) || mr.state !== cached.state
}

const projectOf = (url) => {
  const match = /^https?:\/\/[^/]+\/(.+)\/-\/merge_requests\/(\d+)/.exec(url ?? '')
  return match ? { project: match[1], iid: match[2] } : null
}

export async function loadDiff({ run, host, url }) {
  const parts = projectOf(url)
  if (!parts) return []
  const base = `projects/${encodeURIComponent(parts.project)}/merge_requests/${parts.iid}/diffs`
  const files = []
  for (let page = 1; page <= DIFF_PAGES; page++) {
    const batch = JSON.parse(await run(['api', '--hostname', host, `${base}?per_page=${DIFF_PAGE_SIZE}&page=${page}`]))
    if (!Array.isArray(batch)) break
    files.push(...batch)
    if (batch.length < DIFF_PAGE_SIZE) break
  }
  return files
}

export function trimScans(scans, max = MAX_SCANS) {
  const entries = Object.entries(scans)
  if (entries.length <= max) return scans
  return Object.fromEntries(entries.sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0)).slice(0, max))
}

export async function scanMrs({ run, host, mrs, cache, now = Date.now(), isKv = never, onBatch = async () => {} }) {
  let next = { ...cache }
  const todo = mrs.filter((mr) => needsScan(mr, cache[mr.url], isKv))
  for (let start = 0; start < todo.length; start += SCAN_BATCH) {
    const batch = todo.slice(start, start + SCAN_BATCH)
    let index = 0
    const results = {}
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, batch.length) }, async () => {
      while (index < batch.length) {
        const mr = batch[index++]
        try {
          const files = await loadDiff({ run, host, url: mr.url })
          const { added, removed } = keysFromDiff(files)
          results[mr.url] = { v: SCAN_VERSION, state: mr.state, updatedAt: mr.updatedAt ?? null, at: now, added, removed, ...(isKv(mr) ? { kv: kvFromDiff(files) } : {}) }
        } catch (error) {
          results[mr.url] = { v: SCAN_VERSION, state: mr.state, updatedAt: mr.updatedAt ?? null, at: now, added: [], removed: [], error: String(error.message ?? error).slice(0, MAX_TEXT) }
        }
      }
    }))
    next = trimScans({ ...next, ...results })
    await onBatch(next, { done: Math.min(start + SCAN_BATCH, todo.length), total: todo.length })
  }
  return next
}

export function createExperimentScanner({ readCache, writeCache, run, host, isKv = never, now = Date.now }) {
  let inflight = null
  let progress = { done: 0, total: 0 }
  let lastError = null
  let finishedAt = null

  async function scan(mrs) {
    const cache = (await readCache().catch(() => null)) ?? {}
    progress = { done: 0, total: mrs.filter((mr) => needsScan(mr, cache[mr.url], isKv)).length }
    lastError = null
    try {
      await scanMrs({ run, host, mrs, cache, now: now(), isKv, onBatch: async (next, step) => {
        progress = step
        await writeCache(next)
      } })
    } catch (error) {
      lastError = String(error.message ?? error)
    }
    finishedAt = now()
  }

  function start(mrs) {
    if (!host) return null
    inflight ??= scan(mrs).finally(() => {
      inflight = null
    })
    return inflight
  }

  const status = () => ({ running: Boolean(inflight), done: progress.done, total: progress.total, error: lastError, finishedAt })
  return { start, status }
}

const text = (value, max = MAX_TEXT) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null)
const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && value.trim() && Number.isFinite(Number(value)) ? Number(value) : null)
const httpUrl = (value) => {
  const raw = text(value, 500)
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null
  } catch {
    return null
  }
}

export function reportTime(value, now = Date.now()) {
  if (value == null || value === '') return null
  const ms = typeof value === 'number' ? value : Date.parse(String(value).replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  return Number.isFinite(ms) && ms > Date.UTC(2000, 0, 1) && ms <= now + DAY_MS ? ms : null
}

export function parseStatusItem(item, now = Date.now()) {
  const key = typeof item?.key === 'string' ? item.key.trim().toUpperCase() : ''
  if (!isExperimentKey(key)) return null
  if (item.found === false) return { key, found: false, note: text(item.note, MAX_NOTE) }
  return {
    key,
    found: true,
    platformId: number(item.platformId),
    platform: text(item.platform, 40),
    name: text(item.name),
    category: text(item.category, 60),
    status: text(item.status, 60),
    isActive: typeof item.isActive === 'boolean' ? item.isActive : null,
    outcome: text(item.outcome, 60),
    recommendation: text(item.recommendation, 60),
    team: text(item.team, 100),
    owner: text(item.owner, 100),
    runId: number(item.runId),
    url: httpUrl(item.url),
    trafficRate: text(String(item.trafficRate ?? ''), 40),
    firstRunAt: reportTime(item.firstRunAt, now),
    startedAt: reportTime(item.startedAt, now),
    endedAt: reportTime(item.endedAt, now),
    daysPending: number(item.daysPending),
    note: text(item.note, MAX_NOTE),
  }
}

export function parseStatusReport(body, now = Date.now()) {
  const state = body?.state === 'checking' || body?.state === 'done' || body?.state === 'failed' ? body.state : 'done'
  const raw = Array.isArray(body?.items) ? body.items : body?.key ? [body] : []
  if (raw.length > MAX_REPORT_ITEMS) return { error: `send at most ${MAX_REPORT_ITEMS} items at once` }
  const items = raw.map((item) => parseStatusItem(item, now))
  const bad = raw.filter((item, index) => !items[index]).map((item) => String(item?.key ?? '?'))
  if (bad.length) return { error: `not an experiment key: ${bad.slice(0, 5).join(', ')}` }
  const sessionId = typeof body?.sessionId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(body.sessionId) ? body.sessionId : null
  return { state, sessionId, note: text(body?.note, MAX_NOTE), items }
}

export function emptyStore() {
  return { status: {}, tracked: [], hidden: [], check: null }
}

export function storeOf(stored) {
  const value = stored && typeof stored === 'object' ? stored : {}
  return {
    status: value.status && typeof value.status === 'object' ? value.status : {},
    tracked: Array.isArray(value.tracked) ? value.tracked.filter(isExperimentKey) : [],
    hidden: Array.isArray(value.hidden) ? value.hidden.filter(isExperimentKey) : [],
    check: value.check && typeof value.check === 'object' ? value.check : null,
  }
}

export function recordStatus(stored, report, now = Date.now()) {
  const store = storeOf(stored)
  const status = { ...store.status }
  for (const item of report.items) status[item.key] = { ...item, at: now }
  const kept = Object.entries(status).sort((a, b) => (b[1]?.at ?? 0) - (a[1]?.at ?? 0)).slice(0, MAX_STATUS)
  const check = { state: report.state, sessionId: report.sessionId ?? store.check?.sessionId ?? null, note: report.note ?? null, at: now, ...(report.state === 'checking' ? { startedAt: now } : { startedAt: store.check?.startedAt ?? null }) }
  return { ...store, status: Object.fromEntries(kept), check }
}

export function applyPrefs(stored, { key, track, hide }) {
  const store = storeOf(stored)
  const toggle = (list, on) => (on ? [...new Set([key, ...list])] : list.filter((item) => item !== key)).slice(0, MAX_PREFS)
  return {
    ...store,
    tracked: typeof track === 'boolean' ? toggle(store.tracked, track) : store.tracked,
    hidden: typeof hide === 'boolean' ? toggle(store.hidden, hide) : store.hidden,
  }
}

export function platformPhase(status) {
  if (!status) return 'unchecked'
  if (status.found === false) return 'missing'
  const value = String(status.status ?? '').toLowerCase()
  if (/b set to 100|100%/.test(value)) return 'shipped'
  if (/\brun\b/.test(value) && /\bin\b/.test(value)) return 'running'
  if (status.isActive === true) return 'running'
  if (/stopped/.test(value)) return 'stopped'
  if (/no runs|not started/.test(value)) return 'notStarted'
  return 'unknown'
}

const KEEP_B = /win|flat\s*-\s*b|flm/i
const KEEP_A = /los|bug|panic|flat\s*-\s*off/i

export function nextStep({ code, phase, status, killSwitch, now = Date.now() }) {
  if (code === 'removed') return phase === 'running' ? { tone: 'act', text: 'Stop the run: the code is gone' } : null
  if (code === 'removing') return { tone: 'wait', text: 'Cleanup MR open' }
  if (phase === 'shipped') return { tone: 'act', text: killSwitch ? 'Remove the kill switch: keep B' : 'Integrate: keep B' }
  if (phase === 'stopped') {
    const outcome = status?.outcome ?? ''
    if (KEEP_B.test(outcome)) return { tone: 'act', text: 'Integrate: keep B' }
    if (KEEP_A.test(outcome)) return { tone: 'act', text: 'De-integrate: keep A' }
    return { tone: 'act', text: 'Stopped: integrate or de-integrate' }
  }
  if (phase === 'running') {
    const recommendation = String(status?.recommendation ?? '').toUpperCase()
    if (recommendation === 'STOP' || recommendation === 'INTEGRATE') return { tone: 'act', text: `Platform says ${recommendation.toLowerCase()}` }
    const since = status?.startedAt ?? status?.firstRunAt
    return { tone: 'wait', text: since ? `Running ${Math.max(0, Math.floor((now - since) / DAY_MS))}d` : 'Running' }
  }
  if (phase === 'notStarted' || phase === 'unknown') {
    if (code === 'live') return { tone: 'act', text: 'Deployed: start the run' }
    if (code === 'merged') return { tone: 'wait', text: 'Waiting for deploy' }
    if (code === 'review') return { tone: 'wait', text: 'MR in review' }
    return { tone: 'wait', text: 'Not started' }
  }
  if (phase === 'missing') return { tone: 'dim', text: 'Not found on the platform' }
  if (code === 'review') return { tone: 'wait', text: 'MR in review' }
  if (code === 'merged') return { tone: 'wait', text: 'Merged: check the status' }
  if (code === 'live') return { tone: 'wait', text: 'Deployed: check the status' }
  return { tone: 'wait', text: 'Status not checked yet' }
}

const latest = (list, field) => list.reduce((best, item) => Math.max(best, item[field] ?? 0), 0)

export function codeState(adders, removers, deploys = {}) {
  const mergedAdds = adders.filter((mr) => mr.state === 'merged')
  const mergedRemoves = removers.filter((mr) => mr.state === 'merged')
  const lastAdd = latest(mergedAdds, 'mergedAt')
  const lastRemove = latest(mergedRemoves, 'mergedAt')
  if (mergedRemoves.length && lastRemove >= lastAdd) return 'removed'
  if (removers.some((mr) => mr.state === 'opened')) return 'removing'
  if (mergedAdds.length) return mergedAdds.some((mr) => deploys[mr.url]?.state === 'live') ? 'live' : 'merged'
  if (adders.some((mr) => mr.state === 'opened')) return 'review'
  return 'none'
}

export function stageOf(code, phase) {
  if (code === 'removed') return 'cleaned'
  if (phase === 'shipped' || phase === 'stopped') return 'decided'
  if (phase === 'running') return 'running'
  if (code === 'live') return 'live'
  if (code === 'merged' || code === 'removing') return 'merged'
  if (code === 'review') return 'review'
  return null
}

const mrView = (mr, deploys) => ({
  url: mr.url,
  ref: mr.ref,
  title: mr.title,
  state: mr.state,
  createdAt: mr.createdAt ?? null,
  mergedAt: mr.mergedAt ?? null,
  deploy: deploys[mr.url]?.state ?? null,
})

export function ticketOf(mrs) {
  for (const mr of mrs) {
    const key = branchKeys(mr.branch)[0] ?? ticketKeys(mr.title)[0]
    if (key) return key
  }
  return null
}

export function buildExperiments({ mrs = [], scans = {}, deploys = {}, store: stored, now = Date.now() }) {
  const store = storeOf(stored)
  const hidden = new Set(store.hidden)
  const byUrl = new Map(mrs.map((mr) => [mr.url, mr]))
  const keys = new Map()
  const entry = (key) => {
    if (!keys.has(key)) keys.set(key, { key, adds: [], removes: [], name: null, file: null, killSwitch: false })
    return keys.get(key)
  }
  for (const [url, scan] of Object.entries(scans)) {
    const mr = byUrl.get(url)
    if (!mr || mr.state === 'closed') continue
    for (const found of scan.added ?? []) {
      const item = entry(found.key)
      item.adds.push(mr)
      item.name ??= found.name ?? null
      item.file ??= found.file ?? null
      item.killSwitch ||= Boolean(found.killSwitch)
    }
    for (const found of scan.removed ?? []) {
      const item = entry(found.key)
      item.removes.push(mr)
      item.name ??= found.name ?? null
      item.file ??= found.file ?? null
      item.killSwitch ||= Boolean(found.killSwitch)
    }
  }
  for (const key of store.tracked) entry(key)
  const tracked = new Set(store.tracked)
  const items = [...keys.values()].map((item) => {
    const status = store.status[item.key] ?? null
    const phase = platformPhase(status)
    const code = codeState(item.adds, item.removes, deploys)
    const kind = status?.found && status.category ? (/kill/i.test(status.category) ? 'killswitch' : 'experiment') : item.killSwitch ? 'killswitch' : 'experiment'
    const byTime = (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)
    const adds = [...item.adds].sort(byTime)
    const removes = [...item.removes].sort(byTime)
    const activity = Math.max(latest(adds, 'createdAt'), latest(adds, 'mergedAt'), latest(removes, 'createdAt'), latest(removes, 'mergedAt'), status?.startedAt ?? 0)
    return {
      key: item.key,
      kind,
      name: item.name,
      file: item.file,
      code,
      phase,
      stage: stageOf(code, phase),
      next: nextStep({ code, phase, status, killSwitch: kind === 'killswitch', now }),
      created: adds.map((mr) => mrView(mr, deploys)),
      removed: removes.map((mr) => mrView(mr, deploys)),
      ticket: ticketOf(adds),
      status,
      tracked: tracked.has(item.key),
      hidden: hidden.has(item.key),
      mine: adds.length > 0,
      activityAt: activity || null,
    }
  })
  const rank = (item) => (item.next?.tone === 'act' ? 0 : item.stage === 'running' ? 1 : item.stage === 'cleaned' ? 3 : 2)
  items.sort((a, b) => rank(a) - rank(b) || (b.activityAt ?? 0) - (a.activityAt ?? 0) || a.key.localeCompare(b.key))
  return items
}

export function keysToCheck(items) {
  return items.filter((item) => !item.hidden && (item.stage !== 'cleaned' || item.phase === 'running' || item.phase === 'unchecked')).map((item) => item.key)
}

export function experimentMilestones(items, milestones = {}) {
  const out = []
  for (const item of items) {
    const at = item.status?.firstRunAt ?? item.status?.startedAt
    if (!item.ticket || !at || item.phase === 'notStarted' || item.phase === 'missing') continue
    if (milestones[item.ticket]?.experiment) continue
    out.push({ key: item.ticket, step: 'experiment', value: { at, note: `${item.key} run started`, source: 'skill' } })
  }
  return out
}
