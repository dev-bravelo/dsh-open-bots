// What happened outside a bot's own conversation enters that conversation's history as a record (2026-12-08).
// Real case: asked by the person about what it had settled with another bot, the bot could not tell; all it had
// was a context cut short and gone after a day.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMessages } from '../../src/host/messages.js'
import { DISCARD_RETRIES, KEEP_DAYS, OFFER_LIMIT, OUTSIDE_SOURCE, PART_LIMIT, RECORD_HEADER, createOutside, requestRecord } from '../../src/host/outside.js'
import { lastAsker, personSaid } from '../../src/host/said.js'
import { createScopes } from '../../src/host/scopes.js'

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms))

/** A fake open conversation: keeps what is injected and lets the test play the Harness's inbox events. */
function conversation(id) {
  const listeners = new Map()
  const agent = {
    id,
    injected: [],
    ctx: {
      on(name, listener) {
        listeners.set(name, listener)
        return () => listeners.delete(name)
      },
    },
    inject: (message) => void agent.injected.push(message),
    /** The Harness took the waiting messages into a turn. */
    claimAll() {
      for (const message of agent.injected.splice(0)) listeners.get('agent/inbox/claimed')?.({ agent, message, turn: 1 })
    },
    /** The Harness threw the waiting messages away (a stop clears the inbox). */
    discardAll() {
      for (const message of agent.injected.splice(0)) listeners.get('agent/inbox/discarded')?.({ agent, message })
    },
    /** A turn of this conversation ended. */
    endTurn: () => listeners.get('session/event')?.({ id }, { type: 'turn/end' }),
    listening: () => listeners.size,
  }
  return agent
}

function setup({ time = { now: Date.parse('2026-12-08T12:00:00Z') } } = {}) {
  const bots = [
    { id: 'ana', name: 'Ana', sessionId: 's-ana' },
    { id: 'bia', name: 'Bia', sessionId: 's-bia', previousSessions: ['s-bia-antiga'] },
  ]
  const works = new Map([['w-1', 'bia']])
  const warnings = []
  const shared = {
    scopes: createScopes(),
    warn: (message) => warnings.push(message),
    roster: {
      get: (id) => bots.find((bot) => bot.id === id),
      bySession: (sessionId) => (works.has(sessionId) ? bots.find((bot) => bot.id === works.get(sessionId)) : bots.find((bot) => bot.sessionId === sessionId || bot.previousSessions?.includes(sessionId))),
      isWork: (sessionId) => works.has(sessionId),
    },
  }
  const outside = createOutside(shared, { now: () => time.now, retryMs: 1 })
  return { shared, outside, bots, works, warnings, time }
}

const ITEM = {
  numero: 43,
  de: 'ana',
  para: 'bia',
  conversa: 's-ana',
  trabalho: 'w-1',
  pedido: 'Cor do botão?',
  mensagem: 'OBJETIVO: escolher a cor do botão.\nCONTEXTO: logo azul.',
  resposta: 'Azul, porque combina com o logo.',
  estado: 'respondida',
  inicio: '2026-12-08T11:50:00Z',
  fim: '2026-12-08T11:55:00Z',
}
const names = (id) => ({ ana: 'Ana', bia: 'Bia' })[id] ?? 'um bot apagado'

