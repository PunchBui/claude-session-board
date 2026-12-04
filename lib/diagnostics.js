import { execFile } from 'node:child_process'

const EXIT_SIGNALS = { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 }

export function stampLine(text, now = new Date()) {
  return `${now.toISOString()} ${text}`
}

export function stampConsole(con = console, clock = () => new Date()) {
  for (const name of ['log', 'info', 'warn', 'error']) {
    const original = con[name].bind(con)
    con[name] = (first, ...rest) => original(stampLine(typeof first === 'string' ? first : String(first), clock()), ...rest)
  }
}

export function uptimeLabel(seconds) {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

export function installExitLog(proc = process, log = console.error) {
  const started = Date.now()
  const up = () => uptimeLabel((Date.now() - started) / 1000)
  for (const [signal, number] of Object.entries(EXIT_SIGNALS)) {
    proc.on(signal, () => {
      log(`received ${signal} (pid ${proc.pid}, parent ${proc.ppid}, up ${up()}), exiting`)
      proc.exit(128 + number)
    })
  }
  proc.on('uncaughtException', (error) => {
    log(`uncaught exception (pid ${proc.pid}, up ${up()}): ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    proc.exit(1)
  })
  proc.on('exit', (code) => log(`exit code ${code} (pid ${proc.pid}, up ${up()})`))
}

export function parseLsofListeners(output) {
  const holders = []
  let current = null
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      current = { pid: Number(line.slice(1)), command: '' }
      holders.push(current)
    } else if (line.startsWith('c') && current) {
      current.command = line.slice(1)
    }
  }
  return holders.filter((holder) => Number.isInteger(holder.pid) && holder.pid > 0)
}

export function portHolders(port, run = execFile) {
  return new Promise((resolve) => {
    run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { timeout: 3000 }, (error, stdout) => {
      resolve(stdout ? parseLsofListeners(String(stdout)) : [])
    })
  })
}

export function listenFailure(error, port, holders) {
  if (error?.code !== 'EADDRINUSE') return `cannot listen on port ${port}: ${error?.message ?? error}`
  const who = holders.length ? holders.map((h) => `pid ${h.pid} (${h.command || 'unknown'})`).join(', ') : 'an unknown process'
  return `port ${port} is already in use by ${who}; not starting a second board`
}
