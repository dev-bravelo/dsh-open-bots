// Media in the conversation (docs/media.md): for the turns of any conversation, bot or not, the
// local images and videos each turn mentioned or produced, read from the session log through the
// official history service (sessionQuery.readSession), and the bytes of each one by opaque id, with
// byte ranges (Safari on iPhone plays <video> only from a server that answers them). The Host part
// owns detection: the interface asks for turns' lists and never sends a path.
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { json } from '../shared/http.js'
import { sniffImage } from './appearance.js'
import { textOf } from './said.js'

export const name = 'media'
export const inject = ['sessionQuery']

/** Extensions that name an image or a video; the real type always comes from the file's bytes. */
const MEDIA_EXT = 'png|jpe?g|gif|webp|avif|mp4|m4v|webm|mov'
/** At most this many files shown per turn; the rest are counted in `more`. */
export const MAX_PER_TURN = 12
/** At most this many references examined per turn; past it, `truncated` says some were not. */
export const MAX_EXAMINED = 60
/** Files examined at the same time: a long tool listing must not exhaust open files. */
const BATCH = 8
/** At most this many turns per request. */
export const MAX_TURNS = 200
/** Size caps per kind: an image larger than this is not shown, nor a video. */
export const MAX_IMAGE_BYTES = 64 * 1024 * 1024
export const MAX_VIDEO_BYTES = 4 * 1024 * 1024 * 1024
/**
 * Bytes read from the file for each step of an answer. An answer longer than one step is a stream
 * of steps, and no file stays open between two of them: a paused player holds nothing.
 */
export const STEP_BYTES = 1024 * 1024
/** The Harness's default inline image cap (attachments.imageLimits.maxImageBytes) since 0.2.2-rc.1. */
export const DEFAULT_INLINE_BYTES = 50 * 1024 * 1024
/** A file a tool printed counts as made in the conversation when it changed at most this long before it began. */
const CLOCK_SLACK_MS = 2000
/** Registered ids kept in memory; an older id is asked for again through the list. */
const MAX_REGISTERED = 5000
/** Kept across Harness restarts by the browser; a changed file gets a new address. */
const CACHE = 'private, max-age=31536000, immutable'
/**
 * Messages delivered into the conversation whose text counts. `delivery`: what another bot or a
 * subagent reported (it names its results); `open-bots-cerebro` is the brain's task result in
 * conversations from before 0.3.0, kept so their media still shows. `tool`: a background job's
 * completion notice, which carries the job's output and may also list inputs, so it gets the tool rule.
 */
const DELIVERED = { 'agent-message': 'delivery', 'open-bots-cerebro': 'delivery', 'subagent-settled': 'delivery', 'tool-jobs': 'tool' }
/** ISO media brands of HEIF images, which browsers cannot draw (AVIF is told apart by its brands). */
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'miaf'])

// A path in running text starts at a drive letter, at `~` or at `/`, and ends at the first media
// extension followed by a boundary: space, end, quotes, closing brackets or punctuation, or a final
// period. The lazy middle allows spaces, which Windows folders often have, but it stops at any other
// extension followed by a separator (`relatorio.pdf, ...` ends a path that is not media) and at the
// start of another path or address, so one match never swallows the text up to the next path.
const PLAIN_PATH = new RegExp(
  String.raw`(?<![\w./\\~:])(?:[A-Za-z]:[\\/]|~[\\/]|/)(?:(?!\.[A-Za-z][A-Za-z0-9]{0,4}(?:[\s,;]|$)|\s(?:[A-Za-z]:[\\/]|~[\\/])|:\/\/)[^\n\r"'<>|*?\x60])*?\.(?:${MEDIA_EXT})(?=$|[\s"'<>)\]},;:!?]|\.(?:\s|$))`,
  'giu',
)
const FILE_URL = new RegExp(String.raw`file:\/\/[^\s"'<>\x60)]+?\.(?:${MEDIA_EXT})(?=$|[\s"'<>)\]},;:!?]|\.(?:\s|$))`, 'giu')
// A Markdown target is between `< >` or bare, and a bare one may hold balanced parentheses
// (`foto (1).png`). Models also write bare targets with spaces, which Markdown does not accept, so
// the Harness draws nothing; one that ends in a media extension is still read, for the strip.
const MD_SPACED_TARGET = String.raw`(?:[^()\n]|\([^()\n]*\))*?\.(?:${MEDIA_EXT})`
const MD_BARE_TARGET = String.raw`(?:[^()\s]|\([^()\s]*\))+`
const MARKDOWN = new RegExp(String.raw`(!?)\[[^\]\n]*\]\(\s*(<[^>\n]+>|${MD_SPACED_TARGET}|${MD_BARE_TARGET})(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)`, 'giu')
const ANGLE = /<([^<>\n]+)>/gu
const INLINE_CODE = /\x60([^\x60\n]+)\x60/gu
const HAS_MEDIA_EXT = new RegExp(String.raw`\.(?:${MEDIA_EXT})$`, 'iu')

