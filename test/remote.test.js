import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRemoteConfig, sessionValue, sessionCookie, cookieOf, isAuthed, safeEqual, createLoginLimiter, clientKey, forwardedHeaders, isRemoteRequest, sameOriginFetch, crossOrigin, LOGIN_PAGE } from '../lib/remote.js'

const TOKEN = 'a'.repeat(32)
const fileWith = async (value) => {
  const file = join(await mkdtemp(join(tmpdir(), 'remote-')), 'remote.json')
  if (value !== undefined) await writeFile(file, JSON.stringify(value))
  return file
}

test('no config file means remote access is off', async () => {
  assert.deepEqual(await readRemoteConfig({ file: await fileWith(), env: {} }), { hosts: [], token: null, tailscaleUsers: [] })
})

test('hosts and token are read from the file, normalised', async () => {
  const file = await fileWith({ hosts: ['Mac.Tail1234.ts.net.'], token: TOKEN })
  assert.deepEqual(await readRemoteConfig({ file, env: {} }), { hosts: ['mac.tail1234.ts.net'], token: TOKEN, tailscaleUsers: [] })
})

test('environment variables override the file', async () => {
  const file = await fileWith({ hosts: ['a.ts.net'], token: TOKEN })
  const config = await readRemoteConfig({ file, env: { REMOTE_HOSTS: 'b.ts.net, c.ts.net', BOARD_TOKEN: 'b'.repeat(30) } })
  assert.deepEqual(config, { hosts: ['b.ts.net', 'c.ts.net'], token: 'b'.repeat(30), tailscaleUsers: [] })
})

test('remote hosts without a strong token refuse to start', async () => {
  await assert.rejects(readRemoteConfig({ file: await fileWith({ hosts: ['a.ts.net'], token: 'short' }), env: {} }), /token/)
  await assert.rejects(readRemoteConfig({ file: await fileWith({ hosts: ['a.ts.net'] }), env: {} }), /token/)
})

test('a malformed host is rejected', async () => {
  await assert.rejects(readRemoteConfig({ file: await fileWith({ hosts: ['evil.com/x'], token: TOKEN }), env: {} }), /Invalid remote host/)
})

test('the login cookie authenticates, anything else does not', () => {
  const header = `theme=dark; board_auth=${sessionValue(TOKEN)}`
  assert.equal(isAuthed(header, TOKEN), true)
  assert.equal(isAuthed(`board_auth=${sessionValue('c'.repeat(32))}`, TOKEN), false)
  assert.equal(isAuthed(`board_auth=${TOKEN}`, TOKEN), false)
  assert.equal(isAuthed('', TOKEN), false)
  assert.equal(isAuthed(undefined, TOKEN), false)
  assert.equal(isAuthed(header, ''), false)
})

test('the session cookie is HttpOnly, Secure and SameSite=Strict, and never holds the raw token', () => {
  const cookie = sessionCookie(TOKEN)
  assert.match(cookie, /HttpOnly/)
  assert.match(cookie, /Secure/)
  assert.match(cookie, /SameSite=Strict/)
  assert.ok(!cookie.includes(TOKEN))
})

test('cookieOf finds a named cookie and ignores lookalikes', () => {
  assert.equal(cookieOf('x_board_auth=1; board_auth=2'), '2')
  assert.equal(cookieOf('a=1'), null)
})

test('safeEqual compares values of different length without throwing', () => {
  assert.equal(safeEqual('abc', 'abc'), true)
  assert.equal(safeEqual('abc', 'abcd'), false)
})

test('the limiter blocks after repeated failures and recovers after the window', () => {
  let clock = 0
  const limiter = createLoginLimiter({ max: 3, windowMs: 1000, now: () => clock })
  for (let i = 0; i < 3; i++) { assert.equal(limiter.blocked(), false); limiter.fail() }
  assert.equal(limiter.blocked(), true)
  clock = 1001
  assert.equal(limiter.blocked(), false)
  limiter.fail()
  limiter.reset()
  assert.equal(limiter.blocked(), false)
})

test('one client being blocked does not block another', () => {
  const limiter = createLoginLimiter({ max: 2 })
  limiter.fail('1.1.1.1'); limiter.fail('1.1.1.1')
  assert.equal(limiter.blocked('1.1.1.1'), true)
  assert.equal(limiter.blocked('2.2.2.2'), false)
  limiter.reset('1.1.1.1')
  assert.equal(limiter.blocked('1.1.1.1'), false)
})

