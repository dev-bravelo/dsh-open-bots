// Each module becomes a sub-plugin with its own inject, and the status says what is missing.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MODULES, mount } from '../../index.js'

/** Minimal context: keeps the sub-plugins and the effects, and answers ctx.get with the given services. */
function fakeContext(services = {}) {
  const plugins = []
  return {
    plugins,
    get: (name) => services[name],
    plugin: (definition) => plugins.push(definition),
  }
}

function applyFake(definition, extra = {}) {
  const cleanups = []
  definition.apply({ effect: (fn) => cleanups.push(fn()), ...extra })
  return () => cleanups.forEach((cleanup) => cleanup())
}

test('each module has a unique name, inject and apply', () => {
  const names = MODULES.map((module) => module.name)
  assert.deepEqual(names, ['roster', 'archive', 'sessionLog', 'model', 'prompt', 'memory', 'tools', 'messages', 'failures', 'streamErrors', 'permission', 'appearance', 'preview', 'voice', 'speech', 'voiceMode', 'brain', 'media', 'api'])
  assert.equal(new Set(names).size, names.length)
  for (const module of MODULES) {
    assert.ok(Array.isArray(module.inject), module.name)
    assert.ok(module.inject.every((service) => typeof service === 'string'), module.name)
    assert.equal(typeof module.apply, 'function', module.name)
  }
})

test('each module is mounted as a sub-plugin with its own inject', () => {
  const ctx = fakeContext()
  mount(ctx)
  assert.equal(ctx.plugins.length, MODULES.length)
  for (const [i, module] of MODULES.entries()) {
    assert.equal(ctx.plugins[i].name, `dsh-open-bots/${module.name}`)
    assert.deepEqual(ctx.plugins[i].inject, module.inject)
  }
})

test('before mounting, the module waits and says which services are missing', () => {
  const ctx = fakeContext({ agents: {}, tools: {} })
  const { status } = mount(ctx)
  const byName = Object.fromEntries(status.list().map((entry) => [entry.name, entry]))
  assert.equal(byName.tools.state, 'esperando')
  assert.deepEqual(byName.tools.missing, [])
  assert.deepEqual(byName.roster.missing, ['sessionController', 'storageDomain'])
  assert.deepEqual(byName.model.missing, ['sessionController', 'agentDefaultModel', 'llm'])
})

test('mounted becomes active; unmounted becomes inactive', () => {
  const ctx = fakeContext()
  const { status } = mount(ctx)
  const memory = ctx.plugins[MODULES.findIndex((module) => module.name === 'memory')]
  const dispose = applyFake(memory)
  assert.equal(status.list().find((entry) => entry.name === 'memory').state, 'ativo')
  dispose()
  assert.equal(status.list().find((entry) => entry.name === 'memory').state, 'inativo')
})

test('the status route answers the module state and leaves along with the module', async () => {
  const ctx = fakeContext({ connection: {} })
  const { status, warn } = mount(ctx)
  for (let i = 0; i < 25; i++) warn(`aviso ${i}`)
  const routes = new Map()
  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  const route = routes.get('/api/open-bots/status')
  assert.deepEqual(route.methods, ['GET', 'HEAD'])
  const response = await route.fetch(new Request('http://localhost/api/open-bots/status'))
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.equal(body.plugin, 'dsh-open-bots')
  assert.deepEqual(body.modules, status.list())
  assert.equal(body.modules.find((entry) => entry.name === 'api').state, 'ativo')
  assert.equal(body.notices.length, 20, 'only the last 20 notices')
  assert.equal(body.notices.at(-1).message, 'aviso 24')
  dispose()
  assert.equal(routes.size, 0)
})

