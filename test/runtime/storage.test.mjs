// The roster saves and rereads in the real Harness storage (a domain over the JSON backend),
// with its own validator in place of zod. If a new Harness version starts asking more of the
// schema than parse and safeParse, this test breaks before use.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { DOMAIN, parseBot } from '../../src/host/storage.js'
import { harnessPlugin } from './harness.mjs'

const root = mkdtempSync(path.join(os.tmpdir(), 'open-bots-storage-'))
after(() => rmSync(root, { recursive: true, force: true }))

async function storage() {
  const ctx = new Context()
  await ctx.plugin(await harnessPlugin('dsh-storage'))
  await ctx.plugin(await harnessPlugin('dsh-storage-json'), { root })
  await ctx.plugin(await harnessPlugin('dsh-storage-domain'), { backend: 'json' })
  return ctx
}

test('saves, closes and rereads the roster, keeping fields from future versions', async () => {
  const bot = parseBot({ id: 'b1', name: 'Ana', leader: true, createdAt: '2026-10-31T00:00:00.000Z', futuro: { x: 1 } })

  const first = await storage()
  const domain = await first.storageDomain.open(DOMAIN)
  assert.deepEqual(domain.global.get(), { leaderCreated: false })
  await domain.table('bots').put(bot.id, bot)
  await domain.global.set({ leaderCreated: true })
  await domain.close()
  await first.fiber.dispose()

  const second = await storage()
  const reopened = await second.storageDomain.open(DOMAIN)
  assert.deepEqual(reopened.table('bots').get('b1'), bot)
  assert.deepEqual(reopened.global.get(), { leaderCreated: true })
  await reopened.close()
  await second.fiber.dispose()
})
