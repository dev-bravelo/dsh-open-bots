// Roster: the leader is born only once, each bot has a conversation of its own with its name, and
// only a bot's conversation is recognized.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import * as failures from '../../src/host/failures.js'
import { createModelService } from '../../src/host/model.js'
import * as roster from '../../src/host/roster.js'
import * as sessionLog from '../../src/host/sessionlog.js'
import { parseBot } from '../../src/host/storage.js'
import { botPaths, isInside, samePath } from '../../src/shared/paths.js'
import * as tools from '../../src/host/tools.js'
import { fakeAgent, fakeStorage, harness, settle, sharedFor } from '../fakes.mjs'

const BOT_TOOLS = ['bot_create', 'bot_models', 'bot_model', 'bot_identity_update', 'bot_profile_update', 'bot_undo', 'bot_appearance', 'bot_voice', 'bot_permission', 'bot_send', 'bot_groups', 'bot_group_send', 'bot_memory_write', 'bot_memory_forget', 'bot_memory_recall']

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

test('a new conversation keeps the old one on the bot, with its tools, and already opens with the bot greeting', async () => {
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
  // Bots only: the earlier conversation stays the bot's, tools included.
  assert.deepEqual(agents.get(old).tools, BOT_TOOLS)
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
  ctx.emit('agent/created', { agent: fakeAgent(leader.sessionId), source: 'resume' })
  ctx.emit('agent/created', { agent: fakeAgent('session-comum'), source: 'resume' })
  await settle()
  assert.equal(shared.scopes.has(leader.sessionId), true)
  assert.equal(shared.scopes.has('session-comum'), false)
  assert.equal(shared.roster.bySession('session-comum'), undefined)
  ctx.emit('agent/disposed', { agent: { id: leader.sessionId } })
  assert.equal(shared.scopes.has(leader.sessionId), false)
  dispose()
})

// Bots only (docs/bots-only.md): every conversation the person starts is a bot's.
test('a new conversation the person starts becomes the newest conversation of the leader, scoped before its first step', async () => {
  const { ctx, shared, calls, dispose } = await start()
  const leader = shared.roster.leader()
  const before = leader.sessionId
  const agent = fakeAgent('sessao-nova')
  // The agent loop of 0.2.2-rc.1 announces a new conversation with "startup".
  ctx.emit('agent/created', { agent, source: 'startup' })
  await settle()
  const after = shared.roster.leader()
  assert.equal(after.sessionId, 'sessao-nova')
  // The bot's name pins the title: the automatic title would read on screen as a rename of the bot.
  assert.deepEqual(calls.rename.at(-1), { sessionId: 'sessao-nova', title: leader.name })
  assert.deepEqual(after.previousSessions, [before])
  assert.equal(shared.scopes.has('sessao-nova'), true)
  assert.equal(shared.roster.bySession('sessao-nova').id, leader.id)
  // The earlier conversation stays the bot's.
  assert.equal(shared.roster.bySession(before).id, leader.id)
  dispose()
})

test('a new conversation goes to the bot the person opened last', async () => {
  const { ctx, shared, dispose } = await start()
  const bia = await shared.roster.create({ name: 'Bia' }, { introduce: false })
  shared.roster.focus(bia.id)
  ctx.emit('agent/created', { agent: fakeAgent('sessao-da-bia'), source: 'session' })
  await settle()
  assert.equal(shared.roster.get(bia.id).sessionId, 'sessao-da-bia')
  assert.notEqual(shared.roster.leader().sessionId, 'sessao-da-bia')
  // An unknown id is ignored: the leader stays the fallback.
  shared.roster.focus('b000000000000')
  ctx.emit('agent/created', { agent: fakeAgent('sessao-dois'), source: 'create' })
  await settle()
  assert.equal(shared.roster.get(bia.id).sessionId, 'sessao-dois')
  dispose()
})

test('subagents, children, reopened conversations and the roster own conversations are not adopted', async () => {
  const { ctx, shared, calls, dispose } = await start()
  const leader = shared.roster.leader()
  const child = fakeAgent('filho')
  child.session.header = { origin: 'subagent' }
  const forked = fakeAgent('filho-de-alguem')
  forked.session.header = { parentSessionId: leader.sessionId }
  ctx.emit('agent/created', { agent: child, source: 'create' })
  ctx.emit('agent/created', { agent: forked, source: 'create' })
  ctx.emit('agent/created', { agent: fakeAgent('reaberta'), source: 'resume' })
  ctx.emit('agent/created', { agent: fakeAgent('reaberta-2'), source: { kind: 'resume' } })
  await settle()
  for (const id of ['filho', 'filho-de-alguem', 'reaberta', 'reaberta-2']) {
    assert.equal(shared.roster.bySession(id), undefined, id)
    assert.equal(shared.scopes.has(id), false, id)
  }
  assert.equal(shared.roster.leader().sessionId, leader.sessionId)
  // The roster's own new conversation is recorded once, by the roster, not adopted on top.
  const renewed = await shared.roster.newConversation(leader.id)
  await settle()
  assert.equal(renewed.sessionId, calls.create.at(-1).sessionId)
  assert.deepEqual(shared.roster.leader().previousSessions, [leader.sessionId])
  assert.equal(shared.scopes.has(leader.sessionId), true, 'the earlier conversation keeps its scope')
  dispose()
})

