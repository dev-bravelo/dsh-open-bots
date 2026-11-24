// Appearance and photo: validation, allowed and refused sources, chat image, thumbnail
// through the attachments service, and undo.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { LARGE_MAX_BYTES, PHOTO_MAX_BYTES, appearancePatch, createPhotos, largePhoto, lastChatImage, parseAppearance, photosDir, sniffImage } from '../../src/host/appearance.js'
import { createFiles } from '../../src/host/files.js'
import { createIdentity } from '../../src/host/identity.js'
import * as roster from '../../src/host/roster.js'
import * as tools from '../../src/host/tools.js'
import { harness, settle, sharedFor } from '../fakes.mjs'

const roots = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))
const tmp = () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'open-bots-appearance-'))
  roots.push(root)
  return root
}

// A real 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

/** Fake attachments service: saves and "shrinks" by returning small WebP bytes. */
function fakeAttachments({ largeFails = false } = {}) {
  const saved = []
  const targets = []
  return {
    saved,
    targets,
    async saveImage(input) {
      saved.push(input)
      return { attachmentId: 'sha256:x', mediaType: input.mediaType, width: 1024, height: 512, bytes: input.data.byteLength, name: input.name }
    },
    async readImageRequest(ref, target) {
      targets.push(target)
      if (largeFails && target.maxBytes === LARGE_MAX_BYTES) throw new Error('codificador recusou')
      this.lastTarget = target
      return { data: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), mediaType: 'image/webp', width: target.width, height: target.height }
    },
  }
}

