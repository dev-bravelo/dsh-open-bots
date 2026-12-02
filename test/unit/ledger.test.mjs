// The requests ledger (pedidos.v2.json): one record per request between bots, changed under the
// file's lock, so two processes on the same data folder never overwrite each other.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LEDGER_VERSION, OWNER_STALE_MS, createLedger, memoryFiles } from '../../src/host/ledger.js'

const V2 = 'C:/dados/pedidos.v2.json'
const V1 = 'C:/dados/pedidos.json'
const saved = (files, file = V2) => JSON.parse(files.read(file))
const request = (extra = {}) => ({ trabalho: 'w-1', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'P', saltos: 1, inicio: '2026-01-01T00:00:00.000Z', ...extra })

test('a request is recorded before it starts, with its number and owner; ending it moves it to the ended list, once', async () => {
  const files = memoryFiles()
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => Date.parse('2026-01-02T00:00:00.000Z') })
  assert.deepEqual(ledger.read(), { ultimo: 0, pendentes: [], feitos: [], avisos: [] })
  const first = await ledger.create(request())
  assert.equal(first.numero, 1)
  assert.equal(first.estado, 'criado', 'written before the work conversation is born')
  assert.equal((await ledger.create(request({ trabalho: 'w-2' }))).numero, 2)
  const disk = saved(files)
  assert.equal(disk.versao, LEDGER_VERSION)
  assert.equal(disk.ultimo, 2)
  assert.deepEqual(disk.pendentes.map((item) => [item.numero, item.estado, item.dono]), [[1, 'criado', 'i-1'], [2, 'criado', 'i-1']])
  assert.deepEqual(disk.donos, { 'i-1': { pid: 10, visto: '2026-01-02T00:00:00.000Z' } })
  assert.equal((await ledger.patch(1, { estado: 'iniciado' })).estado, 'iniciado')
  assert.equal(await ledger.patch(99, { estado: 'iniciado' }), undefined, 'an unknown number changes nothing')
  const ended = await ledger.finish(1, { estado: 'respondida', resposta: 'Ok.', fim: '2026-01-02T00:00:00.000Z' })
  assert.deepEqual([ended.numero, ended.estado, ended.resposta, ended.dono], [1, 'respondida', 'Ok.', undefined])
  assert.equal(await ledger.finish(1, { estado: 'falhou', fim: '2026-01-02T00:00:01.000Z' }), undefined, 'one outcome, never two')
  assert.deepEqual(ledger.read().pendentes.map((item) => item.numero), [2])
  assert.deepEqual(ledger.read().feitos.map((item) => [item.numero, item.estado]), [[1, 'respondida']])
  await ledger.finish(2, { estado: 'falhou', fim: '2026-01-02T00:00:02.000Z' })
  assert.deepEqual(saved(files).donos, {}, 'an owner with nothing running leaves the file')
})

test('the first run after the old file: its requests are read and a copy is kept; from then on the old file only follows the last number', async () => {
  const old = { ultimo: 9, pendentes: [{ numero: 9, trabalho: 'w-9', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'Velho' }], feitos: [{ numero: 8, estado: 'respondida', fim: '2026-01-01T00:00:00.000Z' }] }
  const original = JSON.stringify(old)
  const files = memoryFiles({ [V1]: original })
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => Date.parse('2026-01-02T00:00:00.000Z') })
  assert.deepEqual(ledger.read().pendentes.map((item) => [item.numero, item.estado]), [[9, 'iniciado']], 'a request of the old file had already started')
  assert.deepEqual(ledger.read().feitos.map((item) => item.numero), [8])
  assert.equal(files.read(V2), '', 'reading writes nothing')
  assert.equal((await ledger.create(request())).numero, 10)
  assert.deepEqual(saved(files).pendentes.map((item) => item.numero), [9, 10])
  const after = saved(files, V1)
  assert.equal(after.ultimo, 10, 'an older version put back never repeats a number')
  assert.deepEqual(after.pendentes, [], 'nor announces as lost a request this file now answers for')
  assert.deepEqual(after.feitos, old.feitos)
  assert.equal(files.read(`${V1}.antes-da-v2`), original, 'the old file as it was, kept before the first write')
  await ledger.finish(9, { estado: 'respondida', fim: '2026-01-02T00:00:00.000Z' })
  await ledger.create(request())
  assert.equal(saved(files, V1).ultimo, 11)
  assert.equal(files.read(`${V1}.antes-da-v2`), original, 'the copy is made once')
})

