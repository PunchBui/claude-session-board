const STALL_MS = 10 * 60_000

export function healthOf({ nowMs, mtimeMs, working, live, otherBackground, proc }) {
  if (!proc || !working || live?.attention || live?.subagents?.length || otherBackground) return null
  const quietMs = Math.max(0, nowMs - mtimeMs)
  if (proc.busy) return { kind: 'busy', quietMs, children: proc.children }
  if (quietMs >= STALL_MS) return { kind: 'stalled', quietMs, children: proc.children }
  return { kind: 'ok', quietMs, children: proc.children }
}
