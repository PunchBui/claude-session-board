import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseJob, sessionForPids, recordJob, jobStatus, inspectJob, jobTask, jobLogAllowed, jobLogReadable, jobLogRoots, MAX_JOBS, JOB_ID } from '../lib/jobs.js'
import { parseArgs, ancestorsOf, launch } from '../scripts/csb-job.mjs'

const body = { name: '  batch 08   dry-run ', pid: 4242, log: '/tmp/run08/dry.log', command: 'npm run migrate', ancestors: [10, 20, 'x', 0] }

test('a job needs a name, a process id and an absolute log path', () => {
  assert.equal(parseJob({ ...body, name: '  ' }).error, 'name is required')
  assert.equal(parseJob({ ...body, pid: 1 }).error, 'pid must be a process id')
  assert.equal(parseJob({ ...body, pid: '42' }).error, 'pid must be a process id')
  assert.equal(parseJob({ ...body, log: 'relative.log' }).error, 'log must be an absolute path')
  assert.equal(parseJob({ ...body, log: '/tmp/../etc/passwd' }).error, 'log must be an absolute path')
})

test('a valid job is tidied and keeps only real ancestor pids', () => {
  const { job } = parseJob(body)
  assert.equal(job.name, 'batch 08 dry-run')
  assert.deepEqual(job.ancestors, [10, 20])
  assert.equal(job.sessionId, null)
})

test('the session is the one whose tracked run is an ancestor of the launcher', () => {
  const runs = { 'local_board-a': { pid: 100 }, 'local_board-b': { pid: 200 } }
  assert.equal(sessionForPids([5, 200, 1], runs), 'local_board-b')
  assert.equal(sessionForPids([5, 6], runs), null)
  assert.equal(sessionForPids([], runs), null)
})

test('recording the same process again replaces its entry and the store stays bounded', () => {
  const { job } = parseJob(body)
  const first = recordJob({}, { job, sessionId: 'local_board-a' }, 1000, 'job-aaaaaaaa')
  const second = recordJob(first, { job, sessionId: 'local_board-a' }, 2000, 'job-bbbbbbbb')
  assert.deepEqual(Object.keys(second), ['job-bbbbbbbb'])
  let store = {}
  for (let i = 0; i < MAX_JOBS + 5; i++) store = recordJob(store, { job: { ...job, pid: 1000 + i }, sessionId: 'local_board-a' }, i, `job-${String(i).padStart(8, '0')}`)
  assert.equal(Object.keys(store).length, MAX_JOBS)
  assert.ok(Object.keys(store).every((id) => JOB_ID.test(id)))
})

test('a running process is running, and a finished one reads its exit code', () => {
  const job = { startedAt: 1000 }
  assert.deepEqual(jobStatus(job, { alive: true }), { status: 'running', exitCode: null, endedAt: null })
  assert.deepEqual(jobStatus(job, { alive: false, exitText: '0\n', endedAt: 5000 }), { status: 'completed', exitCode: 0, endedAt: 5000 })
  assert.deepEqual(jobStatus(job, { alive: false, exitText: '2\n', endedAt: 5000 }), { status: 'failed', exitCode: 2, endedAt: 5000 })
  assert.deepEqual(jobStatus(job, { alive: false, exitText: null, endedAt: null }), { status: 'completed', exitCode: null, endedAt: 1000 })
})

test('an exit file means finished even if the process id is alive again', () => {
  const job = { pid: 7, log: '/tmp/x.log', startedAt: 1 }
  const io = (files, alive) => ({ alive: () => alive, readText: (path) => files[path] ?? null, mtimeOf: (path) => (path in files ? 9000 : null) })
  assert.equal(inspectJob(job, io({ '/tmp/x.log.exit': '0\n' }, true)).status, 'completed')
  assert.equal(inspectJob(job, io({}, true)).status, 'running')
  assert.equal(inspectJob(job, io({ '/tmp/x.log': 'out' }, false)).endedAt, 9000)
})

test('a job shows up as a detached task the background list can render', () => {
  const task = jobTask({ id: 'job-aaaaaaaa', name: 'dry run', command: 'npm run migrate', startedAt: 1000 }, { sessionId: 'local_board-a', title: 'batch 08' }, { status: 'running', exitCode: null, endedAt: null }, 4000)
  assert.equal(task.kind, 'detached')
  assert.equal(task.description, 'dry run')
  assert.equal(task.hasOutput, true)
  assert.deepEqual(task.events, [])
  assert.equal(task.durationMs, 3000)
})