test("a work conversation registered before birth runs as the bot from its first step and never enters the bot's record", async () => {
  const { ctx, shared, dispose } = await start()
  const bia = await shared.roster.create({ name: 'Bia' }, { introduce: false })
  const before = structuredClone(shared.roster.get(bia.id))
  shared.roster.addWork('trabalho-1', bia.id)
  shared.roster.addWork('trabalho-de-ninguem', 'b000000000000')
  const child = fakeAgent('trabalho-1')
  child.session.header = { origin: 'subagent', parentSessionId: shared.roster.leader().sessionId }
  ctx.emit('agent/created', { agent: child, source: 'create' })
  await settle()
  assert.equal(shared.roster.bySession('trabalho-1')?.id, bia.id)
  assert.equal(shared.roster.isWork('trabalho-1'), true)
  assert.equal(shared.roster.isWork('trabalho-de-ninguem'), false, 'only for a bot that exists')
  assert.equal(shared.scopes.has('trabalho-1'), true, 'persona, memory and tools are installed at birth')
  // There, the bot asks other bots, reads memory and changes itself, even at another bot's request; it
  // does not create bots, write memory or change its permission mode (maintainer's decision, 2026-12-02).
  tools.apply({ effect: (execute) => execute() }, {}, shared)
  const work = ['bot_appearance', 'bot_groups', 'bot_identity_update', 'bot_memory_recall', 'bot_model', 'bot_models', 'bot_profile_update', 'bot_send', 'bot_undo', 'bot_voice']
  assert.deepEqual([...child.tools].sort(), work)
  // A group conversation also takes a subject to the bot's private chat; a work conversation does not.
  shared.roster.addWork('grupo-1', bia.id)
  shared.meeting = { groupOf: (sessionId) => (sessionId === 'grupo-1' ? { roomId: 'g1', botId: bia.id } : undefined) }
  const inGroup = fakeAgent('grupo-1')
  inGroup.session.header = { origin: 'subagent', parentSessionId: shared.roster.leader().sessionId }
  ctx.emit('agent/created', { agent: inGroup, source: 'create' })
  await settle()
  assert.deepEqual([...inGroup.tools].sort(), [...work, 'bot_private_send'].sort())
  // If telling a group conversation apart fails, the conversation still gets its work tools.
  shared.roster.addWork('grupo-2', bia.id)
  shared.meeting = {
    groupOf: () => {
      throw new Error('arquivo travado')
    },
  }
  const unsure = fakeAgent('grupo-2')
  unsure.session.header = { origin: 'subagent', parentSessionId: shared.roster.leader().sessionId }
  ctx.emit('agent/created', { agent: unsure, source: 'create' })
  await settle()
  assert.deepEqual([...unsure.tools].sort(), work)
  delete shared.meeting
  // A failure there is that request's outcome: no failure listener, no failure context.
  failures.apply({ effect: (execute) => execute() }, {}, shared)
  assert.equal(child.contexts.length, 0)
  assert.deepEqual(shared.roster.get(bia.id), before, 'not adopted: the record is untouched')
  // Deleting the bot takes its work conversations along.
  await shared.roster.remove(bia.id)
  assert.equal(shared.roster.isWork('trabalho-1'), false)
  assert.equal(shared.scopes.has('trabalho-1'), false)
  dispose()
})

test('deleting a bot detaches every conversation it had', async () => {
  const { ctx, shared, dispose } = await start()
  const bia = await shared.roster.create({ name: 'Bia' }, { introduce: false })
  shared.roster.focus(bia.id)
  ctx.emit('agent/created', { agent: fakeAgent('sessao-velha-da-bia'), source: 'create' })
  await settle()
  const sessions = [shared.roster.get(bia.id).sessionId, ...shared.roster.get(bia.id).previousSessions]
  assert.equal(sessions.length, 2)
  await shared.roster.remove(bia.id)
  for (const id of sessions) assert.equal(shared.scopes.has(id), false, id)
  // With the focused bot gone, new conversations go back to the leader.
  ctx.emit('agent/created', { agent: fakeAgent('depois'), source: 'create' })
  await settle()
  assert.equal(shared.roster.leader().sessionId, 'depois')
  dispose()
})

test('a reopened blank draft is adopted; a reopened conversation with messages is not', async () => {
  const { ctx, shared, dispose } = await start()
  const draft = fakeAgent('rascunho')
  draft.session.snapshotEvents = () => [{ type: 'session/title', data: {} }]
  const used = fakeAgent('usada')
  used.session.snapshotEvents = () => [{ type: 'user/message', data: {} }]
  const unknown = fakeAgent('sem-historico')
  ctx.emit('agent/created', { agent: draft, source: 'resume' })
  ctx.emit('agent/created', { agent: used, source: 'resume' })
  ctx.emit('agent/created', { agent: unknown, source: 'resume' })
  await settle()
  assert.equal(shared.roster.bySession('rascunho')?.id, shared.roster.leader().id)
  assert.equal(shared.roster.bySession('usada'), undefined)
  assert.equal(shared.roster.bySession('sem-historico'), undefined)
  dispose()
})

