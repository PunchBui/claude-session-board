import { realpathSync } from 'node:fs'
const MAX_EVENTS = 25
const MAX_COMMAND_CHARS = 4000
const UNKNOWN_AFTER_MS = 24 * 60 * 60_000
const OUTPUT_PATH = /^\/private\/tmp\/claude-\d+\/[^\0]*\/tasks\/[A-Za-z0-9_-]+\.output$/
const OUTPUT_IN_RESULT = /written to: (\S+?\.output)/
const ID_IN_RESULT = /(?:with ID:|\(task) ([A-Za-z0-9_-]+)/
const FINAL = new Set(['completed', 'failed', 'killed', 'stopped'])
const WAIT_MIN_MS = 30_000
const WAIT_DEFAULT_LIMIT_MS = 10 * 60_000
const LONG_FOREGROUND_MS = 120_000
const SLEEP = /\bsleep\s+(\d+(?:\.\d+)?)([smhd]?)(?![\w.])/g
const POLL_LOOP = /\b(?:until|while)\b[^\n]*;\s*do\b[\s\S]*?\bsleep\s+\d/
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2\b/g
const SLEEP_UNIT_MS = { '': 1000, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

export function newBackgroundState() {
  return { calls: new Map(), tasks: new Map() }
}

const millis = (at) => {
  const value = Date.parse(at)
  return Number.isNaN(value) ? Date.now() : value
}

const textOf = (content) => (typeof content === 'string' ? content : (Array.isArray(content) ? content.map((part) => part?.text ?? '').join('') : ''))

export function sleepWaitOf(input) {
  const command = String(input?.command ?? '').replace(HEREDOC, '')
  const timeout = Number(input?.timeout) || null
  const total = [...command.matchAll(SLEEP)].reduce((sum, match) => sum + Number(match[1]) * SLEEP_UNIT_MS[match[2]], 0)
  if (total && POLL_LOOP.test(command)) return { ms: timeout }
  if (total >= WAIT_MIN_MS || timeout > LONG_FOREGROUND_MS) return { ms: Math.max(total, timeout ?? 0) }
  return null
}

function noteWait(background, block, wait, at) {
  const input = block.input ?? {}
  const id = `wait-${block.id}`
  background.tasks.set(id, {
    id,
    kind: 'wait',
    command: String(input.command ?? '').slice(0, MAX_COMMAND_CHARS),
    description: String(input.description ?? ''),
    startedAt: millis(at),
    timeoutMs: wait.ms,
    persistent: false,
    outputFile: null,
    status: 'running',
    endedAt: null,
    exitCode: null,
    summary: null,
    eventCount: 0,
    events: [],
  })
  if (!background.waits) background.waits = new Map()
  background.waits.set(block.id, id)
}

export function noteBackgroundToolUse(background, block, at) {
  const input = block.input ?? {}
  if (block.name === 'Bash' && input.run_in_background) {
    background.calls.set(block.id, { kind: 'command', command: String(input.command ?? '').slice(0, MAX_COMMAND_CHARS), description: String(input.description ?? ''), startedAt: millis(at), timeoutMs: input.timeout ?? null })
  } else if (block.name === 'Bash') {
    const wait = sleepWaitOf(input)
    if (wait) noteWait(background, block, wait, at)
  } else if (block.name === 'Monitor') {
    background.calls.set(block.id, { kind: 'monitor', command: String(input.command ?? '').slice(0, MAX_COMMAND_CHARS), description: String(input.description ?? ''), startedAt: millis(at), timeoutMs: input.timeout_ms ?? null })
  }
}

const STOPPED_TASK = /^Successfully stopped task: ([A-Za-z0-9_-]+)/
const EXPIRY_GRACE_MS = 2 * 60_000

function noteStoppedTask(background, toolUseResult, at) {
  const task = background.tasks.get(toolUseResult.task_id ?? STOPPED_TASK.exec(toolUseResult.message)?.[1])
  if (!task || task.status !== 'running') return
  task.status = 'stopped'
  task.endedAt = millis(at)
  task.summary = 'Stopped'
}

function endWait(background, toolUseId, toolUseResult, at) {
  const id = background.waits?.get(toolUseId)
  if (!id) return false
  background.waits.delete(toolUseId)
  const task = background.tasks.get(id)
  if (task && task.status === 'running') {
    task.status = toolUseResult?.interrupted ? 'stopped' : 'completed'
    task.endedAt = millis(at)
    task.summary = toolUseResult?.interrupted ? 'Interrupted' : 'Finished waiting'
  }
  return true
}

export function noteBackgroundResult(background, toolUseId, content, toolUseResult, at) {
  if (endWait(background, toolUseId, toolUseResult, at)) return
  if (STOPPED_TASK.test(toolUseResult?.message ?? '')) return noteStoppedTask(background, toolUseResult, at)
  const call = background.calls.get(toolUseId)
  if (!call) return
  background.calls.delete(toolUseId)
  const text = textOf(content)
  const id = toolUseResult?.backgroundTaskId ?? toolUseResult?.taskId ?? ID_IN_RESULT.exec(text)?.[1]
  if (!id) return
  background.tasks.set(id, {
    id,
    ...call,
    timeoutMs: toolUseResult?.timeoutMs ?? call.timeoutMs,
    persistent: Boolean(toolUseResult?.persistent),
    outputFile: OUTPUT_IN_RESULT.exec(text)?.[1] ?? null,
    status: 'running',
    endedAt: null,
    exitCode: null,
    summary: null,
    eventCount: 0,
    events: [],
  })
}

const tag = (xml, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1]?.trim() ?? null

export function noteTaskNotification(background, xml, at) {
  const when = millis(at)
  const ids = [...xml.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map((match) => match[1].trim()).filter((id) => !id.startsWith('__'))
  const status = tag(xml, 'status')
  const summary = tag(xml, 'summary')
  const event = tag(xml, 'event')
  const outputFile = tag(xml, 'output-file')
  for (const id of ids) {
    let task = background.tasks.get(id)
    if (!task) {
      task = { id, kind: /Monitor/.test(summary ?? '') ? 'monitor' : 'command', command: '', description: summary ?? '', startedAt: when, timeoutMs: null, persistent: false, outputFile: null, status: 'running', endedAt: null, exitCode: null, summary: null, eventCount: 0, events: [] }
      background.tasks.set(id, task)
    }
    if (outputFile) task.outputFile = outputFile
    if (status && FINAL.has(status)) {
      task.status = status
      task.endedAt = when
      task.summary = summary
      const code = /exit code (-?\d+)/.exec(summary ?? '')?.[1]
      if (code !== undefined) task.exitCode = Number(code)
      if (event) pushEvent(task, when, event)
    } else if (event) {
      if (event.startsWith('[Monitor expired')) {
        task.status = 'expired'
        task.endedAt = when
        task.summary = event
      } else {
        pushEvent(task, when, event)
      }
    }
  }
}

function pushEvent(task, at, text) {
  task.eventCount += 1
  task.events.push({ at, text: text.slice(0, 600) })
  if (task.events.length > MAX_EVENTS) task.events.shift()
}

function settle(task, nowMs, idleMs) {
  if (task.status !== 'running') return { status: task.status, endedAt: task.endedAt }
  if (task.kind === 'wait' && idleMs > (task.timeoutMs ?? WAIT_DEFAULT_LIMIT_MS) + EXPIRY_GRACE_MS) return { status: 'unknown', endedAt: null }
  if (task.kind === 'monitor' && !task.persistent && task.timeoutMs && nowMs > task.startedAt + task.timeoutMs + EXPIRY_GRACE_MS) return { status: 'expired', endedAt: task.startedAt + task.timeoutMs }
  if (idleMs > UNKNOWN_AFTER_MS) return { status: 'unknown', endedAt: null }
  return { status: 'running', endedAt: null }
}

export function backgroundTasks(background, { nowMs, idleMs }) {
  return [...background.tasks.values()].map((task) => {
    const settled = settle(task, nowMs, idleMs)
    return {
      id: task.id,
      kind: task.kind,
      command: task.command,
      description: task.description,
      startedAt: task.startedAt,
      endedAt: settled.endedAt,
      status: settled.status,
      exitCode: task.exitCode,
      summary: task.summary,
      timeoutMs: task.timeoutMs,
      expiresAt: task.kind === 'monitor' && !task.persistent && task.timeoutMs ? task.startedAt + task.timeoutMs : null,
      eventCount: task.eventCount,
      events: task.events,
      hasOutput: Boolean(task.outputFile),
      durationMs: (settled.endedAt ?? nowMs) - task.startedAt,
    }
  })
}

const SESSION_RECENT_MS = 10 * 60_000
const SESSION_LIMIT = 8

export function sessionBackground(background, { nowMs, idleMs, recentMs = SESSION_RECENT_MS, limit = SESSION_LIMIT }) {
  const shown = backgroundTasks(background, { nowMs, idleMs })
    .filter((task) => task.status === 'running' || (task.endedAt && nowMs - task.endedAt < recentMs))
    .sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
  return {
    running: shown.filter((task) => task.status === 'running').length,
    tasks: shown.slice(0, limit).map((task) => ({
      id: task.id,
      kind: task.kind,
      label: (task.description || task.command.split('\n')[0]).slice(0, 160),
      status: task.status,
      startedAt: task.startedAt,
      endedAt: task.endedAt,
      exitCode: task.exitCode,
      eventCount: task.eventCount,
      lastEvent: task.events.at(-1)?.text ?? null,
    })),
    hidden: Math.max(0, shown.length - limit),
  }
}

export const safeOutputPath = (path) => typeof path === 'string' && !path.includes('..') && OUTPUT_PATH.test(path)

export function readableOutputPath(path, { real = realpathSync } = {}) {
  if (!safeOutputPath(path)) return false
  try {
    return safeOutputPath(real(path))
  } catch {
    return false
  }
}

const RECENT_MS = 60 * 60_000

export function backgroundCounts(background, { nowMs, idleMs, recentMs = RECENT_MS }) {
  const counts = { running: 0, done: 0, failed: 0, lastEndedAt: null }
  for (const task of background.tasks.values()) {
    if (task.kind === 'wait') continue
    if (task.status === 'running') {
      if (settle(task, nowMs, idleMs).status === 'running') counts.running += 1
    } else if (FINAL.has(task.status) && task.endedAt && nowMs - task.endedAt < recentMs) {
      counts.done += 1
      if (task.status === 'failed') counts.failed += 1
    }
    if (task.endedAt && (counts.lastEndedAt ?? 0) < task.endedAt) counts.lastEndedAt = task.endedAt
  }
  return counts
}
