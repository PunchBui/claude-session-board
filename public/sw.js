const CACHE = 'board-shell-v78'
const SHELL = ['/', '/app.css', '/app.js', '/alerts.js', '/autofocus.js', '/warmth.js', '/skills.js', '/mrs.js', '/loops.js', '/timeline.js', '/timelineview.js', '/calendar.js', '/tip.js', '/contextring.js', '/drafts.js', '/history.js', '/icons.js', '/mobile.js', '/richtext.js', '/mermaid.js', '/filepaths.js', '/linkmenu.js', '/sidebar.js', '/sidechats.js', '/attachments.js', '/patch.js', '/coalesce.js', '/flow.js', '/flowview.js', '/flowmap.js', '/experiments.js', '/experimentsview.js', '/widgets.js', '/quickreply.js', '/overlapwarn.js', '/guards.js', '/slash.js', '/favicon.svg', '/favicon.png', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png']
const PAGES = new Set(['/', '/focus', '/loops', '/background', '/mrs', '/flow', '/search', '/usage', '/skills', '/schedule', '/experiments'])

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()))
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return
  const key = PAGES.has(url.pathname.replace(/(.)\/+$/, '$1')) ? '/' : request.url
  const network = fetch(request).then((response) => {
    if (response.ok) {
      const copy = response.clone()
      caches.open(CACHE).then((cache) => cache.put(key, copy))
    }
    return response
  })
  event.waitUntil(network.catch(() => {})) // a late answer still refreshes the cache
  event.respondWith(networkOrCache(network, key))
})

// Network first, so a reload gets the newest files. But a phone whose hotspot or VPN is still waking up does not
// fail, it hangs, and the installed app would sit on its launch screen. So when the network has not answered within
// NETWORK_WAIT_MS, answer from the cache; with nothing cached, keep waiting for the network.
const NETWORK_WAIT_MS = 3000

async function networkOrCache(network, key) {
  const fromCache = () => caches.match(key)
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), NETWORK_WAIT_MS) })
  try {
    const first = await Promise.race([network, late])
    if (first) return first
    const hit = await fromCache()
    if (hit) return hit
    return await network
  } catch {
    return (await fromCache()) ?? Response.error()
  } finally {
    clearTimeout(timer)
  }
}
