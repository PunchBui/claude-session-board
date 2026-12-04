import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { BLOCKED_PROMPT } from './commands.js'
import { refusalFor, refusalBody, createClaims, endedCleanly, classifyExit } from './guard.js'
import { spawnDetached, killGroup, logTail } from './run.js'
import { guardAgainstDesktop, POLL_MS } from './interference.js'
import { isSavedRunAlive, adoptedRun, adoptedOutcome, remainingMs, watchUntilGone, liveProbe, signalGroup } from './adopt.js'
import { writeJsonAtomic, readJsonQuarantine } from './atomic.js'
import { eachIsolated, logged, describeError } from './crash.js'
import { newBoardSession, boardRaw, validFolderPath, validModel, validPermissionMode, parseSessionOptions, BAD_FOLDER_MESSAGE, SESSION_ID, MAX_BOARD_SESSIONS } from './boardsessions.js'
import { runSettings, withOverride } from './sessionsettings.js'
import { isSideChat } from './sidechats.js'
import { askFrom, publicAsk, permissionRequestFrom, cancelledId, denyLine, errorLine, answerLine, interruptLine, tailJsonLines } from './ask.js'

export { SESSION_ID }
export const MAX_PROMPT_CHARS = 8000
export const BLOCKED_MESSAGE = 'That command starts a new session. Type it in a session\'s prompt box to open a new chat in the same folder.'
export const NO_TRANSCRIPT_MESSAGE = 'This session has no transcript yet, so there is nothing to resume. Send its first message in the desktop app, then try again.'
export const BOARD_NO_TRANSCRIPT_MESSAGE = 'The first run of this board session never started a conversation, so there is nothing to resume. Check the run error on the card, or start a new session.'
export const BOARD_LIMIT_MESSAGE = `The board already keeps ${MAX_BOARD_SESSIONS} sessions and none can be cleared: each one is in Focus, running, queued, scheduled, babysitting, checking a deploy, or is or has an open side chat. Remove some from Focus or close side chats, then try again.`
export const SIDE_CHAT_OF_SIDE_CHAT_MESSAGE = 'A side chat cannot start its own side chat. Ask in the side chat itself, or start one from the main session.'
export const missingFolderMessage = (cwd) => `The folder this session runs in no longer exists: ${cwd}. Move it back or start a new session in the new location.`
export const SIDE_CHAT_EFFORT = 'low'

export const validPrompt = (prompt) => typeof prompt === 'string' && prompt.trim() && prompt.length <= MAX_PROMPT_CHARS
export const isBlocked = (prompt) => typeof prompt === 'string' && BLOCKED_PROMPT.test(prompt)

