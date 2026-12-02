import { execFile } from 'node:child_process'

const BUSY_CPU = 1

export function parseProcesses(text) {
  const rows = []
  for (const line of String(text).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/.exec(line)
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), cpu: Number(match[3]), command: match[4] })
  }
  return rows
}

export function sessionProcessOf(rows, cliSessionId) {
  if (!cliSessionId) return null
  const root = rows.find((row) => row.command.includes(cliSessionId) && /\bclaude\b/.test(row.command.split(' ')[0] ?? row.command))
  if (!root) return null
  const byParent = new Map()
  for (const row of rows) byParent.set(row.ppid, [...(byParent.get(row.ppid) ?? []), row])
  const children = []
  const queue = [root.pid]
  for (const pid of queue) {
    for (const child of byParent.get(pid) ?? []) {
      if (child.pid === root.pid || queue.includes(child.pid)) continue
      children.push(child)
      queue.push(child.pid)
    }
  }
  const cpu = children.reduce((sum, child) => sum + child.cpu, 0)
  return { pid: root.pid, children: children.length, cpu, busy: cpu >= BUSY_CPU }
}

export const readProcesses = () =>
  new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,pcpu=,command='], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => resolve(error ? [] : parseProcesses(stdout)))
  })
