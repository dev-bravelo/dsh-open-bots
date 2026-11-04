// Model errors for the models: the reason goes to the bot's context until it speaks again; the
// leader receives it once, when the request was the user's; the leader is not notified about
// itself; cancellation does not count; plugin notices go to the leader's context; a bot-to-bot
// question that failed returns the reason to whoever asked.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { ESCALATE_WINDOW_MS, FAILURE_CONTEXT, apply, createFailures, isCancel, reasonOf } from '../../src/host/failures.js'
import { createMessages } from '../../src/host/messages.js'
import * as roster from '../../src/host/roster.js'
import { harness, settle, sharedFor } from '../fakes.mjs'

const roots = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

const keyError = Object.assign(new Error('no API key for provider route "local"'), { code: 'MISSING_CREDENTIAL' })
const spoke = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })

async function setup() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-failures-'))
  roots.push(home)
  const h = harness()
  const shared = sharedFor()
  const notified = []
  shared.messages = { notify: async (target, text, from) => notified.push({ to: target.name, text, from }) }
  shared.notices = []
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const bia = await shared.roster.create({ name: 'Bia' }, { introduce: false })
  apply(h.ctx, {}, shared)
  await settle()
  // The bots' introduction also goes through notify; the test only looks at the failure notices.
  notified.length = 0
  const leader = shared.roster.leader()
  return { h, shared, notified, leader, bia, biaAgent: h.agents.get(bia.sessionId), leaderAgent: h.agents.get(leader.sessionId) }
}

test('the technical reason comes out on one line, with code and cause, without repeats; canceling is not a failure', () => {
  assert.equal(reasonOf(keyError), 'no API key for provider route "local" (MISSING_CREDENTIAL)')
  const nested = new Error('pedido falhou', { cause: Object.assign(new Error('fetch failed'), { cause: new Error('ECONNREFUSED 127.0.0.1:9') }) })
  assert.equal(reasonOf(nested), 'pedido falhou: fetch failed: ECONNREFUSED 127.0.0.1:9')
  assert.equal(reasonOf('x'.repeat(400)).length, 300)
  assert.equal(isCancel(Object.assign(new Error('x'), { name: 'AbortError' })), true)
  assert.equal(isCancel({ code: 'TURN_CANCELLED' }), true)
  assert.equal(isCancel({ code: 'UPSTREAM_ABORTED' }), false)
  assert.equal(isCancel(keyError), false)
})

test('the failure goes to the bot context and to the leader once; it clears when the bot speaks again', async () => {
  const { h, shared, notified, bia, biaAgent } = await setup()
  const context = biaAgent.contexts.find((spec) => spec.name === FAILURE_CONTEXT)
  assert.equal(context.text(), '')
  biaAgent.emit('agent/error', { agent: biaAgent, turn: 1, step: 1, error: keyError })
  assert.match(context.text(), /sua resposta anterior falhou .*Motivo técnico: no API key .*palavras simples/)
  assert.equal(shared.failures.get(bia.id).reason, reasonOf(keyError))
  await settle()
  assert.equal(notified.length, 1)
  assert.equal(notified[0].to, 'Assistente')
  assert.equal(notified[0].from, bia.sessionId)
  assert.match(notified[0].text, /^\[Aviso do plugin, não do usuário\] Bia não conseguiu responder/)
  // The same reason again, right away: the leader is not notified again.
  biaAgent.emit('agent/error', { agent: biaAgent, turn: 2, step: 1, error: keyError })
  await settle()
  assert.equal(notified.length, 1)
  // A reply with only a tool call does not count; a reply with text clears the failure.
  biaAgent.emitSession({ type: 'assistant/message', data: { message: { content: [{ type: 'toolCall', name: 'bash' }] } } })
  assert.ok(shared.failures.get(bia.id))
  biaAgent.emitSession(spoke('Voltei. O modelo estava sem chave.'))
  assert.equal(shared.failures.get(bia.id), undefined)
  assert.equal(context.text(), '')
  h.dispose()
})

