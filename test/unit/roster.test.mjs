// Roster: the leader is born only once, each bot has a conversation of its own with its name, and
// only a bot's conversation is recognized.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createModelService } from '../../src/host/model.js'
import * as roster from '../../src/host/roster.js'
import * as tools from '../../src/host/tools.js'
import { fakeAgent, fakeStorage, harness, settle, sharedFor } from '../fakes.mjs'

const BOT_TOOLS = ['bot_create', 'bot_models', 'bot_model', 'bot_identity_update', 'bot_profile_update', 'bot_undo', 'bot_appearance', 'bot_voice', 'bot_permission', 'bot_send', 'bot_memory_write', 'bot_memory_forget', 'bot_memory_recall']

const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-roster-'))
after(() => rmSync(home, { recursive: true, force: true }))

async function start(options) {
  const h = harness(options)
  const shared = sharedFor()
  roster.apply(h.ctx, { home }, shared)
  await settle()
  return { ...h, shared }
}

test('on the first open the leader Assistente is born, with a conversation, a name and an introduction', async () => {
  const { shared, calls, storage, dispose } = await start()
  const [leader, ...others] = shared.roster.list()
  assert.equal(others.length, 0)
  assert.equal(leader.name, roster.LEADER_NAME)
  assert.equal(leader.leader, true)
  assert.equal(calls.create.length, 1)
  assert.equal(calls.create[0].cwd, path.join(home, 'bots', leader.id, 'trabalho'))
  assert.ok(existsSync(calls.create[0].cwd))
  assert.equal(leader.sessionId, calls.create[0].sessionId)
  assert.deepEqual(calls.rename, [{ sessionId: leader.sessionId, title: 'Assistente' }])
  assert.equal(calls.prompt.length, 1)
  assert.match(calls.prompt[0].content[0].text, /bot líder/)
  assert.equal(storage.data.global.leaderCreated, true)
  dispose()
})

test('the leader is born only once, even after a restart', async () => {
  const storage = fakeStorage()
  const first = await start({ storage })
  first.dispose()
  const second = await start({ storage })
  assert.equal(second.shared.roster.list().length, 1)
  assert.equal(second.calls.create.length, 0)
  second.dispose()
})

test('once the only bot is deleted, the leader is not born again on its own', async () => {
  const storage = fakeStorage()
  const first = await start({ storage })
  await first.shared.roster.remove(first.shared.roster.leader().id)
  first.dispose()
  const second = await start({ storage })
  assert.equal(second.shared.roster.list().length, 0)
  second.dispose()
})

test('a bot without a conversation, as after an interrupted creation, gets one on open', async () => {
  const storage = fakeStorage()
  storage.data.global = { leaderCreated: true }
  storage.data.tables.set('bots', new Map([['b1', { id: 'b1', name: 'Rui', leader: true, createdAt: '2026-10-31T00:00:00.000Z' }]]))
  const { shared, calls, dispose } = await start({ storage })
  assert.equal(calls.create.length, 1)
  assert.equal(shared.roster.get('b1').sessionId, calls.create[0].sessionId)
  dispose()
})

test('opening leaves exactly one leader: the oldest, if there is none; the first, if there are two', async () => {
  const bot = (id, name, leader, createdAt) => [id, { id, name, leader, sessionId: `s-${id}`, createdAt }]
  const none = fakeStorage()
  none.data.global = { leaderCreated: true }
  none.data.tables.set('bots', new Map([bot('b2', 'Caio', false, '2026-10-31T02:00:00.000Z'), bot('b1', 'Ana', false, '2026-10-31T01:00:00.000Z')]))
  const first = await start({ storage: none })
  assert.equal(first.shared.roster.leader().name, 'Ana')
  first.dispose()

  const two = fakeStorage()
  two.data.global = { leaderCreated: true }
  two.data.tables.set('bots', new Map([bot('b1', 'Ana', true, '2026-10-31T01:00:00.000Z'), bot('b2', 'Caio', true, '2026-10-31T02:00:00.000Z')]))
  const second = await start({ storage: two })
  assert.deepEqual(
    second.shared.roster.list().filter((b) => b.leader).map((b) => b.name),
    ['Ana'],
  )
  second.dispose()
})

test('creating a bot: name required and not repeated; the new bot has a conversation and introduces itself', async () => {
  const { shared, calls, dispose } = await start()
  await assert.rejects(shared.roster.create({ name: '  ' }), /nome do bot é obrigatório/)
  await assert.rejects(shared.roster.create({ name: 'assistente' }), /Já existe um bot chamado assistente/)
  await assert.rejects(shared.roster.create({ name: 'x'.repeat(61) }), /O nome passa de 60/)
  const bia = await shared.roster.create({ name: ' Bia ', title: 'pesquisadora' })
  assert.equal(bia.name, 'Bia')
  assert.equal(bia.leader, false)
  assert.deepEqual(calls.rename.at(-1), { sessionId: bia.sessionId, title: 'Bia' })
  assert.match(calls.prompt.at(-1).content[0].text, /Você é Bia, pesquisadora/)
  assert.deepEqual(
    shared.roster.list().map((bot) => bot.name),
    ['Assistente', 'Bia'],
  )
  dispose()
})