test('the limiter forgets old keys beyond its cap', () => {
  const limiter = createLoginLimiter({ max: 1, maxKeys: 2 })
  limiter.fail('a'); limiter.fail('b'); limiter.fail('c')
  assert.equal(limiter.blocked('a'), false)
  assert.equal(limiter.blocked('c'), true)
})

test('the login page posts to /api/login', () => {
  assert.match(LOGIN_PAGE, /\/api\/login/)
})

test('the login limiter key falls back to the socket address so anonymous callers do not share one bucket', () => {
  assert.equal(clientKey({ 'cf-connecting-ip': '1.2.3.4' }, { remoteAddress: '9.9.9.9' }, { tunnel: true }), '1.2.3.4')
  assert.equal(clientKey({ 'x-forwarded-for': '5.6.7.8, 10.0.0.1' }, { remoteAddress: '9.9.9.9' }, { tunnel: true }), '5.6.7.8')
  assert.equal(clientKey({}, { remoteAddress: '127.0.0.1' }), '127.0.0.1')
  assert.equal(clientKey({ 'x-forwarded-for': ' ' }, { remoteAddress: '127.0.0.1' }, { tunnel: true }), '127.0.0.1')
  assert.equal(clientKey({}, undefined), '')
})

test('only a request that names a different origin is cross-origin', () => {
  const allowed = new Set(['http://localhost:4747'])
  assert.equal(crossOrigin({}, allowed), false)
  assert.equal(crossOrigin({ origin: 'http://localhost:4747' }, allowed), false)
  assert.equal(crossOrigin({ origin: 'https://evil.example' }, allowed), true)
  assert.equal(crossOrigin({ origin: 'null' }, allowed), true)
})

test('a direct connection is keyed by its socket address, whatever headers it sends', () => {
  const socket = { remoteAddress: '127.0.0.1' }
  assert.equal(clientKey({ 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' }, socket), '127.0.0.1')
  assert.equal(clientKey({ 'cf-connecting-ip': '1.2.3.4' }, socket, { tunnel: false }), '127.0.0.1')
})

test('a request is remote when its host is a remote host or it carries tunnel headers', () => {
  const hosts = new Set(['board.example.ts.net'])
  assert.equal(isRemoteRequest({ host: 'BOARD.example.ts.net' }, hosts), true)
  assert.equal(isRemoteRequest({ host: 'localhost:4747' }, hosts), false)
  assert.equal(isRemoteRequest({ host: 'localhost:4747', 'cf-connecting-ip': '1.2.3.4' }, hosts), true)
  assert.equal(isRemoteRequest({ host: 'localhost:4747', 'x-forwarded-for': '1.2.3.4' }, hosts), true)
  assert.equal(isRemoteRequest({ host: 'localhost:4747', 'x-forwarded-for': '1.2.3.4' }, new Set()), false)
  assert.equal(forwardedHeaders({}), false)
})

test('a fetch is same-origin when the browser says so or sends no fetch metadata', () => {
  assert.equal(sameOriginFetch({}), true)
  assert.equal(sameOriginFetch({ 'sec-fetch-site': 'same-origin' }), true)
  assert.equal(sameOriginFetch({ 'sec-fetch-site': 'none' }), true)
  assert.equal(sameOriginFetch({ 'sec-fetch-site': 'cross-site' }), false)
  assert.equal(sameOriginFetch({ 'sec-fetch-site': 'same-site' }), false)
})

test('tailnetTrusted only trusts a listed Tailscale login on a ts.net host', async () => {
  const { tailnetTrusted } = await import('../lib/remote.js')
  const users = ['me@example.com']
  const h = { 'tailscale-user-login': 'Me@Example.com' }
  assert.equal(tailnetTrusted(h, 'box.tail1.ts.net', users), true)
  assert.equal(tailnetTrusted(h, 'x.trycloudflare.com', users), false)
  assert.equal(tailnetTrusted({ 'tailscale-user-login': 'other@example.com' }, 'box.tail1.ts.net', users), false)
  assert.equal(tailnetTrusted({}, 'box.tail1.ts.net', users), false)
  assert.equal(tailnetTrusted(h, 'box.tail1.ts.net', []), false)
})
