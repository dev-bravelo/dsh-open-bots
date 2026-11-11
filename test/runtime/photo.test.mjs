// The photo thumbnail comes from the real Harness attachments service (dsh-attachment-local,
// with its own encoder): a large image becomes at most 256 px and 120 KB, with no image library
// in the plugin.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LARGE_MAX_BYTES, PHOTO_MAX_BYTES, createPhotos, largePhoto, photosDir, sniffImage } from '../../src/host/appearance.js'
import { createFiles } from '../../src/host/files.js'
import { harnessPlugin } from './harness.mjs'

const root = mkdtempSync(path.join(os.tmpdir(), 'open-bots-photo-'))
after(() => rmSync(root, { recursive: true, force: true }))

/** Uncompressed color PNG, generated right here (the plugin ships no sample image). */
async function bigPng(width, height) {
  const { deflateSync, crc32 } = await import('node:zlib')
  const row = Buffer.alloc(1 + width * 3)
  const raw = Buffer.concat(
    Array.from({ length: height }, (_, y) => {
      const line = Buffer.from(row)
      for (let x = 0; x < width; x++) line.set([(x * 7) % 256, (y * 5) % 256, (x + y) % 256], 1 + x * 3)
      return line
    }),
  )
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

test('a large photo becomes a thumbnail through the Harness attachments service', async (t) => {
  const ctx = new Context()
  let attachments
  try {
    await ctx.plugin(await harnessPlugin('dsh-attachment-local'), { dshHome: path.join(root, 'dsh') })
    attachments = ctx.get('attachments')
  } catch (error) {
    t.skip(`attachments service unavailable in this separately installed Harness: ${error.message}`)
    return
  }
  if (!attachments) {
    t.skip('attachments service did not mount in this separately installed Harness')
    return
  }
  const source = path.join(root, 'grande.png')
  writeFileSync(source, await bigPng(1200, 800))
  const photos = createPhotos({ root, attachments, files: createFiles() })
  const name = await photos.save('b1', { foto: source })
  const bytes = readFileSync(path.join(photosDir(root, 'b1'), name))
  assert.ok(bytes.length <= PHOTO_MAX_BYTES, `${bytes.length} bytes`)
  assert.ok(['image/jpeg', 'image/webp'].includes(sniffImage(bytes)))
  // The large one is the Harness's normalized copy, given back as it is: an original that already fits
  // its limits (here an 8-bit PNG of 1200 x 800) is kept byte for byte, with no new compression.
  const large = largePhoto(root, 'b1', name)
  assert.ok(large, 'the large photo was saved next to the thumbnail')
  const largeBytes = readFileSync(path.join(photosDir(root, 'b1'), large))
  assert.equal(sniffImage(largeBytes), 'image/png')
  assert.ok(largeBytes.equals(readFileSync(source)), 'the original, unchanged')
  assert.ok(largeBytes.length > bytes.length && largeBytes.length <= LARGE_MAX_BYTES, `${largeBytes.length} bytes`)
  await ctx.fiber.dispose()
})
