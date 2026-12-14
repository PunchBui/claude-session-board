const FRESH_COMMAND = /^\/(?:clear|reset|new)(?=\s|$)\s*([\s\S]*)$/i
const SIDE_COMMAND = /^\/(?:btw|side)(?=\s|$)\s*([\s\S]*)$/i

export const freshCommand = (typed) => FRESH_COMMAND.exec(typed)?.[1] ?? null
export const sideCommand = (typed) => SIDE_COMMAND.exec(typed)?.[1].trim() ?? null

export function slashToken(value, caret = value.length) {
  const before = value.slice(0, caret)
  const start = before.search(/\S*$/)
  if (value[start] !== '/') return null
  if (start > 0 && !/\s/.test(value[start - 1])) return null
  const after = value.slice(caret).match(/^\S*/)[0]
  return { start, end: caret + after.length, query: before.slice(start + 1) }
}

export function applySlash(value, token, name) {
  const head = value.slice(0, token.start)
  const tail = value.slice(token.end)
  const insert = `/${name}${/^\s/.test(tail) ? '' : ' '}`
  const next = head + insert + tail.replace(/^\s/, ' ')
  const caret = head.length + insert.length + (/^\s/.test(tail) ? 1 : 0)
  return { value: next, caret }
}