test('the record of a request is headed by its flow and carries the gist of both sides, for each side', () => {
  const worker = requestRecord(ITEM, 'para', names)
  assert.ok(worker.startsWith(RECORD_HEADER), 'it opens by saying it is a record and asks for nothing')
  assert.match(worker, /Fluxo: pedido entre bots #43, de Ana para você, respondido por você numa conversa de trabalho separada desta\. Início .*, fim .*\. Desfecho: respondido\./)
  assert.match(worker, /O que Ana pediu:\nOBJETIVO: escolher a cor do botão\.\nCONTEXTO: logo azul\./, 'the whole request, not its first line')
  assert.match(worker, /O que você respondeu:\nAzul, porque combina com o logo\./)
  const asker = requestRecord(ITEM, 'de', names)
  assert.match(asker, /Fluxo: pedido entre bots #43, de você para Bia, feito de dentro de outra conversa sua/)
  assert.match(asker, /O que Bia respondeu:\nAzul, porque combina com o logo\./)
})

test('a request that did not end well says so, and a long side is cut to the gist', () => {
  const failed = requestRecord({ ...ITEM, estado: 'falhou', resposta: 'o modelo não respondeu' }, 'para', names)
  assert.match(failed, /Desfecho: falhou\./)
  assert.match(failed, /Não terminou: o modelo não respondeu/)
  assert.doesNotMatch(failed, /O que você respondeu/)
  const long = requestRecord({ ...ITEM, resposta: 'x'.repeat(PART_LIMIT + 500) }, 'para', names)
  assert.ok(long.includes(`${'x'.repeat(PART_LIMIT - 1)}…`))
  assert.ok(!long.includes('x'.repeat(PART_LIMIT)))
})

test('the record is not a line of the person nor a question from a bot: who asked for the turn does not change', () => {
  const event = { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'registro' }], source: { kind: OUTSIDE_SOURCE } } } }
  assert.equal(personSaid(event), '')
  assert.equal(personSaid(event, { bots: true }), '', 'the memory search does not search for a record')
  const person = { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'oi' }], source: { kind: 'user' } } } }
  assert.deepEqual(lastAsker([person, event], {}), { by: 'person' })
})

test('a record enters the open own conversation of the bot without opening a turn, once, and is owed until the Harness claims it', async () => {
  const { shared, outside } = setup()
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  assert.equal(await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'pedido:43:para', texto: 'Registro A' }), true)
  assert.equal(bia.injected.length, 1, 'inject: no followup, no steer, so no turn is opened')
  assert.equal(bia.injected[0].content[0].text, 'Registro A')
  assert.equal(bia.injected[0].source.kind, OUTSIDE_SOURCE)
  assert.equal(bia.injected[0].source.fluxo, 'pedido')
  assert.equal(await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'pedido:43:para', texto: 'Registro A de novo' }), false, 'the same interaction never becomes two records')
  assert.equal(bia.injected.length, 1)
  assert.equal(outside.owedTo('bia', 's-bia').length, 1, 'waiting in the inbox is not delivered yet')
  bia.claimAll()
  await tick()
  assert.equal(outside.owedTo('bia', 's-bia').length, 0)
})

test('a conversation that is not the bot\'s own current one gets nothing: a work one, an earlier chat', async () => {
  const { shared, outside } = setup()
  const work = conversation('w-1')
  const earlier = conversation('s-bia-antiga')
  shared.scopes.attach(work)
  shared.scopes.attach(earlier)
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k1', texto: 'Registro' })
  assert.equal(work.injected.length, 0)
  assert.equal(earlier.injected.length, 0)
  assert.equal(outside.owedTo('bia', 's-bia').length, 1, 'kept for the own conversation, which is closed now')
})

test('a record born while the conversation is closed is offered when it opens; reopening does not offer it twice', async () => {
  const { shared, outside } = setup()
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k1', texto: 'Registro' })
  const first = conversation('s-bia')
  shared.scopes.attach(first)
  assert.equal(first.injected.length, 1)
  // The conversation closes with the record still waiting (never claimed): it is still owed.
  shared.scopes.detach('s-bia')
  assert.equal(first.listening(), 0, 'the listeners leave with the conversation')
  const again = conversation('s-bia')
  shared.scopes.attach(again)
  assert.equal(again.injected.length, 1, 'offered again to the reopened conversation')
  again.claimAll()
  await tick()
  shared.scopes.detach('s-bia')
  const third = conversation('s-bia')
  shared.scopes.attach(third)
  assert.equal(third.injected.length, 0, 'delivered once to this conversation')
})

test('a record the Harness discarded from the inbox (a stop) is offered again', async () => {
  const { shared, outside } = setup()
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k1', texto: 'Registro' })
  bia.discardAll()
  assert.equal(bia.injected.length, 0)
  await tick()
  assert.equal(bia.injected.length, 1, 'back in the inbox after the discard')
  bia.claimAll()
  await tick()
  assert.equal(outside.owedTo('bia', 's-bia').length, 0)
})

