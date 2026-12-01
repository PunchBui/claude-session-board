import { CRON_EXPIRY_MS, jobDueAt, lapsedAt } from './loops.js'
import { ownsLoops } from './sidechats.js'

export const drivesLoops = (raw) => raw?.source === 'board' && !raw.isArchived && ownsLoops(raw)

function newestPerPrompt(jobs) {
  const byPrompt = new Map()
  for (const job of jobs) {
    const key = job.prompt.trim()
    const known = byPrompt.get(key)
    if (!known || job.createdAt > known.createdAt) byPrompt.set(key, job)
  }
  return [...byPrompt.values()]
}

export function dueTicks(loops, { nowMs }) {
  const ticks = []
  const wake = loops.wakeup
  if (wake && !wake.firedAt && wake.prompt.trim() && nowMs >= wake.dueAt && nowMs <= lapsedAt(wake.dueAt, true)) {
    ticks.push({ key: `wakeup:${wake.setAt}:${wake.dueAt}`, prompt: wake.prompt, dueAt: wake.dueAt })
  }
  const live = [...loops.jobs.values()].filter((job) => job.prompt.trim() && nowMs - job.createdAt < CRON_EXPIRY_MS)
  for (const job of newestPerPrompt(live)) {
    const dueAt = jobDueAt(job)
    if (dueAt != null && nowMs >= dueAt && nowMs <= lapsedAt(dueAt, true, job.every)) ticks.push({ key: `job:${job.id}:${dueAt}`, prompt: job.prompt, dueAt })
  }
  return ticks.sort((a, b) => a.dueAt - b.dueAt)
}

export function pendingTicks(ticks, { fired, queuedPrompts }) {
  const queued = new Set(queuedPrompts.map((prompt) => prompt.trim()))
  return ticks.filter((tick) => !fired.has(tick.key) && !queued.has(tick.prompt.trim()))
}
