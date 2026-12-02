import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { ICON_NAMES } from '../public/icons.js'

const publicDir = new URL('../public/', import.meta.url)
const sources = readdirSync(publicDir).filter((name) => name.endsWith('.js')).map((name) => [name, readFileSync(new URL(name, publicDir), 'utf8')])

test('every literal icon name used in the frontend has a shape', () => {
  const missing = []
  for (const [file, source] of sources) {
    for (const [, name] of source.matchAll(/\bicon\('([a-z0-9-]+)'/g)) if (!ICON_NAMES.includes(name)) missing.push(`${file}: ${name}`)
  }
  assert.deepEqual(missing, [])
})

test('every page in the sidebar menu maps to a known icon', () => {
  const app = sources.find(([name]) => name === 'app.js')[1]
  const pages = app.match(/Object\.entries\(\{([^}]+)\}\)\) \{\n  const tab = \$\(`tab-/)?.[1] ?? ''
  const shapes = [...pages.matchAll(/(\w+): '([a-z-]+)'/g)]
  assert.ok(shapes.some(([, page]) => page === 'experiments'))
  assert.deepEqual(shapes.filter(([, , shape]) => !ICON_NAMES.includes(shape)), [])
})
