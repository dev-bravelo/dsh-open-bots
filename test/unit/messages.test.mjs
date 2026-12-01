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
function setup({ work = async () => 'Azul.', cold = false } = {}) {
  const bots = [
    { id: 'ana', name: 'Ana', sessionId: 's-ana', model: null },
    { id: 'bia', name: 'Bia', sessionId: 's-bia', model: { provider: 'nvidia', model: 'vl' } },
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
        const result = Promise.resolve()
          .then(() => work(spec.request.prompt[0].text))
          .then(
            (text) => ({ stopReason: 'completed', output: text ? [{ type: 'text', text }] : [] }),
            (error) => ({ stopReason: 'error', output: [], diagnostic: error.message }),
          )
        return { childId: spec.childId, result, dispose: async () => disposed.push(spec.childId) }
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
  assert.deepEqual(result, { outcome: 'respondida', target: 'Bia', answer: 'Azul.' })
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

test('past the wait, the answer arrives later in the asking conversation, once', async () => {
  let finish
  const { ctx, shared, ana, agents, starts } = setup({ work: () => new Promise((resolve) => (finish = resolve)) })
  const result = await createMessages(ctx, shared, { waitMs: 10 }).send(ana, 'Bia', 'Pesquisa longa?')
  assert.equal(result.outcome, 'prazo')
  finish('Terminei a pesquisa.')
  await settle()
  const received = agents.get('s-ana').received
  assert.equal(received.length, 1)
  assert.deepEqual(received[0].source, { kind: 'agent-message', form: 'relay', senderSessionId: starts[0].spec.childId })
  assert.deepEqual(
    received[0].content.map((part) => part.text),
    ['Resposta de Bia (bot):', 'Terminei a pesquisa.'],
  )
})

test('a work conversation that fails is an outcome, never an exception; later, a notice to the asking conversation', async () => {
  const { ctx, shared, ana } = setup({ work: async () => Promise.reject(new Error('provider down')) })
  const result = await createMessages(ctx, shared).send(ana, 'Bia', 'Oi?')
  assert.deepEqual(result, { outcome: 'falhou', target: 'Bia', answer: '', reason: 'error: provider down' })

  let fail
  const late = setup({ work: () => new Promise((_resolve, reject) => (fail = reject)) })
  assert.equal((await createMessages(late.ctx, late.shared, { waitMs: 10 }).send(late.ana, 'Bia', 'Oi?')).outcome, 'prazo')
  fail(new Error('provider down'))
  await settle()
  assert.deepEqual(late.agents.get('s-ana').received[0].content.map((part) => part.text), ['[Aviso do plugin] Bia não conseguiu responder. Motivo técnico: error: provider down'])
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
  await assert.rejects(messages.send(ana, 'Rui', 'oi'), /Não há bot chamado Rui\. Bots: Ana, Bia\./)
  await assert.rejects(messages.send(ana, 'ana', 'oi'), /você mesmo/)
  await assert.rejects(messages.send(ana, 'Bia', '  '), /Diga o que mandar/)
  await assert.rejects(messages.send(ana, 'Bia', 'x'.repeat(8001)), /passa de 8000/)
  await assert.rejects(messages.send(ana, 'Bia', 'oi', { sessionId: 's-parada' }), /não está ativa/)
})

test('a request made from inside a work conversation continues its chain, up to the limit', async () => {
  const { ctx, shared, ana, bia, starts } = setup()
  const messages = createMessages(ctx, shared)
  let from = ana
  let to = 'Bia'
  let sessionId = 's-ana'
  for (let i = 0; i < 6; i++) {
    await messages.send(from, to, `rodada ${i}`, { sessionId })
    // The next request comes from inside the work conversation this one opened.
    sessionId = starts.at(-1).spec.childId
    ;[from, to] = from === ana ? [bia, 'Ana'] : [ana, 'Bia']
  }
  await assert.rejects(messages.send(from, to, 'mais uma', { sessionId }), /corrente de mensagens entre bots passou de 6/)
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
  assert.deepEqual(biaAgent.received[0].content.map((part) => part.text), ['Mensagem de Ana (bot):', 'Aviso: terminei.'])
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
  assert.equal(await tool.execute({ para: 'Bia', mensagem: 'Cor?' }, { agent: { id: 's-ana' } }), 'Resposta de Bia:\nAzul.')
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