test('recognizes PNG, JPEG, WebP and GIF by their bytes, and nothing else', () => {
  assert.equal(sniffImage(PNG), 'image/png')
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(sniffImage(Buffer.from('GIF89a')), 'image/gif')
  assert.equal(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp')
  assert.equal(sniffImage(Buffer.from('%PDF-1.7')), undefined)
})

test('a stored appearance is completed and what does not fit is discarded', () => {
  assert.deepEqual(parseAppearance(undefined), { shape: 'circulo', color: '', emoji: '', photo: '' })
  assert.deepEqual(parseAppearance({ shape: 'triangulo', color: '#ABCDEF', emoji: '🦊', photo: '../../x.png', futuro: 1 }), {
    shape: 'circulo',
    color: '#abcdef',
    emoji: '🦊',
    photo: '',
    futuro: 1,
  })
  assert.deepEqual(parseAppearance('estragada'), { shape: 'circulo', color: '', emoji: '', photo: '' })
  assert.throws(() => appearancePatch({ forma: 'triangulo' }), /A forma é/)
  assert.throws(() => appearancePatch({ cor: 'azul' }), /#rrggbb/)
  assert.deepEqual(appearancePatch({ forma: 'quadrado', cor: '#00FF00', emoji: ' 🐱 ' }), { shape: 'quadrado', color: '#00ff00', emoji: '🐱' })
})

test('photo: refuses a link, a network path, a relative path, a missing file and what is not an image', async () => {
  const root = tmp()
  const photos = createPhotos({ root, attachments: fakeAttachments(), files: createFiles() })
  await assert.rejects(photos.save('b1', { foto: 'https://exemplo.com/a.png' }), /não pode vir de um link/)
  await assert.rejects(photos.save('b1', { foto: '\\\\servidor\\fotos\\a.png' }), /caminho de rede/)
  await assert.rejects(photos.save('b1', { foto: '//servidor/fotos/a.png' }), /caminho de rede/)
  await assert.rejects(photos.save('b1', { foto: 'fotos/a.png' }), /caminho completo/)
  await assert.rejects(photos.save('b1', { foto: path.join(root, 'nao-existe.png') }), /Não achei o arquivo/)
  const pdf = path.join(root, 'doc.pdf')
  writeFileSync(pdf, '%PDF-1.7')
  await assert.rejects(photos.save('b1', { foto: pdf }), /PNG, JPEG, WebP ou GIF/)
  await assert.rejects(photos.save('b1', { foto: 'data:text/plain;base64,aGk=' }), /imagem em base64/)
  await assert.rejects(photos.save('b1', { foto: 'conversa', agent: { session: { snapshotEvents: () => [] } } }), /Não achei imagem nesta conversa/)
})

test('photo from a file and from a data URL: thumbnail up to 256 px and 120 KB, saved with a version in the name', async () => {
  const root = tmp()
  const attachments = fakeAttachments()
  const photos = createPhotos({ root, attachments, files: createFiles() })
  const file = path.join(root, 'eu.png')
  writeFileSync(file, PNG)
  const name = await photos.save('b1', { foto: file })
  assert.match(name, /^foto-[a-z0-9]+\.webp$/)
  assert.ok(existsSync(path.join(photosDir(root, 'b1'), name)))
  // The byte limit goes under both names: maxBytes up to Harness 0.2.2, maxImageBytes and imageTargetBytes from 0.2.3 on.
  assert.deepEqual(attachments.lastTarget, { width: 256, height: 128, maxBytes: PHOTO_MAX_BYTES, maxImageBytes: PHOTO_MAX_BYTES, imageTargetBytes: PHOTO_MAX_BYTES })
  assert.equal(attachments.saved[0].mediaType, 'image/png')
  assert.equal(attachments.saved[0].name, 'eu.png')
  const fromDataUrl = await photos.save('b1', { foto: `data:image/png;base64,${PNG.toString('base64')}` })
  assert.match(fromDataUrl, /^foto-[a-z0-9]+\.webp$/)
})

test('the large photo: the Harness copy at its normalized size, next to the thumbnail; a failure never blocks the photo', async () => {
  const root = tmp()
  const attachments = fakeAttachments()
  const photos = createPhotos({ root, attachments, files: createFiles() })
  const file = path.join(root, 'eu.png')
  writeFileSync(file, PNG)
  const name = await photos.save('b1', { foto: file })
  // Asked at the size of the normalized copy, the Harness gives it back as it is.
  assert.deepEqual(attachments.targets[0], { width: 1024, height: 512, maxBytes: LARGE_MAX_BYTES, maxImageBytes: LARGE_MAX_BYTES, imageTargetBytes: LARGE_MAX_BYTES })
  const large = name.replace(/\.webp$/, '-grande.webp')
  assert.ok(existsSync(path.join(photosDir(root, 'b1'), large)))
  assert.equal(largePhoto(root, 'b1', name), large)
  // A photo from before the large version, no photo, or a strange name: none.
  assert.equal(largePhoto(root, 'b1', 'foto-antiga.webp'), '')
  assert.equal(largePhoto(root, 'b1', ''), '')
  assert.equal(largePhoto(root, 'b1', '../x-grande.webp'), '')
  // The encoder refuses the large one: the thumbnail is saved all the same.
  const refusing = createPhotos({ root, attachments: fakeAttachments({ largeFails: true }), files: createFiles() })
  const only = await refusing.save('b2', { foto: file })
  assert.ok(existsSync(path.join(photosDir(root, 'b2'), only)))
  assert.equal(largePhoto(root, 'b2', only), '')
})

test('chat image: the most recent one the user sent', () => {
  const ref = (id) => ({ attachmentId: id, mediaType: 'image/png', width: 10, height: 10 })
  const agent = {
    session: {
      snapshotEvents: () => [
        { type: 'user/message', data: { content: [{ type: 'image', attachment: ref('a') }] } },
        { type: 'user/message', data: { content: [{ type: 'text', text: 'oi' }, { type: 'image', attachment: ref('b') }] } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } },
      ],
    },
  }
  assert.equal(lastChatImage(agent).attachmentId, 'b')
})

test('bot_appearance changes shape, color, emoji and photo, and undo restores the previous photo', async () => {
  const home = tmp()
  const h = harness()
  const shared = sharedFor()
  shared.files = createFiles()
  shared.identity = createIdentity({ root: home, files: shared.files, shared })
  shared.photos = createPhotos({ root: home, attachments: fakeAttachments(), files: shared.files })
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const leader = shared.roster.leader()
  const exec = { agent: { id: leader.sessionId, session: { snapshotEvents: () => [] } } }
  const tool = tools.botAppearance(shared)
  assert.match(await tool.execute({ forma: 'quadrado', cor: '#3A7BD5', emoji: '🦊' }, exec), /Aparência atualizada \(shape, color, emoji\)/)
  const file = path.join(home, 'eu.png')
  writeFileSync(file, PNG)
  await tool.execute({ foto: file }, exec)
  const first = shared.roster.get(leader.id).appearance.photo
  await tool.execute({ foto: file }, exec)
  const second = shared.roster.get(leader.id).appearance.photo
  assert.notEqual(first, second)
  assert.ok(existsSync(path.join(photosDir(home, leader.id), first)), 'the previous photo stays saved')
  assert.equal(await tools.botUndo(shared).execute({}, exec), 'Desfeito: a aparência voltou a ser como era antes da última mudança.')
  assert.equal(shared.roster.get(leader.id).appearance.photo, first)
  assert.equal(await tool.execute({ forma: 'quadrado' }, exec), 'Nada mudou: já era assim.')
  await assert.rejects(tool.execute({}, exec), /Diga o que mudar/)
  assert.match(await tool.execute({ foto: 'nenhuma' }, exec), /photo/)
  assert.equal(shared.roster.get(leader.id).appearance.photo, '')
  shared.photos = undefined
  await assert.rejects(tool.execute({ foto: file }, exec), /fotos estão indisponíveis/)
  h.dispose()
})

test('the photo file is what the attachments service returned', async () => {
  const root = tmp()
  const photos = createPhotos({ root, attachments: fakeAttachments(), files: createFiles() })
  const file = path.join(root, 'eu.png')
  writeFileSync(file, PNG)
  const name = await photos.save('b9', { foto: file })
  assert.deepEqual([...readFileSync(path.join(photosDir(root, 'b9'), name))].slice(0, 4), [0x52, 0x49, 0x46, 0x46])
})
