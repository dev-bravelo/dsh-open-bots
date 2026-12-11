// Bot talks to bot: asking opens a work conversation of the asked bot (a child of the asking
// conversation, running as the asked bot), the answer comes back in the same turn or later in the
// asking conversation; a notice is recorded and opens no turn; every request is a record in the
// ledger; two counted limits (how deep, and how many with nobody watching).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLedger, memoryFiles } from '../../src/host/ledger.js'
import { MAX_HOPS, MAX_UNATTENDED, MESSAGE_LIMIT, NOTICE_LIMIT, createMessages, settledOutcome, workPrompt } from '../../src/host/messages.js'
import { lastAsker } from '../../src/host/said.js'
import * as tools from '../../src/host/tools.js'

/** Fake conversation: keeps the messages it receives. */
function conversation(id) {
  const agent = {
    id,
    events: [],
    received: [],
    session: { snapshotEvents: () => agent.events },
    followup(input) {
      agent.received.push(input)
      agent.events.push({ type: 'user/message', data: { source: input.source, content: input.content } })
    },
  }
  return agent
}

/**
 * Two bots and the Harness services messages.js uses. work(text) is how Bia answers in a work
 * conversation: a text, or a promise of one; a thrown error becomes the child's error result.
 */
function setup({ work = async () => 'Azul.', cold = false, stopReason = 'completed' } = {}) {
  const bots = [
    { id: 'ana', name: 'Ana', sessionId: 's-ana', model: null },
    { id: 'bia', name: 'Bia', sessionId: 's-bia', model: { provider: 'nvidia', model: 'vl' } },
    { id: 'cris', name: 'Cris', sessionId: 's-cris', model: null },
  ]
  const agents = new Map([['s-ana', conversation('s-ana')]])
  const biaAgent = conversation('s-bia')
  if (!cold) agents.set('s-bia', biaAgent)
  const renamed = []
  const warnings = []
  const works = new Map()
  const starts = []
  const disposed = []
  const ctx = {
    agents: { get: (id) => agents.get(id) },
    sessionController: {
      async rename(request) {
        renamed.push(request)
        if (request.sessionId === 's-bia') agents.set('s-bia', biaAgent)
      },
    },
    subagents: {
      async startActivation(spec) {
        // Who the child runs as, at the moment it is born.
        starts.push({ spec, owner: shared.roster.bySession(spec.childId)?.id })
        agents.set(spec.childId, conversation(spec.childId))
        // Disposing a child still running stops it, as in the Harness: its result is "aborted".
        let abort
        const aborted = new Promise((resolve) => (abort = () => resolve({ stopReason: 'aborted', output: [] })))
        const ran = Promise.resolve()
          .then(() => work(spec.request.prompt[0].text, spec))
          .then(
            (text) => ({ stopReason, output: text ? [{ type: 'text', text }] : [] }),
            (error) => ({ stopReason: 'error', output: [], diagnostic: error.message }),
          )
        const result = Promise.race([ran, aborted])
        return {
          childId: spec.childId,
          result,
          dispose: async () => {
            disposed.push(spec.childId)
            abort()
          },
        }
      },
    },
  }
  const records = []
  const shared = {
    roster: {
      list: () => bots,
      get: (id) => bots.find((bot) => bot.id === id),
      bySession: (sessionId) => (works.has(sessionId) ? bots.find((bot) => bot.id === works.get(sessionId)) : bots.find((bot) => bot.sessionId === sessionId)),
      addWork: (sessionId, botId) => works.set(sessionId, botId),
      dropWork: (sessionId) => works.delete(sessionId),
      isWork: (sessionId) => works.has(sessionId),
    },
    model: { defaultSelection: () => ({ provider: 'deepseek', model: 'chat' }) },
    identity: { record: async (botId, entry) => records.push({ botId, ...entry }) },
    warn: (message) => warnings.push(message),
  }
  return { ctx, shared, bots, agents, biaAgent, renamed, warnings, records, starts, disposed, works, ana: bots[0], bia: bots[1] }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

test("asking opens a work conversation of the target, a child of the asking conversation; the target's own conversation receives nothing", async () => {
  const { ctx, shared, ana, agents, biaAgent, records, starts, disposed } = setup()
  const result = await createMessages(ctx, shared).send(ana, 'bia', 'Qual a cor favorita do usuário?')
  assert.deepEqual(result, { outcome: 'respondida', target: 'Bia', answer: 'Azul.', number: 1 })
  const [{ spec, owner }] = starts
  assert.equal(owner, 'bia', 'registered as Bia before it is born')
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.delivery, 'caller')
  assert.equal(spec.request.parent, agents.get('s-ana'), 'a child of the asking conversation')
  assert.deepEqual(spec.request.agentOptions, { provider: 'nvidia', model: 'vl' }, "the target's model")
  assert.equal(spec.request.prompt[0].text, workPrompt(ana, { name: 'Bia' }, 'Qual a cor favorita do usuário?', [], 1))
  assert.match(spec.request.prompt[0].text, /^Pedido #1 de Ana \(bot\) para você, Bia:\n\nQual a cor/, 'the number the asking bot got, so both name the same request')
  assert.equal(biaAgent.received.length, 0, "the target's conversation with the person stays untouched")
  assert.deepEqual(disposed, [spec.childId], 'the slot is given back')
  assert.deepEqual(records, [{ botId: 'ana', kind: 'message', to: 'Bia', text: 'Qual a cor favorita do usuário?' }])
})

test("a target with no model of its own works on the user's default", async () => {
  const { ctx, shared, bia, starts } = setup()
  await createMessages(ctx, shared).send(bia, 'Ana', 'Oi?', { sessionId: 's-bia' }).catch(() => {})
  assert.deepEqual(starts[0]?.spec.request.agentOptions, { provider: 'deepseek', model: 'chat' })
})

test('past the wait, a receipt with the number; the answer arrives later in the asking conversation, once, tied to the request', async () => {
  let finish
  const { ctx, shared, ana, agents, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 10 })
  const result = await messages.send(ana, 'Bia', 'Pesquisa longa?')
  assert.deepEqual(result, { outcome: 'recibo', target: 'Bia', answer: '', number: 1 })
  assert.deepEqual(messages.pending().map((request) => request.number), [1])
  finish('Terminei a pesquisa.')
  await settle()
  const received = agents.get('s-ana').received
  assert.equal(received.length, 1)
  assert.deepEqual(received[0].source, { kind: 'agent-message', form: 'relay', senderSessionId: starts[0].spec.childId })
  // One text with line breaks: the Harness card glues separate parts together.
  assert.deepEqual(
    received[0].content.map((part) => part.text),
    ['Resposta de Bia ao pedido #1 (bot):\n\nPedido: Pesquisa longa?\n\nTerminei a pesquisa.'],
  )
  assert.equal(starts[0].spec.label, '#1 · Bia: Pesquisa longa?', 'the number ties the subagents list to the receipt')
  assert.deepEqual(messages.pending(), [])
})

test('the answer and the end of the wait at the same moment: exactly one outcome, never two, never none', async () => {
  for (let round = 0; round < 5; round++) {
    const { ctx, shared, ana, agents } = setup({ work: () => new Promise((resolve) => setTimeout(() => resolve('Pronto.'), 10)) })
    const result = await createMessages(ctx, shared, { waitMs: 10 }).send(ana, 'Bia', 'Rápido?')
    await settle()
    await new Promise((resolve) => setTimeout(resolve, 20))
    await settle()
    const late = agents.get('s-ana').received.length
    assert.equal(result.outcome === 'recibo' ? late : late + 1, 1, `${result.outcome}, ${late} late`)
  }
})

test('a work conversation that fails is an outcome, never an exception; later, a notice tied to the request', async () => {
  const { ctx, shared, ana } = setup({ work: async () => Promise.reject(new Error('provider down')) })
  const result = await createMessages(ctx, shared).send(ana, 'Bia', 'Oi?')
  assert.deepEqual(result, { outcome: 'falhou', target: 'Bia', answer: '', reason: 'error: provider down', number: 1 })

  let fail
  const late = setup({ work: () => new Promise((_resolve, reject) => (fail = reject)) })
  assert.equal((await createMessages(late.ctx, late.shared, { waitMs: 10 }).send(late.ana, 'Bia', 'Oi?')).outcome, 'recibo')
  fail(new Error('provider down'))
  await settle()
  assert.deepEqual(late.agents.get('s-ana').received[0].content.map((part) => part.text), ['[Aviso do plugin] Bia não conseguiu responder ao pedido #1 ("Oi?"). Motivo técnico: error: provider down'])
})

test('an answer cut at the size limit is still an answer, marked as cut', async () => {
  const { ctx, shared, ana } = setup({ stopReason: 'max-tokens', work: async () => 'Começo da resposta' })
  const result = await createMessages(ctx, shared).send(ana, 'Bia', 'Texto longo?')
  assert.equal(result.outcome, 'respondida')
  assert.equal(result.answer, 'Começo da resposta\n[resposta cortada no limite de tamanho]')
})

