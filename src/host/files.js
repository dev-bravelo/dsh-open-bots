// Bots' text files (profile, history, memory and rooms). Writing goes through an in-process FIFO
// queue per normalized path and then the Harness's dsh-atomic-write: within the same process,
// concurrent callers (such as several bots posting or marking read in a group at once) never fight
// over the on-disk .lock file under its short default wait; across processes, the lock still
// serializes writers and swaps the file whole at once. Reading checks only the modification date
// and the size, and rereads when they changed: so a hand edit counts from the next step, without
// reading the file from disk on every model step.
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

// The lock creates a .lock file next to the target and, unlike the atomic write, does not create
// the folder (seen on 2026-10-31): the folder is created before locking.
const ensureDir = (file) => mkdirSync(path.dirname(file), { recursive: true })

const MODE = 0o600
/** Wait budget for the cross-process .lock file (dsh-atomic-write defaults to 2 s, tight under Windows AV/I/O). */
export const LOCK_WAIT_MS = 15_000

const keyOf = (file) => {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function createFiles({ lockWaitMs = LOCK_WAIT_MS } = {}) {
  const cache = new Map()
  const queues = new Map()

  /** Runs same-process writes to one file in strict FIFO order before touching the on-disk lock. */
  function enqueue(file, task) {
    const key = keyOf(file)
    const prev = queues.get(key) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(task)
    const tail = run.catch(() => {})
    queues.set(key, tail)
    tail.finally(() => {
      if (queues.get(key) === tail) queues.delete(key)
    })
    return run
  }

  function read(file) {
    const key = keyOf(file)
    let stat
    try {
      stat = statSync(file)
    } catch {
      cache.delete(key)
      return ''
    }
    const known = cache.get(key)
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return known.text
    const text = readFileSync(file, 'utf8')
    cache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, text })
    return text
  }

  async function write(file, text) {
    const key = keyOf(file)
    return enqueue(file, async () => {
      ensureDir(file)
      await withFileLock(
        file,
        async () => {
          await writeFileAtomic(file, text, { mode: MODE })
          cache.delete(key)
        },
        { waitMs: lockWaitMs },
      )
    })
  }

  /** Reads, transforms and writes under the same lock: no other write gets in between. */
  async function update(file, transform) {
    const key = keyOf(file)
    return enqueue(file, async () => {
      let result
      ensureDir(file)
      await withFileLock(
        file,
        async () => {
          // Drop any cached snapshot before reading under the lock: same-size edits inside the
          // filesystem mtime granularity (e.g. a counter advancing from 57 to 58) would otherwise
          // read stale text and lose the prior write.
          cache.delete(key)
          const before = read(file)
          result = transform(before)
          if (result.text !== before) {
            await writeFileAtomic(file, result.text, { mode: MODE })
            cache.delete(key)
          }
        },
        { waitMs: lockWaitMs },
      )
      return result
    })
  }

  /** Deletes a file that may not exist. Returns false when it is still there (on Windows, open elsewhere). */
  function remove(file) {
    cache.delete(keyOf(file))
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
    const key = keyOf(file)
    return enqueue(file, async () => {
      let removed = false
      ensureDir(file)
      await withFileLock(
        file,
        async () => {
          cache.delete(key)
          if (read(file).trim()) return
          removed = remove(file)
        },
        { waitMs: lockWaitMs },
      )
      cache.delete(key)
      return removed
    })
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
