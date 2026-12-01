export const STAGES = [
  { id: 'review', label: 'In review' },
  { id: 'merged', label: 'Merged' },
  { id: 'live', label: 'Deployed' },
  { id: 'running', label: 'Running' },
  { id: 'decided', label: 'Decided' },
  { id: 'cleaned', label: 'Cleaned up' },
]

export const STAGE_LABEL = Object.fromEntries(STAGES.map((stage) => [stage.id, stage.label]))

const IN_CODE = new Set(['review', 'merged', 'live', null])

export const FILTERS = [
  { id: 'open', label: 'Open', test: (item) => !item.hidden && item.stage !== 'cleaned' },
  { id: 'needs', label: 'Needs you', test: (item) => !item.hidden && item.next?.tone === 'act' },
  { id: 'running', label: 'Running', test: (item) => !item.hidden && item.stage === 'running' },
  { id: 'code', label: 'Not running yet', test: (item) => !item.hidden && IN_CODE.has(item.stage) },
  { id: 'decided', label: 'Decided', test: (item) => !item.hidden && item.stage === 'decided' },
  { id: 'cleaned', label: 'Cleaned up', test: (item) => !item.hidden && item.stage === 'cleaned' },
  { id: 'hidden', label: 'Hidden', test: (item) => item.hidden },
  { id: 'all', label: 'All', test: () => true },
]

export const KINDS = [['all', 'All'], ['experiment', 'Experiments'], ['killswitch', 'Kill switches']]

export const KIND_LABEL = { experiment: 'Experiment', killswitch: 'Kill switch' }

export const PHASE_LABEL = {
  unchecked: 'Not checked',
  missing: 'Not found',
  notStarted: 'Not started',
  running: 'Running',
  shipped: 'B at 100%',
  stopped: 'Stopped',
  unknown: 'Unknown',
}

export const CHECK_STALL_MS = 20 * 60_000

export const shortRef = (ref) => String(ref ?? '').split('/').pop()

const haystack = (item) => [item.key, item.name, item.file, item.ticket, item.status?.name, item.status?.status, item.status?.outcome, item.status?.recommendation, ...item.created.map((mr) => `${mr.ref} ${mr.title}`), ...item.removed.map((mr) => `${mr.ref} ${mr.title}`)].filter(Boolean).join(' ').toLowerCase()

export function visibleItems(items, { filter = 'open', kind = 'all', query = '' } = {}) {
  const test = (FILTERS.find((item) => item.id === filter) ?? FILTERS[0]).test
  const needle = query.trim().toLowerCase()
  return items.filter((item) => test(item) && (kind === 'all' || item.kind === kind) && (!needle || haystack(item).includes(needle)))
}

export function filterCounts(items, kind = 'all') {
  const pool = items.filter((item) => kind === 'all' || item.kind === kind)
  return Object.fromEntries(FILTERS.map((filter) => [filter.id, pool.filter(filter.test).length]))
}

export function stageIndex(stage) {
  return STAGES.findIndex((item) => item.id === stage)
}

export function checkView(check, now = Date.now()) {
  if (!check) return { state: 'never', active: false, label: 'Platform status not checked yet' }
  if (check.state === 'checking') {
    if (now - (check.at ?? 0) > CHECK_STALL_MS) return { state: 'stalled', active: false, label: 'The last status check stopped reporting' }
    return { state: 'checking', active: true, label: 'Checking the platform status…' }
  }
  if (check.state === 'failed') return { state: 'failed', active: false, label: check.note ? `Status check failed: ${check.note}` : 'Status check failed' }
  return { state: 'done', active: false, label: null }
}

export function checkPrompt(keys = []) {
  return keys.length ? `/csb-experiments ${keys.join(' ')}` : '/csb-experiments'
}