test('an older version put back for a while: the requests it left running join the ledger and get an owner, and its numbers are not repeated', async () => {
  const files = memoryFiles()
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => Date.parse('2026-01-02T00:00:00.000Z') })
  const first = await ledger.create(request())
  await ledger.finish(first.numero, { estado: 'respondida', fim: '2026-01-02T00:00:00.000Z' })
  // The older version ran meanwhile: it only knows the old file.
  await files.write(V1, JSON.stringify({ ultimo: 3, pendentes: [{ numero: 3, trabalho: 'w-3', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'Da versão antiga' }], feitos: [] }))
  const back = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-2', pid: 11, now: () => Date.parse('2026-01-02T00:00:00.000Z') })
  assert.deepEqual(back.read().pendentes.map((item) => [item.numero, item.estado]), [[3, 'iniciado']])
  assert.deepEqual((await back.adopt()).map((item) => [item.numero, item.dono]), [[3, 'i-2']])
  assert.equal((await back.create(request())).numero, 4)
  assert.deepEqual(saved(files, V1).pendentes, [])
  await back.finish(3, { estado: 'perdido', fim: '2026-01-02T00:00:00.000Z' })
  assert.deepEqual(back.read().pendentes.map((item) => item.numero), [4], 'ended here, it does not come back from the old file')
})

test('with no old file, or one that no longer parses, the old file is written with the last number: an older version put back goes on from it', async () => {
  const at = Date.parse('2026-01-02T00:00:00.000Z')
  const fresh = memoryFiles()
  const first = createLedger({ file: V2, legacyFile: V1, files: fresh, instance: 'i-1', pid: 10, now: () => at })
  await first.create(request())
  await first.create(request())
  assert.deepEqual(saved(fresh, V1), { ultimo: 2, pendentes: [], feitos: [] })
  assert.equal(fresh.read(`${V1}.antes-da-v2`), '', 'nothing to keep a copy of')
  // Unreadable: kept aside, then written again.
  const broken = '{"ultimo": 40, "pend'
  const files = memoryFiles({ [V2]: JSON.stringify({ versao: 2, ultimo: 50, pendentes: [], feitos: [], donos: {} }), [V1]: broken })
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => at })
  assert.equal((await ledger.create(request())).numero, 51)
  assert.deepEqual(saved(files, V1), { ultimo: 51, pendentes: [], feitos: [] })
  assert.equal(files.read(`${V1}.ilegivel-${at}`), broken)
  // With no old file path at all (a ledger kept in memory), nothing is written beside it.
  const alone = memoryFiles()
  await createLedger({ file: V2, files: alone, instance: 'i-1', pid: 10 }).create(request())
  assert.equal(alone.read(V1), '')
})

test('a file saved with a byte order mark (a hand edit in some editors) is read as any other', async () => {
  const files = memoryFiles({ [V1]: `\uFEFF${JSON.stringify({ ultimo: 100, pendentes: [{ numero: 100, trabalho: 'w-100', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'Velho' }] })}` })
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => Date.parse('2026-01-02T00:00:00.000Z') })
  assert.deepEqual(ledger.read().pendentes.map((item) => item.numero), [100])
  assert.equal((await ledger.create(request())).numero, 101)
  await files.write(V2, `\uFEFF${files.read(V2)}`)
  assert.equal(ledger.read().ultimo, 101)
  assert.equal((await ledger.create(request())).numero, 102)
  assert.equal(files.read(`${V2}.ilegivel-${Date.parse('2026-01-02T00:00:00.000Z')}`), '', 'not taken as unreadable')
})

test('an unreadable file is kept aside and the numbering never starts over', async () => {
  const broken = '{"versao":2,"ultimo":41,"pendentes":[{"numero":44,"tra'
  const files = memoryFiles({ [V2]: broken, [V1]: JSON.stringify({ ultimo: 30, pendentes: [] }) })
  const warnings = []
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => 1_700_000_000_000, warn: (message) => warnings.push(message) })
  assert.equal(ledger.read().ultimo, 44, 'the highest number found in what is left of the file')
  assert.equal((await ledger.create(request())).numero, 45)
  assert.equal(files.read(`${V2}.ilegivel-1700000000000`), broken, 'kept aside, never deleted')
  assert.equal(warnings.length, 1)
  assert.equal(saved(files).ultimo, 45)
})

