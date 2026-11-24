// Bot appearance: shape, color, emoji and photo. The photo comes from a local file, a data URL
// or the most recent image the user sent in the conversation, never from a link or a network
// path. The Harness itself stores and shrinks the image (dsh-attachment-local, with its own
// encoder): saveImage normalizes, and readImageRequest makes the thumbnail within the size
// limit, with no image library in the plugin. The thumbnail lives in bots/<id>/fotos/, with the
// version in the name; earlier ones stay there for undo. The UI reads the photo through the
// Harness's official /api/file route.
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { botPaths, dataRoot } from '../shared/paths.js'

export const name = 'appearance'
export const inject = ['attachments']

export const SHAPES = ['circulo', 'quadrado', 'arredondado']
export const PHOTO_EDGE = 256
export const PHOTO_MAX_BYTES = 120 * 1024
/**
 * The large photo for the voice screen: the copy the Harness normalizes on saving (up to 2048 × 2048
 * px, quality 85, at most 4 MB in 0.2.2-rc.1), kept as it is.
 */
export const LARGE_MAX_BYTES = 4 * 1024 * 1024
/** Read limit for a source file; the Harness accepts up to 20 MiB per image. */
export const SOURCE_MAX_BYTES = 20 * 1024 * 1024

/**
 * The byte limit of an image request, under both names the attachments service has had: `maxBytes` up to
 * Harness 0.2.2, and `maxImageBytes` with the required `imageTargetBytes` from 0.2.3-alpha.2 on, which
 * refuses a request without them. Each version reads its own and ignores the other.
 */
const byteLimit = (bytes) => ({ maxBytes: bytes, maxImageBytes: bytes, imageTargetBytes: bytes })

const EXTENSION = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' }

/** Image type from the first bytes (PNG, JPEG, WebP or GIF), or undefined. */
export function sniffImage(bytes) {
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif'
  if (b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') return 'image/webp'
  return undefined
}

/**
 * Validates and completes the stored appearance. Fields this version does not know pass through
 * intact, and a corrupted appearance goes back to the default: it must not keep the whole
 * roster from opening.
 */
export function parseAppearance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { shape: 'circulo', color: '', emoji: '', photo: '' }
  const out = { ...value }
  out.shape = SHAPES.includes(value.shape) ? value.shape : 'circulo'
  out.color = typeof value.color === 'string' && /^#[0-9a-f]{6}$/i.test(value.color) ? value.color.toLowerCase() : ''
  out.emoji = typeof value.emoji === 'string' ? [...value.emoji.trim()].slice(0, 8).join('') : ''
  out.photo = typeof value.photo === 'string' && /^foto-[a-z0-9]+\.(webp|jpg|png|gif)$/.test(value.photo) ? value.photo : ''
  return out
}

/** Changes requested by the bot or the UI, with a clear refusal of whatever does not fit. */
export function appearancePatch({ forma, cor, emoji }) {
  const patch = {}
  if (forma !== undefined) {
    if (!SHAPES.includes(forma)) throw new Error(`A forma é ${SHAPES.map((shape) => `"${shape}"`).join(', ')}.`)
    patch.shape = forma
  }
  if (cor !== undefined) {
    if (cor !== '' && !/^#[0-9a-f]{6}$/i.test(cor)) throw new Error('A cor vai no formato #rrggbb, como #3a7bd5.')
    patch.color = cor.toLowerCase()
  }
  if (emoji !== undefined) patch.emoji = [...String(emoji).trim()].slice(0, 8).join('')
  return patch
}

/** Allowed local path: absolute and not on a network share. */
function localFile(file) {
  const value = String(file).trim()
  if (/^(\\\\|\/\/)/.test(value)) throw new Error('A foto não pode vir de um caminho de rede. Copie o arquivo para o computador antes.')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) throw new Error('A foto não pode vir de um link. Baixe a imagem e mande o arquivo, ou mande a foto na conversa.')
  if (!path.isAbsolute(value)) throw new Error('Mande o caminho completo do arquivo da foto.')
  let stat
  try {
    stat = statSync(value)
  } catch {
    throw new Error('Não achei o arquivo da foto.')
  }
  if (!stat.isFile()) throw new Error('O caminho da foto não é um arquivo.')
  if (stat.size > SOURCE_MAX_BYTES) throw new Error('A foto passa de 20 MB. Mande uma menor.')
  return value
}

