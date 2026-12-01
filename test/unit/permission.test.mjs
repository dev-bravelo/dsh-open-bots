// Permission per bot: the user's default without touching anything, tightening at once, loosening with
// the "yes" only in a conversation that asks, the mode applies to the new conversation and does not
// go out through undo.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createFiles } from '../../src/host/files.js'
import { createIdentity } from '../../src/host/identity.js'
import { createPermission } from '../../src/host/permission.js'
import * as roster from '../../src/host/roster.js'
import * as tools from '../../src/host/tools.js'
import { harness, settle, sharedFor } from '../fakes.mjs'

const roots = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

/** The profile's modes, with full access without questions as the default. */
const TABLE = {
  'read-only': { sandbox: 'read-only', approval: 'ask' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
}

/** Modes service like the Harness one: the mode lives on the session, and the policy follows the mode. */
function fakePresets(defaultPreset = 'danger-full-access') {
  const modes = new Map()
  const presets = {
    names: [...Object.keys(TABLE), 'auto'],
    defaultPreset,
    modes,
    resolve(name) {
      if (!TABLE[name]) throw new Error(`unknown preset ${name}`)
      return TABLE[name]
    },
    current: (session) => modes.get(session) ?? defaultPreset,
    set(session, name) {
      presets.resolve(name)
      modes.set(session, name)
    },
  }
  return presets
}

function fakeApproval(presets, answer = 'allowed-once') {
  return {
    config: { policy: 'ask' },
    asked: [],
    answer,
    overrideOf: (session) => (presets.current(session) === 'custom' ? 'ask' : presets.resolve(presets.current(session)).approval),
    async request(req) {
      this.asked.push(req)
      return this.answer
    },
  }
}

async function setup({ withPermission = true } = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-permission-'))
  roots.push(home)
  const h = harness()
  const presets = fakePresets()
  const approval = fakeApproval(presets)
  const shared = sharedFor()
  shared.files = createFiles()
  shared.identity = createIdentity({ root: home, files: shared.files, shared })
  if (withPermission) shared.permission = createPermission({ ...h.ctx, permissionPresets: presets, approval })
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const leader = shared.roster.leader()
  const agent = h.agents.get(leader.sessionId)
  const exec = { agent, callId: 'call-1', signal: new AbortController().signal }
  return { h, presets, approval, shared, leader, agent, exec }
}

/** A delegated child as the Harness makes it: the inherited sandbox in its log, approval fixed at "never". */
function workSession(sandbox) {
  const events = [{ type: 'sandbox/mode', data: { mode: sandbox, source: 'delegation' } }, { type: 'approval/policy', data: { policy: 'never', source: 'delegation' } }]
  return { id: `trabalho-${sandbox}`, snapshotEvents: () => events, append: (type, data) => events.push({ type, data }), events }
}

test("a work conversation never runs with a wider sandbox than the asked bot's own mode; only the sandbox is tightened", async () => {
  const { shared, presets } = await setup()
  const permission = shared.permission
  // Inherited (workspace-write, never) matches no named mode: "custom", which the presets cannot resolve.
  presets.current = () => 'custom'
  const work = { session: workSession('workspace-write') }
  assert.equal(permission.narrowWork(work, { permission: 'read-only' }), true)
  assert.deepEqual(work.session.events.at(-1), { type: 'sandbox/mode', data: { mode: 'read-only' } })
  assert.equal(work.session.events.filter((event) => event.type === 'approval/policy').length, 1, 'the approval stays as the Harness fixed it')
  assert.equal(work.session.events.some((event) => event.type === 'permission/preset'), false)
  // A bot with no mode of its own, or a wider one, leaves the inherited sandbox as it is.
  const other = { session: workSession('workspace-write') }
  assert.equal(permission.narrowWork(other, { permission: null }), false)
  assert.equal(permission.narrowWork(other, { permission: 'danger-full-access' }), false)
  assert.equal(other.session.events.length, 2)
})

test('modes: "padrao" and empty go back to the default; unknown and reserved ones are refused', async () => {
  const { shared, h } = await setup()
  const permission = shared.permission
  assert.deepEqual(permission.choices(), ['read-only', 'workspace-write', 'danger-full-access'])
  for (const mode of ['padrao', '', null, undefined, '  padrao ']) assert.equal(permission.check(mode), null)
  assert.equal(permission.check(' read-only '), 'read-only')
  assert.throws(() => permission.check('auto'), /Modo desconhecido: auto/)
  assert.throws(() => permission.check('tudo'), /Os modos são: read-only, workspace-write, danger-full-access, padrao/)
  h.dispose()
})

test('the "yes" is only asked for to loosen in a conversation that asks', async () => {
  const { shared, presets, agent, h } = await setup()
  const permission = shared.permission
  // Full access without questions: nothing asks for the "yes".
  for (const mode of ['read-only', 'workspace-write', null]) assert.equal(permission.needsYes(agent, mode), false)
  presets.set(agent.session, 'read-only')
  assert.equal(permission.needsYes(agent, 'read-only'), false)
  assert.equal(permission.needsYes(agent, 'workspace-write'), true)
  assert.equal(permission.needsYes(agent, null), true, 'going back to the default (full access) is loosening')
  presets.set(agent.session, 'workspace-write')
  assert.equal(permission.needsYes(agent, 'read-only'), false)
  presets.modes.set(agent.session, 'custom')
  assert.equal(permission.needsYes(agent, 'workspace-write'), true, 'a mode outside the table: when in doubt, it asks')
  assert.equal(permission.needsYes(agent, 'read-only'), false, 'going to the tightest never asks')
  // Limit stored by the user: loosening asks for the "yes" even in a conversation without questions.
  presets.set(agent.session, 'danger-full-access')
  assert.equal(permission.needsYes(agent, null, 'read-only'), true)
  assert.equal(permission.needsYes(agent, 'read-only', 'workspace-write'), false)
  assert.equal(permission.needsYes(agent, null, 'modo-que-saiu-do-perfil'), false)
  h.dispose()
})

test('with no mode of its own, the bot stays on the user default and the plugin does not touch the conversation', async () => {
  const { presets, leader, h } = await setup()
  assert.equal(leader.permission, null)
  assert.equal(presets.modes.size, 0)
  h.dispose()
})

test('tightening through the tool takes effect at once, with no request, and stays in the history', async () => {
  const { shared, presets, approval, leader, agent, exec, h } = await setup()
  const tool = tools.botPermission(shared)
  assert.match(await tool.execute({ modo: 'read-only', motivo: 'o usuário pediu só leitura' }, exec), /agora: read-only/)
  assert.equal(approval.asked.length, 0)
  assert.equal(presets.current(agent.session), 'read-only')
  assert.equal(shared.roster.get(leader.id).permission, 'read-only')
  const entry = shared.identity.history(leader.id).at(-1)
  assert.deepEqual([entry.kind, entry.before, entry.after, entry.reason], ['permission', null, 'read-only', 'o usuário pediu só leitura'])
  await assert.rejects(tools.botUndo(shared).execute({}, exec), /Não há mudança para desfazer/, 'undo does not loosen the permission')
  h.dispose()
})

test('loosening asks for the "yes": with "não" nothing changes; with "sim" it applies', async () => {
  const { shared, presets, approval, leader, agent, exec, h } = await setup()
  const tool = tools.botPermission(shared)
  await tool.execute({ modo: 'read-only', motivo: 'limitar' }, exec)
  approval.answer = 'rejected'
  assert.match(await tool.execute({ modo: 'workspace-write', motivo: 'preciso salvar o relatório' }, exec), /Nada mudou: o usuário recusou\. O modo continua read-only/)
  assert.equal(presets.current(agent.session), 'read-only')
  assert.equal(shared.roster.get(leader.id).permission, 'read-only')
  const [request] = approval.asked
  assert.deepEqual([request.agent, request.toolName, request.callId, request.reason], [agent, 'bot_permission', 'call-1', 'preciso salvar o relatório'])
  approval.answer = 'allowed-once'
  assert.match(await tool.execute({ modo: 'padrao', motivo: 'voltar ao normal' }, exec), /agora: danger-full-access \(o padrão do usuário\)/)
  assert.equal(presets.current(agent.session), 'danger-full-access')
  assert.equal(shared.roster.get(leader.id).permission, null)
  await assert.rejects(tool.execute({ modo: 'read-only', motivo: ' ' }, exec), /Diga o motivo/)
  h.dispose()
})

test('a limit stored in a conversation without questions: nothing changes, and the bot says how to change it', async () => {
  const { shared, presets, approval, leader, agent, exec, h } = await setup()
  await shared.identity.updatePermission(leader.id, 'read-only', 'pela tela')
  presets.set(agent.session, 'danger-full-access') // the user opened this conversation through the selector
  assert.match(await tools.botPermission(shared).execute({ modo: 'padrao', motivo: 'x' }, exec), /Nada mudou: o limite foi posto pelo usuário.*pelo painel/)
  assert.equal(approval.asked.length, 0)
  assert.equal(shared.roster.get(leader.id).permission, 'read-only')
  h.dispose()
})

test('if the conversation does not accept the mode, the roster stays as it was; the same mode does not wake a stopped conversation', async () => {
  const { shared, presets, leader, h } = await setup()
  const set = presets.set
  presets.set = () => {
    throw new Error('modo recusado')
  }
  await assert.rejects(shared.identity.updatePermission(leader.id, 'read-only'), /modo recusado/)
  assert.equal(shared.roster.get(leader.id).permission, null)
  assert.equal(shared.identity.history(leader.id).length, 0)
  presets.set = set
  await shared.identity.updatePermission(leader.id, 'read-only')
  h.agents.delete(leader.sessionId) // the conversation stopped
  const renames = h.calls.rename.length
  await shared.identity.updatePermission(leader.id, 'read-only')
  assert.equal(h.calls.rename.length, renames)
  h.dispose()
})

test('a new conversation of the bot is already born with its mode', async () => {
  const { shared, presets, leader, h } = await setup()
  await shared.identity.updatePermission(leader.id, 'workspace-write', 'pela tela')
  const renewed = await shared.roster.newConversation(leader.id)
  assert.notEqual(renewed.sessionId, leader.sessionId)
  assert.equal(presets.current(h.agents.get(renewed.sessionId).session), 'workspace-write')
  h.dispose()
})

test('without the modes service, the switch is refused with an explanation', async () => {
  const { shared, leader, exec, h } = await setup({ withPermission: false })
  await assert.rejects(tools.botPermission(shared).execute({ modo: 'read-only', motivo: 'x' }, exec), /serviço de modos do Harness não está ativo/)
  await assert.rejects(shared.identity.updatePermission(leader.id, 'read-only'), /serviço de modos do Harness não está ativo/)
  h.dispose()
})