test('a conversation that discards whatever it gets is not offered the same record forever; the next turn end offers it', async () => {
  const { shared, outside } = setup()
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k1', texto: 'Registro' })
  let offers = 1
  for (let round = 0; round < DISCARD_RETRIES + 4; round++) {
    bia.discardAll()
    await tick(10)
    offers += bia.injected.length
  }
  assert.equal(offers, 1 + DISCARD_RETRIES, 'a few tries in a row, then it stops')
  assert.equal(bia.injected.length, 0)
  bia.endTurn()
  assert.equal(bia.injected.length, 1, 'still owed: it comes with the next turn end')
})

test('a bot left alone for long does not get everything in one turn: the limit waits in the inbox, the rest comes at the next turns, oldest first', async () => {
  const { shared, outside, time } = setup()
  for (let n = 1; n <= OFFER_LIMIT + 3; n++) {
    time.now += 60_000
    await outside.add({ bot: 'bia', fluxo: 'pedido', chave: `k${n}`, texto: `Registro ${n}` })
  }
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  assert.deepEqual(bia.injected.map((message) => message.content[0].text), Array.from({ length: OFFER_LIMIT }, (_, i) => `Registro ${i + 1}`))
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'mais-um', texto: 'Registro novo' })
  assert.equal(bia.injected.length, OFFER_LIMIT, 'the inbox is full: a new record waits its turn')
  bia.claimAll()
  await tick()
  assert.equal(bia.injected.length, 0, 'claiming does not bring more into the same turn')
  bia.endTurn()
  assert.deepEqual(bia.injected.map((message) => message.content[0].text), ['Registro 9', 'Registro 10', 'Registro 11', 'Registro novo'])
})

test('a record claimed while its delivery is still being written is not brought again by the next record', async () => {
  const { shared, outside } = setup()
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k1', texto: 'Registro 1' })
  // Claimed, and at once (before the file is rewritten) another record is born.
  bia.claimAll()
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k2', texto: 'Registro 2' })
  assert.deepEqual(bia.injected.map((message) => message.content[0].text), ['Registro 2'])
})

test('records older than the keeping time leave the file, delivered or not', async () => {
  const { outside, time } = setup()
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k1', texto: 'Registro 1' })
  time.now += (KEEP_DAYS + 1) * 86_400_000
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k2', texto: 'Registro 2' })
  assert.deepEqual(outside.owedTo('bia', 's-bia').map((item) => item.texto), ['Registro 2'])
})

test('a new conversation of the bot starts clean: nothing born before its first turn, delivered elsewhere or not; what is born after enters it', async () => {
  // Real case, 2026-12-08: until 0.9.1 a new conversation got the records of the last 24 hours once more, so
  // every "new conversation" opened with old requests and the last call, also on the screen.
  const { shared, outside, bots, time } = setup()
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'entregue', texto: 'Registro entregue na conversa antiga' })
  bia.claimAll()
  await tick()
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'pendente', texto: 'Registro que a conversa antiga nem chegou a ler' })
  bia.injected.splice(0)
  // The person opens a new conversation with the bot.
  bots[1].previousSessions.push('s-bia')
  bots[1].sessionId = 's-bia-nova'
  const fresh = conversation('s-bia-nova')
  const events = []
  fresh.session = { snapshotEvents: () => events }
  shared.scopes.attach(fresh)
  assert.deepEqual(fresh.injected, [], 'blank: nothing waits for its first turn')
  time.now += 60_000
  events.push({ type: 'permission/preset', seq: 0, time: time.now - 5 }, { type: 'turn/start', seq: 1, time: time.now })
  fresh.endTurn()
  assert.deepEqual(fresh.injected, [], 'nothing born before it began')
  assert.deepEqual(outside.owedTo('bia', 's-bia-nova'), [])
  time.now += 60_000
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'novo', texto: 'Registro nascido nesta conversa' })
  assert.deepEqual(fresh.injected.map((message) => message.content[0].text), ['Registro nascido nesta conversa'])
  fresh.claimAll()
  await tick()
  // One conversation per record: a third conversation gets none of them.
  bots[1].sessionId = 's-bia-terceira'
  const third = conversation('s-bia-terceira')
  third.session = { snapshotEvents: () => [{ type: 'turn/start', time: time.now + 1 }] }
  shared.scopes.attach(third)
  third.endTurn()
  assert.deepEqual(third.injected, [])
  // A conversation whose log in memory is only a window (its first event is not number 0) cannot say when it
  // began, also when the window holds no turn at all: nothing is held back, so a record born in it is not lost.
  for (const [id, window] of [['s-bia-janela', [{ type: 'assistant/message', seq: 40, time: time.now + 9 }]], ['s-bia-janela-2', [{ type: 'turn/start', seq: 40, time: time.now + 9 }]]]) {
    bots[1].sessionId = id
    const resumed = conversation(id)
    resumed.session = { snapshotEvents: () => window }
    shared.scopes.attach(resumed)
    assert.deepEqual(resumed.injected.map((message) => message.content[0].text), ['Registro que a conversa antiga nem chegou a ler'], id)
    shared.scopes.detach(id)
  }
  // A log with no time on its events holds nothing back (it cannot tell), but still never repeats a delivery.
  bots[1].sessionId = 's-bia-sem-hora'
  const timeless = conversation('s-bia-sem-hora')
  timeless.session = { snapshotEvents: () => [{ type: 'turn/start' }] }
  shared.scopes.attach(timeless)
  assert.deepEqual(timeless.injected.map((message) => message.content[0].text), ['Registro que a conversa antiga nem chegou a ler'])
})

