// Bots' text files (profile and history). Writing goes through the Harness's dsh-atomic-write:
// the file is swapped whole at once, and the lock keeps two simultaneous writes from erasing
// each other, even across processes. Reading checks only the modification date and the size,
// and rereads when they changed: so a hand edit counts from the next step, without reading the
// file from disk on every model step.
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

// The lock creates a .lock file next to the target and, unlike the atomic write, does not create
// the folder (seen on 2026-10-31): the folder is created before locking.
const ensureDir = (file) => mkdirSync(path.dirname(file), { recursive: true })

const MODE = 0o600

export function createFiles() {
  const cache = new Map()

  function read(file) {
    let stat
    try {
      stat = statSync(file)
    } catch {
      cache.delete(file)
      return ''
    }
    const known = cache.get(file)
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return known.text
    const text = readFileSync(file, 'utf8')
    cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, text })
    return text
  }

  async function write(file, text) {
    ensureDir(file)
    await withFileLock(file, () => writeFileAtomic(file, text, { mode: MODE }))
    cache.delete(file)
  }

  /** Reads, transforms and writes under the same lock: no other write gets in between. */
  async function update(file, transform) {
    let result
    ensureDir(file)
    await withFileLock(file, async () => {
      const before = read(file)
      result = transform(before)
      if (result.text !== before) await writeFileAtomic(file, result.text, { mode: MODE })
    })
    cache.delete(file)
    return result
  }

  /** Deletes a file that may not exist. Returns false when it is still there (on Windows, open elsewhere). */
  function remove(file) {
    cache.delete(file)
    try {
      rmSync(file, { force: true })
      return true
    } catch {
      return false
    }
  }

  /**
   * Deletes the file when it holds nothing but whitespace, under the same lock as a write: a fact saved
   * at the same moment is either seen (the file stays) or written after (the file is born again).
   */
  async function removeIfEmpty(file) {
    let removed = false
    ensureDir(file)
    await withFileLock(file, async () => {
      cache.delete(file)
      if (read(file).trim()) return
      removed = remove(file)
    })
    cache.delete(file)
    return removed
  }

  return { read, write, update, remove, removeIfEmpty }
}

/** JSON lines of a history; corrupted lines (hand edit, truncation) are skipped. */
export function parseHistory(text) {
  const entries = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {
      // Skip the corrupted line and move on.
    }
  }
  return entries
}