test('the leader is not notified about itself, nor when another bot did the asking; canceling does not count', async () => {
  const { h, shared, notified, leader, bia, biaAgent, leaderAgent } = await setup()
  leaderAgent.emit('agent/error', { agent: leaderAgent, turn: 1, step: 1, error: keyError })
  assert.ok(shared.failures.get(leader.id))
  // Request from another bot: whoever asked receives the reason through the question, so the leader
  // does not. The Harness context block comes after the question and does not change who asked.
  biaAgent.session.snapshotEvents = () => [
    { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: leader.sessionId } } },
    { type: 'user/message', data: { source: { kind: 'runtime-context' } } },
  ]
  biaAgent.emit('agent/error', { agent: biaAgent, turn: 1, step: 1, error: keyError })
  assert.ok(shared.failures.get(bia.id))
  shared.failures.spoke(bia)
  biaAgent.emit('agent/error', { agent: biaAgent, turn: 2, step: 1, error: Object.assign(new Error('parado'), { name: 'AbortError' }) })
  assert.equal(shared.failures.get(bia.id), undefined)
  await settle()
  assert.equal(notified.length, 0)
  h.dispose()
})

test('a failure on a turn requested by the person or by a team-mode colleague goes to the leader', async () => {
  const { h, notified, biaAgent } = await setup()
  biaAgent.session.snapshotEvents = () => [
    { type: 'user/message', data: { source: { kind: 'user' } } },
    { type: 'user/message', data: { source: { kind: 'agent-message', form: 'relay', senderSessionId: 's-colega' } } },
    { type: 'user/message', data: { source: { kind: 'runtime-context' } } },
  ]
  biaAgent.emit('agent/error', { agent: biaAgent, turn: 1, step: 1, error: keyError })
  await settle()
  assert.equal(notified.length, 1)
  h.dispose()
})

test('the same reason notifies the leader again after 10 minutes', () => {
  let clock = 0
  const notified = []
  const leader = { id: 'l', name: 'Líder', leader: true, sessionId: 's-l' }
  const shared = { roster: { leader: () => leader }, messages: { notify: async (...args) => notified.push(args) } }
  const failures = createFailures(shared, { now: () => clock })
  const bia = { id: 'b', name: 'Bia', sessionId: 's-b' }
  failures.record(bia, keyError, undefined)
  clock += ESCALATE_WINDOW_MS - 1
  failures.record(bia, keyError, undefined)
  assert.equal(notified.length, 1)
  clock += 2
  failures.record(bia, keyError, undefined)
  assert.equal(notified.length, 2)
})

test('plugin notices go to the leader context until its next reply', async () => {
  const { h, shared, leader, leaderAgent } = await setup()
  const context = leaderAgent.contexts.find((spec) => spec.name === FAILURE_CONTEXT)
  shared.notices.push({ at: new Date(Date.now() + 1000).toISOString(), message: 'não foi possível guardar a prévia' })
  assert.equal(context.text(), '', 'an internal notice does not go to the leader')
  shared.notices.push({ at: new Date(Date.now() + 1000).toISOString(), message: 'o modelo nvidia/x de Bia não está no catálogo', user: true })
  assert.match(context.text(), /Avisos do plugin desde a sua última resposta[\s\S]*- o modelo nvidia\/x de Bia não está no catálogo/)
  leaderAgent.emitSession(spoke('Avisei o usuário.'))
  // The notice is stamped "now + 1 s"; the leader replied before, so it still shows up.
  assert.match(context.text(), /nvidia\/x/)
  shared.notices.length = 0
  assert.equal(context.text(), '')
  assert.equal(shared.roster.get(leader.id).leader, true)
  h.dispose()
})

test('a bot-to-bot question that failed returns the reason to whoever asked', async () => {
  const bots = [
    { id: 'ana', name: 'Ana', sessionId: 's-ana' },
    { id: 'bia', name: 'Bia', sessionId: 's-bia' },
  ]
  const shared = {
    roster: { list: () => bots, get: (id) => bots.find((bot) => bot.id === id) },
    failures: { since: (botId) => (botId === 'bia' ? { at: Date.now(), reason: 'MISSING_CREDENTIAL' } : undefined) },
  }
  const bia = { id: 's-bia', events: [], session: { snapshotEvents: () => bia.events }, followup() {}, whenIdle: async () => {} }
  const ctx = { agents: { get: (id) => (id === 's-bia' ? bia : { id, events: [], session: { snapshotEvents: () => [] }, followup() {}, whenIdle: async () => {} }) } }
  const result = await createMessages(ctx, shared).send(bots[0], 'Bia', 'oi?')
  assert.deepEqual(result, { outcome: 'falhou', target: 'Bia', answer: '', reason: 'MISSING_CREDENTIAL' })
})