test('the launcher parses its flags and a command after --', () => {
  assert.deepEqual(parseArgs(['--name', 'n', '--log', '/tmp/l', '--', 'npm', 'run', 'x']), { command: ['npm', 'run', 'x'], name: 'n', log: '/tmp/l' })
  assert.equal(parseArgs(['--name', 'n', '--log', '/tmp/l']).error, 'give a command after -- or a pid with --adopt')
  assert.equal(parseArgs(['--name', 'n', '--log', '/tmp/l', '--adopt', 'abc']).error, '--adopt needs a process id')
  assert.equal(parseArgs(['--log', '/tmp/l', '--', 'x']).error, 'both --name and --log are required')
  assert.match(parseArgs(['--bogus', '1', '--', 'x']).error, /unknown or incomplete option/)
})

test('the launcher takes an explicit board session id', () => {
  assert.equal(parseArgs(['--name', 'n', '--log', '/tmp/l', '--adopt', '12', '--session', 'local_board-a']).session, 'local_board-a')
})

test('the launcher walks up the process tree and stops at init', () => {
  const parents = { 50: 40, 40: 30, 30: 1 }
  assert.deepEqual(ancestorsOf(50, (pid) => parents[pid] ?? 0), [40, 30])
})

test('a job keeps the start time of its process so a reused pid is not mistaken for it', () => {
  const { job } = parseJob({ ...body, lstart: ' Mon Dec  1 16:02:03 2026 ' })
  assert.equal(job.lstart, 'Mon Dec  1 16:02:03 2026')
  const store = recordJob({}, { job, sessionId: 'local_board-a' }, 1000, 'job-aaaaaaaa')
  assert.equal(store['job-aaaaaaaa'].lstart, 'Mon Dec  1 16:02:03 2026')
  const seen = []
  inspectJob(store['job-aaaaaaaa'], { alive: (entry) => { seen.push(entry.lstart); return true }, readText: () => null, mtimeOf: () => null })
  assert.deepEqual(seen, ['Mon Dec  1 16:02:03 2026'])
})

test('a job log must live in the temp directory or the board jobs directory', () => {
  const roots = ['/tmp', '/data/board/jobs']
  assert.equal(parseJob({ ...body, log: '/etc/passwd' }, { roots }).error, 'log must be inside the temp directory or the board jobs directory')
  assert.equal(parseJob({ ...body, log: '/Users/me/.ssh/id_rsa' }, { roots }).error, 'log must be inside the temp directory or the board jobs directory')
  assert.equal(parseJob({ ...body, log: '/tmp' }, { roots }).error, 'log must be inside the temp directory or the board jobs directory')
  assert.equal(parseJob({ ...body, log: '/tmpevil/x.log' }, { roots }).error, 'log must be inside the temp directory or the board jobs directory')
  assert.equal(parseJob({ ...body, log: '/data/board/jobs/x.log' }, { roots }).job.log, '/data/board/jobs/x.log')
  assert.equal(parseJob({ ...body, log: '/tmp/run/x.log' }, { roots }).job.log, '/tmp/run/x.log')
  assert.equal(jobLogAllowed('/tmp/x.log', jobLogRoots('/d')), true)
  assert.equal(jobLogAllowed('/d/jobs/x.log', jobLogRoots('/d')), true)
  assert.equal(jobLogAllowed('/d/focus.json', jobLogRoots('/d')), false)
})

test('a log that is a symlink out of the allowed directories is not readable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-jobs-'))
  try {
    const outside = join(dir, 'outside.txt')
    writeFileSync(outside, 'secret')
    const root = join(dir, 'logs')
    mkdirSync(root)
    writeFileSync(join(root, 'ok.log'), 'fine')
    symlinkSync(outside, join(root, 'link.log'))
    assert.equal(jobLogReadable(join(root, 'ok.log'), [root]), true)
    assert.equal(jobLogReadable(join(root, 'link.log'), [root]), false)
    assert.equal(jobLogReadable(outside, [root]), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('launch reports a spawn failure instead of a missing pid', async () => {
  const log = join(mkdtempSync(join(tmpdir(), 'csb-job-')), 'out.log')
  const failed = await launch(['true'], log, '/nonexistent/dir/for/csb-job')
  assert.equal(failed.pid, undefined)
  assert.match(failed.error, /ENOENT/)
  const started = await launch(['true'], log, process.cwd())
  assert.ok(Number.isInteger(started.pid) && started.pid > 0)
})