test('inside a work conversation there is no receipt: the request is waited on to the end', async () => {
  let finish
  const { ctx, shared, bia, starts } = setup({
    work: (_text, spec) => (spec.request.parent.id === 's-ana' ? 'Ok.' : new Promise((resolve) => (finish = resolve))),
  })
  const messages = createMessages(ctx, shared, { waitMs: 10 })
  await messages.send(shared.roster.get('ana'), 'Bia', 'Pergunte à Cris.')
  const work = starts[0].spec.childId
  const nested = messages.send(bia, 'Cris', 'Qual o prazo?', { sessionId: work })
  await new Promise((resolve) => setTimeout(resolve, 30))
  finish('Sexta.')
  assert.deepEqual(await nested, { outcome: 'respondida', target: 'Cris', answer: 'Sexta.', number: 2 })
})

test('the same request still running is not opened again; inside a work conversation, asking back whoever asked is refused', async () => {
  let finish
  const { ctx, shared, ana, bia, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 10 })
  assert.equal((await messages.send(ana, 'Bia', 'Pesquisa longa?')).outcome, 'recibo')
  assert.deepEqual(await messages.send(ana, 'Bia', 'Pesquisa longa?'), { outcome: 'andamento', target: 'Bia', answer: '', number: 1 })
  assert.equal(starts.length, 1)
  await assert.rejects(messages.send(bia, 'Ana', 'Resposta: achei.', { sessionId: starts[0].spec.childId }), /já volta para Ana\. Responda aqui, sem bot_send/)
  finish('Achei.')
  await settle()
})

test('the guard stops a work conversation with no activity, and the request ends as interrupted', async () => {
  const { ctx, shared, ana, disposed, starts } = setup({ work: () => new Promise(() => {}) })
  const messages = createMessages(ctx, shared, { waitMs: 1000, idleLimitMs: 20, idleCheckMs: 5 })
  const result = await messages.send(ana, 'Bia', 'Trabalho parado?')
  assert.deepEqual(result, { outcome: 'interrompida', target: 'Bia', answer: '', reason: 'sem atividade por 0 minutos', number: 1 })
  assert.ok(disposed.includes(starts[0].spec.childId))
  assert.deepEqual(messages.pending(), [])
})

test('the guard spares a work conversation waiting on a request of its own that is still running', async () => {
  let finish
  const { ctx, shared, ana, bia, starts } = setup({
    work: (_text, spec) => (spec.request.parent.id === 's-ana' ? new Promise(() => {}) : new Promise((resolve) => (finish = resolve))),
  })
  const messages = createMessages(ctx, shared, { waitMs: 5, idleLimitMs: 20, idleCheckMs: 5 })
  assert.equal((await messages.send(ana, 'Bia', 'Pergunte à Cris.')).outcome, 'recibo')
  // Bia, inside her work conversation, waits on Cris; Cris's conversation keeps moving.
  const nested = messages.send(bia, 'Cris', 'Qual o prazo?', { sessionId: starts[0].spec.childId })
  for (let i = 0; i < 8; i++) {
    await new Promise((resolve) => setTimeout(resolve, 6))
    ctx.agents.get(starts[1].spec.childId).events.push({ type: 'step/start' })
  }
  assert.deepEqual(messages.pending().map((request) => request.number), [1, 2], "Bia's work is not stopped while Cris works")
  finish('Sexta.')
  assert.equal((await nested).answer, 'Sexta.')
})

test('a late answer enters the turn running in the asking conversation (steer), or its next turn when idle', async () => {
  let finish
  const { ctx, shared, ana, agents } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const asking = agents.get('s-ana')
  const steered = []
  asking.steer = (input) => steered.push(input)
  asking.status = 'running'
  assert.equal((await createMessages(ctx, shared, { waitMs: 5 }).send(ana, 'Bia', 'Longo?')).outcome, 'recibo')
  finish('Pronto.')
  await settle()
  assert.equal(steered.length, 1)
  assert.equal(asking.received.length, 0)
})

test('a deleted bot: the requests it was asked, and the ones it made, end as interrupted', async () => {
  const { ctx, shared, ana } = setup({ work: () => new Promise(() => {}) })
  const messages = createMessages(ctx, shared, { waitMs: 1000 })
  const asking = messages.send(ana, 'Bia', 'Longo?')
  await settle()
  messages.forgetBot('bia')
  assert.deepEqual(await asking, { outcome: 'interrompida', target: 'Bia', answer: '', reason: 'Bia foi apagado', number: 1 })
})

