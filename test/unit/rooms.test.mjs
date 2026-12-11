import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createFiles } from '../../src/host/files.js'
import { MAX_MEMBERS, USER, createRooms } from '../../src/host/rooms.js'

const BOTS = new Set(['ana', 'bia', 'cris', 'duda', 'eva', 'fabi', 'gabi'])

function setup(options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'salas-'))
  let clock = Date.parse('2026-12-01T20:00:00Z')
  let ids = 0
  const rooms = createRooms({ root, files: createFiles(), exists: (id) => BOTS.has(id), now: () => (clock += 1000), newId: () => `sala${++ids}`, ...options })
  return { root, rooms, done: () => rmSync(root, { recursive: true, force: true }) }
}

test('a room is born with valid members only, a name, and every member at the start of the thread', async () => {
  const { rooms, root, done } = setup()
  try {
    await assert.rejects(rooms.create({ membros: [] }), /pelo menos um bot/)
    await assert.rejects(rooms.create({ membros: ['ana', 'ana'] }), /duas vezes/)
    await assert.rejects(rooms.create({ membros: [...BOTS] }), new RegExp(`no máximo ${MAX_MEMBERS}`))
    await assert.rejects(rooms.create({ membros: ['ana', 'zeca'] }), /Não há bot com o id zeca/)
    const room = await rooms.create({ membros: ['ana', 'bia'], nomes: ['Ana', 'Bia'] })
    assert.equal(room.nome, 'Ana, Bia', 'the members names when no name is given')
    assert.deepEqual(room.lidoAte, { ana: 0, bia: 0 })
    assert.deepEqual(rooms.get(room.id), room, 'kept on disk')
    assert.ok(existsSync(path.join(root, 'salas', 'sala1.json')), 'one file per room, in salas/')
    room.membros.push('cris')
    assert.deepEqual(rooms.get(room.id).membros, ['ana', 'bia'], 'a copy: the caller cannot change what is stored')
  } finally {
    done()
  }
})

test('the thread: the person and the members speak, numbered, replying to a message that exists', async () => {
  const { rooms, done } = setup()
  try {
    const { id } = await rooms.create({ nome: 'Lançamento', membros: ['ana', 'bia'] })
    const first = await rooms.post(id, { de: USER, texto: '  Bom dia, time.  ' })
    assert.deepEqual({ seq: first.seq, de: first.de, texto: first.texto }, { seq: 1, de: USER, texto: 'Bom dia, time.' })
    const reply = await rooms.post(id, { de: 'ana', texto: 'Bom dia!', respondeA: 1 })
    assert.equal(reply.seq, 2)
    assert.equal(reply.respondeA, 1)
    assert.equal('respondeA' in (await rooms.post(id, { de: USER, texto: 'Sem resposta', respondeA: null })), false, 'null is no reply')
    await assert.rejects(rooms.post(id, { de: 'cris', texto: 'Oi' }), /Só o usuário e os bots do grupo/)
    await assert.rejects(rooms.post(id, { de: USER, texto: '   ' }), /vazia/)
    await assert.rejects(rooms.post(id, { de: USER, texto: 'x', respondeA: 99 }), /não está no grupo/)
    await assert.rejects(rooms.post('nenhuma', { de: USER, texto: 'x' }), /Não há esse grupo/)
  } finally {
    done()
  }
})

test('each member gets only what is new, knows its own messages, and its reading point only moves forward', async () => {
  const { rooms, done } = setup()
  try {
    const { id } = await rooms.create({ membros: ['ana', 'bia'] })
    await rooms.post(id, { de: USER, texto: 'Pergunta 1' })
    await rooms.post(id, { de: 'ana', texto: 'Resposta da Ana' })
    assert.deepEqual(rooms.newFor(id, 'ana').map((m) => [m.seq, m.proprio]), [[1, false], [2, true]], 'its own, marked as its own')
    assert.deepEqual(rooms.newFor(id, 'bia').map((m) => [m.seq, m.proprio]), [[1, false], [2, false]])
    assert.equal(await rooms.markRead(id, 'bia', 2), 2)
    assert.equal(await rooms.markRead(id, 'bia', 1), 2, 'never backwards')
    assert.equal(await rooms.markRead(id, 'bia', 50), 2, 'never past the last message')
    assert.deepEqual(rooms.newFor(id, 'cris'), [], 'not a member, nothing')
    await assert.rejects(rooms.markRead(id, 'cris', 1), /não está no grupo/)
  } finally {
    done()
  }
})

