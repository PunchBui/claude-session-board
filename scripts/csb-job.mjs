import { spawn, execFileSync } from 'node:child_process'
import { openSync, closeSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const BOARD = process.env.BOARD_URL ?? 'http://localhost:4747'
const USAGE = 'usage: node csb-job.mjs --name <label> --log <file> [--cwd <dir>] -- <command> [args...]\n       node csb-job.mjs --name <label> --log <file> --adopt <pid>'

export function parseArgs(argv) {
  const split = argv.indexOf('--')
  const flags = split === -1 ? argv : argv.slice(0, split)
  const command = split === -1 ? [] : argv.slice(split + 1)
  const out = { command }
  for (let i = 0; i < flags.length; i += 2) {
    const key = flags[i]
    const value = flags[i + 1]
    if (!['--name', '--log', '--cwd', '--adopt', '--session'].includes(key) || value === undefined) return { error: `unknown or incomplete option ${key}` }
    out[key.slice(2)] = value
  }
  if (!out.name || !out.log) return { error: 'both --name and --log are required' }
  if (out.adopt === undefined && !command.length) return { error: 'give a command after -- or a pid with --adopt' }
  if (out.adopt !== undefined && !/^\d+$/.test(out.adopt)) return { error: '--adopt needs a process id' }
  return out
}

export function ancestorsOf(pid, ppidOf, limit = 12) {
  const chain = []
  let current = pid
  for (let i = 0; i < limit && current > 1; i++) {
    const parent = ppidOf(current)
    if (!parent || parent <= 1) break
    chain.push(parent)
    current = parent
  }
  return chain
}

const ppidOf = (pid) => {
  try {
    return Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim()) || 0
  } catch {
    return 0
  }
}

const lstartOf = (pid) => {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

async function register(body) {
  try {
    const response = await fetch(`${BOARD}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BOARD }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
    return { ok: response.ok, data: await response.json().catch(() => ({})) }
  } catch (error) {
    return { ok: false, data: { error: String(error.message ?? error) } }
  }
}

export function launch(command, log, cwd) {
  return new Promise((resolveLaunch) => {
    const child = spawn('/bin/sh', ['-c', '"$@" >>"$0" 2>&1; echo $? >"$0.exit"', log, ...command], { detached: true, stdio: 'ignore', cwd })
    child.once('error', (error) => resolveLaunch({ error: String(error.message ?? error) }))
    child.once('spawn', () => {
      child.unref()
      resolveLaunch(child.pid ? { pid: child.pid } : { error: 'the process did not start' })
    })
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.error) {
    console.error(`${args.error}\n${USAGE}`)
    return 2
  }
  const log = resolve(args.log)
  let pid
  if (args.adopt !== undefined) {
    pid = Number(args.adopt)
  } else {
    mkdirSync(dirname(log), { recursive: true })
    const fd = openSync(log, 'a')
    closeSync(fd)
    const launched = await launch(args.command, log, args.cwd ? resolve(args.cwd) : process.cwd())
    if (launched.error) {
      console.error(`could not start the command: ${launched.error}`)
      return 1
    }
    pid = launched.pid
  }
  const registered = await register({ name: args.name, pid, log, lstart: lstartOf(pid), command: args.command.join(' '), ancestors: ancestorsOf(process.pid, ppidOf), ...(args.session ? { sessionId: args.session } : {}) })
  console.log(`${args.adopt !== undefined ? 'tracking' : 'started'} pid ${pid}, log ${log}`)
  if (registered.ok) console.log('shown in the board Background tab')
  else console.log(`could not tell the board (${registered.data.error ?? 'unknown error'}); the job is still running`)
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code))
