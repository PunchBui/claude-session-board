export const mainSessions = (sessions) => sessions.filter((s) => !s.sideChatOf)

export function sideChatGroups(items, parentId = null) {
  const mine = parentId ? items.filter((r) => r.parentId === parentId) : items
  const newest = (a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
  return {
    open: mine.filter((r) => !r.closed).sort(newest),
    closed: mine.filter((r) => r.closed).sort(newest),
  }
}

export function sideChatCount(sessions, id) {
  return sessions.find((s) => s.id === id)?.sideChats ?? 0
}

export function ownReplies(chat, sentAt) {
  return chat.some((m) => m.role === 'user' && Date.parse(m.at) >= sentAt - 2000)
}

const SESSION_ID = /^local_[A-Za-z0-9-]{1,64}$/
const MAX_PREFS = 50

export function pickSideChat(items, parentId, chosenId) {
  if (!parentId || !chosenId) return null
  return items.find((r) => r.id === chosenId && r.parentId === parentId) ?? null
}

export function sideChatStatus(row, card = null) {
  if (card?.run?.pending?.length) return 'asking'
  if (row?.running || card?.run?.state === 'running' || card?.active) return 'working'
  if (row?.closed) return 'closed'
  return 'idle'
}

export function parseSideChatPrefs(text) {
  let parsed = null
  try {
    parsed = JSON.parse(text ?? 'null')
  } catch {
    parsed = null
  }
  const valid = (id) => typeof id === 'string' && SESSION_ID.test(id)
  const active = Object.entries(parsed?.active && typeof parsed.active === 'object' ? parsed.active : {}).filter(([parent, id]) => valid(parent) && valid(id)).slice(-MAX_PREFS)
  const minimized = (Array.isArray(parsed?.minimized) ? parsed.minimized : []).filter(valid).slice(-MAX_PREFS)
  return { active: new Map(active), minimized: new Set(minimized), scope: parsed?.scope === 'all' ? 'all' : 'session' }
}

export function sideChatPrefsText({ active, minimized, scope }) {
  return JSON.stringify({ active: Object.fromEntries([...active].slice(-MAX_PREFS)), minimized: [...minimized].slice(-MAX_PREFS), scope })
}
