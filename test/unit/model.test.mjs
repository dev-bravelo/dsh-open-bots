// Per-bot model: the bot's conversation keeps its model, and the user's default goes back to the
// profile even with selectModel saving the default in the background.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelService } from '../../src/host/model.js'
import { harness } from '../fakes.mjs'

const VL = { provider: 'nvidia', model: 'vl' }
const LITE = { provider: 'nvidia', model: 'lite' }
const USER = { provider: 'deepseek', model: 'chat' }

test('puts the model on the conversation and gives the user default back to the profile', async () => {
  const h = harness()
  const model = createModelService(h.ctx)
  const chosen = await model.apply('s1', VL)
  await h.defaults.settled()
  assert.deepEqual(chosen, VL)
  assert.deepEqual(h.models.get('s1'), VL)
  assert.deepEqual(h.defaults.currentSelection(), USER)
  assert.deepEqual(h.defaults.history, ['nvidia/vl', 'deepseek/chat'])
})

test('ten switches in a row on two bots, at the same time, leave the user default in place', async () => {
  const h = harness()
  const model = createModelService(h.ctx)
  const runs = []
  const last = {}
  for (let i = 0; i < 10; i++) {
    const [bot, selection] = [i % 2 ? 'ana' : 'caio', i % 3 ? VL : LITE]
    last[bot] = selection
    runs.push(model.apply(bot, selection))
  }
  await Promise.all(runs)
  await h.defaults.settled()
  assert.deepEqual(h.defaults.currentSelection(), USER)
  assert.deepEqual(h.models.get('ana'), last.ana)
  assert.deepEqual(h.models.get('caio'), last.caio)
})

test('with no model, the conversation stays on the default and the profile is not rewritten', async () => {
  const h = harness()
  const model = createModelService(h.ctx)
  assert.deepEqual(await model.apply('s1', null), USER)
  await h.defaults.settled()
  assert.deepEqual(h.defaults.history, ['deepseek/chat'])
})

test('a refused switch rewrites nothing and does not block the next ones', async () => {
  const h = harness()
  const model = createModelService(h.ctx)
  await assert.rejects(model.apply('s1', { provider: 'nvidia', model: 'sumiu' }), /model unavailable/)
  assert.deepEqual(await model.apply('s1', VL), VL)
  await h.defaults.settled()
  assert.deepEqual(h.defaults.currentSelection(), USER)
})

test('a model that left the catalog: warns and the conversation goes back to the default', async () => {
  const h = harness()
  const warnings = []
  const model = createModelService(h.ctx, (message) => warnings.push(message))
  const bot = { name: 'Ana', sessionId: 's1', model: { provider: 'nvidia', model: 'sumiu' } }
  await model.checkBots([bot, { name: 'Caio', sessionId: 's2', model: VL }, { name: 'Rui', sessionId: 's3', model: null }])
  assert.deepEqual(h.models.get('s1'), USER)
  assert.equal(h.models.has('s2'), false, 'a bot with a valid model is not touched on open')
  assert.match(warnings[0], /nvidia\/sumiu de Ana não está no catálogo; Ana usa o padrão/)
})

test('a transient error in the catalog changes the model of nobody', async () => {
  const h = harness()
  h.ctx.llm.listModels = async () => {
    throw new Error('rede fora')
  }
  const warnings = []
  const model = createModelService(h.ctx, (message) => warnings.push(message))
  await model.checkBots([{ name: 'Ana', sessionId: 's1', model: VL }])
  assert.equal(h.models.has('s1'), false)
  assert.match(warnings[0], /não foi possível conferir o catálogo de nvidia agora: rede fora; o modelo de Ana fica como está/)
  await assert.rejects(model.available(VL), /não foi possível conferir/)
  assert.equal(await model.acceptsImages(VL), 'desconhecido')
})

test('says whether the model accepts images: sim, não or desconhecido', async () => {
  const model = createModelService(harness().ctx)
  assert.equal(await model.acceptsImages(VL), 'sim')
  assert.equal(await model.acceptsImages(), 'não')
  assert.equal(await model.acceptsImages(LITE), 'desconhecido')
  assert.equal(await model.acceptsImages({ provider: 'outro', model: 'x' }), 'desconhecido')
  assert.equal(await model.available(VL), true)
  assert.equal(await model.available({ provider: 'nvidia', model: 'sumiu' }), false)
})

test('catalog for the UI: models per provider, whether they accept images, and the error of one that does not list', async () => {
  const h = harness()
  const service = createModelService(h.ctx)
  const catalog = await service.catalog()
  assert.deepEqual(catalog.default, h.defaults.currentSelection())
  assert.deepEqual(catalog.providers.find((entry) => entry.id === 'nvidia').models, [
    { id: 'vl', name: 'VL', images: true, efforts: ['low', 'high'], defaultEffort: 'high' },
    { id: 'lite', name: 'Lite', images: null, efforts: [] },
  ])
  assert.equal(catalog.providers.find((entry) => entry.id === 'deepseek').models[0].images, false)
  h.ctx.llm.listModels = async (provider) => {
    if (provider === 'nvidia') throw new Error('sem chave')
    return [{ id: 'chat' }]
  }
  const partial = await service.catalog()
  assert.deepEqual(partial.providers.find((entry) => entry.id === 'nvidia'), { id: 'nvidia', models: [], error: 'sem chave' })
  assert.deepEqual(partial.providers.find((entry) => entry.id === 'deepseek').models, [{ id: 'chat', name: 'chat', images: null, efforts: [] }])
  h.dispose()
})