/**
 * The media references in a text, in order and without repeats: Markdown images and links, paths
 * between `< >`, inside inline code, `file://` addresses and absolute paths on their own. Each one
 * says whether it came as a Markdown image (`embed: 'image'`), and only those three explicit forms
 * may be relative.
 */
export function findPaths(text) {
  const found = []
  const seen = new Set()
  const add = (raw, { embed = null, relative = false } = {}) => {
    const value = String(raw).trim()
    if (!value || !HAS_MEDIA_EXT.test(value) || /[\0-\x1f]/u.test(value)) return
    if (!relative && !isAbsoluteLike(value)) return
    if (seen.has(value)) return
    seen.add(value)
    found.push({ raw: value, embed })
  }
  let rest = String(text ?? '')
  // Markdown first, then removed from the text so the same path is not read twice.
  rest = rest.replace(MARKDOWN, (match, bang, target) => {
    const bracketed = target.startsWith('<')
    // A bare target with spaces is broken Markdown: not an image the Harness draws.
    const drawable = bracketed || !/\s/u.test(target)
    add(bracketed ? target.slice(1, -1) : target, { embed: !bang ? 'link' : drawable ? 'image' : null, relative: true })
    return ' '
  })
  rest = rest.replace(INLINE_CODE, (match, inner) => {
    add(inner, { relative: true })
    return ' '
  })
  rest = rest.replace(ANGLE, (match, inner) => {
    if (HAS_MEDIA_EXT.test(inner.trim())) {
      add(inner, { relative: true })
      return ' '
    }
    return match
  })
  rest = rest.replace(FILE_URL, (match) => {
    add(match)
    return ' '
  })
  for (const match of rest.matchAll(PLAIN_PATH)) add(match[0])
  return found
}

/** An absolute path on any system, a `~` path or a `file://` address. */
function isAbsoluteLike(value) {
  return /^(?:[A-Za-z]:[\\/]|~[\\/]|\/|file:\/\/)/u.test(value)
}

/** A Markdown image the Harness draws itself: an absolute path (drive letter or `/`), not `~` nor `file://`. */
const drawnInline = (raw) => /^(?:[A-Za-z]:[\\/]|\/(?!\/))/u.test(raw)

/**
 * The absolute path a reference points to, or undefined: `file://` becomes a path, `~` the home
 * folder, a relative path joins the turn's working directory. Network paths are refused, as for
 * the bot's photo (security rule 8).
 */
export function resolvePath(raw, cwd) {
  let value = String(raw ?? '').trim()
  if (!value) return undefined
  if (/^file:\/\//iu.test(value)) {
    try {
      value = fileURLToPath(value)
    } catch {
      return undefined
    }
  }
  if (/^[\\/]{2}/u.test(value)) return undefined
  if (/^~[\\/]/u.test(value)) value = path.join(os.homedir(), value.slice(2))
  if (/^[A-Za-z]:[\\/]/u.test(value) || path.isAbsolute(value)) return path.normalize(value)
  if (!cwd) return undefined
  return path.resolve(cwd, value)
}

/**
 * Where a reference may point: the path as written and, when it has percent escapes
 * (`meu%20clipe.mp4`), the decoded one too, which the Harness's own links also accept.
 */
function candidates(raw, cwd) {
  const out = []
  const plain = resolvePath(raw, cwd)
  if (plain) out.push(plain)
  if (/%[0-9a-f]{2}/iu.test(raw) && !/^file:/iu.test(raw)) {
    try {
      const decoded = resolvePath(decodeURI(raw), cwd)
      if (decoded && !out.includes(decoded)) out.push(decoded)
    } catch {
      // A malformed escape: only the path as written.
    }
  }
  return out
}

/**
 * The real type of a file from its first bytes: a raster image (PNG, JPEG, GIF, WebP, AVIF) or a
 * video (MP4, QuickTime, WebM). Anything else is refused, SVG included: it can carry scripts, and
 * one opened at the media route would run on the app's origin. HEIF/HEIC is refused too: browsers
 * cannot draw it. An AVIF may declare `mif1` as its major brand and `avif` among the compatible
 * ones, so all the brands of the `ftyp` box are read.
 */