test('the bot list waits for the next change and answers at once when it comes', async () => {
  const ctx = fakeContext({ connection: {} })
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  const route = routes.get('/api/open-bots/bots')
  const first = await (await route.fetch(new Request('http://localhost/api/open-bots/bots'))).json()
  assert.equal(first.bots, null, 'without a roster, bots comes back null')
  assert.ok(first.modules.length > 0)
  // With no change, it waits the requested deadline.
  let started = Date.now()
  const idle = await (await route.fetch(new Request(`http://localhost/api/open-bots/bots?since=${first.rev}&wait=60`))).json()
  assert.ok(Date.now() - started >= 50)
  assert.equal(idle.rev, first.rev)
  // With a change, it returns before the deadline, already with the new revision.
  started = Date.now()
  const pending = route.fetch(new Request(`http://localhost/api/open-bots/bots?since=${first.rev}&wait=20000`))
  setTimeout(() => shared.warn('algo mudou'), 10)
  const changed = await (await pending).json()
  assert.ok(Date.now() - started < 5000)
  assert.notEqual(changed.rev, first.rev)
  assert.equal(changed.notices.at(-1).message, 'algo mudou')
  // An old revision comes back at once; so does whoever gives up waiting.
  started = Date.now()
  await route.fetch(new Request(`http://localhost/api/open-bots/bots?since=${first.rev}&wait=20000`))
  const abort = new AbortController()
  const gaveUp = route.fetch(new Request(`http://localhost/api/open-bots/bots?since=${changed.rev}&wait=20000`, { signal: abort.signal }))
  abort.abort()
  await gaveUp
  assert.ok(Date.now() - started < 5000)
  dispose()
})

test('each bot in the list says whether its brain is working now, for the brain icon in the UI', async () => {
  const ctx = fakeContext({ connection: {} })
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  shared.roster = { list: () => [{ id: 'lia', name: 'Lia' }, { id: 'rui', name: 'Rui' }] }
  const read = async () => (await (await routes.get('/api/open-bots/bots').fetch(new Request('http://localhost/api/open-bots/bots'))).json()).bots
  assert.deepEqual((await read()).map((bot) => bot.brainWorking), [false, false], 'without a brain module, no bot shows it working')
  shared.brain = { working: (botId) => botId === 'rui' }
  assert.deepEqual((await read()).map((bot) => bot.brainWorking), [false, true])
  dispose()
})