function clip(value, max) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export function createRunManager({
  spawn = spawnDetached,
  kill = killGroup,
  claudeBin,
  env,
  uploadDir,
  logDir,
  permissionMode,
  timeoutMs,
  lookaheadMs = 15 * 60_000,
  graceMs,
  adoptPollMs = 2000,
  desktopPollMs = POLL_MS,
  homeDir,
  boardStore,
  suggestTitle = null,
  isDirectory = (path) => stat(path).then((info) => info.isDirectory(), () => false),
  scanSession,
  hasTranscript,
  buildCard,
  readRawSessions,
  findRaw,
  queues,
  persistQueues,
  isHeld = () => false,
  readJson = readJsonQuarantine,
  readOverride = async () => ({}),
  writeJson = writeJsonAtomic,
  runsFile,
  transcriptPaths,
  openHandoff,
  extraArgs = () => [],
  onPromptStart = () => {},
  probe = liveProbe,
  signal = signalGroup,
  now = Date.now,
  log = console.error,
}) {
  const claims = createClaims()
  const runs = new Map()
  const savedRuns = new Map()
  let pumping = false

  function publicRun(id) {
    const run = runs.get(id)
    if (!run) return null
    const { stop, reply, ...rest } = run
    return { ...rest, pending: (run.pending ?? []).map(publicAsk) }
  }

  function pauseQueueAfter(id, run) {
    const queue = queues.get(id)
    if (queue?.items.length && run.state !== 'done') {
      queue.paused = true
      persistQueues()
    }
  }

  function persistRuns() {
    return writeJson(runsFile, Object.fromEntries(savedRuns)).catch((error) => log(`runs.json: ${describeError(error)}`))
  }

  function forgetRun(id, pid) {
    if (savedRuns.get(id)?.pid !== pid) return
    savedRuns.delete(id)
    persistRuns()
  }

  function trackRun(id, child, entry) {
    if (child.pid) {
      savedRuns.set(id, { pid: child.pid, ...entry })
      persistRuns()
    }
    const forget = () => forgetRun(id, child.pid)
    child.once('close', forget)
    child.once('error', forget)
  }

  function finishHandoff(raw, run) {
    return stat(run.handoff.file).catch(() => null).then((found) => {
      if (found) {
        run.handoff.ready = true
        openHandoff(raw, run.handoff.file)
      } else {
        Object.assign(run, { state: 'failed', error: 'The handoff ran but wrote no document.' })
      }
    })
  }

  async function nameBoardSession(raw, prompt) {
    try {
      const title = await suggestTitle(prompt)
      if (title) await boardStore.retitle(raw.sessionId, title)
    } catch (error) {
      log(`title for ${raw.sessionId}: ${describeError(error)}`)
    }
  }

  const runFolder = (raw) => raw.cwd ?? raw.originCwd ?? homeDir

  function startRun(raw, prompt, { handoff = null, first = false, chosen = {} } = {}) {
    // A board session keeps the model, effort and permission mode it was started with.
    const board = raw.source === 'board'
    const { model, effort } = runSettings(raw, chosen)
    const mode = chosen.permissionMode || (board && raw.permissionMode) || permissionMode
    const run = { state: 'running', startedAt: now(), endedAt: null, error: null, mode, stopRequested: false, timedOut: false, prompt: handoff ? null : prompt, pending: [], handoff: handoff && { file: handoff, ready: false } }
    const start = first && raw.forkFrom ? ['--resume', raw.forkFrom, '--fork-session', '--session-id', raw.cliSessionId] : [first ? '--session-id' : '--resume', raw.cliSessionId]
    const args = ['-p', ...start, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', '--permission-mode', mode, '--add-dir', uploadDir]
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (board && raw.chrome) args.push('--chrome')
    args.push(...extraArgs())
    if (!first) Promise.resolve().then(() => onPromptStart(raw.sessionId, prompt)).catch((error) => log(`prompt start ${raw.sessionId}: ${describeError(error)}`))
    const logFile = join(logDir, `${raw.sessionId}.log`)
    const outFile = join(logDir, `${raw.sessionId}.out.jsonl`)
    const child = spawn(claudeBin, args, { cwd: runFolder(raw), logFile, outFile, input: prompt, env })
    // Questions the run cannot answer itself (an MCP server asking to confirm) wait here for a person.
    run.reply = (line) => child.write?.(line)
    const tail = tailJsonLines(outFile, (message) => {
      if (message.type === 'result') return child.finish?.()
      const ask = askFrom(message)
      if (ask) return run.pending.push(ask)
      const denied = permissionRequestFrom(message)
      if (denied) return run.reply(denyLine(denied))
      const cancelled = cancelledId(message)
      if (cancelled) run.pending = run.pending.filter((item) => item.id !== cancelled)
      else if (message.type === 'control_request' && typeof message.request_id === 'string') run.reply(errorLine(message.request_id, 'The board does not support this request.'))
    })
    const closeTail = () => { tail.stop(); run.pending = [] }
    // The desktop app does not know board sessions, so it cannot write to their transcript.
    const unguard = raw.source === 'board' ? () => {} : guardAgainstDesktop(run, transcriptPaths.get(raw.cliSessionId), { intervalMs: desktopPollMs })
    let exited = false
    run.stop = () => {
      run.stopRequested = true
      kill(child)
      setTimeout(() => { if (!exited) kill(child, 'SIGKILL') }, graceMs).unref()
    }
    run.interrupt = () => {
      run.stopRequested = true
      run.reply(interruptLine(`board-interrupt-${now()}`))
      setTimeout(() => { if (!exited) run.stop() }, graceMs).unref()
    }
    const timer = timeoutMs > 0 ? setTimeout(() => { run.timedOut = true; run.stop() }, timeoutMs) : null
    child.on('error', (error) => {
      clearTimeout(timer)
      unguard()
      closeTail()
      const missing = error.code === 'ENOENT'
      Object.assign(run, { state: 'failed', endedAt: now(), error: missing ? `Could not start "${claudeBin}": not found. Set CLAUDE_BIN to the full path of the claude binary.` : String(error.message) })
      pauseQueueAfter(raw.sessionId, run)
    })
    child.on('close', async (code, closeSignal) => {
      exited = true
      clearTimeout(timer)
      unguard()
      closeTail()
      if (run.state === 'failed' && run.error) return pump()
      const endedAt = now()
      const scanned = await scanSession(raw).catch(() => null)
      const outcome = classifyExit({ code, signal: closeSignal, stopRequested: run.stopRequested, timedOut: run.timedOut, interfered: run.interfered, cleanTail: scanned ? endedCleanly(scanned.state) : null, errorText: clip(logTail(logFile, 2000), 400) })
      Object.assign(run, outcome, { endedAt })
      if (run.handoff && run.state === 'done') await finishHandoff(raw, run)
      pauseQueueAfter(raw.sessionId, run)
      pump()
      if (first && board && !raw.sideChatOf && suggestTitle && run.state === 'done') nameBoardSession(raw, prompt)
    })
    runs.set(raw.sessionId, run)
    trackRun(raw.sessionId, child, { startedAt: run.startedAt, mode: run.mode, handoffFile: handoff, cliSessionId: raw.cliSessionId })
  }

  async function chosenSettings(raw) {
    const scanned = await scanSession(raw).catch(() => null)
    return withOverride(scanned?.state?.settings ?? {}, await readOverride(raw.sessionId))
  }

  async function settleAdopted(raw, run, entry) {
    const scanned = await scanSession(raw).catch(() => null)
    const outcome = adoptedOutcome({ stopRequested: run.stopRequested, timedOut: run.timedOut, endedCleanly: scanned ? endedCleanly(scanned.state) : false })
    Object.assign(run, outcome, { endedAt: now() })
    if (run.handoff && run.state === 'done') await finishHandoff(raw, run)
    forgetRun(raw.sessionId, entry.pid)
    pauseQueueAfter(raw.sessionId, run)
    pump()
  }

  function adoptRun(id, raw, entry) {
    const run = adoptedRun(entry, { graceMs, signal, isAlive: probe.isAlive })
    const timer = timeoutMs > 0 ? setTimeout(() => { run.timedOut = true; run.stop() }, remainingMs(entry.startedAt, now(), timeoutMs)) : null
    watchUntilGone(entry.pid, {
      pollMs: adoptPollMs,
      isAlive: probe.isAlive,
      onGone: logged(`adopted run ${id}`, async () => {
        clearTimeout(timer)
        await settleAdopted(raw, run, entry)
      }, log),
    })
    savedRuns.set(id, entry)
    runs.set(id, run)
  }

  async function adoptSavedRuns() {
    const stored = await readJson(runsFile, {})
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return
    const raws = await readRawSessions()
    for (const [id, entry] of Object.entries(stored)) {
      if (!SESSION_ID.test(id) || !(await isSavedRunAlive(entry, probe))) continue
      const raw = raws.find((session) => session.sessionId === id) ?? { sessionId: id, cliSessionId: entry.cliSessionId }
      adoptRun(id, raw, entry)
    }
    await persistRuns()
  }

  async function pumpSession([id, queue], raws) {
    const release = claims.claim(id)
    if (!release) return
    try {
      const raw = raws.find((session) => session.sessionId === id)
      if (!raw?.cliSessionId || !(await hasTranscript(raw))) return
      const card = await buildCard(raw)
      if (refusalFor({ card, run: runs.get(id), nowMs: now(), lookaheadMs })) return
      const next = queue.items.shift()
      if (!next) return
      await persistQueues()
      try {
        const cwd = runFolder(raw)
        if (!(await isDirectory(cwd))) throw new Error(missingFolderMessage(cwd))
        startRun(raw, next.prompt, { chosen: await chosenSettings(raw) })
      } catch (error) {
        queue.items.unshift(next)
        queue.paused = true
        const at = now()
        runs.set(id, { state: 'failed', startedAt: at, endedAt: at, error: String(error.message ?? error), mode: permissionMode, stopRequested: false, timedOut: false, prompt: next.prompt, pending: [], handoff: null })
        await persistQueues()
        log(`pump ${id}: ${describeError(error)}`)
      }
    } finally {
      release()
    }
  }

  async function pump() {
    if (pumping) return
    pumping = true
    try {
      const pending = [...queues].filter(([id, queue]) => queue.items.length && !queue.paused && !isHeld(id))
      if (!pending.length) return
      const raws = await readRawSessions()
      await eachIsolated(pending, (entry) => pumpSession(entry, raws), (error, [id]) => log(`pump ${id}: ${describeError(error)}`))
    } catch (error) {
      log(`pump: ${describeError(error)}`)
    } finally {
      pumping = false
    }
  }

  async function requestPrompt(body, prompt, { force = false, ...options } = {}) {
    if (isBlocked(prompt)) return { status: 400, body: { error: BLOCKED_MESSAGE } }
    if (!validPrompt(prompt)) return { status: 400, body: { error: 'bad request' } }
    const release = claims.claim(String(body.id ?? ''))
    if (!release) return { status: 409, body: refusalBody({ code: 'running', message: 'a prompt is already running for this session', queueable: true }) }
    try {
      const raw = await findRaw(body.id)
      if (!raw?.cliSessionId) return { status: 404, body: { error: 'session not found' } }
      if (!(await hasTranscript(raw))) return { status: 409, body: { error: raw.source === 'board' ? BOARD_NO_TRANSCRIPT_MESSAGE : NO_TRANSCRIPT_MESSAGE } }
      const card = await buildCard(raw)
      const refusal = refusalFor({ card, run: runs.get(body.id), nowMs: now(), lookaheadMs })
      if (refusal && !(force && refusal.code !== 'running')) return { status: 409, body: refusalBody(refusal) }
      const cwd = runFolder(raw)
      if (!(await isDirectory(cwd))) return { status: 409, body: { error: missingFolderMessage(cwd) } }
      startRun(raw, prompt.trim(), { ...options, chosen: await chosenSettings(raw) })
      return { status: 202, body: { run: publicRun(body.id) } }
    } finally {
      release()
    }
  }

  async function requestNewSession(body) {
    const prompt = body?.prompt
    if (isBlocked(prompt)) return { status: 400, body: { error: BLOCKED_MESSAGE } }
    if (!validPrompt(prompt)) return { status: 400, body: { error: 'Write a first prompt to start a session here.' } }
    if (!validFolderPath(body.folder) || !(await isDirectory(body.folder))) return { status: 400, body: { error: BAD_FOLDER_MESSAGE } }
    const options = parseSessionOptions(body)
    if (options.error) return { status: 400, body: { error: options.error } }
    const entry = newBoardSession({ cwd: body.folder, prompt: prompt.trim(), permissionMode: options.permissionMode ?? permissionMode, model: options.model, effort: options.effort, chrome: options.chrome, focus: body.focus !== false, now })
    if (!(await boardStore.add(entry))) return { status: 409, body: { error: BOARD_LIMIT_MESSAGE } }
    startRun(boardRaw(entry, { run: null }), prompt.trim(), { first: true })
    return { status: 202, body: { id: entry.sessionId, run: publicRun(entry.sessionId) } }
  }

  async function requestSideChat(body) {
    const prompt = body?.prompt
    if (isBlocked(prompt)) return { status: 400, body: { error: BLOCKED_MESSAGE } }
    if (!validPrompt(prompt)) return { status: 400, body: { error: 'Write a question to start a side chat.' } }
    const parent = await findRaw(body.id)
    if (!parent?.cliSessionId) return { status: 404, body: { error: 'session not found' } }
    if (isSideChat(parent)) return { status: 400, body: { error: SIDE_CHAT_OF_SIDE_CHAT_MESSAGE } }
    if (!(await hasTranscript(parent))) return { status: 409, body: { error: parent.source === 'board' ? BOARD_NO_TRANSCRIPT_MESSAGE : NO_TRANSCRIPT_MESSAGE } }
    const cwd = parent.cwd ?? parent.originCwd
    if (!validFolderPath(cwd) || !(await isDirectory(cwd))) return { status: 400, body: { error: BAD_FOLDER_MESSAGE } }
    const chosen = await chosenSettings(parent)
    const model = 'model' in chosen ? chosen.model : parent.model
    const mode = validPermissionMode(chosen.permissionMode) ? chosen.permissionMode : validPermissionMode(parent.permissionMode) ? parent.permissionMode : permissionMode
    const entry = newBoardSession({ cwd, prompt: prompt.trim(), permissionMode: mode, model: validModel(model) ? model : null, effort: SIDE_CHAT_EFFORT, chrome: parent.chrome === true, sideChatOf: parent.sessionId, forkFrom: parent.cliSessionId, now })
    if (!(await boardStore.add(entry))) return { status: 409, body: { error: BOARD_LIMIT_MESSAGE } }
    startRun(boardRaw(entry, { run: null }), prompt.trim(), { first: true })
    return { status: 202, body: { id: entry.sessionId, run: publicRun(entry.sessionId) } }
  }

  function stopPrompt(id) {
    const run = runs.get(id)
    if (!run || run.state !== 'running') return { status: 404, body: { error: 'nothing running' } }
    run.stop()
    return { status: 200, body: { run: publicRun(id) } }
  }

  async function interruptPrompt(id) {
    const run = runs.get(id)
    if (!run || run.state !== 'running') return { status: 200, body: { run: publicRun(id) } }
    const stop = run.interrupt ?? run.stop
    stop()
    const deadline = now() + graceMs * 3
    while (run.state === 'running' && now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    if (run.state === 'running') return { status: 409, body: { error: 'The running prompt did not stop in time.' } }
    return { status: 200, body: { run: publicRun(id) } }
  }

  function answerPrompt(id, body) {
    const run = runs.get(id)
    const ask = run?.state === 'running' ? run.pending?.find((item) => item.id === body?.requestId) : null
    if (!ask) return { status: 404, body: { error: 'That question is no longer waiting for an answer.' } }
    const answer = answerLine(ask, body)
    if (answer.error) return { status: 400, body: { error: answer.error } }
    run.pending = run.pending.filter((item) => item !== ask)
    run.reply(answer.line)
    return { status: 200, body: { run: publicRun(id) } }
  }

  return {
    runFor: (id) => runs.get(id),
    trackedRuns: () => Object.fromEntries(savedRuns),
    publicRun,
    requestPrompt,
    requestNewSession,
    requestSideChat,
    stopPrompt,
    interruptPrompt,
    answerPrompt,
    pump,
    adoptSavedRuns,
  }
}
