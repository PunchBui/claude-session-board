import { randomUUID } from 'node:crypto'
import { REPEATS, nextAfter } from './schedule.js'
import { validFolderPath, parseSessionOptions } from './boardsessions.js'

// A routine is a prompt plus a folder and a time. Each time it fires the board starts a
// brand new board-only session in that folder (the same thing New chat -> Start here does),
// so every run has its own conversation. `lastSessionId` points at the most recent one.
export const MAX_ROUTINES = 50
export const MAX_NAME_CHARS = 80
export const MAX_HISTORY = 30

export function parseRoutineInput(body, { now = Date.now(), validPrompt }) {
  const prompt = body?.prompt
  if (!validPrompt(prompt)) return { error: 'Write the prompt to run.' }
  if (!validFolderPath(body.folder)) return { error: 'Use the absolute path of a project folder, like /Users/you/project.' }
  const at = Number(body.at)
  if (!Number.isFinite(at) || at < now - 60_000 || at > now + 365 * 86_400_000) return { error: 'Pick a time in the future.' }
  const repeat = body.repeat ?? 'none'
  if (!REPEATS.has(repeat)) return { error: 'Bad repeat.' }
  const options = parseSessionOptions(body)
  if (options.error) return { error: options.error }
  const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS) || prompt.replace(/\s+/g, ' ').trim().slice(0, 40)
  return {
    routine: {
      rid: randomUUID(), name, prompt: prompt.trim(), folder: body.folder, at: Math.max(at, now), repeat,
      model: options.model, effort: options.effort, permissionMode: options.permissionMode, chrome: options.chrome,
      limitGuard: body.limitGuard === true || body.limitGuard === 'on', enabled: true, createdAt: now, lastFiredAt: null, lastSessionId: null, lastError: null, runs: 0, history: [],
    },
  }
}

export const isDue = (routine, now) => routine.enabled && routine.at <= now

// Records the outcome of a firing and moves the routine to its next time. A one-off routine
// switches itself off after it fires; it stays in the list as a record.
export function recordRun(routine, { sessionId = null, error = null }, now) {
  return {
    ...routine,
    heldAt: null,
    heldNote: null,
    lastFiredAt: now,
    lastSessionId: sessionId ?? routine.lastSessionId,
    lastError: error,
    runs: routine.runs + (sessionId ? 1 : 0),
    history: [{ at: now, sessionId, error }, ...(routine.history ?? [])].slice(0, MAX_HISTORY),
  }
}

export const RETRY_DELAY_MS = 5 * 60_000
export const MAX_RETRIES = 5

const failedInARow = (history) => {
  const end = history.findIndex((run) => !run.error)
  return end === -1 ? history.length : end
}

export function afterFire(routine, outcome, now) {
  const recorded = recordRun(routine, outcome, now)
  const next = nextAfter(routine.at, routine.repeat, now)
  if (next !== null) return { ...recorded, at: next, enabled: true }
  if (!outcome.error) return { ...recorded, enabled: false }
  if (failedInARow(recorded.history) >= MAX_RETRIES) return { ...recorded, enabled: false }
  return { ...recorded, at: now + RETRY_DELAY_MS, enabled: true }
}

export function parseRoutinesFile(parsed) {
  const items = Array.isArray(parsed?.items) ? parsed.items : []
  return items.filter((r) => r && typeof r.rid === 'string' && typeof r.prompt === 'string' && validFolderPath(r.folder) && Number.isFinite(r.at) && REPEATS.has(r.repeat))
    .slice(0, MAX_ROUTINES)
    .map((r) => ({ limitGuard: false, heldAt: null, heldNote: null, lastFiredAt: null, lastSessionId: null, lastError: null, runs: 0, createdAt: r.at, name: r.prompt.slice(0, 40), ...r, limitGuard: r.limitGuard === true, enabled: r.enabled !== false, history: parseHistory(r) }))
}

function parseHistory(routine) {
  if (Array.isArray(routine.history)) {
    return routine.history
      .filter((run) => run && Number.isFinite(run.at))
      .map((run) => ({ at: run.at, sessionId: typeof run.sessionId === 'string' ? run.sessionId : null, error: typeof run.error === 'string' ? run.error : null }))
      .slice(0, MAX_HISTORY)
  }
  return typeof routine.lastSessionId === 'string' && Number.isFinite(routine.lastFiredAt)
    ? [{ at: routine.lastFiredAt, sessionId: routine.lastSessionId, error: null }]
    : []
}

// An edit replaces what the user can change and keeps the history. Saving puts the routine
// back on, because a new time is a request to run it.
export function applyEdit(existing, edited) {
  const { rid, createdAt, enabled, heldAt, heldNote, lastFiredAt, lastSessionId, lastError, runs, history, ...changes } = edited
  return { ...existing, ...changes, enabled: true }
}
