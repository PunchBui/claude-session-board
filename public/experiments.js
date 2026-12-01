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

const haystack = (item) => [item.key, item.name, item.file, item.ticket, item.status?.name, ...item.created.map((mr) => `${mr.ref} ${mr.title}`), ...item.removed.map((mr) => `${mr.ref} ${mr.title}`)].filter(Boolean).join(' ').toLowerCase()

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

export function platformLine(item) {
  const status = item.status
  if (!status) return PHASE_LABEL.unchecked
  if (status.found === false) return PHASE_LABEL.missing
  return [status.status ?? PHASE_LABEL[item.phase], status.outcome && status.outcome !== status.status ? status.outcome : null].filter(Boolean).join(' · ')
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