test('requests left by an owner that is gone are adopted, by one instance only; a live owner keeps its own', async () => {
  let clock = Date.parse('2026-01-02T00:00:00.000Z')
  const files = memoryFiles()
  const running = new Set([10, 20])
  const make = (instance, pid) => createLedger({ file: V2, legacyFile: V1, files, instance, pid, now: () => clock, alive: (id) => running.has(id) })
  const desktop = make('i-desktop', 10)
  const web = make('i-web', 20)
  await desktop.create(request())
  assert.deepEqual(await web.adopt(), [], 'another process, alive and seen lately: left alone')
  // The same process, another instance of the module (the plugin reloaded): the one it replaced is gone,
  // even heard from a moment ago, and nothing has to be handed over in memory.
  const reloaded = make('i-desktop-2', 10)
  assert.deepEqual((await reloaded.adopt()).map((item) => [item.numero, item.dono]), [[1, 'i-desktop-2']])
  assert.deepEqual(await reloaded.adopt(), [], 'only once')
  assert.deepEqual(await web.adopt(), [], 'the reloaded instance is alive for the other process')
})

test('an owner whose process ended, or that was not seen for too long, loses its requests; two ledgers never repeat a number', async () => {
  let clock = Date.parse('2026-01-02T00:00:00.000Z')
  const files = memoryFiles()
  const running = new Set([10, 20])
  const make = (instance, pid) => createLedger({ file: V2, legacyFile: V1, files, instance, pid, now: () => clock, alive: (id) => running.has(id) })
  const desktop = make('i-desktop', 10)
  const web = make('i-web', 20)
  const numbers = await Promise.all([desktop.create(request()), web.create(request({ trabalho: 'w-2' })), desktop.create(request({ trabalho: 'w-3' })), web.create(request({ trabalho: 'w-4' }))])
  assert.deepEqual(numbers.map((item) => item.numero).sort(), [1, 2, 3, 4])
  clock += OWNER_STALE_MS + 1
  await web.beat()
  assert.deepEqual((await web.adopt()).map((item) => item.trabalho).sort(), ['w-1', 'w-3'], 'not seen for too long')
  running.delete(20)
  clock += 1000
  const next = make('i-next', 30)
  assert.deepEqual((await next.adopt()).map((item) => item.trabalho).sort(), ['w-1', 'w-2', 'w-3', 'w-4'], 'its process ended')
  assert.deepEqual(await next.adopt(), [], 'only once')
})

test('a notice from one bot to another: numbered with the requests, kept until read, a few per target', async () => {
  const files = memoryFiles()
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => Date.parse('2026-01-02T00:00:00.000Z'), noticeKeep: 2 })
  assert.deepEqual(ledger.read().avisos, [])
  await ledger.create(request())
  const first = await ledger.notice({ de: 'ana', para: 'bia', texto: 'Terminei.', em: '2026-01-02T00:00:00.000Z' })
  assert.deepEqual(first, { de: 'ana', para: 'bia', texto: 'Terminei.', em: '2026-01-02T00:00:00.000Z', numero: 2 })
  await ledger.notice({ de: 'ana', para: 'cris', texto: 'Para a Cris.', em: '2026-01-02T00:00:00.000Z' })
  await ledger.notice({ de: 'cris', para: 'bia', texto: 'Segundo.', em: '2026-01-02T00:00:00.000Z' })
  await ledger.notice({ de: 'cris', para: 'bia', texto: 'Terceiro.', em: '2026-01-02T00:00:00.000Z' })
  assert.deepEqual(ledger.read().avisos.map((item) => [item.numero, item.para]), [[3, 'cris'], [4, 'bia'], [5, 'bia']], 'the oldest of a target leaves past the limit')
  assert.equal(saved(files).ultimo, 5)
  assert.deepEqual(saved(files).donos, { 'i-1': { pid: 10, visto: '2026-01-02T00:00:00.000Z' } }, 'a notice has no owner: only the running request keeps this instance listed')
  await ledger.clearNotices({ numeros: [4] })
  assert.deepEqual(ledger.read().avisos.map((item) => item.numero), [3, 5])
  await ledger.clearNotices({ bot: 'cris' })
  assert.deepEqual(ledger.read().avisos, [], 'a deleted bot takes the notices to it and from it')
})

test('the ended list keeps a limit of requests and of days', async () => {
  let clock = Date.parse('2026-01-10T00:00:00.000Z')
  const files = memoryFiles()
  const ledger = createLedger({ file: V2, legacyFile: V1, files, instance: 'i-1', pid: 10, now: () => clock, doneLimit: 2, doneDays: 1 })
  for (const day of ['2026-01-08', '2026-01-10', '2026-01-10', '2026-01-10']) {
    const { numero } = await ledger.create(request())
    await ledger.finish(numero, { estado: 'respondida', fim: `${day}T00:00:00.000Z` })
  }
  assert.deepEqual(ledger.read().feitos.map((item) => item.numero), [3, 4])
})
