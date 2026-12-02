import { randomBytes } from 'node:crypto'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { realpathSync } from 'node:fs'

export const MAX_JOBS = 100
const MAX_NAME = 120
const MAX_COMMAND = 300
const MAX_PATH = 500
export const JOB_ID = /^job-[a-z0-9]{8}$/
const EXIT_SUFFIX = '.exit'

const cleanPath = (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH && isAbsolute(value) && !value.includes('..') && !value.includes('\0')

export const jobLogRoots = (dataDir) => [...new Set([tmpdir(), '/tmp', '/private/tmp', ...(dataDir ? [join(dataDir, 'jobs')] : [])])]

const realOrSelf = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export function jobLogAllowed(path, roots) {
  if (!cleanPath(path)) return false
  const target = resolve(path)
  return roots.some((root) => {
    const base = resolve(root)
    return target.startsWith(base + sep)
  })
}

export function jobLogReadable(path, roots) {
  if (!jobLogAllowed(path, roots)) return false
  const real = realOrSelf(path)
  return roots.some((root) => {
    const base = realOrSelf(resolve(root))
    return real.startsWith(base + sep)
  })
}

export function parseJob(body, { roots = jobLogRoots() } = {}) {
  const name = typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME) : ''
  if (!name) return { error: 'name is required' }
  if (!Number.isInteger(body.pid) || body.pid <= 1) return { error: 'pid must be a process id' }
  if (!cleanPath(body.log)) return { error: 'log must be an absolute path' }
  if (!jobLogAllowed(body.log, roots)) return { error: 'log must be inside the temp directory or the board jobs directory' }
  const command = typeof body.command === 'string' ? body.command.replace(/\s+/g, ' ').trim().slice(0, MAX_COMMAND) : ''
  const ancestors = Array.isArray(body.ancestors) ? body.ancestors.filter((pid) => Number.isInteger(pid) && pid > 1).slice(0, 20) : []
  const lstart = typeof body.lstart === 'string' ? body.lstart.trim().slice(0, 40) : ''
  return { job: { name, pid: body.pid, log: body.log, command, lstart, sessionId: typeof body.sessionId === 'string' ? body.sessionId : null, ancestors } }
}

export function sessionForPids(pids, runs) {
  const wanted = new Set(pids)
  for (const [sessionId, entry] of Object.entries(runs ?? {})) {
    if (wanted.has(entry?.pid)) return sessionId
  }
  return null
}

export function recordJob(store, { job, sessionId }, now, id = `job-${randomBytes(4).toString('hex')}`) {
  const entry = { id, name: job.name, pid: job.pid, log: job.log, command: job.command, lstart: job.lstart ?? '', sessionId, startedAt: now }
  const kept = Object.values(store).filter((item) => item.pid !== job.pid || item.log !== job.log)
  const items = [entry, ...kept].sort((a, b) => b.startedAt - a.startedAt).slice(0, MAX_JOBS)
  return Object.fromEntries(items.map((item) => [item.id, item]))
}

export function jobStatus(job, { alive, exitText, endedAt }) {
  if (alive) return { status: 'running', exitCode: null, endedAt: null }
  const code = /^\s*(\d{1,3})\s*$/.exec(exitText ?? '')?.[1]
  const exitCode = code === undefined ? null : Number(code)
  return { status: exitCode === null || exitCode === 0 ? 'completed' : 'failed', exitCode, endedAt: endedAt ?? job.startedAt }
}

export function inspectJob(job, { alive, readText, mtimeOf }) {
  const exitPath = `${job.log}${EXIT_SUFFIX}`
  const exitText = readText(exitPath)
  if (exitText === null && alive(job)) return jobStatus(job, { alive: true })
  return jobStatus(job, { alive: false, exitText, endedAt: mtimeOf(exitPath) ?? mtimeOf(job.log) })
}

export function jobTask(job, session, view, nowMs) {
  return {
    ...session,
    id: job.id,
    kind: 'detached',
    command: job.command || job.name,
    description: job.name,
    startedAt: job.startedAt,
    endedAt: view.endedAt,
    status: view.status,
    exitCode: view.exitCode,
    summary: '',
    timeoutMs: null,
    expiresAt: null,
    eventCount: 0,
    events: [],
    hasOutput: true,
    durationMs: (view.endedAt ?? nowMs) - job.startedAt,
  }
}