test('a draft is the bot\'s at once but becomes current only with the person\'s first message', async () => {
  const { ctx, shared, agents, calls, dispose } = await start()
  const leader = shared.roster.leader()
  const used = leader.sessionId
  const first = fakeAgent('rascunho-1')
  first.session.snapshotEvents = () => []
  agents.set('rascunho-1', first)
  ctx.emit('agent/created', { agent: first, source: 'startup' })
  await settle()
  // The bot's already: scope and title in place before the first step; the real conversation stays current.
  assert.equal(shared.roster.bySession('rascunho-1')?.id, leader.id)
  assert.equal(shared.scopes.has('rascunho-1'), true)
  assert.deepEqual(calls.rename.at(-1), { sessionId: 'rascunho-1', title: leader.name })
  assert.equal(shared.roster.leader().sessionId, used)
  // A second unused draft replaces the first instead of piling up.
  const second = fakeAgent('rascunho-2')
  second.session.snapshotEvents = () => []
  agents.set('rascunho-2', second)
  ctx.emit('agent/created', { agent: second, source: 'startup' })
  await settle()
  assert.deepEqual(shared.roster.leader().previousSessions, ['rascunho-2'])
  assert.equal(shared.scopes.has('rascunho-1'), false)
  assert.equal(shared.roster.leader().sessionId, used)
  // The person writes in it: it becomes current, and the real one goes to the earlier ones.
  second.emitSession({ type: 'user/message', data: { content: [{ type: 'text', text: 'oi' }] } })
  await settle()
  const after = shared.roster.leader()
  assert.equal(after.sessionId, 'rascunho-2')
  assert.deepEqual(after.previousSessions, [used])
  // A message in a subagent the draft opened does not count.
  const third = fakeAgent('rascunho-3')
  third.session.snapshotEvents = () => []
  agents.set('rascunho-3', third)
  ctx.emit('agent/created', { agent: third, source: 'startup' })
  await settle()
  third.emitSession({ type: 'user/message', data: {} }, { id: 'sub-1' })
  await settle()
  assert.equal(shared.roster.leader().sessionId, 'rascunho-2')
  // Closed without a message, a draft leaves the bot's earlier conversations; one with messages stays.
  ctx.emit('agent/disposed', { agent: third })
  await settle()
  assert.equal(shared.roster.leader().previousSessions.includes('rascunho-3'), false)
  assert.equal(shared.roster.bySession('rascunho-3'), undefined)
  const kept = fakeAgent(used)
  kept.session.snapshotEvents = () => [{ type: 'user/message' }]
  ctx.emit('agent/disposed', { agent: kept })
  await settle()
  assert.deepEqual(shared.roster.leader().previousSessions, [used])
  // The draft replaced earlier, written in after all, is the bot's again: current, with its scope.
  first.emitSession({ type: 'user/message', data: {} })
  await settle()
  assert.equal(shared.roster.leader().sessionId, 'rascunho-1')
  assert.equal(shared.scopes.has('rascunho-1'), true)
  assert.deepEqual(shared.roster.leader().previousSessions, [used, 'rascunho-2'])
  dispose()
})

test('a draft gets the bot model before its first step, while the current conversation keeps its own', async () => {
  const h = harness()
  const shared = sharedFor()
  shared.model = createModelService(h.ctx)
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const leader = shared.roster.leader()
  const vl = { provider: 'nvidia', model: 'vl' }
  await shared.roster.setModel(leader.id, vl)
  const draft = fakeAgent('rascunho-modelo')
  draft.session.snapshotEvents = () => []
  h.agents.set('rascunho-modelo', draft)
  h.ctx.emit('agent/created', { agent: draft, source: 'startup' })
  await settle()
  assert.deepEqual(h.models.get('rascunho-modelo'), vl, 'the draft runs its first step on the bot model')
  assert.equal(shared.roster.leader().sessionId, leader.sessionId, 'the current conversation is still the real one')
  h.dispose()
})

test('a draft opened before the roster storage is ready is adopted when the roster opens', async () => {
  const h = harness()
  const early = fakeAgent('rascunho-cedo')
  early.session.snapshotEvents = () => []
  const used = fakeAgent('usada-cedo')
  used.session.snapshotEvents = () => [{ type: 'user/message' }]
  h.agents.set('rascunho-cedo', early)
  h.agents.set('usada-cedo', used)
  const shared = sharedFor()
  roster.apply(h.ctx, { home }, shared)
  await settle()
  await settle()
  assert.equal(shared.roster.bySession('rascunho-cedo')?.id, shared.roster.leader().id)
  assert.equal(shared.scopes.has('rascunho-cedo'), true)
  assert.equal(shared.roster.bySession('usada-cedo'), undefined)
  assert.equal(shared.roster.bySession(''), undefined)
  h.dispose()
})

test('isDraft: no message from the person or the model', () => {
  assert.equal(roster.isDraft({ session: { snapshotEvents: () => [] } }), true)
  assert.equal(roster.isDraft({ session: { snapshotEvents: () => [{ type: 'assistant/message' }] } }), false)
  assert.equal(roster.isDraft({ session: {} }), false)
  assert.equal(roster.isDraft(undefined), false)
  // A session that can no longer give its events (already closed) is not taken for a draft.
  assert.equal(roster.isDraft({ session: { snapshotEvents: () => { throw new Error('fechada') } } }), false)
})

