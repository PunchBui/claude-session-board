import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'

export const MAX_JOBS = 100
export const MAX_NAME = 120
export const MAX_COMMAND = 300
export const MAX_PATH = 500
export const JOB_ID = /^job-[a-z0-9]{8}$/
export const EXIT_SUFFIX = '.exit'

const cleanPath = (value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_PATH && isAbsolute(value) && !value.includes('..') && !value.includes('\0')

export function parseJob(body) {
  const name = typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME) : ''
  if (!name) return { error: 'name is required' }
  if (!Number.isInteger(body.pid) || body.pid <= 1) return { error: 'pid must be a process id' }
  if (!cleanPath(body.log)) return { error: 'log must be an absolute path' }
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