export function sniffMedia(bytes) {
  const image = sniffImage(bytes)
  if (image) return { kind: 'image', mime: image }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return { kind: 'video', mime: 'video/webm' }
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(4, 8)) === 'ftyp') {
    const major = String.fromCharCode(...bytes.subarray(8, 12))
    const boxEnd = Math.min(bytes.length, Math.max(16, ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0))
    const brands = [major]
    for (let at = 16; at + 4 <= boxEnd; at += 4) brands.push(String.fromCharCode(...bytes.subarray(at, at + 4)))
    if (brands.includes('avif') || brands.includes('avis')) return { kind: 'image', mime: 'image/avif' }
    if (HEIF_BRANDS.has(major)) return undefined
    if (major === 'qt  ') return { kind: 'video', mime: 'video/quicktime' }
    return { kind: 'video', mime: 'video/mp4' }
  }
  return undefined
}

/** The working directory a runtime-context block of the log declares, or undefined. */
function declaredCwd(event) {
  const source = event?.data?.source ?? event?.data?.message?.source
  if (source?.kind !== 'runtime-context') return undefined
  const section = (source.sections ?? []).find((item) => item?.name === 'working-directory:current')
  const match = /Current working directory: ("(?:[^"\\]|\\.)*")/u.exec(section?.text ?? textOf(event.data?.message ?? event.data))
  if (!match) return undefined
  try {
    return JSON.parse(match[1])
  } catch {
    return undefined
  }
}

/**
 * Every turn of a log in one pass: for each turn number, its working directory, when it began and
 * each mention with where it came from (`text` the reply, `present` a delivered file, `tool` a tool
 * result or a background job notice, `delivery` a message from another bot or a subagent, or an
 * old brain result). Also when the conversation began. The person's own lines and the Harness's context
 * blocks do not count.
 */
export function collectTurns(events, { cwd: fallbackCwd, createdAt } = {}) {
  let cwd = fallbackCwd
  let sessionStartedAt = createdAt
  let entry
  const turns = new Map()
  const push = (list, from) => {
    for (const item of list) entry.refs.push({ ...item, from })
  }
  for (const event of events ?? []) {
    const data = event?.data
    if (event?.type === 'session') {
      if (typeof event.cwd === 'string') cwd ??= event.cwd
      if (typeof event.createdAt === 'number') sessionStartedAt ??= event.createdAt
      continue
    }
    if (event?.type === 'turn/start') {
      sessionStartedAt ??= event.time
      entry = turns.get(data?.turn) ?? { cwd, startedAt: event.time, refs: [] }
      turns.set(data?.turn, entry)
      continue
    }
    const declared = declaredCwd(event)
    if (declared) {
      cwd = declared
      if (entry) entry.cwd = declared
    }
    if (!entry) continue
    if (event.type === 'assistant/message') push(findPaths(textOf(data?.message)), 'text')
    else if (event.type === 'tool/result' && !data?.message?.isError) push(findPaths(textOf(data?.message)), 'tool')
    else if (event.type === 'deliverables/presented') push((data?.files ?? []).filter((file) => typeof file?.path === 'string').map((file) => ({ raw: file.path, embed: null })), 'present')
    else if (event.type === 'user/message') {
      const from = DELIVERED[(data?.source ?? data?.message?.source)?.kind]
      if (from) push(findPaths(textOf(data?.message ?? data)), from)
    } else if (event.type === 'turn/end') entry = undefined
  }
  return { sessionStartedAt, turns, cwd }
}

/** One turn of the log (see collectTurns): its folder, its start, the conversation's start and the mentions. */
export function turnReferences(events, turn, options) {
  const { sessionStartedAt, turns, cwd } = collectTurns(events, options)
  const entry = turns.get(turn)
  return { cwd: entry?.cwd ?? cwd, startedAt: entry?.startedAt, sessionStartedAt, refs: entry?.refs ?? [] }
}

/**
 * The byte range of a request, `null` with no usable header, or 'unsatisfiable'. One range only.
 * An open end goes to the end of the file, never to a shorter piece: on a scheme that is not HTTP
 * (the Harness Desktop window), Chromium does not read `content-range` and takes the end of the
 * answer for the end of the file, so a video answered in pieces stopped at the first one (seen on
 * 2026-11-25, Desktop 0.2.2-rc.1).
 */
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(String(header ?? '').trim())
  if (!match || (match[1] === '' && match[2] === '')) return null
  if (size === 0) return 'unsatisfiable'
  let start
  let end
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
    if (start >= size || end < start) return 'unsatisfiable'
  }
  return { start, end }
}