test('isResume: only a reopening counts', () => {
  assert.equal(roster.isResume('resume'), true)
  assert.equal(roster.isResume({ kind: 'resume' }), true)
  assert.equal(roster.isResume({ type: 'resume' }), true)
  // "startup" is how the agent loop announces a NEW conversation (0.2.2-rc.1).
  for (const source of [undefined, null, 'startup', 'create', 'session', { kind: 'startup' }, 'delegation']) assert.equal(roster.isResume(source), false, String(source))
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

test('a reasoning level is saved only when the model offers it, and never blocks the change', async () => {
  const h = harness()
  const shared = sharedFor()
  shared.model = createModelService(h.ctx)
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const leader = shared.roster.leader()
  // The fake vl offers low and high.
  assert.deepEqual((await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })).model, { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })
  assert.deepEqual((await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl', reasoningEffort: 'max' })).model, { provider: 'nvidia', model: 'vl' })
  assert.equal('brain' in leader, false, 'a new bot carries no brain fields')
  assert.equal('brainMode' in leader, false)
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
  // A new conversation without a recorded previous selection or bot.model clears modelPinned and follows the default on its own.
  const renewed = await shared.roster.newConversation(leader.id)
  assert.equal(renewed.modelPinned, false)
  h.dispose()
})

// Folder of a conversation (docs/bots-only.md, "Folder"): chosen by the person at the start of the
// conversation, never moved afterwards, and never by a tool of the bot.
test("a voice conversation is a copy of the chat: the bot's from birth, with all its tools, and never adopted as the bot's chat", async () => {
  const { ctx, shared, agents, dispose } = await start()
  tools.apply({ effect: (execute) => execute() }, {}, shared)
  const leader = shared.roster.leader()
  const before = structuredClone(leader)
  // The Harness creates the copy's agent while the copy is still being made, as a root conversation with a
  // history: exactly what the roster would adopt as the bot's newest chat ("bots only").
  const made = []
  const voiceId = await shared.roster.forkVoice(leader.id, async (sessionId) => {
    made.push(sessionId)
    const copy = fakeAgent('voz-1')
    agents.set('voz-1', copy)
    withLog(agents, 'voz-1', [personLine('oi')])
    ctx.emit('agent/created', { agent: copy, source: 'create' })
    await settle()
    return 'voz-1'
  })
  assert.deepEqual(made, [leader.sessionId], 'the copy is of the current chat')
  assert.equal(voiceId, 'voz-1')
  assert.deepEqual(shared.roster.get(leader.id), before, "the bot's record is untouched: the chat stays its current conversation")
  assert.equal(shared.roster.bySession('voz-1')?.id, leader.id)
  assert.equal(shared.roster.isVoice('voz-1'), true)
  assert.equal(shared.roster.isWork('voz-1'), false, 'it is the bot talking to the person, not a work conversation')
  assert.equal(shared.scopes.has('voz-1'), true, 'persona, memory and tools are installed')
  assert.ok(agents.get('voz-1').tools.includes('bot_memory_write'), 'all the tools of the chat, unlike a work conversation')
  assert.ok(agents.get('voz-1').tools.includes('bot_groups'), 'group inspection works in voice calls too')
  assert.ok(agents.get('voz-1').tools.includes('bot_main_send'), 'and the one that hands a job over to the chat')
  assert.ok(!agents.get(leader.sessionId).tools.includes('bot_main_send'), 'which the chat itself does not have')
  assert.ok(!agents.get('voz-1').tools.includes('bot_send'), 'asking another bot waits for it: that is work for the chat')
  shared.roster.dropVoice('voz-1')
  assert.equal(shared.roster.bySession('voz-1'), undefined)
  assert.equal(shared.scopes.has('voz-1'), false)
  // Outside a copy, a conversation born with a history is adopted, as before.
  const other = fakeAgent('outra')
  agents.set('outra', other)
  withLog(agents, 'outra', [personLine('oi')])
  ctx.emit('agent/created', { agent: other, source: 'create' })
  await settle()
  assert.equal(shared.roster.leader().sessionId, 'outra')
  // A copy that fails leaves nothing behind and does not keep blocking adoptions.
  await assert.rejects(shared.roster.forkVoice(leader.id, async () => { throw new Error('sem cópia') }), /sem cópia/)
  await assert.rejects(shared.roster.forkVoice(leader.id, async (sessionId) => sessionId), /não devolveu uma conversa nova/)
  dispose()
})

const personLine = (text) => ({ type: 'user/message', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text }] } } })
const botLine = (text) => ({ type: 'user/message', data: { message: { source: { kind: 'agent-message' }, content: [{ type: 'text', text }] } } })
/** Gives a fake conversation a log the roster can read. */
function withLog(agents, sessionId, events = []) {
  agents.get(sessionId).session.snapshotEvents = () => [...events]
  return events
}

test('folder: a conversation is born in the bot\'s own folder, and a folder chosen before the first message takes its place', async () => {
  const { shared, agents, calls, dispose } = await start()
  const archived = []
  shared.archive = { sessions: async (ids) => (archived.push(...ids), []) }
  const project = mkdtempSync(path.join(os.tmpdir(), 'open-bots-project-'))
  const leader = shared.roster.leader()
  const own = path.join(home, 'bots', leader.id, 'trabalho')
  const first = leader.sessionId
  withLog(agents, first, [botLine('abertura')])
  assert.deepEqual(await shared.roster.conversationFolder(first), { botId: leader.id, folder: null, known: true, own, canChoose: true, recent: [] })

  const moved = await shared.roster.startIn(leader.id, { sessionId: first, folder: `${project}${path.sep}` })
  assert.notEqual(moved.sessionId, first)
  assert.equal(calls.create.at(-1).cwd, project, 'the conversation is born in the chosen folder')
  assert.deepEqual(archived, [first], 'the untouched conversation is archived')
  assert.deepEqual(moved.previousSessions, [], 'and leaves the bot')
  assert.deepEqual(moved.recentFolders, [project])
  assert.equal(calls.prompt.at(-1).sessionId, moved.sessionId, 'the bot greets in the new conversation')
  assert.ok(existsSync(own), 'the bot keeps its own folder')
  withLog(agents, moved.sessionId, [botLine('abertura')])
  assert.deepEqual(await shared.roster.conversationFolder(moved.sessionId), { botId: leader.id, folder: project, known: true, own, canChoose: true, recent: [project] })

  // The same folder again changes nothing; "no folder" goes back to the bot's own.
  const creations = calls.create.length
  assert.equal((await shared.roster.startIn(leader.id, { sessionId: moved.sessionId, folder: process.platform === 'win32' ? project.toUpperCase() : project })).sessionId, moved.sessionId, 'the same folder, whatever the case on Windows')
  assert.equal(calls.create.length, creations)
  const back = await shared.roster.startIn(leader.id, { sessionId: moved.sessionId, folder: null })
  assert.equal(calls.create.at(-1).cwd, own)
  assert.deepEqual(back.recentFolders, [project], 'the chosen folder stays among the recent ones')
  assert.deepEqual(archived, [first, moved.sessionId])

  // A new conversation never inherits the folder: it is the person's choice each time.
  withLog(agents, back.sessionId, [botLine('abertura'), personLine('oi')])
  const fresh = await shared.roster.newConversation(leader.id)
  assert.equal(calls.create.at(-1).cwd, own)
  assert.deepEqual(fresh.previousSessions, [back.sessionId])
  rmSync(project, { recursive: true, force: true })
  delete shared.archive
  dispose()
})