test('the screen chooses the brain model and level through the action route', async () => {
  const ctx = fakeContext({ connection: {} })
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  const calls = []
  shared.roster = { setBrainModel: async (id, model) => (calls.push([id, model]), { id, brain: model }) }
  const post = async (body) =>
    (await routes.get('/api/open-bots/action').fetch(new Request('http://localhost/api/open-bots/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))).json()
  const model = { provider: 'nvidia', model: 'vl', reasoningEffort: 'low' }
  assert.deepEqual(await post({ action: 'setBrainModel', id: 'lia', model }), { ok: true, value: { id: 'lia', brain: model } })
  assert.deepEqual((await post({ action: 'setBrainModel', id: 'lia' })).value, { id: 'lia', brain: null }, 'no model: the brain follows the conversation')
  assert.deepEqual(calls, [['lia', model], ['lia', null]])

  // The brain on or off: a change is told to the brain and written to its journal; the same choice is neither.
  let mode = null
  const recorded = []
  const told = []
  shared.roster = {
    get: (id) => ({ id, brainMode: mode }),
    setBrainMode: async (id, next) => {
      if (next !== 'on' && next !== 'off') throw new Error('O cérebro tem dois estados: ligado ou desligado.')
      mode = next === 'off' ? 'off' : null
      return { id, brainMode: mode }
    },
  }
  // A journal of the test's own: the real one writes under the data root.
  shared.journal = { record: async (id, entry) => recorded.push([id, entry]) }
  shared.brain = { switched: (bot) => told.push(bot.brainMode) }
  assert.deepEqual(await post({ action: 'setBrainMode', id: 'lia', mode: 'off' }), { ok: true, value: { id: 'lia', brainMode: 'off' } })
  await post({ action: 'setBrainMode', id: 'lia', mode: 'off' })
  assert.deepEqual(recorded, [['lia', { kind: 'switch', to: 'off' }]])
  assert.deepEqual(told, ['off'])
  await post({ action: 'setBrainMode', id: 'lia', mode: 'on' })
  assert.deepEqual(recorded.at(-1), ['lia', { kind: 'switch', to: 'on' }])
  assert.deepEqual(told, ['off', null])
  assert.match((await post({ action: 'setBrainMode', id: 'lia', mode: 'talvez' })).error, /ligado ou desligado/)
  assert.equal(recorded.length, 2)
  // A journal that cannot be written does not undo the choice.
  shared.journal = { record: async () => Promise.reject(new Error('disco cheio')) }
  assert.equal((await post({ action: 'setBrainMode', id: 'lia', mode: 'off' })).value.brainMode, 'off')
  dispose()
})

test('a service that throws when read counts as absent', () => {
  const ctx = fakeContext()
  ctx.get = () => {
    throw new Error('sem inject')
  }
  const { status } = mount(ctx)
  assert.deepEqual(status.list().find((entry) => entry.name === 'prompt').missing, ['agents', 'systemPrompt'])
})

test('screen requests, which arrive from outside the Harness reloads, trigger the dictation choice', async () => {
  const ctx = fakeContext({ connection: {} })
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  // Without the voice module, the route answers as usual.
  assert.equal((await routes.get('/api/open-bots/status').fetch(new Request('http://localhost/api/open-bots/status'))).status, 200)
  let calls = 0
  shared.voice = { settle: () => (calls += 1) }
  await routes.get('/api/open-bots/status').fetch(new Request('http://localhost/api/open-bots/status'))
  await routes.get('/api/open-bots/bots').fetch(new Request('http://localhost/api/open-bots/bots'))
  assert.equal(calls, 2)
  dispose()
})

test('the speech route: JSON only; gives the audio chunk in base64 and the voices of a bot; an error comes back with the message', async () => {
  const ctx = fakeContext({ connection: {} })
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  const speak = routes.get('/api/open-bots/speak')
  const voices = routes.get('/api/open-bots/voices')
  assert.deepEqual(speak.methods, ['POST'])
  const post = (body, type = 'application/json') => speak.fetch(new Request('http://localhost/api/open-bots/speak', { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) }))
  assert.equal((await post({})).status, 503)
  const asked = []
  shared.speech = {
    speak: async (input) => (asked.push(['speak', input]), { audio: Buffer.from('mp3'), part: 0, parts: 2, speed: 1.25, voice: 'Thais' }),
    sample: async (botId, voice) => (asked.push(['sample', botId, voice]), { audio: Buffer.from('oi'), part: 0, parts: 1, speed: 1, voice: 'MF4' }),
    options: async (botId) => (botId === 'b1' ? { provider: { id: 'elevenlabs' }, voices: [] } : Promise.reject(new Error('Bot não encontrado.'))),
  }
  assert.equal((await post({ sessionId: 's1', messageId: 'm1' }, 'text/plain')).status, 415)
  const spoken = await (await post({ sessionId: 's1', messageId: 'm1', part: 1 })).json()
  assert.deepEqual(spoken, { audio: Buffer.from('mp3').toString('base64'), part: 0, parts: 2, speed: 1.25, voice: 'Thais', mime: 'audio/mpeg' })
  await post({ sample: { botId: 'b1', voice: 'mf4' } })
  assert.deepEqual(asked, [['speak', { sessionId: 's1', messageId: 'm1', part: 1 }], ['sample', 'b1', 'mf4']])
  shared.speech.speak = async () => {
    throw new Error('Fala (ElevenLabs): HTTP 401')
  }
  const failed = await post({ sessionId: 's1', messageId: 'm1' })
  assert.equal(failed.status, 400)
  assert.equal((await failed.json()).error, 'Fala (ElevenLabs): HTTP 401')
  assert.equal((await (await voices.fetch(new Request('http://localhost/api/open-bots/voices?bot=b1'))).json()).provider.id, 'elevenlabs')
  assert.equal((await voices.fetch(new Request('http://localhost/api/open-bots/voices?bot=zz'))).status, 400)
  dispose()
})

test('the voice mode route: JSON only; each action goes to the module with the conversation; an unknown action and an error come back with 400', async () => {
  const ctx = fakeContext({ connection: {} })
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  const live = routes.get('/api/open-bots/live')
  assert.deepEqual(live.methods, ['POST'])
  const post = (body, type = 'application/json') => live.fetch(new Request('http://localhost/api/open-bots/live', { method: 'POST', headers: { 'content-type': type }, body: JSON.stringify(body) }))
  assert.equal((await post({ action: 'start', sessionId: 's1' })).status, 503)
  const asked = []
  shared.voiceMode = {
    start: async (sessionId) => (asked.push(['start', sessionId]), { on: true }),
    renew: (sessionId) => (asked.push(['renew', sessionId]), { on: true }),
    stop: async (sessionId) => (asked.push(['stop', sessionId]), { on: false }),
    token: async (sessionId, kind) => {
      asked.push(['token', sessionId, kind])
      if (kind === 'escuta') throw new Error('recusou o token de escuta')
      return { url: 'wss://exemplo/fala?single_use_token=t' }
    },
  }
  assert.equal((await post({ action: 'start', sessionId: 's1' }, 'text/plain')).status, 415)
  assert.deepEqual(await (await post({ action: 'start', sessionId: 's1' })).json(), { on: true })
  await post({ action: 'renew', sessionId: 's1' })
  assert.equal((await (await post({ action: 'token', sessionId: 's1', kind: 'fala' })).json()).url, 'wss://exemplo/fala?single_use_token=t')
  const refused = await post({ action: 'token', sessionId: 's1', kind: 'escuta' })
  assert.equal(refused.status, 400)
  assert.equal((await refused.json()).error, 'recusou o token de escuta')
  await post({ action: 'stop', sessionId: 's1' })
  assert.equal((await post({ action: 'apagar', sessionId: 's1' })).status, 400)
  assert.deepEqual(asked, [['start', 's1'], ['renew', 's1'], ['token', 's1', 'fala'], ['token', 's1', 'escuta'], ['stop', 's1']])
  dispose()
})

test('the voice route: without "Voice input" it explains; with it, it gives the status and receives the key, which does not come back', async () => {
  const ctx = fakeContext({ connection: {} })
  const shared = mount(ctx)
  const routes = new Map()
  const connection = { fetch: { register: (route) => (routes.set(route.path, route), () => routes.delete(route.path)) } }
  const dispose = applyFake(ctx.plugins[MODULES.findIndex((module) => module.name === 'api')], { connection })
  const route = routes.get('/api/open-bots/voice')
  assert.deepEqual(route.methods, ['GET', 'HEAD', 'POST'])
  const off = await route.fetch(new Request('http://localhost/api/open-bots/voice'))
  assert.equal(off.status, 503)
  assert.match((await off.json()).error, /Voice input/)
  const received = []
  shared.voice = {
    settle: () => {},
    status: async () => ({ providers: [{ id: 'groq', configured: true }], selected: 'open-bots-groq' }),
    saveKey: async (input) => (received.push(input), { outcome: 'pronto', provider: { id: 'groq', name: 'Groq' } }),
  }
  assert.equal((await (await route.fetch(new Request('http://localhost/api/open-bots/voice'))).json()).selected, 'open-bots-groq')
  const saved = await route.fetch(new Request('http://localhost/api/open-bots/voice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'gsk_segredo', provider: 'groq' }) }))
  const text = await saved.text()
  assert.deepEqual(JSON.parse(text), { outcome: 'pronto', provider: { id: 'groq', name: 'Groq' } })
  assert.ok(!text.includes('gsk_segredo'))
  assert.deepEqual(received, [{ key: 'gsk_segredo', provider: 'groq' }])
  const broken = await route.fetch(new Request('http://localhost/api/open-bots/voice', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'não é json' }))
  assert.equal(broken.status, 400)
  // Without the JSON type, as a form from another site would send it: refused before reading the key.
  received.length = 0
  const crossSite = await route.fetch(new Request('http://localhost/api/open-bots/voice', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ key: 'gsk_de_outro' }) }))
  assert.equal(crossSite.status, 415)
  assert.deepEqual(received, [])
  dispose()
})
