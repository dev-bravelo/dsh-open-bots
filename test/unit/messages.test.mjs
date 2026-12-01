// Bot talks to bot: asking opens a work conversation of the asked bot (a child of the asking
// conversation, running as the asked bot), the answer comes back in the same turn or later in the
// asking conversation; a one-way notice enters the target's own conversation; a chain has a hop limit.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMessages, workPrompt } from '../../src/host/messages.js'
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
  assert.equal(spec.request.prompt[0].text, workPrompt(ana, { name: 'Bia' }, 'Qual a cor favorita do usuário?'))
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

test('after a restart, each request left running gets its one outcome: lost, or the last text of a work conversation still there', async () => {
  const pending = [
    { numero: 7, trabalho: 'w-perdido', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'Pesquisa A' },
    { numero: 8, trabalho: 'w-vivo', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'Pesquisa B' },
    // Asked from inside a work conversation of the previous run: that conversation is gone.
    { numero: 9, trabalho: 'w-outro', de: 'bia', conversa: 'w-antigo', para: 'cris', pedido: 'Pesquisa C' },
  ]
  const written = new Map([['C:/dados/pedidos.json', JSON.stringify({ ultimo: 9, pendentes: pending })]])
  const files = { read: (file) => written.get(file.replaceAll('\\', '/')) ?? '', write: async (file, text) => written.set(file.replaceAll('\\', '/'), text) }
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
    '[Aviso do plugin] O pedido #7 a Bia ("Pesquisa A") se perdeu: o app ou o plugin reiniciou antes da resposta. Se ainda precisar, peça de novo.',
    'Resposta de Bia ao pedido #8 (bot):\n\nPedido: Pesquisa B\n\nAchei B.',
  ])
  assert.equal(works.get('w-vivo'), 'bia', 'runs as Bia again')
  assert.deepEqual(attached, ['w-vivo'])
  assert.deepEqual(JSON.parse(written.get('C:/dados/pedidos.json')).pendentes, [])
  await messages.recover()
  assert.equal(agents.get('s-ana').received.length, 2, 'only once')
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

test('replaced while running (a service reloaded): the old instance stops writing and hands over; the new one gives the single outcome', async () => {
  const written = new Map()
  const files = { read: (file) => written.get(file.replaceAll('\\', '/')) ?? '', write: async (file, text) => written.set(file.replaceAll('\\', '/'), text) }
  let finish
  const { ctx, shared, ana, agents, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const old = createMessages(ctx, shared, { waitMs: 60_000, root: 'C:/dados', files })
  const asking = old.send(ana, 'Bia', 'Longo?')
  await settle()
  old.dispose()
  assert.equal((await asking).outcome, 'recibo', 'the wait is cut: the next instance delivers')
  assert.deepEqual(shared.messagesHandover.map((item) => [item.numero, item.saltos]), [[1, 1]])
  const work = agents.get(starts[0].spec.childId)
  work.status = 'idle'
  work.whenIdle = () => new Promise((resolve) => (work.idleNow = resolve))
  const next = createMessages(ctx, shared, { root: 'C:/dados', files })
  assert.equal(shared.messagesHandover, undefined)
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
  // The replaced instance wrote nothing after it was disposed: the last state is the new one's.
  const last = JSON.parse(written.get('C:/dados/pedidos.json'))
  assert.equal(last.ultimo, 1)
  assert.deepEqual(last.pendentes, [])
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
  const written = new Map([['C:/dados/pedidos.json', JSON.stringify({ ultimo: 3, pendentes: [{ numero: 3, trabalho: 'w-x', de: 'ana', conversa: 's-ana', para: 'bia', pedido: 'P' }] })]])
  const files = { read: (file) => written.get(file.replaceAll('\\', '/')) ?? '', write: async (file, text) => written.set(file.replaceAll('\\', '/'), text) }
  let finish
  const { ctx, shared, ana } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 10, root: 'C:/dados', files })
  await messages.send(ana, 'Bia', 'Novo?')
  await settle()
  assert.deepEqual(JSON.parse(written.get('C:/dados/pedidos.json')).pendentes.map((item) => item.numero), [3, 4], 'the old one is not dropped by a new write')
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
  const written = new Map([['C:/dados/pedidos.json', JSON.stringify({ ultimo: 41, pendentes: [] })]])
  const files = {
    read: (file) => written.get(file.replaceAll('\\', '/')) ?? '',
    write: async (file, text) => written.set(file.replaceAll('\\', '/'), text),
  }
  let finish
  const { ctx, shared, ana } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 10, root: 'C:/dados', files })
  assert.equal((await messages.send(ana, 'Bia', 'Pesquisa longa?')).number, 42)
  await settle()
  const saved = JSON.parse(written.get('C:/dados/pedidos.json'))
  assert.equal(saved.ultimo, 42)
  assert.deepEqual(saved.pendentes.map((request) => [request.numero, request.de, request.para, request.conversa, request.pedido]), [[42, 'ana', 'bia', 's-ana', 'Pesquisa longa?']])
  finish('Pronto.')
  await settle()
  assert.deepEqual(JSON.parse(written.get('C:/dados/pedidos.json')).pendentes, [])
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
  await assert.rejects(messages.send(ana, 'Bia', 'x'.repeat(8001)), /passa de 8000/)
  await assert.rejects(messages.send(ana, 'Bia', 'oi', { sessionId: 's-parada' }), /não está ativa/)
})