/** What changes when a file changes: size, and modification and change times in nanoseconds. */
const versionOf = (info) => `${info.size.toString(36)}-${info.mtimeNs.toString(36)}-${info.ctimeNs.toString(36)}`

/**
 * Reads up to `length` bytes from `offset`, opening and closing the file. With a `version`, gives
 * undefined when the file is no longer that one.
 */
async function readPart(file, offset, length, version) {
  const handle = await fs.open(file, 'r')
  try {
    if (version !== undefined && versionOf(await handle.stat({ bigint: true })) !== version) return undefined
    const buffer = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const { bytesRead } = await handle.read(buffer, read, length - read, offset + read)
      if (bytesRead === 0) break
      read += bytesRead
    }
    return buffer.subarray(0, read)
  } finally {
    await handle.close()
  }
}

/**
 * The body of an answer longer than one step: `length` bytes from `start`, whose first step is
 * already read. Each later step is read when the receiver asks for it, and checks the file is
 * still the listed version; a file that changed or ended early fails the stream, never pads it.
 */
function streamPart(file, version, first, start, length) {
  const end = start + length
  let offset = start + first.length
  return new ReadableStream({
    start(controller) {
      controller.enqueue(first)
    },
    async pull(controller) {
      const want = Math.min(STEP_BYTES, end - offset)
      const step = await readPart(file, offset, want, version).catch(() => undefined)
      if (!step || step.length !== want) return controller.error(new Error('o arquivo mudou durante a leitura'))
      offset += want
      controller.enqueue(step)
      if (offset >= end) controller.close()
      return undefined
    },
  })
}

/**
 * A regular file of a known media type within its kind's cap, or undefined. The version changes
 * when the file changes: size, and modification and change times in nanoseconds, so a same-size
 * rewrite within one millisecond still gets a new address.
 */
async function inspect(file) {
  let info
  try {
    info = await fs.stat(file, { bigint: true })
  } catch {
    return undefined
  }
  const size = Number(info.size)
  if (!info.isFile() || size === 0) return undefined
  const type = sniffMedia(await readPart(file, 0, 64).catch(() => Buffer.alloc(0)))
  if (!type) return undefined
  if (size > (type.kind === 'image' ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES)) return undefined
  return { ...type, size, mtimeMs: Number(info.mtimeMs), version: versionOf(info) }
}

/** The first candidate path that is a media file, with its details. */
async function inspectFirst(paths) {
  for (const file of paths) {
    const info = await inspect(file)
    if (info) return { file, info }
  }
  return undefined
}

/**
 * The media service, for any conversation (bot or not, the maintainer's choice on 2026-11-09):
 * `listTurns(sessionId, turns)` gives each turn's files, reading the log once; `list(sessionId,
 * turn)` gives one turn's; and `serve(request)` answers the file route. `readSession(sessionId)` is
 * the official history read; `inlineBytes()` the Harness's inline image cap.
 */