test('two bots working at the same time: what one says while the other works is still new for the other', async () => {
  const { rooms, done } = setup()
  try {
    const { id } = await rooms.create({ membros: ['ana', 'bia'] })
    await rooms.post(id, { de: USER, texto: 'Ideias?' })
    // Both read message 1 and work in parallel.
    const delivered = { ana: rooms.newFor(id, 'ana').at(-1).seq, bia: rooms.newFor(id, 'bia').at(-1).seq }
    await rooms.markRead(id, 'ana', delivered.ana)
    await rooms.markRead(id, 'bia', delivered.bia)
    await rooms.post(id, { de: 'ana', texto: 'Ideia da Ana' })
    await rooms.post(id, { de: 'bia', texto: 'Ideia da Bia' })
    // Bia spoke after Ana, without having heard her: Ana's idea is still new for Bia, and vice versa.
    assert.deepEqual(rooms.newFor(id, 'bia').map((m) => [m.de, m.proprio]), [['ana', false], ['bia', true]])
    assert.deepEqual(rooms.newFor(id, 'ana').map((m) => [m.de, m.proprio]), [['ana', true], ['bia', false]])
  } finally {
    done()
  }
})

test('a bot added later reads only the recent messages; one who leaves loses its reading point', async () => {
  const { rooms, done } = setup({ joinBacklog: 2 })
  try {
    const { id } = await rooms.create({ membros: ['ana', 'bia'] })
    for (let i = 1; i <= 5; i++) await rooms.post(id, { de: USER, texto: `m${i}` })
    const room = await rooms.setMembers(id, ['ana', 'cris'])
    assert.deepEqual(room.lidoAte, { ana: 0, cris: 3 })
    assert.deepEqual(rooms.newFor(id, 'cris').map((m) => m.texto), ['m4', 'm5'])
    await assert.rejects(rooms.post(id, { de: 'bia', texto: 'ainda aqui?' }), /Só o usuário e os bots do grupo/)
  } finally {
    done()
  }
})

test('the thread keeps its last messages; numbers never repeat after the oldest leave', async () => {
  const { rooms, done } = setup({ threadLimit: 3 })
  try {
    const { id } = await rooms.create({ membros: ['ana'] })
    for (let i = 1; i <= 5; i++) await rooms.post(id, { de: USER, texto: `m${i}` })
    assert.deepEqual(rooms.get(id).fio.map((m) => m.seq), [3, 4, 5])
    assert.equal((await rooms.post(id, { de: USER, texto: 'm6' })).seq, 6)
  } finally {
    done()
  }
})

test('list by latest activity, rename, a deleted bot leaves its rooms, remove', async () => {
  const { rooms, done } = setup()
  try {
    const a = await rooms.create({ nome: 'A', membros: ['ana', 'bia'] })
    const b = await rooms.create({ nome: 'B', membros: ['bia'] })
    await rooms.post(a.id, { de: USER, texto: 'novidade' })
    assert.deepEqual(rooms.list().map((room) => room.nome), ['A', 'B'])
    await assert.rejects(rooms.rename(a.id, '  '), /nome do grupo/)
    assert.equal((await rooms.rename(a.id, 'Planejamento')).nome, 'Planejamento')
    await rooms.forgetBot('bia')
    assert.deepEqual(rooms.get(a.id).membros, ['ana'])
    assert.deepEqual(rooms.get(a.id).lidoAte, { ana: 0 })
    assert.deepEqual(rooms.get(b.id).membros, [], 'kept, for its thread')
    assert.equal(await rooms.remove(b.id), true)
    assert.equal(rooms.get(b.id), undefined)
    assert.equal(await rooms.remove(b.id), false)
    // A message for a deleted group finds no group and never brings it back.
    await assert.rejects(rooms.post(b.id, { de: USER, texto: 'ainda aí?' }), /Não há esse grupo/)
    assert.equal(rooms.get(b.id), undefined)
  } finally {
    done()
  }
})