test('without a leader, the new bot becomes the leader; switching the leader leaves just one', async () => {
  const storage = fakeStorage()
  storage.data.global = { leaderCreated: true }
  const { shared, dispose } = await start({ storage })
  const ana = await shared.roster.create({ name: 'Ana' }, { introduce: false })
  const caio = await shared.roster.create({ name: 'Caio' }, { introduce: false })
  assert.equal(ana.leader, true)
  assert.equal(caio.leader, false)
  await shared.roster.setLeader(caio.id)
  assert.deepEqual(
    shared.roster.list().map((bot) => [bot.name, bot.leader]),
    [
      ['Caio', true],
      ['Ana', false],
    ],
  )
  dispose()
})

test('the leader only leaves after being switched; deleting archives the conversations and removes the folder, except the user memory', async () => {
  const { shared, calls, dispose } = await start()
  const leader = shared.roster.leader()
  const bia = await shared.roster.create({ name: 'Bia' }, { introduce: false })
  const renewed = await shared.roster.newConversation(bia.id)
  const archived = []
  shared.archive = { sessions: async (ids) => (archived.push(...ids), ids.filter((id) => id === 'nenhuma')) }
  const userMemory = path.join(home, 'usuario', 'perfil.md')
  mkdirSync(path.dirname(userMemory), { recursive: true })
  writeFileSync(userMemory, '- gosta de café\n')
  const botDir = path.join(home, 'bots', bia.id)
  assert.ok(existsSync(botDir))
  await assert.rejects(shared.roster.remove(leader.id), /Troque o líder antes/)
  const result = await shared.roster.remove(bia.id)
  assert.equal(shared.roster.get(bia.id), undefined)
  assert.deepEqual(archived, [renewed.sessionId, bia.sessionId], 'the current conversation and the old ones')
  assert.deepEqual(result, { name: 'Bia', archived: 2, notArchived: 0, folderKept: false })
  assert.equal(existsSync(botDir), false, 'profile, own memory, files and photos are gone')
  assert.equal(existsSync(userMemory), true, 'the user memory, which the other bots read, stays')
  assert.ok(existsSync(calls.create[0].cwd), 'the leader folder is not touched')
  await assert.rejects(shared.roster.remove(bia.id), /Bot não encontrado/)
  delete shared.archive
  dispose()
})

test('a new conversation keeps the old one on the bot, takes the tools off it and already opens with the bot greeting', async () => {
  const { shared, agents, calls, dispose } = await start()
  tools.apply({ effect: (execute) => execute() }, {}, shared)
  const leader = shared.roster.leader()
  const old = leader.sessionId
  assert.deepEqual(agents.get(old).tools, BOT_TOOLS)
  const renewed = await shared.roster.newConversation(leader.id)
  // With no turn at all, the Harness would show a blank session that asks for a workspace.
  assert.equal(calls.prompt.at(-1).sessionId, renewed.sessionId)
  assert.match(calls.prompt.at(-1).content[0].text, /conversa nova com você, .*começar do zero.*memória, seus arquivos e suas rotinas continuam/)
  assert.notEqual(renewed.sessionId, old)
  assert.deepEqual(renewed.previousSessions, [old])
  assert.deepEqual(agents.get(old).tools, [])
  assert.deepEqual(agents.get(renewed.sessionId).tools, BOT_TOOLS)
  // If the messages module fails, the greeting goes through the ordinary prompt: the conversation is never left empty.
  const before = calls.prompt.length
  shared.messages = { notify: async () => Promise.reject(new Error('caiu')) }
  const again = await shared.roster.newConversation(leader.id)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(calls.prompt.length, before + 1)
  assert.equal(calls.prompt.at(-1).sessionId, again.sessionId)
  delete shared.messages
  assert.deepEqual(again.previousSessions, [old, renewed.sessionId])
  dispose()
})

test('recognizes only a bot conversation when it reopens', async () => {
  const { ctx, shared, dispose } = await start()
  const leader = shared.roster.leader()
  shared.scopes.detach(leader.sessionId)
  ctx.emit('agent/created', { agent: fakeAgent(leader.sessionId) })
  ctx.emit('agent/created', { agent: fakeAgent('session-comum') })
  assert.equal(shared.scopes.has(leader.sessionId), true)
  assert.equal(shared.scopes.has('session-comum'), false)
  ctx.emit('agent/disposed', { agent: { id: leader.sessionId } })
  assert.equal(shared.scopes.has(leader.sessionId), false)
  dispose()
})