export function createMedia({ readSession, inlineBytes = () => DEFAULT_INLINE_BYTES, filePath = '/api/open-bots/media/file' }) {
  const registry = new Map()
  const register = (id, entry) => {
    registry.delete(id)
    registry.set(id, entry)
    if (registry.size > MAX_REGISTERED) registry.delete(registry.keys().next().value)
  }

  /** One turn's items from the parsed log. */
  async function turnItems(sessionId, turn, collected) {
    const entry = collected.turns.get(turn)
    const cwd = entry?.cwd ?? collected.cwd
    const since = collected.sessionStartedAt ?? entry?.startedAt
    const refs = entry?.refs ?? []
    const presented = new Set(refs.filter((ref) => ref.from === 'present').flatMap((ref) => candidates(ref.raw, cwd)))
    // The same file mentioned twice: the strongest source wins, and any absolute embed counts.
    const byPath = new Map()
    for (const ref of refs) {
      const paths = candidates(ref.raw, cwd)
      if (paths.length === 0) continue
      const absoluteEmbed = ref.embed === 'image' && drawnInline(ref.raw)
      const known = byPath.get(paths[0])
      if (known) {
        known.absoluteEmbed ||= absoluteEmbed
        if (known.from === 'tool' && ref.from !== 'tool') known.from = ref.from
        continue
      }
      byPath.set(paths[0], { paths, from: ref.from, absoluteEmbed })
    }
    const queue = [...byPath.values()]
    const examined = queue.slice(0, MAX_EXAMINED)
    const accepted = []
    for (let at = 0; at < examined.length; at += BATCH) {
      const batch = await Promise.all(
        examined.slice(at, at + BATCH).map(async (ref) => {
          const found = await inspectFirst(ref.paths)
          if (!found) return undefined
          // From a tool or a job notice, only what the conversation delivered or wrote: a listed or read
          // file that existed before the conversation began is an input.
          if (ref.from === 'tool' && !ref.paths.some((file) => presented.has(file)) && !(since && found.info.mtimeMs >= since - CLOCK_SLACK_MS)) return undefined
          return { ref, ...found }
        }),
      )
      accepted.push(...batch.filter(Boolean))
    }
    const limit = inlineBytes() ?? DEFAULT_INLINE_BYTES
    const items = accepted.slice(0, MAX_PER_TURN).map(({ ref, file, info }) => {
      const id = createHash('sha256').update(`${sessionId}\0${file}`).digest('hex').slice(0, 24)
      register(id, { sessionId, file, version: info.version, mime: info.mime })
      return {
        id,
        kind: info.kind,
        mime: info.mime,
        name: path.basename(file),
        path: file,
        size: info.size,
        from: ref.from,
        // The Harness draws a Markdown image with an absolute path within its cap: no repeat in the strip.
        rendersInline: info.kind === 'image' && ref.absoluteEmbed && info.size <= limit,
        url: `${filePath}?id=${id}&v=${info.version}`,
      }
    })
    return { turn, items, more: accepted.length - items.length, truncated: queue.length > examined.length }
  }

  async function listTurns(sessionId, turns) {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('falta a conversa (session)')
    const wanted = [...new Set(turns)]
    if (wanted.length === 0 || wanted.length > MAX_TURNS) throw new Error(`peça de 1 a ${MAX_TURNS} turnos`)
    if (!wanted.every((turn) => Number.isSafeInteger(turn) && turn >= 1)) throw new Error('o turno precisa ser um número inteiro positivo')
    const session = await readSession(sessionId)
    const collected = collectTurns(session?.events ?? [], { cwd: session?.cwd ?? session?.header?.cwd, createdAt: session?.createdAt ?? session?.header?.createdAt })
    const out = []
    // One turn after another, so the files examined at once stay within one batch.
    for (const turn of wanted) out.push(await turnItems(sessionId, turn, collected))
    return out
  }

  async function list(sessionId, turn) {
    return (await listTurns(sessionId, [turn]))[0]
  }

  async function serve(request) {
    const params = new URL(request.url, 'http://local').searchParams
    const entry = registry.get(params.get('id') ?? '')
    if (!entry) return json({ error: 'arquivo desconhecido: peça a lista do turno de novo' }, 404)
    const changed = () => json({ error: 'o arquivo mudou ou não existe mais: peça a lista do turno de novo' }, 404)
    const info = await inspect(entry.file)
    if (!info || info.version !== entry.version || info.mime !== entry.mime) return changed()
    if (params.get('v') !== info.version) return json({ error: 'versão do arquivo desatualizada' }, 404)
    const headers = {
      'content-type': info.mime,
      'accept-ranges': 'bytes',
      'cache-control': CACHE,
      'x-content-type-options': 'nosniff',
      'content-disposition': 'inline',
    }
    const range = parseRange(request.headers.get('range'), info.size)
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${info.size}` } })
    const head = request.method === 'HEAD'
    const start = range ? range.start : 0
    const length = range ? range.end - range.start + 1 : info.size
    headers['content-length'] = String(length)
    if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${info.size}`
    if (head) return new Response(null, { status: range ? 206 : 200, headers })
    // The first step is read before answering: a file that changed, shrank or vanished since the
    // check is refused, instead of a short body under a longer length.
    const want = Math.min(length, STEP_BYTES)
    const first = await readPart(entry.file, start, want, info.version).catch(() => undefined)
    if (!first || first.length !== want) return changed()
    return new Response(want === length ? first : streamPart(entry.file, info.version, first, start, length), { status: range ? 206 : 200, headers })
  }

  return { list, listTurns, serve }
}

export function apply(ctx, config, shared) {
  ctx.effect(() => {
    const media = createMedia({
      readSession: (sessionId) => ctx.sessionQuery.readSession(sessionId),
      // Optional: the attachments service is not needed for the strip, only for its inline cap.
      inlineBytes: () => ctx.get?.('attachments')?.imageLimits?.maxImageBytes,
    })
    shared.media = media
    return () => {
      if (shared.media === media) shared.media = undefined
    }
  }, 'dsh-open-bots: mídia na conversa')
}
