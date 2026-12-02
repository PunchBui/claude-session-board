import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

export function readConfig(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'))
    return c && typeof c === 'object' ? c : {}
  } catch {
    return {}
  }
}

function currentHosts(config) {
  return Array.isArray(config.hosts) ? config.hosts : []
}

export function addHost(config, pattern, host, token) {
  const hosts = currentHosts(config).filter(h => !pattern.test(h) && h !== host)
  return { ...config, hosts: [...hosts, host], token }
}

export function removeHosts(config, pattern) {
  const hosts = currentHosts(config).filter(h => !pattern.test(h))
  return hosts.length ? { ...config, hosts } : null
}

export function servesPort(status, port) {
  const target = `127.0.0.1:${port}`
  const web = status && typeof status === 'object' && status.Web && typeof status.Web === 'object' ? status.Web : {}
  return Object.values(web).some(site => {
    const handlers = site && typeof site === 'object' && site.Handlers && typeof site.Handlers === 'object' ? site.Handlers : {}
    return Object.values(handlers).some(h => h && typeof h.Proxy === 'string' && h.Proxy.includes(target))
  })
}

function write(file, config) {
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(file, 0o600)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, action, pattern, host, token] = process.argv.slice(2)
  if (file === '-' && action === 'serves') {
    let input = ''
    process.stdin.on('data', chunk => { input += chunk }).on('end', () => {
      let status = null
      try { status = JSON.parse(input) } catch {}
      process.exit(servesPort(status, pattern) ? 0 : 1)
    })
  } else {
    const re = new RegExp(pattern)
    const config = readConfig(file)
    if (action === 'add') {
      write(file, addHost(config, re, host, token))
    } else if (action === 'remove') {
      const next = removeHosts(config, re)
      if (next) write(file, next)
      else fs.rmSync(file, { force: true })
    } else {
      process.exit(2)
    }
  }
}