/** The most recent image the user sent in this conversation, as an attachment reference. */
export function lastChatImage(agent) {
  const events = agent?.session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const parts = events[i]?.data?.content ?? events[i]?.data?.message?.content ?? []
    if (!Array.isArray(parts)) continue
    for (let j = parts.length - 1; j >= 0; j--) if (parts[j]?.type === 'image' && parts[j].attachment) return parts[j].attachment
  }
  return undefined
}

export function createPhotos({ root, attachments, files }) {
  async function sourceRef({ foto, agent }) {
    const value = String(foto ?? '').trim()
    if (!value || value === 'conversa') {
      const ref = lastChatImage(agent)
      if (!ref) throw new Error('Não achei imagem nesta conversa. Se o modelo deste bot não aceita imagem, troque a foto pelo painel ou mande o caminho completo do arquivo.')
      return ref
    }
    let data
    let label = 'foto'
    if (value.startsWith('data:')) {
      const match = /^data:image\/[a-z+.-]+;base64,([a-z0-9+/=\s]+)$/i.exec(value)
      if (!match) throw new Error('O data URL precisa ser uma imagem em base64.')
      data = Buffer.from(match[1].replace(/\s/g, ''), 'base64')
      if (data.length > SOURCE_MAX_BYTES) throw new Error('A foto passa de 20 MB. Mande uma menor.')
    } else {
      const file = localFile(value)
      data = readFileSync(file)
      label = path.basename(file)
    }
    const mediaType = sniffImage(data)
    if (!mediaType) throw new Error('A foto precisa ser PNG, JPEG, WebP ou GIF.')
    return attachments.saveImage({ data: new Uint8Array(data), mediaType, name: label })
  }

  return {
    /**
     * Makes the photo thumbnail and stores it in bots/<id>/fotos/foto-<version>.<ext>, with the large
     * version next to it (largeName). Returns the thumbnail's file name, which goes in the roster.
     */
    async save(botId, { foto, agent }) {
      const ref = await sourceRef({ foto, agent })
      const stem = `foto-${Date.now().toString(36)}${randomUUID().slice(0, 4)}`
      // The large one first, at the normalized size, so the Harness gives its copy back unchanged. A
      // failure here never blocks the photo: the voice screen falls back to the thumbnail.
      try {
        const large = await attachments.readImageRequest(ref, { width: ref.width ?? 2048, height: ref.height ?? 2048, ...byteLimit(LARGE_MAX_BYTES) })
        const largeExt = EXTENSION[large.mediaType]
        if (largeExt && large.data.byteLength <= LARGE_MAX_BYTES) await files.write(path.join(photosDir(root, botId), `${stem}-grande.${largeExt}`), large.data)
      } catch {}
      const scale = Math.min(1, PHOTO_EDGE / Math.max(ref.width ?? PHOTO_EDGE, ref.height ?? PHOTO_EDGE))
      const target = {
        width: Math.max(1, Math.round((ref.width ?? PHOTO_EDGE) * scale)),
        height: Math.max(1, Math.round((ref.height ?? PHOTO_EDGE) * scale)),
        ...byteLimit(PHOTO_MAX_BYTES),
      }
      const version = await attachments.readImageRequest(ref, target)
      if (version.data.byteLength > PHOTO_MAX_BYTES) throw new Error('Não consegui deixar a foto pequena o bastante. Tente outra imagem.')
      const ext = EXTENSION[version.mediaType]
      if (!ext) throw new Error('O Harness devolveu um tipo de imagem inesperado.')
      const file = `${stem}.${ext}`
      // Atomic write by the Harness, like every plugin file.
      await files.write(path.join(photosDir(root, botId), file), version.data)
      return file
    },
  }
}

export const photosDir = (root, botId) => path.join(botPaths(root, botId).dir, 'fotos')

/**
 * The large version of a stored photo, when it exists: a photo saved before 2026-11-11 has only the
 * thumbnail. The roster keeps only the thumbnail's name, so undo brings the large one back with it.
 */
export function largePhoto(root, botId, photo) {
  const stem = /^(foto-[a-z0-9]+)\.(webp|jpg|png|gif)$/.exec(photo ?? '')?.[1]
  if (!stem) return ''
  for (const ext of ['jpg', 'webp', 'png']) {
    const file = `${stem}-grande.${ext}`
    try {
      if (statSync(path.join(photosDir(root, botId), file)).isFile()) return file
    } catch {}
  }
  return ''
}

export function apply(ctx, config, shared) {
  const photos = createPhotos({ root: dataRoot(config), attachments: ctx.attachments, files: shared.files })
  shared.photos = photos
  ctx.effect(
    () => () => {
      if (shared.photos === photos) shared.photos = undefined
    },
    'dsh-open-bots: fotos dos bots',
  )
}