test('an id that is not a plain name reaches no file, and an unreadable room file is no room', async () => {
  const { rooms, root, done } = setup()
  try {
    assert.equal(rooms.get('../pedidos'), undefined)
    await assert.rejects(rooms.post('..\\x', { de: USER, texto: 'x' }), /Não há esse grupo/)
    assert.equal(await rooms.remove('../x'), false)
    mkdirSync(path.join(root, 'salas'), { recursive: true })
    writeFileSync(path.join(root, 'salas', 'quebrada.json'), '{ isto não é json')
    // Valid JSON with the wrong shape is no group either, and does not take the list down.
    writeFileSync(path.join(root, 'salas', 'torta.json'), JSON.stringify({ id: 'torta', fio: [] }))
    assert.equal(rooms.get('quebrada'), undefined)
    assert.equal(rooms.get('torta'), undefined)
    assert.deepEqual(rooms.list(), [])
    await assert.rejects(rooms.post('quebrada', { de: USER, texto: 'x' }), /Não há esse grupo/)
  } finally {
    done()
  }
})

test('concurrent writes to the same room serialize cleanly without writer lock timeouts or stale-cache loss', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'salas-concorrencia-'))
  const files = createFiles({ lockWaitMs: 300 })
  const members = ['ana', 'bia', 'cris', 'duda', 'eva', 'fabi']
  const rooms = createRooms({ root, files, exists: (id) => BOTS.has(id), newId: () => 'sala-cheia' })
  try {
    const { id } = await rooms.create({ nome: 'Concorrência', membros: members })
    await rooms.post(id, { de: USER, texto: 'Mensagem inicial' })
    // Fire 24 concurrent mutations on the exact same room file (posts, markRead, setConversation).
    const ops = [
      ...members.map((botId) => rooms.setConversation(id, botId, `sess-${botId}`)),
      ...members.map((botId) => rooms.markRead(id, botId, 1)),
      ...members.map((botId, idx) => rooms.post(id, { de: botId, texto: `Fala A de ${botId} #${idx}` })),
      ...members.map((botId, idx) => rooms.post(id, { de: botId, texto: `Fala B de ${botId} #${idx}` })),
    ]
    await Promise.all(ops)
    const room = rooms.get(id)
    assert.equal(room.fio.length, 13, 'all 12 concurrent posts preserved alongside the initial message')
    assert.deepEqual(
      room.fio.map((m) => m.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      'monotonic sequence numbers without gaps or collisions',
    )
    for (const botId of members) {
      assert.equal(room.conversas[botId], `sess-${botId}`)
      assert.equal(room.lidoAte[botId], 1)
    }

    // A failed write chained concurrently behind another write never blocks the caller queued right behind it.
    const target = path.join(root, 'salas', `${id}.json`)
    const failed = files.update(target, () => {
      throw new Error('falha proposital')
    })
    const after = rooms.post(id, { de: USER, texto: 'Depois da falha' })
    await assert.rejects(failed, /falha proposital/)
    assert.equal((await after).seq, 14)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('post with markReadIfNext advances lidoAte to own seq if alone or at least to delivered if another spoke', async () => {
  const { rooms, done } = setup()
  try {
    const { id } = await rooms.create({ membros: ['ana', 'bia'] })
    await rooms.post(id, { de: USER, texto: 'Pergunta' })
    // Nobody spoke after seq 1: ana posts seq 2 with markReadIfNext: 1 -> lidoAte.ana becomes 2 atomically.
    const m2 = await rooms.post(id, { de: 'ana', texto: 'Resposta', markReadIfNext: 1 })
    assert.equal(m2.seq, 2)
    assert.equal(rooms.get(id).lidoAte.ana, 2)
    assert.deepEqual(rooms.newFor(id, 'ana'), [])

    // bia spoke (seq 3) while ana was working on seq 2 (even if ana's earlier markRead failed while lidoAte was still 0).
    const { id: id2 } = await rooms.create({ membros: ['ana', 'bia'] })
    await rooms.post(id2, { de: USER, texto: 'Tema' })
    await rooms.post(id2, { de: 'bia', texto: 'Bia falou primeiro' })
    const m3 = await rooms.post(id2, { de: 'ana', texto: 'Ana falou depois', markReadIfNext: 1 })
    assert.equal(m3.seq, 3)
    assert.equal(rooms.get(id2).lidoAte.ana, 1, 'guarantees at least delivered=1 without skipping bia message #2')
    assert.deepEqual(
      rooms.newFor(id2, 'ana').map((m) => [m.seq, m.proprio]),
      [
        [2, false],
        [3, true],
      ],
    )
  } finally {
    done()
  }
})