test('a record of a flow the plugin no longer makes is neither delivered nor shown: 0.9.1 left records of voice calls in the file', async () => {
  // The record of a call (0.9.1) was taken out in 0.9.3: the user found it slower and of no use.
  const { shared, outside } = setup()
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  await outside.add({ bot: 'bia', fluxo: 'voz', chave: 'voz:antiga', texto: 'Registro de uma chamada, deixado pelo 0.9.1' })
  await outside.add({ bot: 'bia', fluxo: 'pedido', chave: 'k1', texto: 'Registro de um pedido' })
  assert.deepEqual(bia.injected.map((message) => message.content[0].text), ['Registro de um pedido'])
  assert.deepEqual(outside.owedTo('bia', 's-bia').map((item) => item.fluxo), ['pedido'])
  const delivered = JSON.stringify({ versao: 1, registros: [{ id: 'v1', bot: 'bia', fluxo: 'voz', chave: 'voz:x', em: '2026-12-08T13:30:00Z', texto: 'x', sessoes: ['s-bia'], turnos: { 's-bia': 1 }, dados: { falas: 44 } }] })
  const old = createOutside(setup().shared, { root: 'pasta', files: { read: () => delivered, update: async () => ({}) } })
  assert.deepEqual(old.board(), [], 'the line of a call that 0.9.1 showed is gone from the screen')
})

test('the screen shows a record only in the conversation that received it first: a file written up to 0.9.1 may hold a second delivery', () => {
  const legacy = JSON.stringify({ versao: 1, registros: [{ id: 'r1', bot: 'bia', fluxo: 'pedido', chave: 'pedido:42:para', em: '2026-12-08T11:00:00Z', texto: 'x', sessoes: ['s-velha', 's-nova'], turnos: { 's-velha': 4, 's-nova': 1 }, dados: { numero: 42 } }] })
  const { shared } = setup()
  const outside = createOutside(shared, { root: 'pasta', files: { read: () => legacy, update: async () => ({}) } })
  assert.deepEqual(outside.board().map((line) => [line.sessao, line.turno, line.numero]), [['s-velha', 4, 42]])
  assert.deepEqual(outside.owedTo('bia', 's-bia'), [], 'and it is owed to no conversation')
})

