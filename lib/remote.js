import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'

// Remote access. The server still listens on 127.0.0.1 only; a tunnel such as
// `tailscale serve` forwards a private HTTPS hostname to it. Requests whose Host
// header is one of the configured remote hosts must carry a login cookie, because
// the board can run prompts on this machine. localhost needs no login.

const COOKIE = 'board_auth'
// Tokens are base64url, so any whitespace or zero-width character in a typed/pasted token is noise.
export const cleanToken = (value) => String(value ?? '').replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '')
const MIN_TOKEN_LENGTH = 24
const COOKIE_MAX_AGE_S = 60 * 60 * 24 * 365

const HOST_NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/

const cleanHosts = (value) => {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',')
  return [...new Set(list.map((host) => String(host).trim().toLowerCase().replace(/\.$/, '')).filter(Boolean))]
}

// Config comes from data/remote.json ({ hosts, token }); REMOTE_HOSTS and BOARD_TOKEN override it.
export async function readRemoteConfig({ file, env = process.env }) {
  let stored = {}
  try {
    stored = JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${error.message}`)
  }
  const hosts = cleanHosts(env.REMOTE_HOSTS ?? stored.hosts)
  const token = String(env.BOARD_TOKEN ?? stored.token ?? '')
  const bad = hosts.find((host) => !HOST_NAME.test(host))
  if (bad) throw new Error(`Invalid remote host "${bad}"`)
  const tailscaleUsers = cleanHosts(env.TAILSCALE_USERS ?? stored.tailscaleUsers)
  if (hosts.length === 0) return { hosts: [], token: null, tailscaleUsers: [] }
  if (token.length < MIN_TOKEN_LENGTH) throw new Error(`Remote access needs a token of at least ${MIN_TOKEN_LENGTH} characters (run scripts/enable-remote.sh).`)
  return { hosts, token, tailscaleUsers }
}

// Stateless session value: the cookie is an HMAC of the token, so changing the token logs everyone out.
export const sessionValue = (token) => createHmac('sha256', token).update('claude-session-board/session/v1').digest('hex')

const digest = (value) => createHash('sha256').update(String(value)).digest()
export const safeEqual = (a, b) => timingSafeEqual(digest(a), digest(b))

export function cookieOf(header, name = COOKIE) {
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return null
}

export function isAuthed(cookieHeader, token) {
  const sent = cookieOf(cookieHeader)
  return Boolean(token) && sent !== null && safeEqual(sent, sessionValue(token))
}

// Auto sign-in for your own devices: `tailscale serve` adds Tailscale-User-Login (the verified tailnet
// identity of the caller) to requests it forwards. Trust it only on a *.ts.net host, only from the
// logins listed in data/remote.json "tailscaleUsers". Other tunnels (e.g. Cloudflare) never qualify.
export function tailnetTrusted(headers, host, users) {
  if (!users?.length || !/\.ts\.net(:\d{1,5})?$/.test(String(host ?? ''))) return false
  const login = String(headers['tailscale-user-login'] ?? '').trim().toLowerCase()
  return login !== '' && users.includes(login)
}

export const sessionCookie = (token) =>
  `${COOKIE}=${sessionValue(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE_S}`

// Failed logins are counted per client key (the real address a tunnel reports, e.g. CF-Connecting-IP),
// so a stranger who guesses wrong cannot lock you out. Keys are capped so the map cannot grow forever.
export function createLoginLimiter({ max = 8, windowMs = 10 * 60_000, maxKeys = 1000, now = Date.now } = {}) {
  const failures = new Map()
  const recent = (key) => {
    const list = (failures.get(key) ?? []).filter((at) => now() - at < windowMs)
    if (list.length) failures.set(key, list)
    else failures.delete(key)
    return list
  }
  return {
    blocked: (key = '') => recent(key).length >= max,
    fail: (key = '') => {
      const list = recent(key)
      list.push(now())
      failures.set(key, list)
      if (failures.size > maxKeys) failures.delete(failures.keys().next().value)
    },
    reset: (key = '') => failures.delete(key),
  }
}

// Served with status 401 so the service worker never caches it as the app shell.
export const LOGIN_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#151515">
<title>Sign in · Claude Session Board</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#151515;color:#f0efec;font:16px/1.4 system-ui,sans-serif}
form{width:min(22rem,calc(100vw - 2rem));display:grid;gap:.75rem}
h1{font-size:1.1rem;margin:0}
input,button{font:inherit;padding:.7rem .8rem;border-radius:.5rem;border:1px solid rgba(255,255,255,.1);background:#20201f;color:inherit}
button{background:#d97757;border-color:#d97757;color:#0b0b0b;font-weight:600}
label{display:flex;align-items:center;gap:.5rem;font-size:.9rem;color:#b8b6b0}
label input{padding:0;width:1.1rem;height:1.1rem;accent-color:#d97757}
#msg{min-height:1.2em;color:#f0a090;margin:0;font-size:.9rem}
</style></head><body>
<form id="f"><h1>Claude Session Board</h1>
<input id="t" type="password" autocomplete="current-password" placeholder="Access token" required autofocus>
<label><input id="show" type="checkbox"> Show token</label>
<button>Sign in</button><p id="msg" role="alert"></p></form>
<script>
document.getElementById('show').addEventListener('change', (event) => {
  document.getElementById('t').type = event.target.checked ? 'text' : 'password'
})
document.getElementById('f').addEventListener('submit', async (event) => {
  event.preventDefault()
  const msg = document.getElementById('msg')
  msg.textContent = ''
  try {
    const res = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: document.getElementById('t').value.replace(/[\\s\\u200B-\\u200D\\u2060\\uFEFF]/g, '') }) })
    if (res.ok || res.status === 404) return location.reload() // 404 = this browser is already signed in (stale login page)
    msg.textContent = res.status === 429 ? 'Too many attempts. Try again later.' : (res.status === 401 ? 'Wrong token.' : 'Sign-in refused (HTTP ' + res.status + ').')
  } catch { msg.textContent = 'Could not reach the board.' }
})
</script></body></html>`

export function clientKey(headers, socket, { tunnel = false } = {}) {
  const forwarded = tunnel ? String(headers['cf-connecting-ip'] ?? headers['x-forwarded-for'] ?? '').split(',')[0].trim() : ''
  return (forwarded || socket?.remoteAddress || '').slice(0, 64)
}

export const forwardedHeaders = (headers) => Boolean(headers['cf-connecting-ip'] || headers['x-forwarded-for'])

export const isRemoteRequest = (headers, hosts) => hosts.size > 0 && (hosts.has(String(headers.host ?? '').toLowerCase()) || forwardedHeaders(headers))

export const sameOriginFetch = (headers) => {
  const site = headers['sec-fetch-site']
  return site === undefined || site === 'same-origin' || site === 'none'
}

export const crossOrigin = (headers, allowed) => Boolean(headers.origin) && !allowed.has(headers.origin)
