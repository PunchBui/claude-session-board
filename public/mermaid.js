// Renders ```mermaid fences as diagrams. The 5 MB bundle (public/mermaid.min.js) is only fetched
// the first time a chat actually contains a diagram, and finished SVGs are cached by source so the
// frequent chat re-renders do not redraw or flicker.
export const isMermaid = (lang) => String(lang ?? '').trim().toLowerCase() === 'mermaid'

const MAX_CACHE = 60
const cache = new Map()
let loading = null
let counter = 0

const dark = () => globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches === true

export function cachedDiagram(source) {
  return cache.get(`${dark() ? 'd' : 'l'}:${source}`) ?? null
}

function load() {
  if (globalThis.mermaid) return Promise.resolve(globalThis.mermaid)
  loading ??= new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/mermaid.min.js'
    script.onload = () => (globalThis.mermaid ? resolve(globalThis.mermaid) : reject(new Error('Mermaid did not load')))
    script.onerror = () => reject(new Error('Mermaid could not be downloaded'))
    document.head.append(script)
  }).catch((error) => {
    loading = null
    throw error
  })
  return loading
}

let queue = Promise.resolve()

// Resolves to an SVG string or rejects with the parse error. Renders run one at a time because
// mermaid.initialize() is global and the theme can change between calls.
export function renderDiagram(source) {
  const key = `${dark() ? 'd' : 'l'}:${source}`
  if (cache.has(key)) return Promise.resolve(cache.get(key))
  const job = queue.then(async () => {
    const mermaid = await load()
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark() ? 'dark' : 'default', fontFamily: 'inherit' })
    const { svg } = await mermaid.render(`mmd-${++counter}`, source)
    cache.set(key, svg)
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value)
    return svg
  })
  queue = job.catch(() => {})
  return job
}
