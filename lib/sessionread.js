export async function readSessionFiles(files, read) {
  let complete = true
  const parsed = await Promise.all(
    files.map(async (file) => {
      try {
        const raw = JSON.parse(await read(file))
        return raw.sessionId ? raw : null
      } catch {
        complete = false
        return null
      }
    })
  )
  return { raws: parsed.filter(Boolean), complete }
}