export function scanLine(data) {
  if (!data.gitlab) return 'Set GITLAB_HOST to find experiments in your merge requests.'
  if (data.gitlabError && !data.mrs) return `GitLab: ${data.gitlabError}`
  if (data.mrsLoading) return 'Loading your merge requests…'
  const base = `Read ${data.scanned} of ${data.mrs} merge requests you opened in the last 180 days`
  if (data.scan?.running) return `${base} · reading diffs ${data.scan.done}/${data.scan.total}…`
  return data.scan?.error ? `${base} · last scan failed: ${data.scan.error}` : base
}

const RUN_STATES = [
  [/main run/, 'Main run', 'running'],
  [/eval run/, 'Eval run', 'running'],
  [/b set to 100|100%/, 'B 100%', 'shipped'],
  [/stopped/, 'Stopped', 'stopped'],
  [/no runs|not started/, 'Not started', 'idle'],
]

export function runBadge(item) {
  const status = item.status
  if (!status) return { label: 'Not checked', tone: 'none' }
  if (status.found === false) return { label: 'Not found', tone: 'none' }
  const raw = String(status.status ?? '').toLowerCase()
  const match = RUN_STATES.find(([pattern]) => pattern.test(raw))
  if (match) return { label: match[1], tone: match[2] }
  if (status.isActive) return { label: status.status ?? 'Running', tone: 'running' }
  return { label: status.status ?? 'Unknown', tone: 'idle' }
}

export function outcomeBadge(outcome) {
  const text = typeof outcome === 'string' ? outcome.trim() : ''
  if (!text) return null
  if (/win|flm/i.test(text)) return { label: text, tone: 'win' }
  if (/los|bug|panic/i.test(text)) return { label: text, tone: 'loss' }
  if (/flat/i.test(text)) return { label: text, tone: 'flat' }
  return { label: text, tone: 'other' }
}

export function recommendationText(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text && !/^no result$/i.test(text) ? text : null
}

export function platformTitle(items) {
  const name = items.find((item) => item.status?.platform)?.status.platform
  return name ? name[0].toUpperCase() + name.slice(1) : 'Platform'
}

export function servingBadge(item) {
  if (item.kind !== 'killswitch' || item.stage === 'cleaned') return null
  if (item.phase === 'shipped') return { label: 'On · B for all', tone: 'on' }
  if (item.phase === 'running') return { label: 'Split A/B', tone: 'split' }
  if (item.phase === 'stopped' || item.phase === 'notStarted') return { label: 'Off · A for all', tone: 'off' }
  return null
}

export const ENVS = [['all', 'All'], ['prod', 'Prod'], ['qa', 'QA']]

export const isRemoved = (item) => Boolean(item.current && !item.current.exists)

export function visibleSwitches(switches = [], { env = 'all', query = '', removed = false } = {}) {
  const needle = query.trim().toLowerCase()
  return switches.filter((item) => (removed || !isRemoved(item)) && (env === 'all' || item.env === env) && (!needle || [item.path, item.project, item.view?.label, ...item.changes.map((change) => `${change.ref} ${change.title}`)].filter(Boolean).join(' ').toLowerCase().includes(needle)))
}

export function switchNote(item) {
  if (item.error && !item.current) return { tone: 'dim', text: `Could not read: ${item.error}` }
  if (item.drift === 'changed') return { tone: 'act', text: 'Changed since your MR' }
  if (item.drift === 'deleted') return { tone: 'dim', text: 'Removed since your MR' }
  if (item.drift === 'back') return { tone: 'act', text: 'Back after you deleted it' }
  if (item.pending.length) return { tone: 'wait', text: `MR open${item.pending[0].view ? `: → ${item.pending[0].view.label}` : ''}` }
  if (!item.yours) return { tone: 'wait', text: 'Not merged yet' }
  if (!item.current) return { tone: 'dim', text: 'Reading…' }
  return { tone: 'ok', text: 'As you set it' }
}

export function switchCounts(switches = []) {
  return {
    on: switches.filter((item) => item.view?.tone === 'on').length,
    off: switches.filter((item) => item.view?.tone === 'off').length,
    drift: switches.filter((item) => item.drift === 'changed' || item.drift === 'back').length,
    removed: switches.filter(isRemoved).length,
  }
}
