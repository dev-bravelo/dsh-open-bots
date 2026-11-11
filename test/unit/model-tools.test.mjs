// Models chosen by the bots: the catalog list, creating a bot with a model and the bot switching its
// own model, with no filtering by provider limit.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createFiles } from '../../src/host/files.js'
import { createIdentity } from '../../src/host/identity.js'
import { createModelService } from '../../src/host/model.js'
import * as roster from '../../src/host/roster.js'
import * as tools from '../../src/host/tools.js'
import { harness, settle, sharedFor } from '../fakes.mjs'

const roots = []
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

async function setup() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-model-tools-'))
  roots.push(home)
  const h = harness()
  const shared = sharedFor()
  shared.files = createFiles()
  shared.identity = createIdentity({ root: home, files: shared.files, shared })
  shared.model = createModelService(h.ctx)
  roster.apply(h.ctx, { home }, shared)
  await settle()
  const leader = shared.roster.leader()
  const exec = { agent: h.agents.get(leader.sessionId) }
  return { h, shared, leader, exec }
}

test('provider/model: the provider goes up to the first slash; "padrao" and empty go back to the default', () => {
  assert.deepEqual(tools.parseModelRef('ensaio/nvidia/nemotron'), { provider: 'ensaio', model: 'nvidia/nemotron' })
  for (const value of ['padrao', 'Padrão', '', undefined]) assert.equal(tools.parseModelRef(value), null)
  for (const value of ['nemotron', '/x', 'nvidia/']) assert.throws(() => tools.parseModelRef(value), /provedor\/modelo/)
})

test('bot_models lists all the providers, says what reads images and filters by the search', async () => {
  const { h, shared, exec } = await setup()
  const list = await tools.botModels(shared).execute({}, exec)
  assert.match(list, /^Padrão do usuário: /)
  assert.match(list, /- deepseek\/chat — Chat \(só texto\)/)
  assert.match(list, /- nvidia\/vl — VL \(lê imagem\)/)
  assert.match(list, /- nvidia\/lite — Lite$/m)
  const filtered = await tools.botModels(shared).execute({ busca: 'lite' }, exec)
  assert.doesNotMatch(filtered, /- deepseek\/chat/)
  assert.match(filtered, /nvidia\/lite/)
  assert.match(await tools.botModels(shared).execute({ busca: 'nada-assim' }, exec), /Nenhum modelo com "nada-assim"/)
  h.ctx.llm.listModels = async (provider) => {
    if (provider === 'nvidia') throw new Error('sem chave')
    return [{ id: 'chat', name: 'Chat', inputModalities: ['text'] }]
  }
  assert.match(await tools.botModels(shared).execute({}, exec), /- nvidia: não respondeu agora \(sem chave\)/)
  h.dispose()
})

test('bot_create with a model creates the bot with it; a model outside the catalog is refused', async () => {
  const { h, shared, exec } = await setup()
  const reply = await tools.botCreate(shared).execute({ name: 'Bia', title: 'pesquisadora', modelo: 'nvidia/vl' }, exec)
  assert.match(reply, /Bot criado: Bia, pesquisadora, com o modelo nvidia\/vl\./)
  assert.deepEqual(shared.roster.list().find((bot) => bot.name === 'Bia').model, { provider: 'nvidia', model: 'vl' })
  await assert.rejects(tools.botCreate(shared).execute({ name: 'Cris', modelo: 'nvidia/nao-existe' }, exec), /não está no catálogo/)
  assert.equal(shared.roster.list().some((bot) => bot.name === 'Cris'), false)
  h.dispose()
})

test('bot_model switches the model of the bot itself, warns if it does not read images and goes back to the default', async () => {
  const { h, shared, leader, exec } = await setup()
  assert.equal(await tools.botModel(shared).execute({ modelo: 'nvidia/vl' }, exec), 'Modelo trocado para nvidia/vl. Vale a partir da sua próxima resposta.')
  assert.deepEqual(shared.roster.get(leader.id).model, { provider: 'nvidia', model: 'vl' })
  assert.equal(h.models.get(leader.sessionId).model, 'vl')
  assert.match(await tools.botModel(shared).execute({ modelo: 'deepseek/chat', motivo: 'pedido' }, exec), /Este modelo não lê imagens\./)
  assert.match(await tools.botModel(shared).execute({ modelo: 'padrao' }, exec), /o padrão do usuário/)
  assert.equal(shared.roster.get(leader.id).model, null)
  const kinds = shared.identity.history(leader.id).map((entry) => entry.kind)
  assert.deepEqual(kinds, ['model', 'model', 'model'])
  shared.model = undefined
  await assert.rejects(tools.botModel(shared).execute({ modelo: 'nvidia/vl' }, exec), /serviço de modelos/)
  h.dispose()
})

test('bot_model with an effort: a level the model offers is saved; one it does not offer never blocks the change', async () => {
  const { h, shared, leader, exec } = await setup()
  assert.equal(await tools.botModel(shared).execute({ modelo: 'nvidia/vl', camada: 'cerebro', esforco: 'low' }, exec), 'Modelo do seu cérebro trocado para nvidia/vl. Raciocínio: low. Vale a partir do próximo trabalho dele; a conversa segue como está.')
  assert.deepEqual(shared.roster.get(leader.id).brain, { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' })
  assert.match(await tools.botModel(shared).execute({ modelo: 'nvidia/vl', camada: 'cerebro', esforco: 'max' }, exec), /trocado para nvidia\/vl\. Este modelo não tem o nível "max" \(tem low, high\); vale o padrão dele\./)
  assert.deepEqual(shared.roster.get(leader.id).brain, { provider: 'nvidia', model: 'vl' }, 'the model is set, the level left out')
  assert.match(await tools.botModel(shared).execute({ modelo: 'nvidia/lite', esforco: 'high' }, exec), /Este modelo não oferece níveis de raciocínio; vale o padrão dele\./)
  assert.deepEqual(shared.roster.get(leader.id).model, { provider: 'nvidia', model: 'lite' })
  assert.match(await tools.botModels(shared).execute({ busca: 'vl' }, exec), /nvidia\/vl — VL \(lê imagem\) \(raciocínio: low, high; padrão high\)/)
  h.dispose()
})

test('bot_model with the "cerebro" layer switches only the brain model, without touching the conversation', async () => {
  const { h, shared, leader, exec } = await setup()
  const before = h.models.get(leader.sessionId)
  const reply = await tools.botModel(shared).execute({ modelo: 'nvidia/vl', camada: 'cérebro' }, exec)
  assert.equal(reply, 'Modelo do seu cérebro trocado para nvidia/vl. Vale a partir do próximo trabalho dele; a conversa segue como está.')
  assert.deepEqual(shared.roster.get(leader.id).brain, { provider: 'nvidia', model: 'vl' })
  assert.equal(shared.roster.get(leader.id).model, null, 'the conversation model stays the same')
  assert.deepEqual(h.models.get(leader.sessionId), before, 'the conversation does not switch model midway')
  assert.match(await tools.botModel(shared).execute({ modelo: 'padrao', camada: 'cerebro' }, exec), /o mesmo da conversa/)
  assert.equal(shared.roster.get(leader.id).brain, null)
  await assert.rejects(tools.botModel(shared).execute({ modelo: 'nvidia/nao-existe', camada: 'cerebro' }, exec), /não está no catálogo/)
  assert.deepEqual(shared.identity.history(leader.id).map((entry) => entry.kind), ['brain-model', 'brain-model'])
  h.dispose()
})