test('folder: after the person\'s first message it no longer changes, and only the current conversation takes one', async () => {
  const { shared, agents, calls, dispose } = await start()
  shared.archive = { sessions: async () => [] }
  const project = mkdtempSync(path.join(os.tmpdir(), 'open-bots-project-'))
  const leader = shared.roster.leader()
  const first = leader.sessionId
  // The opening sent through the ordinary prompt (no messages module) is not the person's line.
  const events = withLog(agents, first, [personLine(roster.freshStart(leader))])
  assert.equal((await shared.roster.conversationFolder(first)).canChoose, true)
  events.push(personLine('vamos trabalhar'))
  assert.equal((await shared.roster.conversationFolder(first)).canChoose, false)
  const before = calls.create.length
  await assert.rejects(shared.roster.startIn(leader.id, { sessionId: first, folder: project }), /já começou, e a pasta de uma conversa não muda/)
  assert.equal(calls.create.length, before)

  const next = await shared.roster.newConversation(leader.id)
  withLog(agents, next.sessionId, [])
  await assert.rejects(shared.roster.startIn(leader.id, { sessionId: first, folder: project }), /conversa atual do bot/)
  await assert.rejects(shared.roster.startIn(leader.id, { folder: project }), /conversa atual do bot/)
  // A conversation whose history cannot be read counts as started.
  delete agents.get(next.sessionId).session.snapshotEvents
  await assert.rejects(shared.roster.startIn(leader.id, { sessionId: next.sessionId, folder: project }), /já começou/)
  await assert.rejects(shared.roster.conversationFolder('sem-dono'), /não é de um bot/)
  rmSync(project, { recursive: true, force: true })
  delete shared.archive
  dispose()
})

test('folder: a path is checked before anything changes, and a conversation that cannot be archived stays the bot\'s', async () => {
  const { shared, agents, calls, warnings, dispose } = await start()
  const project = mkdtempSync(path.join(os.tmpdir(), 'open-bots-project-'))
  const file = path.join(project, 'arquivo.txt')
  writeFileSync(file, 'x')
  const leader = shared.roster.leader()
  const first = leader.sessionId
  withLog(agents, first, [])
  const before = calls.create.length
  const refuse = (folder, why) => assert.rejects(shared.roster.startIn(leader.id, { sessionId: first, folder }), why)
  await refuse('projetos/site', /caminho completo/)
  await refuse(path.join(project, 'nao-existe'), /não existe ou não é uma pasta/)
  await refuse(file, /não existe ou não é uma pasta/)
  await refuse(path.join(home, 'bots'), /dados do plugin/)
  await refuse(home, /dados do plugin/)
  await refuse(`${path.parse(project).root}${'x'.repeat(1001)}`, /passa de 1000 caracteres/)
  await refuse(42, /Diga a pasta/)
  assert.equal(calls.create.length, before, 'no conversation is created for a refused folder')
  assert.deepEqual(shared.roster.get(leader.id).recentFolders, [])

  // Without the archive module the untouched conversation is kept among the earlier ones, with a notice.
  const moved = await shared.roster.startIn(leader.id, { sessionId: first, folder: project })
  assert.deepEqual(moved.previousSessions, [first])
  assert.ok(warnings.some((message) => /não foi arquivada e ficou entre as anteriores/.test(message)))
  rmSync(project, { recursive: true, force: true })
  dispose()
})