test('a reasoning level the model does not offer is dropped, never refused: the model applies with its own default', async () => {
  const h = harness()
  const service = createModelService(h.ctx)
  assert.deepEqual(await service.effortsOf({ provider: 'nvidia', model: 'vl' }), ['low', 'high'])
  assert.deepEqual(await service.effortsOf({ provider: 'nvidia', model: 'lite' }), [])
  assert.deepEqual(await service.withSupportedEffort({ provider: 'nvidia', model: 'vl', reasoningEffort: 'high' }), { provider: 'nvidia', model: 'vl', reasoningEffort: 'high' })
  assert.deepEqual(await service.withSupportedEffort({ provider: 'nvidia', model: 'vl', reasoningEffort: 'max' }), { provider: 'nvidia', model: 'vl' }, 'not offered: dropped')
  assert.deepEqual(await service.withSupportedEffort({ provider: 'nvidia', model: 'lite', reasoningEffort: 'low' }), { provider: 'nvidia', model: 'lite' }, 'a model with no levels: dropped')
  assert.deepEqual(await service.withSupportedEffort({ provider: 'outro', model: 'x', reasoningEffort: 'low' }), { provider: 'outro', model: 'x', reasoningEffort: 'low' }, 'not in the catalog: the catalog could not say, kept')
  h.dispose()
})

test("the levels come from the model's own record: the Harness's list of models does not carry them", async () => {
  // As in the real Harness (0.2.1 to 0.2.3): listModels gives id, name and modalities; the reasoning levels
  // are only in the exact route (resolveModelInfo). Real case, 2026-12-08: the list said a model with five
  // levels had none, so the voice conversation could not find the lightest and every level was dropped.
  const h = harness({ catalog: { assinatura: [{ id: 'sonnet', name: 'Sonnet', inputModalities: ['text', 'image'] }, { id: 'simples', name: 'Simples' }] } })
  const asked = []
  h.ctx.llm.resolveModelInfo = async (provider, model) => {
    asked.push(`${provider}/${model}`)
    if (model === 'quebrado') throw new Error('rota fora do ar')
    return { provider, id: model, name: model, ...(model === 'sonnet' ? { reasoning: { efforts: ['low', 'medium', 'high', 'xhigh'].map((id) => ({ id, name: id })), defaultEffort: 'high' } } : {}) }
  }
  const service = createModelService(h.ctx)
  assert.deepEqual(await service.effortsOf({ provider: 'assinatura', model: 'sonnet' }), ['low', 'medium', 'high', 'xhigh'], 'lightest first')
  assert.deepEqual(await service.withSupportedEffort({ provider: 'assinatura', model: 'sonnet', reasoningEffort: 'low' }), { provider: 'assinatura', model: 'sonnet', reasoningEffort: 'low' }, 'an offered level is kept')
  assert.deepEqual(await service.usable({ provider: 'assinatura', model: 'sonnet', reasoningEffort: 'max' }), { provider: 'assinatura', model: 'sonnet' }, 'one it does not offer is dropped')
  assert.deepEqual(await service.effortsOf({ provider: 'assinatura', model: 'simples' }), [], 'its record says it has no level')
  assert.deepEqual(await service.effortsOf({ provider: 'assinatura', model: 'fora-da-lista' }), [], 'not listed: not asked')
  assert.deepEqual(asked, ['assinatura/sonnet', 'assinatura/simples'], 'one question per model while it is fresh')
  h.dispose()
  // A record that cannot be read falls back to the list entry, as before.
  const old = harness()
  old.ctx.llm.resolveModelInfo = async () => {
    throw new Error('rota fora do ar')
  }
  assert.deepEqual(await createModelService(old.ctx).effortsOf({ provider: 'nvidia', model: 'vl' }), ['low', 'high'])
  old.dispose()
})

test('bots "on default" with a pinned conversation follow the user default when it changes', async () => {
  const h = harness()
  const model = createModelService(h.ctx)
  const bots = [
    { name: 'Ana', model: null, modelPinned: true, sessionId: 'ana' },
    { name: 'Bia', model: VL, modelPinned: true, sessionId: 'bia' },
    { name: 'Caio', model: null, modelPinned: false, sessionId: 'caio' },
  ]
  // First check: moves the pinned ones to the current default.
  assert.equal(await model.followDefault(bots), 1)
  assert.deepEqual(h.models.get('ana'), USER)
  // With no change, nothing happens.
  assert.equal(await model.followDefault(bots), 0)
  // The user switches the default: only the pinned one "on default" follows; Bia keeps her own model.
  await h.defaults.saveSelection(LITE)
  assert.equal(await model.followDefault(bots), 1)
  assert.deepEqual(h.models.get('ana'), LITE)
  assert.equal(h.models.get('bia'), undefined)
  assert.equal(h.models.get('caio'), undefined)
  assert.deepEqual(h.defaults.currentSelection(), LITE)
})

test('the model check on open runs only once', async () => {
  const h = harness()
  const model = createModelService(h.ctx)
  const bots = [{ name: 'Ana', model: { provider: 'nvidia', model: 'sumiu' }, sessionId: 'ana' }]
  await model.checkBots(bots)
  await model.checkBots(bots)
  assert.equal(h.calls.select.length, 1)
})
