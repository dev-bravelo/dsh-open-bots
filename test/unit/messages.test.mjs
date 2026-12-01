// Bot talks to bot: delivery as an agent message, ask and wait, an answer that arrives after the
// time limit, a stopped conversation reopened, a chain with a hop limit and no deadlock.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createMessages } from '../../src/host/messages.js'
import { lastAsker } from '../../src/host/said.js'
import * as tools from '../../src/host/tools.js'

/** Fake conversation: keeps the messages received and answers with respond(text), when there is one. */
function conversation(id, respond = async () => undefined) {
  const agent = {
    id,
    events: [],
    received: [],
    idle: Promise.resolve(),
    session: { snapshotEvents: () => agent.events },
    followup(input) {
      agent.received.push(input)
      agent.events.push({ type: 'user/message', data: { source: input.source, content: input.content } })
      const text = input.content.map((part) => part.text).join('\n')
      agent.idle = (async () => {
        const reply = await respond(text, input)
        if (reply !== undefined) agent.events.push({ type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: reply }] } } })
      })()
    },
    whenIdle: () => agent.idle,
  }
  return agent
}

function setup({ bia = async () => 'Azul.', cold = false } = {}) {
  const bots = [
    { id: 'ana', name: 'Ana', sessionId: 's-ana' },
    { id: 'bia', name: 'Bia', sessionId: 's-bia' },
  ]
  const agents = new Map([['s-ana', conversation('s-ana')]])
  const biaAgent = conversation('s-bia', bia)
  if (!cold) agents.set('s-bia', biaAgent)
  const renamed = []
  const warnings = []
  const ctx = {
    agents: { get: (id) => agents.get(id) },
    sessionController: {
      async rename(request) {
        renamed.push(request)
        if (request.sessionId === 's-bia') agents.set('s-bia', biaAgent)
      },
    },
  }
  const records = []
  const shared = {
    roster: { list: () => bots, get: (id) => bots.find((bot) => bot.id === id), bySession: (sessionId) => bots.find((bot) => bot.sessionId === sessionId) },
    identity: { record: async (botId, entry) => records.push({ botId, ...entry }) },
    warn: (message) => warnings.push(message),
  }
  return { ctx, shared, bots, agents, biaAgent, renamed, warnings, records, ana: bots[0], bia: bots[1] }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

test('ask and wait: the answer comes back in the same turn, as an agent message on the target', async () => {
  const { ctx, shared, ana, biaAgent, records } = setup()
  const messages = createMessages(ctx, shared)
  const result = await messages.send(ana, 'bia', 'Qual a cor favorita do usuário?')
  assert.deepEqual(result, { outcome: 'respondida', target: 'Bia', answer: 'Azul.' })
  const [input] = biaAgent.received
  assert.deepEqual(input.source, { kind: 'agent-message', form: 'relay', senderSessionId: 's-ana' })
  assert.equal(input.role, 'user')
  assert.deepEqual(
    input.content.map((part) => part.text),
    ['Mensagem de Ana (bot):', 'Qual a cor favorita do usuário?', '(Sua resposta final neste turno volta para Ana.)'],
  )
  assert.deepEqual(records, [{ botId: 'ana', kind: 'message', to: 'Bia', text: 'Qual a cor favorita do usuário?' }])
})

test('after the time limit, the answer arrives later in the conversation of whoever asked', async () => {
  let finish
  const { ctx, shared, ana, agents } = setup({ bia: () => new Promise((resolve) => (finish = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 10 })
  const result = await messages.send(ana, 'Bia', 'Pesquisa longa?')
  assert.equal(result.outcome, 'prazo')
  finish('Terminei a pesquisa.')
  await settle()
  const [relay] = agents.get('s-ana').received
  assert.deepEqual(relay.source, { kind: 'agent-message', form: 'relay', senderSessionId: 's-bia' })
  assert.deepEqual(
    relay.content.map((part) => part.text),
    ['Resposta de Bia (bot):', 'Terminei a pesquisa.'],
  )
})

test('a stopped conversation is reopened by the controller before delivery', async () => {
  const { ctx, shared, ana, renamed, biaAgent } = setup({ cold: true })
  const result = await createMessages(ctx, shared).send(ana, 'Bia', 'Oi')
  assert.equal(result.outcome, 'respondida')
  assert.deepEqual(renamed, [{ sessionId: 's-bia', title: 'Bia' }])
  assert.equal(biaAgent.received.length, 1)
})

test('clear refusals: unknown target, to oneself, empty and too long', async () => {
  const { ctx, shared, ana } = setup()
  const messages = createMessages(ctx, shared)
  await assert.rejects(messages.send(ana, 'Rui', 'oi'), /Não há bot chamado Rui\. Bots: Ana, Bia\./)
  await assert.rejects(messages.send(ana, 'ana', 'oi'), /você mesmo/)
  await assert.rejects(messages.send(ana, 'Bia', '  '), /Diga o que mandar/)
  await assert.rejects(messages.send(ana, 'Bia', 'x'.repeat(8001)), /passa de 8000/)
})

test('the bot chain stops at the limit, skips Harness blocks and the team colleague, and restarts when the user speaks', async () => {
  const { ctx, shared, ana, bia, agents } = setup({ bia: async () => undefined })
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

test('a bot waiting on an answer is not waited on in return: no deadlock', async () => {
  let release
  const { ctx, shared, ana, bia } = setup({ bia: () => new Promise((resolve) => (release = resolve)) })
  const messages = createMessages(ctx, shared, { waitMs: 5000 })
  const asking = messages.send(ana, 'Bia', 'Pode verificar?')
  await settle()
  const back = await messages.send(bia, 'Ana', 'Preciso de um dado seu.')
  assert.equal(back.outcome, 'entregue')
  release('Verifiquei.')
  assert.equal((await asking).answer, 'Verifiquei.')
})

test('a one-way notice brings no answer back', async () => {
  const { ctx, shared, ana, agents } = setup({ bia: async () => 'Ok.' })
  const result = await createMessages(ctx, shared).send(ana, 'Bia', 'Aviso: terminei.', { wait: false })
  assert.equal(result.outcome, 'entregue')
  await settle()
  assert.equal(agents.get('s-ana').received.length, 0)
})

test('after the time limit, if the target already answered with bot_send, the answer does not arrive twice', async () => {
  let messages
  let finish
  const { ctx, shared, ana, bia, agents } = setup({
    bia: () =>
      new Promise((resolve) => {
        finish = async () => {
          await messages.send(bia, 'Ana', 'Resposta direta.', { wait: false })
          resolve('Mandei para a Ana.')
        }
      }),
  })
  messages = createMessages(ctx, shared, { waitMs: 10 })
  assert.equal((await messages.send(ana, 'Bia', 'Pergunta longa?')).outcome, 'prazo')
  await finish()
  await settle()
  const received = agents.get('s-ana').received.map((input) => input.content.map((part) => part.text).join(' '))
  assert.deepEqual(received, ['Mensagem de Bia (bot): Resposta direta. (Sua resposta final neste turno volta para Bia.)'])
})

test('the answer is only what came after our message, not earlier work by the target', async () => {
  const { ctx, shared, ana, biaAgent } = setup()
  biaAgent.followup = (input) => {
    biaAgent.events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Resultado de outra tarefa.' }] } } })
    biaAgent.events.push({ type: 'user/message', data: { source: input.source, content: input.content } })
    biaAgent.idle = Promise.resolve()
  }
  const result = await createMessages(ctx, shared).send(ana, 'Bia', 'Pergunta nova?')
  assert.deepEqual(result, { outcome: 'respondida', target: 'Bia', answer: '' })
})

test('the introduction of a new bot arrives as an agent message from whoever created it', async () => {
  const { ctx, shared, bia, biaAgent } = setup()
  await createMessages(ctx, shared).notify(bia, 'Você é Bia. Apresente-se.', 's-ana')
  assert.deepEqual(biaAgent.received[0].source, { kind: 'agent-message', form: 'relay', senderSessionId: 's-ana' })
})

test('bot_send: returns the answer, reports the time limit and refuses an ordinary conversation', async () => {
  const { ctx, shared } = setup()
  shared.messages = createMessages(ctx, shared)
  const tool = tools.botSend(shared)
  assert.equal(await tool.execute({ para: 'Bia', mensagem: 'Cor?' }, { agent: { id: 's-ana' } }), 'Resposta de Bia:\nAzul.')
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
