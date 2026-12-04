import { STAGES, STAGE_LABEL, FILTERS, KINDS, KIND_LABEL, visibleItems, filterCounts, stageIndex, runBadge, outcomeBadge, recommendationText, platformTitle, servingBadge, ENVS, visibleSwitches, switchNote, switchCounts, checkView, checkPrompt, scanLine, shortRef } from './experiments.js'

const STORE_KEY = 'board.experiments'
const KEY_INPUT = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}(?:-[A-Z0-9]{1,20}){0,3}$/

function h(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue
    if (key === 'class') node.className = value
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else if (key === 'value') node.value = value
    else node.setAttribute(key, value === true ? '' : value)
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)))
  return node
}

const ago = (ms, now = Date.now()) => {
  if (!ms) return '—'
  const minutes = Math.round((now - ms) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 1440) return `${Math.round(minutes / 60)}h ago`
  return `${Math.round(minutes / 1440)}d ago`
}

const date = (ms) => (ms ? new Date(ms).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')

export function createExperimentsView(root, { postJson, openSession, reload }) {
  const ui = { filter: 'open', kind: 'all', env: 'all', removed: false, query: '', open: new Set(), openSwitches: new Set(), busy: new Set(), message: null }
  try { Object.assign(ui, JSON.parse(localStorage.getItem(STORE_KEY) || '{}'), { open: new Set(), openSwitches: new Set(), busy: new Set(), message: null }) } catch {}
  let data = null
  let actedAt = 0

  const save = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify({ filter: ui.filter, kind: ui.kind, env: ui.env, removed: ui.removed })) } catch {} }
  const set = (change) => { Object.assign(ui, change); save(); render() }

  async function act(id, run) {
    if (ui.busy.has(id)) return
    ui.busy.add(id)
    render()
    try {
      await run()
    } finally {
      actedAt = Date.now()
      ui.busy.delete(id)
      render()
    }
  }

  async function startCheck(keys) {
    const id = keys.length ? `check:${keys.join(',')}` : 'check:all'
    await act(id, async () => {
      const started = await postJson('/api/new-session', { folder: data.folder, prompt: checkPrompt(keys), focus: false, model: 'sonnet', effort: 'low' })
      if (!started.ok) {
        ui.message = { tone: 'bad', text: started.data?.error ?? 'Could not start the status check.' }
        return
      }
      const saved = await postJson('/api/experiments/status', { state: 'checking', sessionId: started.data.id })
      if (saved.ok) data = { ...data, check: saved.data.check }
      ui.message = { tone: 'ok', text: keys.length ? `Checking ${keys.join(', ')} in a new board session.` : `Checking ${data.toCheck.length} keys in a new board session.` }
    })
  }

  async function changePrefs(key, change) {
    await act(`pref:${key}`, async () => {
      const result = await postJson('/api/experiments/track', { key, ...change })
      if (result.ok) data = result.data
      else ui.message = { tone: 'bad', text: result.data?.error ?? 'Could not save that.' }
    })
  }

  async function rescan() {
    await act('rescan', async () => {
      const result = await postJson('/api/experiments/rescan', {})
      if (result.ok) data = result.data
      else ui.message = { tone: 'bad', text: result.data?.error ?? 'Could not rescan your merge requests.' }
    })
    reload()
  }

  function head() {
    const kinds = h('div', { class: 'seg', role: 'group', 'aria-label': 'Kind' }, KINDS.map(([id, label]) => h('button', { type: 'button', 'aria-pressed': String(ui.kind === id), onclick: () => set({ kind: id }) }, label)))
    const check = checkView(data.check)
    const checking = check.active || ui.busy.has('check:all')
    const checkButton = h('button', { type: 'button', class: 'btn primary', disabled: checking || !data.toCheck.length, title: `Start a board session that reads the platform status of ${data.toCheck.length} keys and reports it here`, onclick: () => startCheck([]) }, checking ? 'Checking…' : 'Check status')
    const rescanButton = h('button', { type: 'button', class: 'btn', disabled: ui.busy.has('rescan') || data.scan?.running, title: 'Read the diffs of your merge requests again', onclick: rescan }, data.scan?.running ? 'Reading MRs…' : 'Rescan MRs')
    return h('div', { class: 'page-head' }, h('h2', {}, 'Experiments and kill switches'), h('div', { class: 'head-controls' }, kinds, rescanButton, checkButton))
  }

  function statusLine() {
    const check = checkView(data.check)
    const parts = [scanLine(data)]
    if (check.label) parts.push(check.label)
    else if (data.check?.at) parts.push(`platform status checked ${ago(data.check.at)}`)
    const line = h('div', { class: 'status-line exp-status' }, parts.join(' · '))
    if (data.check?.sessionId) line.append(' · ', h('a', { href: '#', onclick: (event) => { event.preventDefault(); openSession(data.check.sessionId) } }, 'open the check session'))
    return line
  }

  function cards(counts) {
    const card = (id, label) => h('button', { type: 'button', class: `stat-card exp-card${ui.filter === id ? ' on' : ''}${id === 'needs' && counts.needs ? ' act' : ''}`, onclick: () => set({ filter: ui.filter === id ? 'open' : id }) }, h('b', {}, String(counts[id])), h('span', {}, label))
    return h('div', { class: 'stat-cards' }, card('needs', 'need you'), card('running', 'running'), card('code', 'in code, not running yet'), card('cleaned', 'cleaned up'))
  }

  const pillsFor = (counts) => h('div', { class: 'pills' }, FILTERS.map((filter) => h('button', { type: 'button', class: 'pill', 'aria-pressed': String(ui.filter === filter.id), onclick: () => set({ filter: filter.id }) }, `${filter.label} ${counts[filter.id]}`)))

  function tools(counts) {
    const input = h('input', { class: 'field', type: 'search', placeholder: 'Filter by key, constant, repository or MR', value: ui.query, autocomplete: 'off', oninput: (event) => { ui.query = event.target.value; renderRows(); renderSwitchRows() } })
    const pills = nodes.pills = pillsFor(counts)
    const keyInput = h('input', { class: 'field exp-track-key', placeholder: 'ABC-123', 'aria-label': 'Experiment key to track', autocomplete: 'off', spellcheck: 'false' })
    const form = h('form', { class: 'exp-track', onsubmit: (event) => {
      event.preventDefault()
      const key = keyInput.value.trim().toUpperCase()
      if (!KEY_INPUT.test(key)) {
        ui.message = { tone: 'bad', text: 'An experiment key looks like ABC-123 or ABC-123-JP.' }
        render()
        return
      }
      changePrefs(key, { track: true, hide: false })
    } }, keyInput, h('button', { class: 'btn', type: 'submit', title: 'Track a key that is not in your merge requests' }, 'Track'))
    return h('div', { class: 'skills-tools exp-tools' }, input, pills, form)
  }

  function stageBar(item) {
    const index = stageIndex(item.stage)
    const bar = h('div', { class: 'exp-stage', title: STAGES.map((stage) => stage.label).join(' → ') })
    STAGES.forEach((stage, i) => bar.append(h('i', { class: i < index ? 'done' : i === index ? `now ${item.stage}` : undefined })))
    return h('div', {}, bar, h('div', { class: 'exp-stage-label' }, item.stage ? STAGE_LABEL[item.stage] : 'Tracked'))
  }

  const mrLinks = (list) => (list.length ? h('div', { class: 'exp-mrs' }, list.map((mr) => h('a', { href: mr.url, target: '_blank', rel: 'noopener', class: `exp-mr ${mr.state}`, title: `${mr.title} (${mr.state}${mr.deploy ? `, deploy ${mr.deploy}` : ''})` }, shortRef(mr.ref), mr.deploy === 'live' ? h('span', { class: 'exp-live' }, ' live') : null))) : h('span', { class: 'dim' }, '—'))

  function keyCell(item) {
    const key = item.status?.url ? h('a', { href: item.status.url, target: '_blank', rel: 'noopener', class: 'row-title exp-key', title: 'Open on the platform' }, item.key) : h('span', { class: 'row-title exp-key' }, item.key)
    return h('div', {}, h('div', { class: 'exp-key-line' }, key, h('span', { class: `exp-kind ${item.kind}` }, KIND_LABEL[item.kind])), item.name ? h('div', { class: 'exp-name', title: item.name }, item.name) : null)
  }

  function platformCell(item) {
    const run = runBadge(item)
    const outcome = outcomeBadge(item.status?.outcome)
    const serving = servingBadge(item)
    const recommendation = recommendationText(item.status?.recommendation)
    const since = item.phase === 'running' ? item.status?.startedAt ?? item.status?.firstRunAt : null
    const extra = [since ? `${Math.max(0, Math.floor((Date.now() - since) / 86_400_000))}d` : null, recommendation ? `says ${recommendation.toLowerCase()}` : null].filter(Boolean).join(' · ')
    return h('div', { class: 'exp-platform' },
      h('div', { class: 'exp-badges' }, serving ? h('span', { class: `kv-value ${serving.tone}`, title: 'What users get from this kill switch now' }, serving.label) : null, h('span', { class: `exp-run ${run.tone}`, title: item.status?.status ?? run.label }, run.label), outcome ? h('span', { class: `exp-outcome ${outcome.tone}`, title: 'Outcome' }, outcome.label) : null),
      extra ? h('div', { class: 'exp-platform-extra' }, extra) : null)
  }

  function actions(item) {
    const checking = ui.busy.has(`check:${item.key}`)
    const busy = ui.busy.has(`pref:${item.key}`)
    const stop = (event) => event.stopPropagation()
    return h('div', { class: 'exp-actions', onclick: stop },
      h('button', { type: 'button', class: 'btn', disabled: checking || checkView(data.check).active, title: 'Check this key on the platform in a new board session', onclick: () => startCheck([item.key]) }, checking ? '…' : 'Check'),
      item.tracked && !item.mine ? h('button', { type: 'button', class: 'btn', disabled: busy, onclick: () => changePrefs(item.key, { track: false }) }, 'Untrack') : null,
      h('button', { type: 'button', class: 'btn', disabled: busy, title: item.hidden ? 'Show it again' : 'Hide it from the list', onclick: () => changePrefs(item.key, { hide: !item.hidden }) }, item.hidden ? 'Unhide' : 'Hide'))
  }

  function detail(item) {
    const status = item.status ?? {}
    const rows = [
      ['Constant', item.name ? `${item.name}${item.file ? ` in ${item.file}` : ''}` : item.file],
      ['Ticket', item.ticket],
      ['Platform name', status.name],
      ['Category', status.category],
      ['Status', status.status],
      ['Outcome', status.outcome],
      ['Recommendation', status.recommendation],
      ['Traffic', status.trafficRate],
      ['Team', status.team],
      ['Owner', status.owner],
      ['First run', status.firstRunAt ? date(status.firstRunAt) : null],
      ['Current run', status.startedAt ? `${date(status.startedAt)}${status.endedAt ? ` → ${date(status.endedAt)}` : ''}` : null],
      ['Days waiting for cleanup', status.daysPending],
      ['Note', status.note],
      ['Checked', status.at ? `${date(status.at)} (${ago(status.at)})` : 'Never'],
    ].filter(([, value]) => value != null && value !== '')
    const list = h('dl', { class: 'exp-detail' }, rows.map(([label, value]) => [h('dt', {}, label), h('dd', {}, String(value))]))
    const mrRow = (label, mrs) => (mrs.length ? h('div', { class: 'exp-detail-mrs' }, h('b', {}, label), mrs.map((mr) => h('div', {}, h('a', { href: mr.url, target: '_blank', rel: 'noopener' }, shortRef(mr.ref)), ` ${mr.title} · ${mr.state}${mr.mergedAt ? ` ${date(mr.mergedAt)}` : ''}${mr.deploy ? ` · deploy ${mr.deploy}` : ''}`))) : null)
    return h('div', { class: 'exp-detail-box' }, list, mrRow('Added in', item.created), mrRow('Removed in', item.removed))
  }

  let nodes = {}
  let body = null
  let empty = null
  let switchBody = null
  let switchEmpty = null

  const valueBadge = (view, title) => (view ? h('span', { class: `kv-value ${view.tone}`, title: view.detail ?? title ?? null }, view.label) : h('span', { class: 'dim' }, '—'))

  function switchSection() {
    const switches = data.switches ?? []
    if (!switches.length || ui.kind === 'experiment') return null
    const counts = switchCounts(switches)
    const envs = h('div', { class: 'seg', role: 'group', 'aria-label': 'Environment' }, ENVS.map(([id, label]) => h('button', { type: 'button', 'aria-pressed': String(ui.env === id), onclick: () => set({ env: id }) }, label)))
    const summary = [`${counts.on} on`, `${counts.off} off`, counts.drift ? `${counts.drift} changed since your MR` : null, data.kvRefreshing ? 'reading values…' : null].filter(Boolean).join(' · ')
    const removed = counts.removed ? h('button', { type: 'button', class: 'pill', 'aria-pressed': String(ui.removed), title: 'Switches your MRs set that are no longer in the repository', onclick: () => set({ removed: !ui.removed }) }, `Removed ${counts.removed}`) : null
    switchBody = h('tbody')
    switchEmpty = h('div', { class: 'empty', hidden: true }, 'No switch matches.')
    return h('section', { class: 'kv-section' },
      h('div', { class: 'page-head kv-head' }, h('h3', {}, 'KV switches'), h('div', { class: 'head-controls' }, h('span', { class: 'status-line kv-summary' }, summary), removed, envs)),
      h('div', { class: 'sheet' }, h('div', { class: 'scroll-x' }, h('table', { class: 'kv-table' },
        h('thead', {}, h('tr', {}, ['Switch', 'Env', 'Now', 'You set', '', 'Read'].map((label) => h('th', {}, label)))),
        switchBody))),
      switchEmpty)
  }

  function switchDetail(item) {
    return h('div', { class: 'kv-detail' },
      h('div', { class: 'kv-path' }, `${item.project} · ${item.path}`),
      item.changes.map((change) => h('div', { class: 'kv-change' },
        h('a', { href: change.url, target: '_blank', rel: 'noopener' }, shortRef(change.ref)),
        ` ${change.state} · ${change.action}`,
        change.previousView ? [' · ', valueBadge(change.previousView), ' → '] : ' · ',
        change.view ? valueBadge(change.view) : h('span', { class: 'dim' }, 'value not in the diff'),
        h('span', { class: 'dim' }, ` · ${change.title}`))),
      item.current?.value && item.view?.tone === 'text' ? h('pre', { class: 'kv-raw' }, item.current.value) : null)
  }

  function renderSwitchRows() {
    if (!switchBody) return
    const rows = visibleSwitches(data.switches, ui)
    switchBody.replaceChildren()
    switchEmpty.hidden = rows.length > 0
    for (const item of rows) {
      const open = ui.openSwitches.has(item.id)
      const note = switchNote(item)
      const mrLink = (target, state) => h('a', { href: target.url, target: '_blank', rel: 'noopener', class: `exp-mr ${state}` }, shortRef(target.ref))
      const yours = item.yours
        ? h('div', { class: 'kv-yours' }, valueBadge(item.yours.view, 'Your MR changed it, but the diff does not hold the whole value'), mrLink(item.yours, 'merged'))
        : item.pending.length ? h('div', { class: 'kv-yours' }, valueBadge(item.pending[0].view), mrLink(item.pending[0], 'opened')) : h('span', { class: 'dim' }, '—')
      switchBody.append(h('tr', { class: `loop-row${item.current && !item.current.exists ? ' hidden-item' : ''}`, onclick: (event) => {
        if (event.target.closest('a, button')) return
        if (open) ui.openSwitches.delete(item.id)
        else ui.openSwitches.add(item.id)
        renderSwitchRows()
      } },
      h('td', {}, h('div', { class: 'row-title kv-name', title: item.path }, item.name), h('div', { class: 'exp-name', title: item.folder }, item.folder)),
      h('td', {}, h('span', { class: `kv-env ${item.env}` }, item.env)),
      h('td', {}, valueBadge(item.view)),
      h('td', {}, yours),
      h('td', {}, h('span', { class: `exp-next ${note.tone}` }, note.text)),
      h('td', {}, h('span', { class: 'num' }, ago(item.current?.at)))))
      if (open) switchBody.append(h('tr', { class: 'loop-detail-row' }, h('td', { colspan: '6' }, switchDetail(item))))
    }
  }

  function renderRows() {
    if (!body) return
    const rows = visibleItems(data.items, ui)
    body.replaceChildren()
    empty.hidden = rows.length > 0
    for (const item of rows) {
      const open = ui.open.has(item.key)
      const tr = h('tr', { class: `loop-row exp-row${item.hidden ? ' hidden-item' : ''}`, onclick: (event) => {
        if (event.target.closest('a, button')) return
        if (open) ui.open.delete(item.key)
        else ui.open.add(item.key)
        renderRows()
      } },
      h('td', {}, keyCell(item)),
      h('td', {}, item.next ? h('span', { class: `exp-next ${item.next.tone}` }, item.next.text) : h('span', { class: 'dim' }, 'Done')),
      h('td', {}, stageBar(item)),
      h('td', {}, platformCell(item)),
      h('td', {}, mrLinks(item.created)),
      h('td', {}, mrLinks(item.removed)),
      h('td', {}, h('span', { class: 'num' }, ago(item.status?.at))),
      h('td', {}, actions(item)))
      body.append(tr)
      if (open) body.append(h('tr', { class: 'loop-detail-row' }, h('td', { colspan: '8' }, detail(item))))
    }
  }

  function render() {
    if (!data) {
      root.replaceChildren(h('div', { class: 'empty' }, 'Loading…'))
      return
    }
    const counts = filterCounts(data.items, ui.kind)
    body = h('tbody')
    empty = h('div', { class: 'empty', hidden: true }, data.items.length ? 'Nothing matches.' : data.scan?.running || data.mrsLoading ? 'Reading your merge requests…' : 'No experiment or kill switch keys found in your merge requests yet.')
    const message = ui.message ? h('div', { class: `exp-message ${ui.message.tone}` }, ui.message.text, h('button', { type: 'button', class: 'icon-only', 'aria-label': 'Dismiss', onclick: () => set({ message: null }) }, '×')) : null
    nodes = {}
    nodes.head = head()
    nodes.status = statusLine()
    nodes.cards = cards(counts)
    root.replaceChildren(...[
      nodes.head,
      nodes.status,
      message,
      nodes.cards,
      tools(counts),
      h('div', { class: 'sheet' }, h('div', { class: 'scroll-x' }, h('table', { class: 'exp-table' },
        h('thead', {}, h('tr', {}, ['Key', 'Next step', 'Stage', platformTitle(data.items), 'Added in', 'Removed in', 'Checked', ''].map((label) => h('th', {}, label)))),
        body))),
      empty,
      switchSection(),
      h('div', { class: 'exp-foot' }, 'Keys are quoted string constants such as ', h('code', {}, '"ABC-123"'), ' added or removed outside test files in your merge requests. Status comes from the ', h('code', {}, '/csb-experiments'), ' skill, which reads the experiment platform and reports here; schedule it on the Schedule tab to keep it fresh. KV switches are the value files your merge requests change in KV repositories; their current value is read from the default branch every 30 minutes while this page is open.'),
    ].filter(Boolean))
    renderRows()
    renderSwitchRows()
  }

  function refreshAroundInput() {
    const counts = filterCounts(data.items, ui.kind)
    const fresh = { head: head(), status: statusLine(), cards: cards(counts), pills: pillsFor(counts) }
    for (const [name, node] of Object.entries(fresh)) {
      if (nodes[name]?.isConnected) nodes[name].replaceWith(node)
      nodes[name] = node
    }
    renderRows()
    renderSwitchRows()
  }

  return {
    update(next) {
      data = next
      if (!root.contains(document.activeElement) || document.activeElement?.tagName !== 'INPUT' || !body?.isConnected) render()
      else refreshAroundInput()
    },
    busy: () => ui.busy.size > 0,
    actedSince: (at) => actedAt >= at,
    render,
  }
}