test('a request that ended: the bot that worked always gets a record; the bot that asked only when it asked from inside another conversation', async () => {
  const { outside } = setup()
  await outside.requestEnded(ITEM)
  assert.equal(outside.owedTo('bia', 's-bia').length, 1)
  assert.equal(outside.owedTo('ana', 's-ana').length, 0, 'asked in its conversation with the person: the answer is already there')
  await outside.requestEnded({ ...ITEM, numero: 44 }, { inside: true })
  assert.equal(outside.owedTo('ana', 's-ana').length, 1)
  assert.match(outside.owedTo('ana', 's-ana')[0].texto, /pedido entre bots #44, de você para Bia/)
  await outside.requestEnded({ ...ITEM, numero: 45, para: 'apagado' }, { inside: true })
  assert.equal(outside.owedTo('bia', 's-bia').length, 2, 'nothing for a bot that no longer exists')
  await outside.requestEnded({ numero: 46 })
  assert.equal(outside.owedTo('bia', 's-bia').length, 2, 'a request with no end is not a record')
})

test('the screen is told which turn of which conversation each record entered in, and nothing of a record still waiting', async () => {
  const { shared, outside } = setup()
  let bumps = 0
  shared.pulse = { bump: () => bumps++ }
  const bia = conversation('s-bia')
  shared.scopes.attach(bia)
  await outside.requestEnded(ITEM)
  assert.deepEqual(outside.board(), [], 'waiting in the inbox: not on the screen yet')
  bia.claimAll()
  await tick()
  const [line] = outside.board()
  assert.deepEqual(
    { bot: line.bot, fluxo: line.fluxo, numero: line.numero, de: line.de, para: line.para, lado: line.lado, estado: line.estado, trabalho: line.trabalho, sessao: line.sessao, turno: line.turno },
    { bot: 'bia', fluxo: 'pedido', numero: 43, de: 'ana', para: 'bia', lado: 'para', estado: 'respondida', trabalho: 'w-1', sessao: 's-bia', turno: 1 },
  )
  assert.equal(line.texto, undefined, "the record's text is for the bot: it does not go to the screen")
  assert.ok(bumps >= 1, 'the screen is told to read again')
})

test('a deleted bot takes its records with it', async () => {
  const { outside } = setup()
  await outside.requestEnded(ITEM)
  await outside.requestEnded({ ...ITEM, numero: 44 }, { inside: true })
  await outside.forgetBot('bia')
  assert.equal(outside.owedTo('bia', 's-bia').length, 0)
  assert.equal(outside.owedTo('ana', 's-ana').length, 1)
})

test('with the records on, a request between bots that ends becomes a record and leaves the reminder of each turn', async () => {
  const bots = [
    { id: 'ana', name: 'Ana', sessionId: 's-ana', model: null },
    { id: 'bia', name: 'Bia', sessionId: 's-bia', model: null },
  ]
  const works = new Map()
  const agents = new Map()
  const fake = (id) => ({ id, events: [], session: { snapshotEvents: () => [] }, followup() {}, steer() {} })
  agents.set('s-ana', fake('s-ana'))
  const shared = {
    scopes: createScopes(),
    warn: () => {},
    roster: {
      list: () => bots,
      get: (id) => bots.find((bot) => bot.id === id),
      bySession: (sessionId) => (works.has(sessionId) ? bots.find((bot) => bot.id === works.get(sessionId)) : bots.find((bot) => bot.sessionId === sessionId)),
      addWork: (sessionId, botId) => works.set(sessionId, botId),
      dropWork: (sessionId) => works.delete(sessionId),
      isWork: (sessionId) => works.has(sessionId),
    },
    model: { defaultSelection: () => ({ provider: 'deepseek', model: 'chat' }) },
    identity: { record: async () => {} },
  }
  const ctx = {
    agents: { get: (id) => agents.get(id) },
    sessionController: { async rename() {} },
    subagents: {
      async startActivation(spec) {
        agents.set(spec.childId, fake(spec.childId))
        return { childId: spec.childId, result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Azul, porque combina com o logo.' }] }), dispose: async () => {} }
      },
    },
  }
  shared.outside = createOutside(shared)
  const messages = createMessages(ctx, shared, { waitMs: 1000 })
  await messages.send(bots[0], 'Bia', 'OBJETIVO: escolher a cor do botão.')
  await tick(30)
  const owed = shared.outside.owedTo('bia', 's-bia')
  assert.equal(owed.length, 1)
  assert.match(owed[0].texto, /pedido entre bots #1, de Ana para você/)
  assert.match(owed[0].texto, /O que Ana pediu:\nOBJETIVO: escolher a cor do botão\./)
  assert.match(owed[0].texto, /O que você respondeu:\nAzul, porque combina com o logo\./)
  assert.equal(shared.outside.owedTo('ana', 's-ana').length, 0)
  assert.equal(messages.workContextFor('bia'), '', 'the ended work is in the history now, not repeated at each turn')
  // At start, the work ended in the last day is noted again: the same request never becomes two records.
  messages.noteRecent()
  await tick(30)
  assert.equal(shared.outside.owedTo('bia', 's-bia').length, 1)
  messages.dispose()
})