test('a request made from inside a work conversation continues its chain, up to the limit', async () => {
  const { ctx, shared, bots, starts } = setup()
  const messages = createMessages(ctx, shared)
  // Ana → Bia → Cris → Ana …: each one asks the next from inside the work conversation it was asked in.
  let sessionId = 's-ana'
  for (let i = 0; i < 6; i++) {
    await messages.send(bots[i % 3], bots[(i + 1) % 3].name, `rodada ${i}`, { sessionId })
    sessionId = starts.at(-1).spec.childId
  }
  await assert.rejects(messages.send(bots[0], 'Bia', 'mais uma', { sessionId }), /corrente de mensagens entre bots passou de 6/)
})

test('the chain of one-way notices stops at the limit, skips Harness blocks and the team colleague, and restarts when the user speaks', async () => {
  const { ctx, shared, ana, bia, agents } = setup()
  const messages = createMessages(ctx, shared)
  let from = ana
  let to = 'Bia'
  for (let i = 0; i < 6; i++) {
    await messages.send(from, to, `rodada ${i}`, { wait: false })
    ;[from, to] = from === ana ? [bia, 'Ana'] : [ana, 'Bia']
  }
  // The Harness blocks (the environment context comes after each line), a brain result from a
  // conversation before 0.3.0 and a team-mode colleague's message do not restart the chain: they are
  // not the person.
  agents.get(from.sessionId).events.push(
    { type: 'user/message', data: { source: { kind: 'open-bots-cerebro' } } },
    { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-colega' } } },
    { type: 'user/message', data: { source: { kind: 'runtime-context' } } },
  )
  await assert.rejects(messages.send(from, to, 'mais uma', { wait: false }), /corrente de mensagens entre bots passou de 6/)
  // The person spoke; the team colleague that came after is not a bot, so the chain restarts.
  agents.get(from.sessionId).events.push(
    { type: 'user/message', data: { source: { kind: 'user' } } },
    { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-colega' } } },
    { type: 'user/message', data: { source: { kind: 'runtime-context' } } },
  )
  const again = await messages.send(from, to, 'o usuário pediu de novo', { wait: false })
  assert.equal(again.outcome, 'entregue')
})

test("a one-way notice enters the target's own conversation, reopening it if stopped, and opens no work conversation", async () => {
  const { ctx, shared, ana, renamed, biaAgent, starts } = setup({ cold: true })
  const result = await createMessages(ctx, shared).send(ana, 'Bia', 'Aviso: terminei.', { wait: false })
  assert.equal(result.outcome, 'entregue')
  assert.deepEqual(renamed, [{ sessionId: 's-bia', title: 'Bia' }])
  assert.deepEqual(biaAgent.received[0].source, { kind: 'agent-message', form: 'relay', senderSessionId: 's-ana' })
  assert.deepEqual(biaAgent.received[0].content.map((part) => part.text), ['Mensagem de Ana (bot):\n\nAviso: terminei.'])
  assert.equal(starts.length, 0)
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
  assert.match(await tool.execute({ para: 'Bia', mensagem: 'Aviso.', esperar: false }, { agent: { id: 's-ana' } }), /Entregue a Bia/)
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