test('folder: a line the person writes while the folder is being chosen keeps the old conversation instead of archiving it', async () => {
  const { shared, agents, dispose } = await start()
  const archived = []
  shared.archive = { sessions: async (ids) => (archived.push(...ids), []) }
  const project = mkdtempSync(path.join(os.tmpdir(), 'open-bots-project-'))
  const leader = shared.roster.leader()
  const first = leader.sessionId
  // Untouched when the choice is checked; the person's line is there when the new conversation is ready.
  let reads = 0
  agents.get(first).session.snapshotEvents = () => (reads++ === 0 ? [] : [personLine('espera, uma coisa antes')])
  const moved = await shared.roster.startIn(leader.id, { sessionId: first, folder: project })
  assert.deepEqual(archived, [], 'what the person said is not archived')
  assert.deepEqual(moved.previousSessions, [first], 'the conversation stays the bot\'s')
  assert.notEqual(moved.sessionId, first)
  rmSync(project, { recursive: true, force: true })
  delete shared.archive
  dispose()
})
test('folder: a conversation that is not loaded is read from the stored log, for its folder and for whether it began', async () => {
  const { shared, agents, calls, dispose } = await start()
  shared.archive = { sessions: async () => [] }
  const project = mkdtempSync(path.join(os.tmpdir(), 'open-bots-project-'))
  const leader = shared.roster.leader()
  const first = leader.sessionId
  const own = path.join(home, 'bots', leader.id, 'trabalho')
  // After the app starts: the conversation is on screen, and its agent only comes with the next turn.
  agents.delete(first)
  assert.deepEqual(await shared.roster.conversationFolder(first), { botId: leader.id, folder: null, known: false, own, canChoose: false, recent: [] }, 'with no log either, nothing is claimed')
  const asked = []
  let stored = { session: { cwd: own }, events: [botLine('abertura')] }
  shared.sessionLog = { read: async (sessionId) => (asked.push(sessionId), stored) }
  assert.deepEqual(await shared.roster.conversationFolder(first), { botId: leader.id, folder: null, known: true, own, canChoose: true, recent: [] })
  stored = { session: { cwd: project }, events: [botLine('abertura'), personLine('oi')] }
  assert.deepEqual(await shared.roster.conversationFolder(first), { botId: leader.id, folder: project, known: true, own, canChoose: false, recent: [] })
  await assert.rejects(shared.roster.startIn(leader.id, { sessionId: first, folder: project }), /já começou/)
  // Untouched in the log: the folder can be chosen without the conversation ever being loaded.
  stored = { session: { cwd: own }, events: [] }
  const moved = await shared.roster.startIn(leader.id, { sessionId: first, folder: project })
  assert.equal(calls.create.at(-1).cwd, project)
  assert.notEqual(moved.sessionId, first)
  // A loaded conversation never asks the log.
  asked.length = 0
  withLog(agents, moved.sessionId, [])
  assert.equal((await shared.roster.conversationFolder(moved.sessionId)).folder, project)
  assert.deepEqual(asked, [])
  rmSync(project, { recursive: true, force: true })
  delete shared.archive
  delete shared.sessionLog
  dispose()
})
test('session log: reads through the Harness\'s query service, and a conversation that cannot be read is just unknown', async () => {
  const shared = {}
  const cleanups = []
  const stored = { session: { cwd: '/projetos/site' }, events: [] }
  const sessionQuery = {
    readSession(sessionId) {
      if (sessionId === 'quebrada') throw new Error('replay validation failed')
      return sessionId === 'some' ? Promise.reject(new Error('missing')) : Promise.resolve(stored)
    },
  }
  sessionLog.apply({ sessionQuery, effect: (execute) => cleanups.push(execute()) }, {}, shared)
  assert.deepEqual(sessionLog.inject, ['sessionQuery'])
  assert.equal(await shared.sessionLog.read('s1'), stored)
  assert.equal(await shared.sessionLog.read('some'), undefined)
  assert.equal(await shared.sessionLog.read('quebrada'), undefined, 'a throw before the promise is caught too')
  cleanups.forEach((cleanup) => cleanup())
  assert.equal(shared.sessionLog, undefined)
})
test('folder: no tool of the bot chooses it, and the stored list of recent folders is kept small and clean', async () => {
  const { shared, agents, dispose } = await start()
  tools.apply({ effect: (execute) => execute() }, {}, shared)
  // Choosing the folder moves what the bot may write without asking: it is the person's, on screen.
  assert.deepEqual(agents.get(shared.roster.leader().sessionId).tools, BOT_TOOLS)
  assert.ok(!readFileSync(new URL('../../src/host/tools.js', import.meta.url), 'utf8').includes('startIn'))
  const stored = parseBot({ id: 'b1', name: 'Ana', recentFolders: ['/a', 7, '', '/b', '/c', '/d', '/e', '/f', `/${'x'.repeat(1001)}`] })
  assert.deepEqual(stored.recentFolders, ['/a', '/b', '/c', '/d', '/e'])
  assert.deepEqual(parseBot({ id: 'b1', name: 'Ana', recentFolders: 'nada' }).recentFolders, [])
  assert.deepEqual(parseBot({ id: 'b1', name: 'Ana' }).recentFolders, [])
  assert.equal(samePath(`${home}${path.sep}`, home), true)
  assert.equal(samePath(home, path.join(home, 'bots')), false)
  assert.equal(samePath('', home), false)
  assert.equal(isInside(path.join(home, 'bots', 'x'), home), true)
  assert.equal(isInside(home, home), true)
  assert.equal(isInside(`${home}-outra`, home), false)
  assert.equal(isInside(path.dirname(home), home), false)
  dispose()
})

test('own folder: work/ and work/tmp/ are prepared for new and existing bots without touching existing files, and a pre-existing regular file named tmp never blocks new conversations', async () => {
  const { shared, storage, dispose } = await start()
  const leader = shared.roster.leader()
  const leaderPaths = botPaths(home, leader.id)
  assert.equal(existsSync(leaderPaths.work), true)
  assert.equal(existsSync(leaderPaths.tmp), true)

  // Existing file in work/ stays intact even if tmp/ was missing before a restart.
  const noteFile = path.join(leaderPaths.work, 'acervo-existente.md')
  writeFileSync(noteFile, 'preservado')
  rmSync(leaderPaths.tmp, { recursive: true, force: true })
  assert.equal(existsSync(leaderPaths.tmp), false)
  dispose()

  const reopened = await start({ storage })
  assert.equal(existsSync(leaderPaths.tmp), true, 'startup recreates missing work/tmp/ for existing bots')
  assert.equal(readFileSync(noteFile, 'utf8'), 'preservado', 'existing work/ files stay untouched')
  const created = await reopened.shared.roster.create({ name: 'Dora' })
  const doraPaths = botPaths(home, created.id)
  assert.equal(existsSync(doraPaths.tmp), true, 'newly created bot also gets work/tmp/')

  // Pre-existing regular file at work/tmp logs a warning instead of blocking newConversation.
  rmSync(doraPaths.tmp, { recursive: true, force: true })
  writeFileSync(doraPaths.tmp, 'arquivo-regular-chamado-tmp')
  const renewed = await reopened.shared.roster.newConversation(created.id)
  assert.notEqual(renewed.sessionId, created.sessionId)
  assert.equal(readFileSync(doraPaths.tmp, 'utf8'), 'arquivo-regular-chamado-tmp')
  reopened.dispose()
})

const modelEvent = (provider, model, reasoningEffort) => ({
  type: 'model/selection',
  data: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) },
})
const requestHeaderEvent = (provider, model, reasoningEffort, byDefault = false) => ({
  type: 'request/header',
  data: { header: { config: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }, ...(byDefault ? { adapterDefaults: { reasoningEffort: true } } : {}) } },
})

