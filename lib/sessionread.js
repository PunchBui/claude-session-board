export async function readSessionFiles(files, read, { cache = null, signatureOf = null } = {}) {
  let complete = true
  const live = new Set(files)
  const parsed = await Promise.all(
    files.map(async (file) => {
      try {
        const signature = cache && signatureOf ? await signatureOf(file) : null
        const hit = signature ? cache.get(file) : null
        if (hit && hit.signature === signature) return hit.raw
        const raw = JSON.parse(await read(file))
        const value = raw.sessionId ? raw : null
        if (signature) cache.set(file, { signature, raw: value })
        return value
      } catch {
        complete = false
        return null
      }
    })
  )
  if (cache) for (const file of cache.keys()) if (!live.has(file)) cache.delete(file)
  return { raws: parsed.filter(Boolean), complete }
}
