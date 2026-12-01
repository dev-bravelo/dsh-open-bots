// Beginning of each bot's last message: only replies with text, on one line, cut at the limit;
// a new conversation starts with no preview; the listener leaves along with the module.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { PREVIEW_LIMIT, apply, previewOf } from '../../src/host/preview.js'
import * as roster from '../../src/host/roster.js'
import { fakeAgent, harness, settle, sharedFor } from '../fakes.mjs'

const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-preview-'))
after(() => rmSync(home, { recursive: true, force: true }))

const said = (...parts) => ({ type: 'assistant/message', time: Date.UTC(2026, 10, 1, 12), data: { message: { content: parts } } })

test('the text becomes a single line and is cut at the limit', () => {
  assert.equal(previewOf({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'Oi,\n\n  tudo  bem?' }] }), 'Oi, tudo bem?')
  assert.equal(previewOf({ content: [{ type: 'toolCall', name: 'bash' }] }), '')
  assert.equal(
    previewOf({ content: [{ type: 'text', text: '## Resumo\nOi! Sou o **Assistente**.\n- veja o `arquivo.md`\n- e o [guia](https://exemplo.com)' }] }),
    'Resumo Oi! Sou o Assistente. veja o arquivo.md e o guia',
  )
  const long = previewOf({ content: [{ type: 'text', text: 'a'.repeat(500) }] })
  assert.equal(Array.from(long).length, PREVIEW_LIMIT)
  assert.ok(long.endsWith('…'))
})

test('the last reply of the bot goes to the roster; a tool call without text and other records do not', async () => {
  const h = harness()
  const shared = sharedFor()
  roster.apply(h.ctx, { home }, shared)
  await settle()
  apply(h.ctx, {}, shared)
  const leader = shared.roster.leader()
  const agent = h.agents.get(leader.sessionId)
  agent.emitSession({ type: 'user/message', data: { content: [{ type: 'text', text: 'oi' }] } })
  // A subagent opened by the bot speaks in the same scope, but in another session: it does not count.
  agent.emitSession(said({ type: 'text', text: 'resposta do subagente' }), { id: 'sub-1' })
  agent.emitSession(said({ type: 'toolCall', name: 'bash' }))
  await settle()
  assert.equal(shared.roster.get(leader.id).lastMessage, null)
  agent.emitSession(said({ type: 'text', text: 'Parei. Nenhuma rodada está em andamento.' }))
  await settle()
  assert.deepEqual(shared.roster.get(leader.id).lastMessage, { text: 'Parei. Nenhuma rodada está em andamento.', at: '2026-11-01T12:00:00.000Z' })
  const version = shared.roster.version
  agent.emitSession(said({ type: 'text', text: 'Parei. Nenhuma rodada está em andamento.' }))
  await settle()
  assert.equal(shared.roster.version, version, 'the same preview is not saved again')
  // New conversation: the preview of the old one no longer applies.
  const renewed = await shared.roster.newConversation(leader.id)
  assert.equal(renewed.lastMessage, null)
  // Bots only: the old conversation stays the bot's, so its newest reply is the bot's last message.
  agent.emitSession(said({ type: 'text', text: 'conversa antiga' }))
  await settle()
  assert.equal(shared.roster.get(leader.id).lastMessage?.text, 'conversa antiga')
  h.dispose()
})

test("a work conversation answers another bot: its replies are not the bot's last message", async () => {
  const h = harness()
  const shared = sharedFor()
  roster.apply(h.ctx, { home }, shared)
  await settle()
  apply(h.ctx, {}, shared)
  const leader = shared.roster.leader()
  shared.roster.addWork('trabalho-1', leader.id)
  const work = fakeAgent('trabalho-1')
  shared.scopes.attach(work)
  work.emitSession(said({ type: 'text', text: 'resposta para outro bot' }))
  await settle()
  assert.equal(shared.roster.get(leader.id).lastMessage, null)
  h.dispose()
})