test('new conversation keeps the model and effort of the previous conversation, without changing bot.model or the profile default', async () => {
  const h = harness()
  const shared = sharedFor()
  const onPinned = (bot) => shared.roster?.notePinned?.(bot.id).catch(() => {})
  shared.model = createModelService(h.ctx, (message, opts) => shared.notices?.push?.({ message, ...opts }), { onPinned })
  roster.apply(h.ctx, { home }, shared)
  await settle()

  const leader = shared.roster.leader()
  const first = leader.sessionId
  // User switched model and effort directly in the chat picker (bot.model stays null / "Padrão").
  withLog(h.agents, first, [modelEvent('nvidia', 'vl', 'low')])

  // Meanwhile, another chat changed the global Harness default to nvidia/lite.
  await h.defaults.saveSelection({ provider: 'nvidia', model: 'lite' })

  const second = await shared.roster.newConversation(leader.id)
  await h.defaults.settled()
  assert.deepEqual(h.models.get(second.sessionId), { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' }, 'inherits previous chat model and effort')
  assert.equal(second.model, null, 'does not overwrite the bot record')
  assert.equal(second.modelPinned, false, 'followDefault will not overwrite it later')
  assert.deepEqual(h.defaults.currentSelection(), { provider: 'nvidia', model: 'lite' }, 'profile default is restored')
  // followDefault does not move the inherited conversation back to the global default.
  assert.equal(await shared.model.followDefault(shared.roster.list()), 0)
  assert.deepEqual(h.models.get(second.sessionId), { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })

  // Even when the bot has a saved model, a switch made in the previous chat wins for the next conversation.
  await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl', reasoningEffort: 'high' })
  withLog(h.agents, second.sessionId, [requestHeaderEvent('nvidia', 'vl', 'high'), modelEvent('deepseek', 'chat')])
  const third = await shared.roster.newConversation(leader.id)
  assert.deepEqual(h.models.get(third.sessionId), { provider: 'deepseek', model: 'chat' }, 'previous chat switch overrides saved bot.model')
  assert.deepEqual(third.model, { provider: 'nvidia', model: 'vl', reasoningEffort: 'high' }, 'saved bot.model stays untouched')

  // An unsupported effort from the previous chat is dropped instead of blocking the new conversation.
  withLog(h.agents, third.sessionId, [modelEvent('nvidia', 'vl', 'xhigh')])
  const fourth = await shared.roster.newConversation(leader.id)
  assert.deepEqual(h.models.get(fourth.sessionId), { provider: 'nvidia', model: 'vl' })
  h.dispose()
})

test('new conversation reads the previous model from the stored log when stopped, and keeps it across startIn folder selection', async () => {
  const h = harness()
  const shared = sharedFor()
  const onPinned = (bot) => shared.roster?.notePinned?.(bot.id).catch(() => {})
  shared.model = createModelService(h.ctx, () => {}, { onPinned })
  shared.archive = { sessions: async () => [] }
  roster.apply(h.ctx, { home }, shared)
  await settle()

  const leader = shared.roster.leader()
  const stopped = leader.sessionId
  // Simulate restart: previous session is no longer live in memory; only sessionLog has it.
  h.agents.delete(stopped)
  let stored = { session: { cwd: path.join(home, 'bots', leader.id, 'trabalho') }, events: [requestHeaderEvent('nvidia', 'vl', 'low')] }
  shared.sessionLog = { read: async (id) => (id === stopped ? stored : undefined) }

  const second = await shared.roster.newConversation(leader.id)
  assert.deepEqual(h.models.get(second.sessionId), { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })

  // Choosing a folder before the first message (startIn) preserves the model (even if switched right before picking the folder).
  const project = mkdtempSync(path.join(os.tmpdir(), 'open-bots-model-folder-'))
  withLog(h.agents, second.sessionId, [botLine('abertura'), modelEvent('nvidia', 'lite')])
  const inFolder = await shared.roster.startIn(leader.id, { sessionId: second.sessionId, folder: project })
  assert.equal(h.calls.create.at(-1).cwd, project)
  assert.deepEqual(h.models.get(inFolder.sessionId), { provider: 'nvidia', model: 'lite' })

  rmSync(project, { recursive: true, force: true })
  delete shared.archive
  delete shared.sessionLog
  h.dispose()
})

test('new conversation handles a previous model removed from the catalog or failing provider gracefully', async () => {
  const h = harness()
  const shared = sharedFor()
  const userWarnings = []
  shared.warn = (message, opts) => userWarnings.push({ message, ...opts })
  const onPinned = (bot) => shared.roster?.notePinned?.(bot.id).catch(() => {})
  shared.model = createModelService(h.ctx, shared.warn, { onPinned })
  roster.apply(h.ctx, { home }, shared)
  await settle()

  // Bot with no saved model: warns and falls back to the user default without pinning.
  const leader = shared.roster.leader()
  withLog(h.agents, leader.sessionId, [modelEvent('nvidia', 'sumiu')])
  const second = await shared.roster.newConversation(leader.id)
  assert.deepEqual(h.models.get(second.sessionId), { provider: 'deepseek', model: 'chat' })
  assert.equal(second.modelPinned, false)
  assert.ok(userWarnings.some((w) => w.user && /nvidia\/sumiu da conversa anterior.*usa o padrão/.test(w.message)))

  // Bot with a valid saved model on another route: warns and falls back to its saved model.
  userWarnings.length = 0
  await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl' })
  withLog(h.agents, second.sessionId, [modelEvent('nvidia', 'sumiu')])
  const third = await shared.roster.newConversation(leader.id)
  assert.deepEqual(h.models.get(third.sessionId), { provider: 'nvidia', model: 'vl' })
  assert.ok(userWarnings.some((w) => w.user && /nvidia\/sumiu da conversa anterior.*tentando o modelo salvo/.test(w.message)))

  // Same provider/model as bot.model (different effort) removed from catalog: emits a single clear user warning.
  userWarnings.length = 0
  const listModels = h.ctx.llm.listModels
  await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl', reasoningEffort: 'high' })
  h.ctx.llm.listModels = async (provider) => (provider === 'nvidia' ? [] : listModels(provider))
  withLog(h.agents, third.sessionId, [modelEvent('nvidia', 'vl', 'low')])
  const fourth = await shared.roster.newConversation(leader.id)
  assert.deepEqual(h.models.get(fourth.sessionId), { provider: 'deepseek', model: 'chat' })
  const routeWarnings = userWarnings.filter((w) => w.user && /nvidia\/vl/.test(w.message))
  assert.equal(routeWarnings.length, 1, 'no duplicate warning for the same provider/model')

  // Transient provider failure on the previous conversation's route falls back to a healthy saved bot.model.
  userWarnings.length = 0
  h.ctx.llm.listModels = listModels
  await shared.roster.setModel(leader.id, { provider: 'deepseek', model: 'chat' })
  h.ctx.llm.listModels = async (provider) => {
    if (provider === 'nvidia') throw new Error('rede fora')
    return listModels(provider)
  }
  withLog(h.agents, fourth.sessionId, [modelEvent('nvidia', 'vl', 'low')])
  const fifth = await shared.roster.newConversation(leader.id)
  assert.equal(h.calls.select.at(-1), `${fifth.sessionId}=deepseek/chat`, 'explicitly applied saved bot.model as fallback')
  assert.deepEqual(h.models.get(fifth.sessionId), { provider: 'deepseek', model: 'chat' })
  assert.ok(userWarnings.some((w) => w.user && /nvidia\/vl da conversa anterior.*tentando o modelo salvo/.test(w.message)))
  h.dispose()
})

test('adopted new conversation inherits the previous chat model unless it already carries its own selection', async () => {
  const h = harness()
  const shared = sharedFor()
  const onPinned = (bot) => shared.roster?.notePinned?.(bot.id).catch(() => {})
  shared.model = createModelService(h.ctx, () => {}, { onPinned })
  roster.apply(h.ctx, { home }, shared)
  await settle()

  const leader = shared.roster.leader()
  // Bot was switched to vl and back to default (modelPinned = true), then user switched in chat to nvidia/vl low.
  await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl' })
  await shared.roster.setModel(leader.id, null)
  assert.equal(shared.roster.leader().modelPinned, true)
  withLog(h.agents, leader.sessionId, [modelEvent('nvidia', 'vl', 'low')])

  // Blank draft ("New Session"): inherits nvidia/vl low; promoting it clears modelPinned so followDefault won't overwrite it.
  const draft = fakeAgent('rascunho-herdado')
  draft.session.snapshotEvents = () => []
  h.agents.set('rascunho-herdado', draft)
  h.ctx.emit('agent/created', { agent: draft, source: 'startup' })
  await settle()
  assert.deepEqual(h.models.get('rascunho-herdado'), { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })
  draft.emitSession({ type: 'user/message', data: { content: [{ type: 'text', text: 'oi' }] } })
  await settle()
  assert.equal(shared.roster.leader().sessionId, 'rascunho-herdado')
  assert.equal(shared.roster.leader().modelPinned, false)
  await h.defaults.saveSelection({ provider: 'nvidia', model: 'lite' })
  assert.equal(await shared.model.followDefault(shared.roster.list()), 0)
  assert.deepEqual(h.models.get('rascunho-herdado'), { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })

  // A reopened draft that already carries its own model choice is still adopted, without overwriting its choice.
  withLog(h.agents, 'rascunho-herdado', [modelEvent('nvidia', 'vl', 'low')])
  const picked = fakeAgent('rascunho-escolhido')
  picked.session.snapshotEvents = () => [modelEvent('nvidia', 'lite')]
  h.agents.set('rascunho-escolhido', picked)
  h.ctx.emit('agent/created', { agent: picked, source: 'resume' })
  await settle()
  assert.equal(shared.roster.bySession('rascunho-escolhido')?.id, leader.id, 'draft was actually adopted')
  assert.equal(shared.scopes.has('rascunho-escolhido'), true)
  assert.equal(h.models.has('rascunho-escolhido'), false, 'keeps its own choice without calling selectModel')

  // Non-draft adoption (e.g. automation without model events): inherits previous chat model and clears modelPinned.
  await shared.roster.setModel(leader.id, { provider: 'nvidia', model: 'vl' })
  await shared.roster.setModel(leader.id, null)
  assert.equal(shared.roster.leader().modelPinned, true)
  withLog(h.agents, shared.roster.leader().sessionId, [modelEvent('nvidia', 'vl', 'low')])
  const auto = fakeAgent('automacao-sem-modelo')
  auto.session.snapshotEvents = () => [personLine('rodar rotina')]
  h.agents.set('automacao-sem-modelo', auto)
  h.ctx.emit('agent/created', { agent: auto, source: 'startup' })
  await settle()
  assert.equal(shared.roster.leader().sessionId, 'automacao-sem-modelo')
  assert.equal(shared.roster.leader().modelPinned, false)
  assert.deepEqual(h.models.get('automacao-sem-modelo'), { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })
  await h.defaults.saveSelection({ provider: 'deepseek', model: 'chat' })
  assert.equal(await shared.model.followDefault(shared.roster.list()), 0)
  assert.deepEqual(h.models.get('automacao-sem-modelo'), { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })

  // Non-draft adoption that already carries its own model (e.g. fork with request/header): adopted without overriding.
  withLog(h.agents, 'automacao-sem-modelo', [modelEvent('nvidia', 'vl', 'low')])
  const forked = fakeAgent('fork-com-modelo')
  forked.session.snapshotEvents = () => [personLine('oi'), requestHeaderEvent('nvidia', 'lite')]
  h.agents.set('fork-com-modelo', forked)
  h.ctx.emit('agent/created', { agent: forked, source: 'startup' })
  await settle()
  assert.equal(shared.roster.leader().sessionId, 'fork-com-modelo')
  assert.equal(shared.roster.leader().modelPinned, false)
  assert.equal(h.models.has('fork-com-modelo'), false, 'fork keeps its own recorded model')
  h.dispose()
})
