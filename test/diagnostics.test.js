import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { stampLine, stampConsole, uptimeLabel, installExitLog, parseLsofListeners, portHolders, listenFailure } from '../lib/diagnostics.js'

const AT = new Date('2026-12-04T07:55:03.000Z')

test('log lines start with an ISO timestamp', () => {
  assert.equal(stampLine('hello', AT), '2026-12-04T07:55:03.000Z hello')
})

test('stampConsole prefixes every console method and keeps extra arguments', () => {
  const seen = []
  const con = { log: (...a) => seen.push(['log', ...a]), info: (...a) => seen.push(['info', ...a]), warn: (...a) => seen.push(['warn', ...a]), error: (...a) => seen.push(['error', ...a]) }
  stampConsole(con, () => AT)
  con.log('started', 4747)
  con.error(new Error('boom'))
  assert.deepEqual(seen[0], ['log', '2026-12-04T07:55:03.000Z started', 4747])
  assert.match(seen[1][1], /^2026-12-04T07:55:03\.000Z Error: boom/)
})

test('uptime reads in seconds, minutes or hours', () => {
  assert.equal(uptimeLabel(12), '12s')
  assert.equal(uptimeLabel(125), '2m 5s')
  assert.equal(uptimeLabel(7380), '2h 3m')
})

test('a stop signal is logged with the sender context and exits with the signal code', () => {
  const proc = Object.assign(new EventEmitter(), { pid: 10, ppid: 1, codes: [], exit(code) { this.codes.push(code) } })
  const lines = []
  installExitLog(proc, (line) => lines.push(line))
  proc.emit('SIGTERM')
  assert.match(lines[0], /^received SIGTERM \(pid 10, parent 1, up \d+s\), exiting$/)
  assert.deepEqual(proc.codes, [143])
  proc.emit('exit', 143)
  assert.match(lines[1], /^exit code 143 \(pid 10/)
})

test('an uncaught exception is logged before exiting', () => {
  const proc = Object.assign(new EventEmitter(), { pid: 10, ppid: 1, codes: [], exit(code) { this.codes.push(code) } })
  const lines = []
  installExitLog(proc, (line) => lines.push(line))
  proc.emit('uncaughtException', new Error('kaboom'))
  assert.match(lines[0], /uncaught exception .*kaboom/s)
  assert.deepEqual(proc.codes, [1])
})

test('a real SIGTERM is logged by a child process', () => {
  const mod = fileURLToPath(new URL('../lib/diagnostics.js', import.meta.url))
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { installExitLog } from ${JSON.stringify(mod)}\ninstallExitLog()\nprocess.kill(process.pid, 'SIGTERM')\nsetTimeout(() => {}, 2000)`], { encoding: 'utf8' })
  assert.equal(result.status, 143)
  assert.match(result.stderr, /received SIGTERM/)
  assert.match(result.stderr, /exit code 143/)
})

test('lsof field output becomes a list of listening processes', () => {
  assert.deepEqual(parseLsofListeners('p62199\ncnode\nf12\np24291\ncClaude Session Board\n'), [
    { pid: 62199, command: 'node' },
    { pid: 24291, command: 'Claude Session Board' },
  ])
  assert.deepEqual(parseLsofListeners(''), [])
})

test('portHolders asks lsof for listeners and tolerates a failure', async () => {
  const calls = []
  const ok = (cmd, args, opts, cb) => { calls.push([cmd, ...args]); cb(null, 'p5\ncnode\n') }
  assert.deepEqual(await portHolders(4747, ok), [{ pid: 5, command: 'node' }])
  assert.deepEqual(calls[0], ['lsof', '-nP', '-iTCP:4747', '-sTCP:LISTEN', '-Fpc'])
  assert.deepEqual(await portHolders(4747, (c, a, o, cb) => cb(new Error('no lsof'), '')), [])
})

test('a port clash names the process that holds the port', () => {
  const error = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })
  assert.equal(listenFailure(error, 4747, [{ pid: 5, command: 'node' }]), 'port 4747 is already in use by pid 5 (node); not starting a second board')
  assert.match(listenFailure(error, 4747, []), /in use by an unknown process/)
  assert.match(listenFailure(Object.assign(new Error('denied'), { code: 'EACCES' }), 80, []), /cannot listen on port 80: denied/)
})

test('portHolders finds a real listener', async () => {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const holders = await portHolders(port)
  server.close()
  assert.ok(holders.some((h) => h.pid === process.pid))
})