test('after a restart, each request left running ends once: lost when its work conversation is gone, else the last text of the one still there', async () => {
  const pending = [
    { numero: 7, trabalho: 'w-perdido', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'Pesquisa A' },
    { numero: 8, trabalho: 'w-vivo', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'Pesquisa B' },
    // Asked from inside a work conversation of the previous run: that conversation is gone.
    { numero: 9, trabalho: 'w-outro', de: 'bia', conversa: 'w-antigo', para: 'cris', pedido: 'Pesquisa C' },
  ]
  // Left by a version that kept them in the old file.
  const files = memoryFiles({ 'C:/dados/pedidos.json': JSON.stringify({ ultimo: 9, pendentes: pending }) })
  const { ctx, shared, agents, works } = setup()
  const attached = []
  shared.scopes = { attach: (agent) => attached.push(agent.id) }
  const live = { id: 'w-vivo', status: 'idle', session: { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Achei B.' }] } } }] }, whenIdle: async () => {} }
  agents.set('w-vivo', live)
  const messages = createMessages(ctx, shared, { root: 'C:/dados', files })
  await messages.recover()
  await settle()
  const received = agents.get('s-ana').received.map((input) => input.content.map((part) => part.text).join(' | '))
  assert.deepEqual(received, [
    // It had started: never "ask again" without a warning that part of the work may be done.
    '[Aviso do plugin] O pedido #7 a Bia ("Pesquisa A") foi interrompido: o app ou o plugin reiniciou antes da resposta. Parte do trabalho pode ter sido feita: confira o que ficou pronto antes de pedir de novo.',
    'Resposta de Bia ao pedido #8 (bot):\n\nPedido: Pesquisa B\n\nAchei B.',
  ])
  assert.equal(works.get('w-vivo'), 'bia', 'runs as Bia again')
  assert.deepEqual(attached, ['w-vivo'])
  const ledger = JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  assert.deepEqual(ledger.pendentes, [])
  // The one asked from a work conversation that is gone ends too, with nobody to tell: none is left without an outcome.
  assert.deepEqual(ledger.feitos.map((item) => [item.numero, item.estado]).sort(), [[7, 'perdido'], [8, 'respondida'], [9, 'perdido']])
  assert.deepEqual(JSON.parse(files.read('C:/dados/pedidos.json')).pendentes, [], 'an older version put back does not announce them as lost again')
  await messages.recover()
  assert.equal(agents.get('s-ana').received.length, 2, 'only once')
})

test('after a restart: a request that never started says so; a last turn that failed is a failure, not an answer; what another live instance runs is left alone', async () => {
  const record = (numero, estado, dono) => ({ numero, estado, dono, trabalho: `w-${numero}`, de: 'ana', conversa: 's-ana', para: 'bia', pedido: `P${numero}` })
  const files = memoryFiles({
    'C:/dados/pedidos.v2.json': JSON.stringify({
      versao: 2,
      ultimo: 5,
      pendentes: [record(3, 'criado', 'foi-embora'), record(4, 'iniciado', 'foi-embora'), record(5, 'iniciado', 'outro-processo')],
      feitos: [],
      // Another process on the same data folder, alive (here, the one that started this test) and heard from just now.
      donos: { 'outro-processo': { pid: process.ppid, visto: new Date().toISOString() } },
    }),
  })
  const { ctx, shared, agents } = setup()
  const failed = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Metade do trabalho.' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'HTTP 500' } } } },
  ]
  agents.set('w-4', { id: 'w-4', status: 'idle', session: { snapshotEvents: () => failed }, whenIdle: async () => {} })
  const messages = createMessages(ctx, shared, { root: 'C:/dados', files })
  await messages.recover()
  await settle()
  assert.deepEqual(
    agents.get('s-ana').received.map((input) => input.content[0].text),
    [
      '[Aviso do plugin] O pedido #3 a Bia ("P3") não chegou a começar: o app ou o plugin reiniciou antes. Se ainda precisar, peça de novo.',
      '[Aviso do plugin] Bia não conseguiu responder ao pedido #4 ("P4"). Motivo técnico: HTTP 500',
    ],
  )
  const ledger = JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  assert.deepEqual(ledger.pendentes.map((item) => [item.numero, item.dono]), [[5, 'outro-processo']], 'never announced as lost while its owner lives')
  assert.deepEqual(ledger.feitos.map((item) => [item.numero, item.estado]), [[3, 'perdido'], [4, 'falhou']])
  assert.deepEqual(messages.board().map((item) => [item.numero, item.estado]), [[3, 'perdido'], [4, 'falhou'], [5, 'andamento']], 'the screen also shows what the other instance runs')
})

test('after a restart, a request another instance ended meanwhile is not told again: one outcome, never two', async () => {
  const files = memoryFiles({
    'C:/dados/pedidos.v2.json': JSON.stringify({ versao: 2, ultimo: 6, pendentes: [{ numero: 6, estado: 'iniciado', dono: 'foi-embora', trabalho: 'w-6', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'P6' }], feitos: [], donos: {} }),
  })
  const { ctx, shared, agents } = setup()
  let idle
  agents.set('w-6', { id: 'w-6', status: 'running', session: { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Pronto.' }] } } }] }, whenIdle: () => new Promise((resolve) => (idle = resolve)) })
  const messages = createMessages(ctx, shared, { root: 'C:/dados', files, beatMs: 5 })
  await messages.recover()
  // While its work conversation runs, this instance keeps saying it is here, so no other one takes the request.
  const seen = () => Object.values(JSON.parse(files.read('C:/dados/pedidos.v2.json')).donos)[0]?.visto
  const before = seen()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.ok(before && seen() > before, 'heard from again')
  // While the work conversation still runs, the request ends elsewhere (another process on this folder).
  await createLedger({ file: 'C:/dados/pedidos.v2.json', files }).finish(6, { estado: 'interrompida', resposta: 'parado pela outra instância', fim: new Date().toISOString() })
  idle()
  await settle()
  assert.equal(agents.get('s-ana').received.length, 0)
  assert.deepEqual(JSON.parse(files.read('C:/dados/pedidos.v2.json')).feitos.map((item) => [item.numero, item.estado]), [[6, 'interrompida']])
})

test('how a work conversation found after a restart ended: stopped, blocked, or its last text', () => {
  const work = (...events) => ({ session: { snapshotEvents: () => events } })
  const said = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
  const ended = (kind) => ({ type: 'turn/end', data: { reason: { kind } } })
  assert.deepEqual(settledOutcome(work(said('Pronto.'), ended('completed'))), { outcome: 'respondida', answer: 'Pronto.' })
  assert.deepEqual(settledOutcome(work(said('Cortad'), ended('max-tokens'))), { outcome: 'respondida', answer: 'Cortad' })
  assert.equal(settledOutcome(work(said('Meio.'), ended('aborted'))).outcome, 'interrompida')
  assert.deepEqual(settledOutcome(work(ended('blocked'))), { outcome: 'falhou', answer: '', reason: 'a vez terminou como blocked' })
  assert.deepEqual(settledOutcome(work(said('Um.'), ended('error'), said('Dois.'), ended('completed'))), { outcome: 'respondida', answer: 'Dois.' }, 'the last turn decides')
  assert.deepEqual(settledOutcome(work()), { outcome: 'respondida', answer: '' })
  // A turn cut by a crash: the Harness closes it as "interrupted" when it reopens the conversation. What
  // was said before the cut (often only "I will look into it") is not the answer, and part of the work may be done.
  const cut = settledOutcome(work(said('Vou pesquisar.'), ended('interrupted')))
  assert.equal(cut.outcome, 'interrompida')
  assert.match(cut.reason, /parte do trabalho pode ter sido feita: confira o que ficou pronto antes de pedir de novo/)
  // The same with a turn left open in the log, with no end at all.
  const started = { type: 'turn/start', data: { turn: 2 } }
  assert.equal(settledOutcome(work(said('Um.'), ended('completed'), started, said('Vou pesquisar.'))).outcome, 'interrompida')
  assert.deepEqual(settledOutcome(work(started, said('Pronto.'), ended('completed'))), { outcome: 'respondida', answer: 'Pronto.' })
})

test('the asking turn stopped during the wait: the outcome still arrives, once, later', async () => {
  let finish
  const { ctx, shared, ana, agents } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const controller = new AbortController()
  const asking = createMessages(ctx, shared, { waitMs: 60_000 }).send(ana, 'Bia', 'Longo?', { signal: controller.signal })
  await settle()
  controller.abort()
  // At once, not at the end of the wait: the tool call that asked is already gone.
  const result = await Promise.race([asking, new Promise((resolve) => setTimeout(() => resolve({ outcome: 'ficou esperando' }), 1000))])
  assert.equal(result.outcome, 'recibo')
  finish('Pronto.')
  await settle()
  assert.equal(agents.get('s-ana').received.length, 1)
})

test('a bot deleted while its work conversation is still being born: no error, and the request ends as interrupted', async () => {
  const { ctx, shared, ana, disposed } = setup()
  const start = ctx.subagents.startActivation
  let release
  ctx.subagents.startActivation = (spec) => new Promise((resolve) => (release = () => resolve(start(spec))))
  const messages = createMessages(ctx, shared, { waitMs: 1000 })
  const asking = messages.send(ana, 'Bia', 'Oi?')
  await settle()
  assert.doesNotThrow(() => messages.forgetBot('bia'))
  release()
  assert.deepEqual(await asking, { outcome: 'interrompida', target: 'Bia', answer: '', reason: 'Bia foi apagado', number: 1 })
  assert.equal(disposed.length >= 1, true)
})

test('replaced while running (a service, or the whole plugin, reloaded): the old instance leaves its requests in the ledger; the new one gives the single outcome', async () => {
  const files = memoryFiles()
  let finish
  const { ctx, shared, ana, agents, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const old = createMessages(ctx, shared, { waitMs: 60_000, root: 'C:/dados', files })
  const asking = old.send(ana, 'Bia', 'Longo?')
  await settle()
  old.dispose()
  assert.equal((await asking).outcome, 'recibo', 'the wait is cut: the next instance delivers')
  const work = agents.get(starts[0].spec.childId)
  work.status = 'idle'
  work.whenIdle = () => new Promise((resolve) => (work.idleNow = resolve))
  // Nothing passes in memory from one instance to the next: a reload of the whole plugin makes a new
  // `shared`, and the request is found all the same, with its chain.
  const next = createMessages(ctx, { ...shared }, { root: 'C:/dados', files })
  await next.recover()
  // The old instance's late delivery is skipped; the new one reads the work conversation's last text.
  finish('Pronto.')
  work.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Pronto.' }] } } })
  work.idleNow()
  await settle()
  const received = agents.get('s-ana').received.map((input) => input.content[0].text)
  assert.deepEqual(received, ['Resposta de Bia ao pedido #1 (bot):\n\nPedido: Longo?\n\nPronto.'])
  // A request from the recovered work conversation still counts its chain and refuses asking back.
  await assert.rejects(next.send(shared.roster.get('bia'), 'Ana', 'Volta?', { sessionId: starts[0].spec.childId }), /já volta para Ana/)
  // Ended once in the ledger, by the new instance: the replaced one leaves it alone.
  const last = JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  assert.equal(last.ultimo, 1)
  assert.deepEqual(last.pendentes, [])
  assert.deepEqual(last.feitos.map((item) => [item.numero, item.estado, item.resposta]), [[1, 'respondida', 'Pronto.']])
})

test('replaced while a request was being recorded: the request is not started, and ends once', async () => {
  const files = memoryFiles()
  const { ctx, shared, ana, agents, starts, works } = setup()
  const old = createMessages(ctx, shared, { root: 'C:/dados', files })
  const asking = old.send(ana, 'Bia', 'Oi?')
  // Replaced before the ledger answered with the number.
  old.dispose()
  const next = createMessages(ctx, shared, { root: 'C:/dados', files })
  await assert.rejects(asking, /O plugin recarregou agora, e o pedido #1 a Bia não foi feito\. Tente de novo\./)
  await next.recover()
  await settle()
  assert.equal(starts.length, 0, 'no work conversation')
  assert.equal(works.size, 0)
  assert.equal(agents.get('s-ana').received.length, 0, 'the asking bot was told by the tool: no second notice')
  const ledger = JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  assert.deepEqual([ledger.pendentes.length, ledger.feitos.map((item) => [item.numero, item.estado])], [0, [[1, 'falhou']]])
})

test('replaced while the work conversation was being born: the work is stopped, never left running after it was given as lost', async () => {
  const files = memoryFiles()
  const { ctx, shared, ana, agents, disposed } = setup({ work: () => 'Resposta real.' })
  const startActivation = ctx.subagents.startActivation
  let born
  ctx.subagents.startActivation = async (spec) => {
    await new Promise((resolve) => (born = resolve))
    return startActivation(spec)
  }
  const old = createMessages(ctx, shared, { waitMs: 60_000, root: 'C:/dados', files })
  const asking = old.send(ana, 'Bia', 'Oi?')
  const failed = assert.rejects(asking, /^Error: O pedido #1 a Bia foi interrompido: o plugin recarregou enquanto a conversa de trabalho abria\. Parte do trabalho pode ter sido feita: confira o que ficou pronto antes de pedir de novo\.$/)
  await settle()
  old.dispose()
  // The next instance finds a started request with no work conversation: lost, and says so.
  await createMessages(ctx, shared, { root: 'C:/dados', files }).recover()
  born()
  await failed
  await settle()
  assert.equal(disposed.length, 1, 'the work conversation born late is stopped')
  const received = agents.get('s-ana').received.map((input) => input.content[0].text)
  assert.equal(received.length, 1)
  assert.match(received[0], /pedido #1 a Bia \("Oi\?"\) foi interrompido.*Parte do trabalho pode ter sido feita: confira o que ficou pronto antes de pedir de novo\./s, 'the tool and the notice name the same request and say the same: never an answer after "interrupted"')
  assert.deepEqual(JSON.parse(files.read('C:/dados/pedidos.v2.json')).feitos.map((item) => [item.numero, item.estado]), [[1, 'perdido']])
})

test('replaced right after the work conversation was born: the old instance gives a receipt and the new one the answer, once', async () => {
  const files = memoryFiles()
  let finish
  const { ctx, shared, ana, agents, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  let recorded
  shared.identity = { record: () => new Promise((resolve) => (recorded = resolve)) }
  const old = createMessages(ctx, shared, { waitMs: 60_000, root: 'C:/dados', files })
  const asking = old.send(ana, 'Bia', 'Longo?')
  await settle()
  // Replaced while the request was being written to the bot's history, before the wait was set up.
  old.dispose()
  const work = agents.get(starts[0].spec.childId)
  work.whenIdle = () => new Promise((resolve) => (work.idleNow = resolve))
  await createMessages(ctx, shared, { root: 'C:/dados', files }).recover()
  recorded()
  await settle()
  finish('Pronto.')
  work.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Pronto.' }] } } })
  work.idleNow()
  await settle()
  assert.equal((await asking).outcome, 'recibo', 'not the answer inside the turn too')
  assert.deepEqual(agents.get('s-ana').received.map((input) => input.content[0].text), ['Resposta de Bia ao pedido #1 (bot):\n\nPedido: Longo?\n\nPronto.'])
})

test('a request taken over after a restart by an instance that was then replaced is ended by the new one only', async () => {
  const files = memoryFiles({
    'C:/dados/pedidos.v2.json': JSON.stringify({ versao: 2, ultimo: 6, pendentes: [{ numero: 6, estado: 'iniciado', dono: 'foi-embora', trabalho: 'w-6', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'P6' }], feitos: [], donos: {} }),
  })
  const before = setup()
  const after = setup()
  const waiting = []
  const work = { id: 'w-6', status: 'running', session: { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Pronto.' }] } } }] }, whenIdle: () => new Promise((resolve) => waiting.push(resolve)) }
  before.agents.set('w-6', work)
  after.agents.set('w-6', work)
  const old = createMessages(before.ctx, before.shared, { root: 'C:/dados', files })
  await old.recover()
  old.dispose()
  await createMessages(after.ctx, after.shared, { root: 'C:/dados', files }).recover()
  for (const idle of waiting) idle()
  await settle()
  assert.equal(before.agents.get('s-ana').received.length, 0, 'the replaced instance leaves it: its services are gone')
  assert.equal(after.agents.get('s-ana').received.length, 1)
})

test('the ledger failing when a request ends: tried again; if it keeps failing, whoever asked is told all the same, with a warning', async () => {
  const pending = (numero) => ({ numero, estado: 'iniciado', dono: 'foi-embora', trabalho: `w-${numero}`, de: 'ana', conversa: 's-ana', para: 'bia', pedido: `P${numero}` })
  const files = memoryFiles({ 'C:/dados/pedidos.v2.json': JSON.stringify({ versao: 2, ultimo: 7, pendentes: [pending(6), pending(7)], feitos: [], donos: {} }) })
  const update = files.update
  let failures = 0
  files.update = async (file, transform) => {
    if (file.endsWith('pedidos.v2.json') && failures-- > 0) throw new Error('disco cheio')
    return update(file, transform)
  }
  const { ctx, shared, agents, warnings } = setup()
  const idle = {}
  for (const numero of [6, 7]) {
    agents.set(`w-${numero}`, { id: `w-${numero}`, status: 'running', session: { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `Pronto ${numero}.` }] } } }] }, whenIdle: () => new Promise((resolve) => (idle[numero] = resolve)) })
  }
  await createMessages(ctx, shared, { root: 'C:/dados', files, retryMs: 0 }).recover()
  const read = () => JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  // Fails once, then works: ended in the ledger and told, with nothing to warn about.
  const retried = () => new Promise((resolve) => setTimeout(resolve, 40))
  failures = 1
  idle[6]()
  await retried()
  assert.deepEqual(read().feitos.map((item) => [item.numero, item.estado]), [[6, 'respondida']])
  assert.equal(agents.get('s-ana').received.length, 1)
  assert.deepEqual(warnings, [])
  // Keeps failing: before, the answer was lost in silence and a restart announced the request as interrupted.
  failures = 99
  idle[7]()
  await retried()
  failures = 0
  assert.match(agents.get('s-ana').received.at(-1).content[0].text, /^Resposta de Bia ao pedido #7/)
  assert.deepEqual(read().pendentes.map((item) => item.numero), [7], 'still running in the ledger')
  assert.match(warnings.join('\n'), /pedido #7.*disco cheio.*pode ser avisado de novo/s)
})

test('a request whose start cannot be recorded does not start: later it would be taken as never started', async () => {
  const files = memoryFiles()
  const update = files.update
  let calls = 0
  files.update = async (file, transform) => {
    // The second write of the ledger: the one that marks the request as started.
    if (file.endsWith('pedidos.v2.json') && ++calls === 2) throw new Error('arquivo travado')
    return update(file, transform)
  }
  const { ctx, shared, ana, starts, works, warnings } = setup()
  const messages = createMessages(ctx, shared, { root: 'C:/dados', files })
  await assert.rejects(messages.send(ana, 'Bia', 'Oi?'), /Não consegui registrar o início do pedido/)
  assert.equal(starts.length, 0)
  assert.equal(works.size, 0)
  assert.match(warnings.join('\n'), /arquivo travado/)
  const ledger = JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  assert.deepEqual([ledger.pendentes.length, ledger.feitos.map((item) => [item.numero, item.estado])], [0, [[1, 'falhou']]])
})

test('inside a work conversation, the same request still running is waited on, not answered "in progress"', async () => {
  let finish
  const { ctx, shared, bia, starts } = setup({ work: (_text, spec) => (spec.request.parent.id === 's-ana' ? 'Ok.' : new Promise((resolve) => (finish = resolve))) })
  const messages = createMessages(ctx, shared, { waitMs: 10 })
  await messages.send(shared.roster.get('ana'), 'Bia', 'Pergunte à Cris.')
  const work = starts[0].spec.childId
  const first = messages.send(bia, 'Cris', 'Prazo?', { sessionId: work })
  await settle()
  const again = messages.send(bia, 'Cris', 'Prazo?', { sessionId: work })
  finish('Sexta.')
  assert.equal((await first).answer, 'Sexta.')
  assert.equal((await again).answer, 'Sexta.')
})

test('requests a previous run left stay in the file until they get their outcome', async () => {
  const files = memoryFiles({ 'C:/dados/pedidos.json': JSON.stringify({ ultimo: 3, pendentes: [{ numero: 3, trabalho: 'w-x', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'P' }] }) })
  let finish
  const { ctx, shared, ana } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 10, root: 'C:/dados', files })
  await messages.send(ana, 'Bia', 'Novo?')
  await settle()
  assert.deepEqual(JSON.parse(files.read('C:/dados/pedidos.v2.json')).pendentes.map((item) => item.numero), [3, 4], 'the old one is not dropped by a new write')
  finish('Ok.')
  await settle()
})

test('the board for the screen: a request running, then ended, with the turn it was asked in, the state and the start of the answer', async () => {
  let finish
  const { ctx, shared, ana, agents } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  agents.get('s-ana').events.push({ type: 'turn/start', data: { turn: 3 } }, { type: 'tool/call', data: { turn: 3, step: 1 } })
  let bumps = 0
  shared.pulse = { bump: () => bumps++ }
  const messages = createMessages(ctx, shared, { waitMs: 10 })
  await messages.send(ana, 'Bia', 'Pesquisa longa?')
  const [running] = messages.board()
  assert.deepEqual({ ...running, trabalho: typeof running.trabalho }, { numero: 1, trabalho: 'string', de: 'ana', conversa: 's-ana', turno: 3, para: 'bia', pedido: 'Pesquisa longa?', estado: 'andamento', inicio: running.inicio })
  finish('Achei.')
  await settle()
  const [ended] = messages.board()
  assert.equal(ended.estado, 'respondida')
  assert.equal(ended.resposta, 'Achei.')
  assert.equal(typeof ended.fim, 'string')
  assert.ok(bumps >= 2, 'the screen is told when a request opens and when it ends')
})

test("the asked bot's own conversation knows the work it did for other bots: the request, its answer, who asked", async () => {
  const { ctx, shared, ana } = setup({ work: () => 'Azul, porque combina com o logo.' })
  const messages = createMessages(ctx, shared, { waitMs: 1000 })
  assert.equal(messages.workContextFor('bia'), '', 'nothing done, nothing said')
  await messages.send(ana, 'Bia', 'OBJETIVO: escolher a cor do botão.\nCONTEXTO: logo azul.')
  await settle()
  const text = messages.workContextFor('bia')
  assert.match(text, /^Trabalho que você fez para outros bots/)
  assert.match(text, /Pedido #1 de Ana/)
  assert.match(text, /OBJETIVO: escolher a cor do botão\.\n {2}CONTEXTO: logo azul\./, 'the whole request, not only its first line')
  assert.match(text, /Sua resposta: Azul, porque combina com o logo\./)
  assert.equal(messages.workContextFor('ana'), '', 'the one who asked already has it in its own conversation')
})

test("a bot's own conversation knows what is running now: what it is doing for others, and what it asked and still waits for, one line each", async () => {
  let finish
  const { ctx, shared, ana } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 5, now: () => Date.parse('2026-01-02T15:04:00.000Z') })
  assert.equal(messages.workContextFor('ana', 's-ana'), '')
  await messages.send(ana, 'Bia', 'OBJETIVO: revisar a planilha.\nCONTEXTO: está na pasta.')
  const stamp = new Date('2026-01-02T15:04:00.000Z').toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  assert.equal(
    messages.workContextFor('bia', 's-bia'),
    `Pedidos entre bots em andamento agora (o usuário os vê na tela):\n- Você está respondendo ao pedido #1 de Ana, numa conversa de trabalho separada desta, desde ${stamp}: OBJETIVO: revisar a planilha. CONTEXTO: está na pasta.`,
  )
  assert.equal(
    messages.workContextFor('ana', 's-ana'),
    `Pedidos entre bots em andamento agora (o usuário os vê na tela):\n- Você pediu a Bia (pedido #1), desde ${stamp}, e a resposta ainda não chegou; ela entra sozinha numa conversa sua com o usuário: OBJETIVO: revisar a planilha. CONTEXTO: está na pasta.`,
  )
  assert.equal(messages.workContextFor('cris', 's-cris'), '')
  finish('Revisado.')
  await settle()
  assert.doesNotMatch(messages.workContextFor('bia', 's-bia'), /em andamento agora/)
  assert.match(messages.workContextFor('bia', 's-bia'), /^Trabalho que você fez para outros bots/)
})

test('a request made from inside a work or group conversation is waited on there: the line of what is running promises no answer in a conversation with the person', async () => {
  const running = []
  const finish = (text) => running.splice(0).forEach((resolve) => resolve(text))
  const { ctx, shared, ana, bia, agents, starts, works } = setup({ work: () => new Promise((resolve) => running.push(resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 5 })
  await messages.send(ana, 'Bia', 'Cor do botão?')
  // Bia, inside the work conversation, asks Cris; Cris, in a group conversation, asks Ana.
  const nested = messages.send(bia, 'Cris', 'Prazo?', { sessionId: starts[0].spec.childId })
  works.set('s-grupo-cris', 'cris')
  agents.set('s-grupo-cris', { id: 's-grupo-cris', session: { snapshotEvents: () => [] } })
  const inGroup = messages.send(shared.roster.get('cris'), 'Ana', 'Logo?', { sessionId: 's-grupo-cris' })
  await settle()
  const inside = /- Você pediu a (Cris|Ana) \(pedido #\d\), desde [^,]+, [\d:]+, de dentro de uma conversa de trabalho ou de grupo, que espera a resposta lá: /
  assert.match(messages.workContextFor('bia', 's-bia'), inside)
  assert.match(messages.workContextFor('cris', 's-cris'), inside)
  assert.doesNotMatch(messages.workContextFor('bia', 's-bia'), /entra sozinha/)
  assert.match(messages.workContextFor('ana', 's-ana'), /Você pediu a Bia \(pedido #1\).*a resposta ainda não chegou; ela entra sozinha numa conversa sua com o usuário: Cor do botão\?/)
  finish('Ok.')
  await nested
  await inGroup
})

test("a late outcome goes to the bot's current conversation when the one that asked is an earlier one and is stopped; while that one runs, it enters it", async () => {
  const finish = []
  const { ctx, shared, ana, agents } = setup({ work: () => new Promise((resolve) => finish.push(resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 5 })
  const old = agents.get('s-ana')
  old.status = 'idle'
  old.steer = (input) => old.received.push({ steered: true, ...input })
  await messages.send(ana, 'Bia', 'Um?')
  await messages.send(ana, 'Bia', 'Dois?')
  // The person started a new conversation with Ana: the one that asked is now an earlier one.
  const current = conversation('s-ana-2')
  agents.set('s-ana-2', current)
  Object.assign(ana, { sessionId: 's-ana-2', previousSessions: ['s-ana'] })
  finish[1]('Pronto.')
  await settle()
  assert.equal(old.received.length, 0, 'no turn opened where the person may not be looking')
  const second = messages.board().find((item) => item.numero === 2).trabalho
  assert.deepEqual(current.received.map((input) => [input.content[0].text, input.source.senderSessionId]), [['Resposta de Bia ao pedido #2 (bot):\n\nPedido: Dois?\n\nPronto.', second]])
  // The earlier conversation is in the middle of a turn: the answer enters it, where the work goes on.
  old.status = 'running'
  finish[0]('Pronto também.')
  await settle()
  assert.equal(current.received.length, 1)
  assert.deepEqual(old.received.map((input) => [input.steered, input.content[0].text]), [[true, 'Resposta de Bia ao pedido #1 (bot):\n\nPedido: Um?\n\nPronto também.']])
})

test("a request made in a group conversation and lost in a restart is told in the bot's own conversation: a group conversation has no request behind it to tell for it", async () => {
  for (const known of [false, true]) {
    const files = memoryFiles({
      'C:/dados/pedidos.v2.json': JSON.stringify({ versao: 2, ultimo: 4, pendentes: [{ numero: 4, estado: 'iniciado', dono: 'foi-embora', trabalho: 'w-4', de: 'ana', conversa: 's-grupo-ana', para: 'bia', pedido: 'P4' }], feitos: [], avisos: [], donos: {} }),
    })
    const { ctx, shared, agents, works } = setup()
    // After a restart the roster knows the group conversation only once the group is active again.
    if (known) works.set('s-grupo-ana', 'ana')
    const group = conversation('s-grupo-ana')
    agents.set('s-grupo-ana', group)
    await createMessages(ctx, shared, { root: 'C:/dados', files }).recover()
    await settle()
    assert.equal(group.received.length, 0, 'no turn opened in the group outside its rounds')
    assert.match(agents.get('s-ana').received[0]?.content[0].text ?? '', /pedido #4 a Bia \("P4"\) foi interrompido/, `known to the roster: ${known}`)
  }
})

test('ended by another instance while it ran here (its owner went silent and was taken for gone): whoever asked is not told again', async () => {
  const other = (files) => createLedger({ file: 'C:/dados/pedidos.v2.json', files }).finish(1, { estado: 'perdido', resposta: 'adotado', fim: new Date().toISOString() })
  // Past the wait: the other instance told the asking conversation; this one stays silent.
  {
    const files = memoryFiles()
    let finish
    const { ctx, shared, ana, agents } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
    const messages = createMessages(ctx, shared, { waitMs: 5, root: 'C:/dados', files })
    assert.equal((await messages.send(ana, 'Bia', 'Longo?')).outcome, 'recibo')
    await other(files)
    finish('Resposta real.')
    await settle()
    assert.equal(agents.get('s-ana').received.length, 0)
    assert.deepEqual(JSON.parse(files.read('C:/dados/pedidos.v2.json')).feitos.map((item) => [item.numero, item.estado]), [[1, 'perdido']])
  }
  // Still inside the asking turn: the tool has to return, and it says what the other instance said, never the answer on top.
  {
    const files = memoryFiles()
    let finish
    const { ctx, shared, ana } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
    const messages = createMessages(ctx, shared, { waitMs: 60_000, root: 'C:/dados', files })
    const asking = messages.send(ana, 'Bia', 'Longo?')
    await settle()
    await other(files)
    finish('Resposta real.')
    const result = await asking
    assert.deepEqual([result.outcome, result.answer], ['interrompida', ''])
    assert.match(result.reason, /já tinha sido encerrado por outra instância do app/)
  }
})

test('requests asked at the same moment are each counted against the cap of requests with nobody watching', async () => {
  const { ctx, shared, ana, agents } = setup()
  const messages = createMessages(ctx, shared)
  agents.get('s-ana').events.push({ type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-bia' } } })
  const all = await Promise.allSettled(Array.from({ length: MAX_UNATTENDED + 4 }, (_, index) => messages.send(ana, 'Bia', `ao mesmo tempo ${index}`)))
  assert.equal(all.filter((one) => one.status === 'fulfilled').length, MAX_UNATTENDED)
  // A request refused for another reason gives its place back.
  const fresh = setup()
  fresh.agents.get('s-ana').events.push({ type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-bia' } } })
  const startActivation = fresh.ctx.subagents.startActivation
  let refuse = true
  fresh.ctx.subagents.startActivation = async (spec) => {
    if (refuse) throw new Error('não abriu')
    return startActivation(spec)
  }
  const again = createMessages(fresh.ctx, fresh.shared)
  for (let i = 0; i < 3; i++) await assert.rejects(again.send(fresh.ana, 'Bia', `recusado ${i}`), /não abriu/)
  refuse = false
  for (let i = 0; i < MAX_UNATTENDED; i++) await again.send(fresh.ana, 'Bia', `vale ${i}`)
  await assert.rejects(again.send(fresh.ana, 'Bia', 'mais uma'), /sem o usuário falar/)
})

test('a request taken over after a restart whose asking bot is deleted before the answer: nobody is told, and nothing fails', async () => {
  const files = memoryFiles({
    'C:/dados/pedidos.v2.json': JSON.stringify({ versao: 2, ultimo: 6, pendentes: [{ numero: 6, estado: 'iniciado', dono: 'foi-embora', trabalho: 'w-6', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'P6' }], feitos: [], avisos: [], donos: {} }),
  })
  const { ctx, shared, bots, agents, warnings } = setup()
  let idle
  agents.set('w-6', { id: 'w-6', status: 'running', session: { snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Pronto.' }] } } }] }, whenIdle: () => new Promise((resolve) => (idle = resolve)) })
  await createMessages(ctx, shared, { root: 'C:/dados', files }).recover()
  bots.splice(0, 1)
  idle()
  await settle()
  assert.equal(agents.get('s-ana').received.length, 0)
  assert.deepEqual(warnings, [])
  assert.deepEqual(JSON.parse(files.read('C:/dados/pedidos.v2.json')).feitos.map((item) => [item.numero, item.estado]), [[6, 'respondida']])
})

test('after a restart, the notice of a lost request asked in an earlier conversation goes to the current one', async () => {
  const files = memoryFiles({
    'C:/dados/pedidos.v2.json': JSON.stringify({ versao: 2, ultimo: 4, pendentes: [{ numero: 4, estado: 'iniciado', dono: 'foi-embora', trabalho: 'w-4', de: 'ana', conversa: 's-ana-antiga', para: 'bia', pedido: 'P4' }], feitos: [], avisos: [], donos: {} }),
  })
  const { ctx, shared, ana, agents } = setup()
  ana.previousSessions = ['s-ana-antiga']
  const bySession = shared.roster.bySession
  shared.roster.bySession = (sessionId) => (sessionId === 's-ana-antiga' ? ana : bySession(sessionId))
  await createMessages(ctx, shared, { root: 'C:/dados', files }).recover()
  await settle()
  assert.match(agents.get('s-ana').received[0].content[0].text, /pedido #4 a Bia \("P4"\) foi interrompido/)
})

test('the board sends the screen only the start of long texts; the bot keeps more of them', async () => {
  const long = `${'x'.repeat(1200)} FIM`
  const { ctx, shared, ana } = setup({ work: () => long })
  const messages = createMessages(ctx, shared, { waitMs: 1000 })
  await messages.send(ana, 'Bia', `Pedido ${'y'.repeat(1200)}`)
  await settle()
  const [item] = messages.board()
  assert.ok(item.resposta.length <= 500 && item.resposta.endsWith('…'))
  assert.ok(item.mensagem.length <= 500 && item.mensagem.endsWith('…'))
  assert.ok(messages.workContextFor('bia').includes('x'.repeat(800)), 'the context keeps more than the screen')
})

test('a bot already working for someone is told, in the new request, what it is doing, so an overlap is said and not repeated', async () => {
  let finish
  const { ctx, shared, ana, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 10 })
  await messages.send(ana, 'Bia', 'Pesquise preços de tecido.')
  await messages.send(ana, 'Bia', 'Preço do algodão?')
  assert.doesNotMatch(starts[0].spec.request.prompt[0].text, /já está trabalhando/)
  assert.match(starts[1].spec.request.prompt[0].text, /Você já está trabalhando, em outras conversas de trabalho, em: #1 para Ana \("Pesquise preços de tecido\."\)/)
  finish('ok')
  await settle()
})

test('requests still running go to a file, and the numbering continues after a restart', async () => {
  // The last number an older version used: the numbering goes on from it.
  const files = memoryFiles({ 'C:/dados/pedidos.json': JSON.stringify({ ultimo: 41, pendentes: [] }) })
  const read = () => JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  let finish
  const { ctx, shared, ana, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  // What the ledger held at the moment the work conversation was asked for.
  const startActivation = ctx.subagents.startActivation
  let atBirth
  ctx.subagents.startActivation = (spec) => {
    atBirth = read().pendentes.map((request) => [request.numero, request.estado])
    return startActivation(spec)
  }
  const messages = createMessages(ctx, shared, { waitMs: 10, root: 'C:/dados', files })
  assert.equal((await messages.send(ana, 'Bia', 'Pesquisa longa?')).number, 42)
  await settle()
  assert.deepEqual(atBirth, [[42, 'iniciado']], 'recorded as started before the work conversation is born')
  assert.match(starts[0].spec.label, /^#42 · Bia:/)
  const saved = read()
  assert.equal(saved.ultimo, 42)
  assert.deepEqual(saved.pendentes.map((request) => [request.numero, request.de, request.para, request.conversa, request.pedido, request.mensagem]), [[42, 'ana', 'bia', 's-ana', 'Pesquisa longa?', 'Pesquisa longa?']])
  finish('Pronto.')
  await settle()
  assert.deepEqual(read().pendentes, [])
  assert.deepEqual(read().feitos.map((request) => [request.numero, request.estado, request.resposta]), [[42, 'respondida', 'Pronto.']])
  messages.dispose()
  // After a restart, another instance on the same folder.
  assert.equal((await createMessages(ctx, shared, { waitMs: 10, root: 'C:/dados', files }).send(ana, 'Bia', 'Outra?')).number, 43)
  assert.equal(JSON.parse(files.read('C:/dados/pedidos.json')).ultimo, 43, 'the old file follows the number')
})

test('a request the ledger cannot record is not made, and says so; one whose work conversation cannot open ends as failed', async () => {
  const files = memoryFiles()
  const update = files.update
  let broken = true
  files.update = async (file, transform) => {
    if (broken) throw new Error('disco cheio')
    return update(file, transform)
  }
  const { ctx, shared, ana, starts, works } = setup()
  const messages = createMessages(ctx, shared, { root: 'C:/dados', files })
  await assert.rejects(messages.send(ana, 'Bia', 'Oi?'), /Não consegui registrar o pedido.*disco cheio/)
  assert.equal(starts.length, 0, 'no work conversation without a record')
  assert.equal(works.size, 0)
  assert.deepEqual(messages.pending(), [])
  broken = false
  ctx.subagents.startActivation = async () => {
    throw new Error('limite de subagentes')
  }
  await assert.rejects(messages.send(ana, 'Bia', 'Oi?'), /limite de subagentes/)
  const ledger = JSON.parse(files.read('C:/dados/pedidos.v2.json'))
  assert.deepEqual(ledger.pendentes, [], 'not left running')
  assert.deepEqual(ledger.feitos.map((item) => [item.numero, item.estado]), [[1, 'falhou']])
  assert.match(ledger.feitos[0].resposta, /não abriu: limite de subagentes/)
})

test('a work conversation that cannot open is not left registered as the target', async () => {
  const { ctx, shared, ana, works } = setup()
  ctx.subagents.startActivation = async () => {
    throw new Error('no slot')
  }
  await assert.rejects(createMessages(ctx, shared).send(ana, 'Bia', 'Oi?'), /no slot/)
  assert.equal(works.size, 0)
})

test('clear refusals: unknown target, to oneself, empty, too long and an inactive asking conversation', async () => {
  const { ctx, shared, ana } = setup()
  const messages = createMessages(ctx, shared)
  await assert.rejects(messages.send(ana, 'Rui', 'oi'), /Não há bot chamado Rui\. Bots: Ana, Bia, Cris\./)
  await assert.rejects(messages.send(ana, 'ana', 'oi'), /você mesmo/)
  await assert.rejects(messages.send(ana, 'Bia', '  '), /Diga o que mandar/)
  await assert.rejects(messages.send(ana, 'Bia', 'x'.repeat(MESSAGE_LIMIT + 1)), new RegExp(`passa de ${MESSAGE_LIMIT}`))
  await assert.rejects(messages.send(ana, 'Bia', 'oi', { sessionId: 's-parada' }), /não está ativa/)
})

test('a request made from inside a work conversation continues its chain, up to the limit', async () => {
  const { ctx, shared, bots, starts } = setup()
  const messages = createMessages(ctx, shared)
  // Ana → Bia → Cris → Ana …: each one asks the next from inside the work conversation it was asked in.
  let sessionId = 's-ana'
  for (let i = 0; i < MAX_HOPS; i++) {
    await messages.send(bots[i % 3], bots[(i + 1) % 3].name, `rodada ${i}`, { sessionId })
    sessionId = starts.at(-1).spec.childId
  }
  // Only reached inside a work conversation, which the person does not see: the answer goes to whoever asked.
  await assert.rejects(
    messages.send(bots[MAX_HOPS % 3], bots[(MAX_HOPS + 1) % 3].name, 'mais uma', { sessionId }),
    new RegExp(`corrente de pedidos entre bots passou de ${MAX_HOPS}\\. Pare aqui e responda com o que já tem: a sua resposta final volta para quem pediu\\.`),
  )
})

test("a ledger that cannot be read never takes a bot's step down: no notices, no work, an empty board", async () => {
  const files = memoryFiles()
  const { ctx, shared, ana, warnings } = setup()
  const messages = createMessages(ctx, shared, { root: 'C:/dados', files })
  await messages.send(ana, 'Bia', 'Terminei.', { kind: 'aviso' })
  assert.equal(messages.noticesFor('bia').length, 1)
  files.read = () => {
    throw new Error('EBUSY')
  }
  assert.deepEqual(messages.noticesFor('bia'), [])
  assert.equal(messages.workContextFor('bia'), '')
  assert.deepEqual(messages.board(), [])
  assert.match(warnings.join('\n'), /não pôde ser lido.*EBUSY/)
})

test('requests with nobody watching: after the cap of requests in turns the person did not ask for, the bot is told to stop; the person speaking starts over', async () => {
  let finish
  let late = false
  const { ctx, shared, ana, agents } = setup({ work: () => (late ? new Promise((resolve) => (finish = resolve)) : 'Ok.') })
  const messages = createMessages(ctx, shared, { waitMs: 5 })
  const chat = agents.get('s-ana')
  const person = { type: 'user/message', data: { source: { kind: 'user' } } }
  const block = { type: 'user/message', data: { source: { kind: 'runtime-context' } } }
  chat.events.push(person, block)
  // In the person's turn, any number of requests: the person asked, and is watching.
  for (let i = 0; i < MAX_UNATTENDED + 2; i++) assert.equal((await messages.send(ana, 'Bia', `do usuário ${i}`)).outcome, 'respondida')
  // From now on the answers come late: each one opens a turn nobody asked for (an agent message of the
  // work conversation, then the Harness's own block), and Ana asks again in it: a ping-pong between bots.
  late = true
  assert.equal((await messages.send(ana, 'Bia', 'a última do usuário')).outcome, 'recibo')
  finish('Ok.')
  await settle()
  chat.events.push(block)
  for (let i = 0; i < MAX_UNATTENDED; i++) {
    assert.equal((await messages.send(ana, 'Bia', `sozinha ${i}`)).outcome, 'recibo', `request ${i + 1} of ${MAX_UNATTENDED}`)
    finish('Ok.')
    await settle()
    chat.events.push(block)
  }
  await assert.rejects(messages.send(ana, 'Bia', 'mais uma'), new RegExp(`já fez ${MAX_UNATTENDED} pedidos a outros bots sem o usuário falar`))
  await assert.rejects(messages.send(ana, 'Cris', 'a outro bot'), /sem o usuário falar/, 'the cap is of the conversation, whoever is asked')
  // A notice opens no work and no turn: it is not counted, and still goes.
  assert.equal((await messages.send(ana, 'Bia', 'Só para saber.', { kind: 'aviso' })).outcome, 'aviso')
  // A team-mode colleague is not the person; the person is.
  chat.events.push({ type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-colega' } } }, block)
  await assert.rejects(messages.send(ana, 'Bia', 'ainda não'), /sem o usuário falar/)
  chat.events.push(person, block)
  assert.equal((await messages.send(ana, 'Bia', 'o usuário pediu de novo')).outcome, 'recibo')
  finish('Ok.')
  await settle()
  chat.events.push(block)
  // The person spoke and the bot asked nothing in that turn: the count still starts over.
  for (let i = 0; i < 3; i++) {
    await messages.send(ana, 'Bia', `de novo sozinha ${i}`)
    finish('Ok.')
    await settle()
    chat.events.push(block)
  }
  chat.events.push(person, block, { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-bia' } } }, block)
  for (let i = 0; i < MAX_UNATTENDED; i++) {
    await messages.send(ana, 'Bia', `depois de o usuário falar ${i}`)
    finish('Ok.')
    await settle()
    chat.events.push(block)
  }
  await assert.rejects(messages.send(ana, 'Bia', 'mais uma'), /sem o usuário falar/)
})

test("a late answer entering the person's turn (steer) does not make the rest of that turn count as nobody watching: who asked is who opened the turn", async () => {
  const { ctx, shared, ana, agents } = setup()
  const messages = createMessages(ctx, shared)
  const chat = agents.get('s-ana')
  const step = { type: 'step/start', data: {} }
  const fromBot = { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-bia' } } }
  // The person's turn: its message is read in the first step; an answer of another bot enters a later step.
  chat.events.push({ type: 'turn/start', data: { turn: 1 } }, step, { type: 'user/message', data: { source: { kind: 'user' } } }, step, fromBot, step)
  for (let i = 0; i < MAX_UNATTENDED + 3; i++) assert.equal((await messages.send(ana, 'Bia', `no turno do usuário ${i}`)).outcome, 'respondida')
  // A turn the other bot's answer opened: counted from one, not from what the person's turn asked.
  chat.events.push({ type: 'turn/start', data: { turn: 2 } }, step, fromBot, step)
  for (let i = 0; i < MAX_UNATTENDED; i++) await messages.send(ana, 'Bia', `sozinha ${i}`)
  await assert.rejects(messages.send(ana, 'Bia', 'mais uma'), /sem o usuário falar nesta conversa\..*Não mande como aviso: aviso não é atendido\./s)
  // The person steering into that turn is the person speaking: the count starts over.
  chat.events.push({ type: 'user/message', data: { source: { kind: 'user' } } }, step)
  assert.equal((await messages.send(ana, 'Bia', 'o usuário entrou no meio')).outcome, 'respondida')
})

test('in a group conversation (the bot\'s own, with no request behind it) a request is waited on even without "esperar", and nothing is delivered later', async () => {
  let finish
  const { ctx, shared, ana, agents, works } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  // As meeting.js registers a member's conversation in a room.
  works.set('s-grupo-ana', 'ana')
  agents.set('s-grupo-ana', { id: 's-grupo-ana', events: [], received: [], session: { snapshotEvents: () => [] }, followup() {} })
  const messages = createMessages(ctx, shared, { waitMs: 5 })
  const asking = messages.send(ana, 'Bia', 'Prazo?', { sessionId: 's-grupo-ana', wait: false })
  await new Promise((resolve) => setTimeout(resolve, 30))
  finish('Sexta.')
  assert.deepEqual([(await asking).outcome, (await asking).answer], ['respondida', 'Sexta.'])
  assert.equal(agents.get('s-ana').received.length, 0)
})

test('after a restart, the answer of a work conversation of the ledger still does not count as the person speaking', async () => {
  const files = memoryFiles({
    'C:/dados/pedidos.v2.json': JSON.stringify({ versao: 2, ultimo: 3, pendentes: [], feitos: [{ numero: 3, estado: 'respondida', trabalho: 'w-antigo', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'P', fim: new Date().toISOString() }], avisos: [], donos: {} }),
  })
  const { ctx, shared, ana, agents } = setup()
  const messages = createMessages(ctx, shared, { root: 'C:/dados', files })
  // The roster of this run does not know the work conversation of the run before.
  agents.get('s-ana').events.push({ type: 'user/message', data: { source: { kind: 'user' } } }, { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'w-antigo' } } })
  for (let i = 0; i < MAX_UNATTENDED; i++) await messages.send(ana, 'Bia', `rodada ${i}`)
  await assert.rejects(messages.send(ana, 'Bia', 'mais uma'), /sem o usuário falar/)
})

test('the cap counts requests, not how fast the answers come: answers inside the turn and late answers weigh the same', async () => {
  const count = async (waitMs, late) => {
    let finish
    const { ctx, shared, ana, agents } = setup({ work: () => (late ? new Promise((resolve) => (finish = resolve)) : 'Ok.') })
    const messages = createMessages(ctx, shared, { waitMs })
    // A turn opened by another bot's message, never by the person.
    agents.get('s-ana').events.push({ type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-bia' } } })
    let made = 0
    for (; made < 20; made++) {
      try {
        await messages.send(ana, 'Bia', `rodada ${made}`)
      } catch {
        break
      }
      finish?.('Ok.')
      await settle()
    }
    return made
  }
  assert.equal(await count(1000, false), MAX_UNATTENDED)
  assert.equal(await count(5, true), MAX_UNATTENDED)
})

test('not waiting is still a request: a receipt at once, a number, and the answer later in the asking conversation', async () => {
  let finish
  const { ctx, shared, ana, agents, starts, biaAgent } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 60_000 })
  const sent = []
  // The receipt comes at once, not after the wait (60 s here).
  const waited = () => new Promise((resolve) => setTimeout(() => resolve({ outcome: 'esperou' }), 300))
  for (const text of ['Um?', 'Dois?', 'Três?']) sent.push(await Promise.race([messages.send(ana, 'Bia', text, { wait: false }), waited()]))
  assert.deepEqual(sent.map((result) => [result.outcome, result.number]), [['recibo', 1], ['recibo', 2], ['recibo', 3]])
  assert.equal(starts.length, 3, 'each one has its work conversation')
  assert.equal(biaAgent.received.length, 0, "nothing enters the target's conversation with the person")
  assert.match(starts[2].spec.request.prompt[0].text, /^Pedido #3 de Ana \(bot\) para você, Bia:/)
  finish('Pronto.')
  await settle()
  assert.deepEqual(messages.board().map((item) => [item.numero, item.estado]), [[3, 'respondida'], [1, 'andamento'], [2, 'andamento']])
  assert.deepEqual(agents.get('s-ana').received.map((input) => input.content[0].text), ['Resposta de Bia ao pedido #3 (bot):\n\nPedido: Três?\n\nPronto.'])
  // Inside a work conversation the request is waited on whatever was asked: its final text is what goes back.
  const inWork = messages.send(shared.roster.get('bia'), 'Cris', 'Prazo?', { sessionId: starts[0].spec.childId, wait: false })
  await settle()
  finish('Sexta.')
  assert.deepEqual([(await inWork).outcome, (await inWork).answer], ['respondida', 'Sexta.'])
})

test('a notice is information: recorded with a number, it opens no work conversation and no turn in the target, and waits there to be read', async () => {
  const { ctx, shared, ana, renamed, biaAgent, starts, records } = setup({ cold: true })
  const messages = createMessages(ctx, shared, { now: () => Date.parse('2026-01-02T15:04:00.000Z') })
  const result = await messages.send(ana, 'Bia', 'Aviso: terminei a planilha.', { kind: 'aviso', wait: true })
  assert.deepEqual(result, { outcome: 'aviso', target: 'Bia', answer: '', number: 1 })
  assert.equal(starts.length, 0)
  assert.deepEqual(renamed, [], 'the stopped conversation of the target is not reopened')
  assert.equal(biaAgent.received.length, 0, 'no turn: a notice never makes the target act')
  assert.deepEqual(records, [{ botId: 'ana', kind: 'message', to: 'Bia', text: 'Aviso: terminei a planilha.' }])
  assert.deepEqual(messages.board(), [], 'not a request')
  assert.equal(messages.workContextFor('bia'), '')
  await messages.send(shared.roster.get('cris'), 'Bia', 'Outro.', { kind: 'aviso', sessionId: 's-cris' })
  assert.deepEqual(messages.noticesFor('bia').map((item) => [item.numero, item.de, item.texto, item.em]), [
    [1, 'Ana', 'Aviso: terminei a planilha.', '2026-01-02T15:04:00.000Z'],
    [2, 'Cris', 'Outro.', '2026-01-02T15:04:00.000Z'],
  ])
  assert.deepEqual(messages.noticesFor('ana'), [])
  await messages.noticesSeen([1])
  assert.deepEqual(messages.noticesFor('bia').map((item) => item.numero), [2])
  // A long text is a request, not a notice: it is refused, never cut in silence.
  await assert.rejects(
    messages.send(ana, 'Bia', 'x'.repeat(NOTICE_LIMIT + 1), { kind: 'aviso' }),
    new RegExp(`Um aviso tem até ${NOTICE_LIMIT} caracteres`),
  )
  await assert.rejects(messages.send(ana, 'Bia', 'oi', { kind: 'recado' }), /tipo "pedido" ou "aviso"/)
  // A deleted bot takes its notices.
  messages.forgetBot('cris')
  await settle()
  assert.deepEqual(messages.noticesFor('bia'), [])
})

test("the app's limit of work conversations: a clear refusal to whoever asked, and the request ends as failed", async () => {
  const { ctx, shared, ana } = setup()
  ctx.subagents.startActivation = async () => {
    throw Object.assign(new Error('subagent limit reached (active child limit: 8)'), { code: 'ACTIVATION_LIMIT_REACHED' })
  }
  const messages = createMessages(ctx, shared)
  await assert.rejects(messages.send(ana, 'Bia', 'Oi?'), /limite de conversas de trabalho abertas ao mesmo tempo.*Espere uma resposta chegar e peça de novo/s)
  assert.deepEqual(messages.board().map((item) => [item.numero, item.estado]), [[1, 'falhou']])
})

test('the introduction of a new bot arrives as an agent message from whoever created it', async () => {
  const { ctx, shared, bia, biaAgent } = setup()
  await createMessages(ctx, shared).notify(bia, 'Você é Bia. Apresente-se.', 's-ana')
  assert.deepEqual(biaAgent.received[0].source, { kind: 'agent-message', form: 'relay', senderSessionId: 's-ana' })
})

test('bot_send: asks from the calling conversation, returns the answer, reports the wait and refuses an ordinary conversation', async () => {
  const { ctx, shared, starts, agents } = setup()
  shared.messages = createMessages(ctx, shared)
  const tool = tools.botSend(shared)
  assert.equal(await tool.execute({ para: 'Bia', mensagem: 'Cor?' }, { agent: { id: 's-ana' } }), 'Resposta de Bia (pedido #1):\nAzul.')
  assert.equal(starts[0].spec.request.parent, agents.get('s-ana'))
  // The two kinds are in the text every model reads, and "not waiting" no longer means "no answer".
  assert.match(tool.description, /pedido \(padrão\)[\s\S]*sempre[\s\S]*aviso[\s\S]*não responde nem age/)
  assert.match(tool.parameters.properties.esperar.description, /não espere a resposta na sua vez.*Só no seu chat com o usuário: em conversa de trabalho ou de grupo o pedido é sempre esperado/s)
  assert.deepEqual(Object.keys(tool.parameters.properties), ['para', 'mensagem', 'tipo', 'esperar'], 'the parameters the bots already use keep their names')
  assert.match(await tool.execute({ para: 'Bia', mensagem: 'Terminei.', tipo: 'aviso' }, { agent: { id: 's-ana' } }), /^Aviso #2 registrado para Bia\. .*não haverá resposta nem ação.*mande como pedido/s)
  assert.equal(starts.length, 1, 'a notice opens no work conversation')
  await assert.rejects(tool.execute({ para: 'Bia', mensagem: 'Oi', tipo: 'recado' }, { agent: { id: 's-ana' } }), /tipo "pedido" ou "aviso"/)
  await assert.rejects(tool.execute({ para: 'Bia', mensagem: 'Oi' }, { agent: { id: 'session-comum' } }), /não é de um bot/)
  shared.messages = undefined
  await assert.rejects(tool.execute({ para: 'Bia', mensagem: 'Oi' }, { agent: { id: 's-ana' } }), /indisponíveis/)
})

test('who asked for the turn: the person, or a roster bot, also in an earlier conversation of its own', () => {
  const roster = { bySession: () => undefined, list: () => [{ id: 'bia', sessionId: 's-bia-2', previousSessions: ['s-bia-1'] }] }
  const from = (senderSessionId) => ({ type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId } } })
  const block = { type: 'user/message', data: { source: { kind: 'runtime-context' } } }
  assert.deepEqual(lastAsker([from('s-bia-1'), block], roster), { by: 'bot', sessionId: 's-bia-1' })
  assert.deepEqual(lastAsker([{ type: 'user/message', data: {} }, from('s-colega'), block], roster), { by: 'person' })
  assert.equal(lastAsker([block], roster), undefined)
})