test('bot_create: any bot creates; an ordinary conversation gets a clear refusal', async () => {
  const { shared, dispose } = await start()
  const tool = tools.botCreate(shared)
  const leader = shared.roster.leader()
  const done = await tool.execute({ name: 'Bia', title: 'pesquisadora' }, { agent: { id: leader.sessionId } })
  assert.match(done, /Bot criado: Bia, pesquisadora/)
  const bia = shared.roster.list().find((bot) => bot.name === 'Bia')
  assert.match(await tool.execute({ name: 'Caio' }, { agent: { id: bia.sessionId } }), /Bot criado: Caio/)
  assert.equal(shared.roster.get(shared.roster.list().find((bot) => bot.name === 'Caio').id).leader, false)
  await assert.rejects(tool.execute({ name: 'Rui' }, { agent: { id: 'session-comum' } }), /não é de um bot/)
  shared.roster = undefined
  await assert.rejects(tool.execute({ name: 'Caio' }, { agent: { id: leader.sessionId } }), /indisponível/)
  dispose()
})

test('bot model: when chosen, it goes to the conversation; outside the catalog, it is refused; null goes back to the default', async () => {
  const h = harness()
  const shared = sharedFor()
  shared.model = createModelService(h.ctx)
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const leader = shared.roster.leader()
  const saved = await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl' })
  assert.deepEqual(saved.model, { provider: 'nvidia', model: 'vl' })
  assert.deepEqual(h.models.get(leader.sessionId), { provider: 'nvidia', model: 'vl' })
  await assert.rejects(shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'sumiu' }), /não está no catálogo/)
  await assert.rejects(shared.roster.setModel(leader.id, { provider: 'nvidia' }), /precisa de provider e model/)
  await shared.roster.setModel(leader.id, null)
  assert.deepEqual(h.models.get(leader.sessionId), { provider: 'deepseek', model: 'chat' })
  await h.defaults.settled()
  assert.deepEqual(h.defaults.currentSelection(), { provider: 'deepseek', model: 'chat' })
  h.dispose()
})

test('with the model module stopped, choosing a model is refused instead of saved without taking effect', async () => {
  const { shared, dispose } = await start()
  const leader = shared.roster.leader()
  await assert.rejects(shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl' }), /módulo de modelo está esperando/)
  await assert.rejects(shared.roster.create({ name: 'Bia', model: { provider: 'nvidia', model: 'vl' } }), /módulo de modelo está esperando/)
  assert.equal(shared.roster.get(leader.id).model, null)
  assert.ok(await shared.roster.create({ name: 'Caio' }, { introduce: false }), 'with no model of its own, it creates normally')
  dispose()
})

test('a bot created with a model switches model before introducing itself', async () => {
  const h = harness()
  const shared = sharedFor()
  shared.model = createModelService(h.ctx)
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const before = h.calls.prompt.length
  const bia = await shared.roster.create({ name: 'Bia', model: { provider: 'nvidia', model: 'vl' } })
  assert.deepEqual(h.models.get(bia.sessionId), { provider: 'nvidia', model: 'vl' })
  assert.equal(h.calls.select.at(-1), `${bia.sessionId}=nvidia/vl`)
  assert.equal(h.calls.prompt.length, before + 1)
  h.dispose()
})

test('unmounted, the roster leaves the shared object and undoes the scopes', async () => {
  const { shared, dispose } = await start()
  const leader = shared.roster.leader()
  dispose()
  assert.equal(shared.roster, undefined)
  assert.equal(shared.scopes.has(leader.sessionId), false)
})

test('a model switch that fails on the conversation does not change the roster; switching pins the conversation', async () => {
  const h = harness()
  const shared = sharedFor()
  const { createModelService } = await import('../../src/host/model.js')
  shared.model = createModelService(h.ctx)
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const leader = shared.roster.leader()
  assert.equal(leader.modelPinned, false)
  const select = h.ctx.sessionController.selectModel
  h.ctx.sessionController.selectModel = async () => {
    throw new Error('a conversa recusou')
  }
  await assert.rejects(shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl' }), /a conversa recusou/)
  assert.equal(shared.roster.get(leader.id).model, null)
  h.ctx.sessionController.selectModel = select
  await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl' })
  await shared.roster.setModel(leader.id, null)
  const after = shared.roster.get(leader.id)
  assert.equal(after.model, null)
  assert.equal(after.modelPinned, true, 'back to the default, but the conversation stayed pinned: the module follows it')
  // A new conversation with no model follows the default on its own.
  const renewed = await shared.roster.newConversation(leader.id)
  assert.equal(renewed.modelPinned, false)
  h.dispose()
})
