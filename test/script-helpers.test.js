import test from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import { mergeEnv, toXml, escapeXml, SUPPORTED } from '../scripts/launch-agent-env.js'
import { addHost, removeHosts, servesPort, httpsPortTaken } from '../scripts/remote-config.js'

test('mergeEnv keeps existing keys, overlays set shell vars and always sets PATH', () => {
  const merged = mergeEnv({ JIRA_EMAIL: 'old@x', CUSTOM: '1', PATH: 'stale' }, { JIRA_EMAIL: 'new@x', GITLAB_HOST: 'g.example', UNRELATED: 'x' }, '/bin')
  assert.deepStrictEqual(merged, { JIRA_EMAIL: 'new@x', CUSTOM: '1', PATH: '/bin', GITLAB_HOST: 'g.example' })
})

test('toXml escapes values', () => {
  assert.strictEqual(escapeXml('a&b<c>'), 'a&amp;b&lt;c&gt;')
  assert.match(toXml({ FLOW_JQL: 'a & b < c' }), /<string>a &amp; b &lt; c<\/string>/)
})

test('addHost and removeHosts only touch their own host family', () => {
  const start = { hosts: ['mac.tail.ts.net'], token: 't' }
  const both = addHost(start, /\.trycloudflare\.com$/, 'x.trycloudflare.com', 't')
  assert.deepStrictEqual(both.hosts, ['mac.tail.ts.net', 'x.trycloudflare.com'])
  const rotated = addHost(both, /\.trycloudflare\.com$/, 'y.trycloudflare.com', 't')
  assert.deepStrictEqual(rotated.hosts, ['mac.tail.ts.net', 'y.trycloudflare.com'])
  assert.deepStrictEqual(removeHosts(rotated, /\.trycloudflare\.com$/).hosts, ['mac.tail.ts.net'])
  assert.strictEqual(removeHosts(start, /\.ts\.net$/), null)
})

test('servesPort matches only a serve mapping that proxies to the board port', () => {
  const status = { Web: { 'mac.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4747' } } } } }
  assert.strictEqual(servesPort(status, '4747'), true)
  assert.strictEqual(servesPort(status, '5000'), false)
  assert.strictEqual(servesPort({}, '4747'), false)
  assert.strictEqual(servesPort(null, '4747'), false)
})

test('servesPort matches the port exactly on 127.0.0.1 and localhost', () => {
  const site = proxy => ({ Web: { 'mac.ts.net:443': { Handlers: { '/': { Proxy: proxy } } } } })
  assert.strictEqual(servesPort(site('http://localhost:4747'), '4747'), true)
  assert.strictEqual(servesPort(site('http://127.0.0.1:4747/app'), '4747'), true)
  assert.strictEqual(servesPort(site('http://127.0.0.1:47470'), '4747'), false)
  assert.strictEqual(servesPort(site('http://localhost:47470'), '4747'), false)
  assert.strictEqual(servesPort(site('http://127.0.0.1:14747'), '4747'), false)
  assert.strictEqual(servesPort(site('http://evil.example:4747'), '4747'), false)
})

test('httpsPortTaken is true only when 443 serves something other than the board', () => {
  const site = (key, proxy) => ({ Web: { [key]: { Handlers: { '/': { Proxy: proxy } } } } })
  assert.strictEqual(httpsPortTaken({}, '4747'), false)
  assert.strictEqual(httpsPortTaken(null, '4747'), false)
  assert.strictEqual(httpsPortTaken(site('mac.ts.net:443', 'http://127.0.0.1:4747'), '4747'), false)
  assert.strictEqual(httpsPortTaken(site('mac.ts.net:443', 'http://127.0.0.1:3000'), '4747'), true)
  assert.strictEqual(httpsPortTaken(site('mac.ts.net:8443', 'http://127.0.0.1:3000'), '4747'), false)
})

test('every variable the launch agent copies is documented in the README', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8')
  const line = readme.split('\n').find(l => l.includes('EnvironmentVariables') && l.includes('GITLAB_HOST'))
  assert.ok(line)
  const listed = [...line.matchAll(/`([A-Z_]+)`/g)].map(m => m[1])
  for (const name of SUPPORTED) assert.ok(listed.includes(name), name)
})
