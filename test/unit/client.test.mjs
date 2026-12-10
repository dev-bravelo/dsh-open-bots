// The Client part is a plain script that registers itself with the screen loader, like the official
// packages: a client.js with import or export breaks the whole screen ("Failed to load plugins").
// Here it runs in a separate context, with fake react, fetch and localStorage.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

/** Minimal KeyboardEvent: Node does not have one. */
class FakeKeyboardEvent {
  constructor(type, init = {}) {
    Object.assign(this, { type, ...init })
  }
}

const source = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

function load({ storage = new Map(), baseURI = 'dsh-app://app/' } = {}) {
  const registered = []
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
  }
  const window = { __ModuleLoader__: { load: (entry) => registered.push(entry) } }
  vm.runInNewContext(source, { window, document: { baseURI }, localStorage, URL, AbortController, KeyboardEvent: FakeKeyboardEvent, setTimeout, clearTimeout, console, JSON, Promise, atob, btoa }, { filename: 'client.js' })
  return { registered, storage }
}

const fakeReact = { createElement: () => null, useSyncExternalStore: () => undefined }
const moduleOf = (options) => load(options).registered[0].factory((name) => {
  if (name === 'react') return fakeReact
  throw new Error(`the Client part does not ask for ${name}`)
})

/** Minimal fetch response. */
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })

test('runs as a plain script and registers once, with the package name', () => {
  const { registered } = load()
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, pkg.name)
})

test('the factory returns a module with name, inject and apply, and only asks for react', () => {
  const exports = moduleOf()
  assert.equal(Object.prototype.toString.call(exports), '[object Module]')
  assert.equal(exports.name, 'dsh-open-bots-client')
  assert.deepEqual([...exports.inject], ['slots', 'sessions', 'uiWorkspace'])
  assert.equal(typeof exports.apply, 'function')
})

test('the conversation between bots in the list: answering and waiting live, then "answered" until something newer', () => {
  const internals = moduleOf().internals
  // The module runs in its own realm: its objects are copied into this one before comparing.
  const activityOf = (...args) => {
    const value = internals.activityOf(...args)
    return value ? { ...value } : value
  }
  const { exchangeText } = internals
  const bots = [{ id: 'ana', name: 'Ana' }, { id: 'bia', name: 'Bia' }]
  const now = Date.parse('2026-12-01T20:00:00Z')
  const running = { bots, requests: [{ numero: 1, de: 'ana', para: 'bia', estado: 'andamento' }] }
  assert.deepEqual(activityOf(bots[1], running, now), { live: true, text: 'Respondendo a Ana…' })
  assert.deepEqual(activityOf(bots[0], running, now), { live: true, text: 'Esperando Bia…' })
  const ended = { bots, requests: [{ numero: 1, de: 'ana', para: 'bia', estado: 'respondida', resposta: 'Pronto.\nFeito.', fim: '2026-12-01T19:59:00Z' }] }
  assert.deepEqual(activityOf(bots[1], ended, now), { live: false, text: '↩ Respondeu a Ana: Pronto. Feito.' })
  assert.equal(activityOf({ ...bots[1], lastMessage: { text: 'depois', at: '2026-12-01T19:59:30Z' } }, ended, now), null, 'a newer message of its own wins')
  assert.equal(activityOf(bots[1], ended, now + 25 * 3600_000), null, 'only lately')
  // Working in a group: its group conversation runs, its own chat does not.
  const inGroup = { bots, requests: [], rooms: [{ id: 'g1', nome: 'Lançamento', membros: ['ana', 'bia'], pensando: ['bia'] }] }
  assert.deepEqual(activityOf(bots[1], inGroup, now), { live: true, text: 'Trabalhando no grupo Lançamento…' })
  assert.equal(activityOf(bots[0], inGroup, now), null, 'only the one in a turn')
  assert.equal(exchangeText({ estado: 'andamento' }, 'Bia'), 'Mandando mensagem a Bia…')
  assert.equal(exchangeText({ estado: 'respondida' }, 'Bia'), 'Bia respondeu')
  assert.equal(exchangeText({ estado: 'perdido' }, 'Bia'), 'O pedido a Bia foi interrompido por um reinício')
  assert.equal(exchangeText({ estado: 'interrompida' }, 'Bia'), 'O pedido a Bia foi interrompido')
  // Since when a request runs, as a fixed time: a stuck one shows, and the words do not go stale on a
  // screen that only draws again when something changes (a "12 minutes ago" would freeze).
  const since = (inicio) => ({ bots, requests: [{ numero: 1, de: 'ana', para: 'bia', estado: 'andamento', inicio }] })
  const clock = (iso) => new Date(iso).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  assert.equal(activityOf(bots[1], since('2026-12-01T19:48:00Z'), now).text, `Respondendo a Ana… · desde ${clock('2026-12-01T19:48:00Z')}`)
  assert.equal(activityOf(bots[1], since('2026-12-01T19:48:00Z'), now + 3600_000).text, activityOf(bots[1], since('2026-12-01T19:48:00Z'), now).text, 'the same words an hour later')
  assert.equal(activityOf(bots[0], since('2026-11-29T12:00:00Z'), now).text, `Esperando Bia… · desde 29/11 ${clock('2026-11-29T12:00:00Z')}`)
  assert.equal(activityOf(bots[0], { bots, requests: [{ numero: 1, de: 'ana', para: 'bia', estado: 'andamento' }] }, now).text, 'Esperando Bia…', 'a record with no start')
})

test('the bot_send call in the steps, in words: by stage and by what came back; arguments from the view or the raw JSON', () => {
  const { sendRowText, callArg } = moduleOf().internals
  const result = (text, isError = false) => ({ isError, content: [{ type: 'text', text }] })
  assert.equal(sendRowText('preparing', {}, 'Bia'), 'Mandando mensagem a Bia…')
  assert.equal(sendRowText('result', result('Resposta de Bia (pedido #2):\nAzul.'), 'Bia'), 'Bia respondeu')
  assert.equal(sendRowText('result', result('Pedido #3 entregue a Bia, que ainda está trabalhando.'), 'Bia'), 'Mensagem a Bia · resposta a caminho')
  assert.equal(sendRowText('result', result('Entregue a Bia. A resposta, se houver, chega nesta conversa.'), 'Bia'), 'Aviso entregue a Bia', 'a result of before the notices were recorded, still in old conversations')
  assert.equal(sendRowText('result', result('Aviso #5 registrado para Bia. Ele lê na próxima vez que for responder ao usuário; não haverá resposta nem ação por causa do aviso.'), 'Bia'), 'Aviso deixado para Bia')
  assert.equal(sendRowText('result', result('Bia não conseguiu responder (motivo técnico: x).'), 'Bia'), 'Bia não conseguiu responder')
  assert.equal(sendRowText('result', result('O pedido #4 a Bia ainda está em andamento; a resposta entra sozinha nesta conversa.'), 'Bia'), 'Mensagem a Bia · resposta a caminho')
  assert.equal(sendRowText('result', result('Bia terminou o pedido #2 sem responder em texto.'), 'Bia'), 'Bia respondeu')
  assert.equal(sendRowText('result', result('Não há bot chamado Rui.', true), 'Rui'), 'A mensagem a Rui não foi')
  assert.equal(callArg({ args: { text: (key) => (key === 'para' ? 'Bia' : undefined) } }, 'para'), 'Bia')
  assert.equal(callArg({ call: { argsRaw: '{"para":"Bia","mensagem":"Oi"}' } }, 'mensagem'), 'Oi')
  assert.equal(callArg({ argsRaw: '{"para":"Bi' }, 'para'), undefined, 'incomplete JSON while streaming')
})

test('rooms in words: names in a sentence, the column line says who is thinking or the last message with its author', () => {
  const { namesSentence, roomMeta, roomTimeLabel, createRoomSelection } = moduleOf().internals
  assert.equal(namesSentence(['Ana']), 'Ana')
  assert.equal(namesSentence(['Ana', 'Bia']), 'Ana e Bia')
  assert.equal(namesSentence(['Ana', 'Bia', 'Cris']), 'Ana, Bia e Cris')
  const nameOf = (id) => ({ ana: 'Ana', bia: 'Bia' })[id]
  assert.equal(roomMeta({ previa: { de: 'usuario', texto: 'Oi\n gente' } }, nameOf), 'Você: Oi gente')
  assert.equal(roomMeta({ previa: { de: 'bia', texto: 'Pronto' } }, nameOf), 'Pronto', 'a bot text alone, as in the list of a bot')
  assert.equal(roomMeta({ previa: null }, nameOf), 'Sem mensagens ainda')
  const now = new Date(2026, 11, 1, 20, 0)
  assert.match(roomTimeLabel(new Date(2026, 11, 1, 16, 17).toISOString(), now), /^Hoje 16:17$/)
  assert.match(roomTimeLabel(new Date(2026, 10, 30, 9, 5).toISOString(), now), /^Ontem 09:05$/)
  assert.match(roomTimeLabel(new Date(2026, 10, 20, 9, 5).toISOString(), now), /^20\/11 09:05$/)
  // Who is thinking renders an element (React is set by apply); it is checked on screen.
  const { mentionOptions, liveSentence } = moduleOf().internals
  assert.equal(liveSentence([{ name: 'Bia' }], [{ name: 'Cris' }, { name: 'Davi' }]), 'Bia está digitando; Cris e Davi esperam a vez.')
  assert.equal(liveSentence([], [{ name: 'Cris' }]), 'Cris espera a vez.')
  assert.equal(liveSentence([{ name: 'Pablito' }], [], true), 'Pablito está trabalhando.')
  assert.equal(liveSentence([], []), '')
  const members = [{ id: 'l', name: 'Lúcio' }, { id: 'm', name: 'Moacir Mercado Livre' }, { id: 'c', name: 'Clebin' }]
  assert.deepEqual([...mentionOptions(members, '').map((o) => o.name)], ['todos', 'Lúcio', 'Moacir Mercado Livre', 'Clebin'], 'everyone first')
  assert.deepEqual([...mentionOptions(members, 'lu').map((o) => o.name)], ['Lúcio'], 'without accents')
  assert.deepEqual([...mentionOptions(members, 'li').map((o) => o.name)], ['Moacir Mercado Livre'], 'holds it')
  assert.deepEqual([...mentionOptions(members, 'c').map((o) => o.name)], ['Clebin', 'Lúcio', 'Moacir Mercado Livre'], 'starts with it first, then holds it')
  assert.equal(mentionOptions(members, 'zz').length, 0)
  const selection = createRoomSelection()
  let heard = 0
  selection.subscribe(() => heard++)
  selection.set('sala1')
  assert.equal(selection.get(), 'sala1')
  assert.equal(heard, 1)
})

test('apply registers the icon, the panel, the bots column, the header badge and the voice section', async () => {
  const exports = moduleOf()
  const registrations = []
  const effects = []
  const ctx = {
    slots: {
      inject: (owner, make) => make(),
      register: (options, component) => (registrations.push({ ...options, component: component.name }), () => {}),
    },
    effect: (make) => effects.push(make()),
    uiWorkspace: { openSession: () => {} },
    sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } },
  }
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push(url)
    await new Promise((resolve) => init.signal.addEventListener('abort', resolve, { once: true }))
    throw new Error('aborted')
  }
  try {
    exports.apply(ctx)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(
    registrations.map((entry) => [entry.name, entry.id ?? entry.key, entry.component]),
    [
      ['sidebar.panellist', 'dsh-open-bots', 'BotsIcon'],
      ['main', 'dsh-open-bots', 'BotsPage'],
      ['main', 'dsh-open-bots-sala', 'RoomPage'],
      ['sidebar.workspaces', undefined, 'BotsColumn'],
      ['conversation.session.header.actions', 'dsh-open-bots-bot', 'HeaderBadge'],
      ['conversation.session.header.actions', 'dsh-open-bots-nova-conversa', 'HeaderNewChat'],
      ['conversation.session.header.actions', 'dsh-open-bots-pedido', 'ExchangeChip'],
      ['conversation.session.header.actions', 'dsh-open-bots-grupo', 'GroupChip'],
      ['conversation.chat.turnTail', 'dsh-open-bots-conversa-entre-bots', 'ExchangeLine'],
      ['conversation.chat.turnTail', 'dsh-open-bots-registro-de-fora', 'RecordLine'],
      ['tool.call.toolview', 'bot_send', 'BotSendRow'],
      ['conversation.input.left', 'dsh-open-bots-pasta', 'FolderControl'],
      ['conversation.chat.assistant-actions', 'dsh-open-bots-ouvir', 'ListenAction'],
      ['conversation.chat.turnTail', 'dsh-open-bots-midia', 'MediaStrip'],
      ['conversation.view', 'dsh-open-bots-voz', 'VoiceView'],
      ['conversation.composer', 'dsh-open-bots-voz', 'VoiceComposer'],
      ['plugins.detail.section', 'dsh-open-bots-voz', 'VoiceDetailSection'],
      ['plugins.bundle.config', 'dsh-open-bots', 'VoiceConfigPage'],
    ],
  )
  assert.equal(registrations[0].label, 'Bots')
  // The bots column sits below the Harness's list (priority 0), so it is the one that renders.
  const column = registrations.find((entry) => entry.name === 'sidebar.workspaces')
  assert.ok(column.priority < 0, 'without a lower priority the Harness refuses the registration')
  assert.equal(typeof column.inject().openSession, 'function')
  // "Ouvir" receives the conversation through the slot's inject, which the official screen calls with its id.
  assert.equal(registrations.find((entry) => entry.id === 'dsh-open-bots-ouvir').inject('s1').sessionId, 's1')
  // The media strip too, in every conversation, with the shared store and the file menu holder.
  const strip = registrations.find((entry) => entry.id === 'dsh-open-bots-midia').inject('s2')
  assert.equal(strip.sessionId, 's2')
  assert.equal(typeof strip.media.request, 'function')
  assert.deepEqual(Object.keys(strip.menus), ['current'])
  for (const dispose of effects) dispose()
})

test('the list: first request without waiting, then with the revision; kept in the browser; with no connection, tries again', async () => {
  const exports = moduleOf()
  const { createStore } = exports.internals
  const urls = []
  const answers = [
    () => reply({ rev: 'a.1', bots: [{ id: 'b1', name: 'Ana', sessionId: 's1' }], permissionModes: ['read-only'], modules: [], notices: [] }),
    () => {
      throw new Error('rede caiu')
    },
    () => reply({ rev: 'a.2', bots: [{ id: 'b1', name: 'Bia', sessionId: 's1', previousSessions: ['s0'] }], permissionModes: [], modules: [], notices: [], speaks: true }),
  ]
  const abort = new AbortController()
  const store = createStore(async (url) => {
    urls.push(url)
    const next = answers.shift()
    if (!next) {
      abort.abort()
      throw new Error('fim')
    }
    return next()
  })
  assert.equal(store.getSnapshot().loaded, false)
  const seen = []
  store.subscribe(() => seen.push(store.getSnapshot().online))
  await store.run(abort.signal)
  assert.equal(urls[0], 'dsh-app://app/api/open-bots/bots')
  assert.equal(urls[1], 'dsh-app://app/api/open-bots/bots?since=a.1&wait=25000')
  assert.equal(urls[2], urls[1], 'after the failure, requests again with the same revision')
  assert.ok(seen.includes(false), 'reports the loss of connection')
  assert.equal(store.getSnapshot().bots[0].name, 'Bia')
  assert.equal(store.getSnapshot().online, true)
  assert.equal(store.botBySession('s1').id, 'b1')
  // There is a voice for "Ouvir", and the bot's old conversation is still its own.
  assert.equal(store.getSnapshot().speaks, true)
  assert.equal(store.botForSession('s0').id, 'b1')
  assert.equal(store.botForSession('comum'), undefined)
})

test('the panel opens with the last stored list', () => {
  const storage = new Map([['dsh-open-bots:lista', JSON.stringify({ bots: [{ id: 'b1', name: 'Ana' }], permissionModes: ['read-only'] })]])
  const { createStore } = moduleOf({ storage }).internals
  const state = createStore(async () => reply({})).getSnapshot()
  assert.equal(state.loaded, true)
  assert.equal(state.fresh, false)
  assert.equal(state.bots[0].name, 'Ana')
  // A corrupted cache breaks nothing.
  storage.set('dsh-open-bots:lista', '{')
  assert.equal(createStore(async () => reply({})).getSnapshot().bots, null)
})

test('actions: a plugin error becomes a message; so does a response that is not JSON', async () => {
  const { createStore } = moduleOf().internals
  const bodies = []
  const store = createStore(async (url, init) => {
    bodies.push([url, JSON.parse(init.body)])
    return reply({ ok: false, error: 'Bot não encontrado.' }, 400)
  })
  await assert.rejects(store.act('setLeader', { id: 'x' }), /Bot não encontrado/)
  assert.deepEqual(bodies[0], ['dsh-app://app/api/open-bots/action', { action: 'setLeader', id: 'x' }])
  const broken = createStore(async () => ({ ok: false, status: 502, json: async () => JSON.parse('<') }))
  await assert.rejects(broken.act('setLeader', { id: 'x' }), /HTTP 502/)
})

/** Store whose bot list arrives through a real response, and which records the actions. */
async function storeWith(bots, answer = () => reply({ ok: true, value: null })) {
  const { createStore } = moduleOf().internals
  const actions = []
  const abort = new AbortController()
  const store = createStore(async (url, init) => {
    if (init?.method === 'POST') {
      actions.push(JSON.parse(init.body))
      return answer()
    }
    abort.abort()
    return reply({ rev: 'r.1', bots, permissionModes: [], modules: [], notices: [] })
  })
  await store.run(abort.signal)
  return { store, actions }
}

test('a response with no change does not redraw; the model catalog is valid for one minute', async () => {
  const { createStore } = moduleOf().internals
  const abort = new AbortController()
  let lists = 0
  let catalogs = 0
  const store = createStore(async (url) => {
    if (url.includes('models')) return (catalogs += 1), reply({ default: null, providers: [] })
    lists += 1
    if (lists === 3) abort.abort()
    return reply({ rev: 'r.1', bots: [], permissionModes: [], modules: [], notices: [] })
  })
  let renders = 0
  store.subscribe(() => (renders += 1))
  await store.run(abort.signal)
  assert.equal(lists, 3)
  assert.equal(renders, 1, 'only the first response changes the state')
  await store.models()
  await store.models()
  assert.equal(catalogs, 1)
})

test('avatar pieces: color contrast, initial and mode names', () => {
  const { inkFor, initialOf, permissionLabel, apiUrl } = moduleOf().internals
  assert.equal(inkFor('#ffffff'), '#0f1115')
  assert.equal(inkFor('#1a237e'), '#ffffff')
  assert.equal(inkFor('azul'), undefined)
  assert.equal(initialOf(' ana'), 'A')
  assert.equal(initialOf('🦊 raposa'), '🦊')
  assert.equal(initialOf(''), '?')
  assert.equal(permissionLabel('read-only'), 'Só leitura')
  assert.equal(permissionLabel('modo-novo'), 'modo-novo')
  assert.equal(apiUrl('/api/file?path=x'), 'dsh-app://app/api/file?path=x')
})

test('in the browser, with a mount prefix, routes stay relative to the page', () => {
  const { apiUrl } = moduleOf({ baseURI: 'http://127.0.0.1:5000/harness/' }).internals
  assert.equal(apiUrl('api/open-bots/bots'), 'http://127.0.0.1:5000/harness/api/open-bots/bots')
})

test('bot second line: the start of the last message; without it, the model and the permission', () => {
  const { metaOf } = moduleOf().internals
  assert.equal(metaOf({ sessionId: 's1', lastMessage: { text: 'Começo por fontes primárias.' }, model: { model: 'vl' } }, false), 'Começo por fontes primárias.')
  assert.equal(metaOf({ sessionId: 's1', model: { provider: 'nvidia', model: 'vl' }, permission: 'read-only' }, false), 'vl · Só leitura')
  assert.equal(metaOf({ sessionId: '', model: null }, false), 'Sem conversa ainda · Modelo padrão')
})

test('bot settings: the reasoning level sits next to a chosen model, and a change keeps only a level the new model offers', async () => {
  const { react, render } = hookedReact()
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: () => null, setItem() {} }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { BotSettings } = exports.internals
  const catalog = {
    default: { provider: 'ds', model: 'chat' },
    providers: [{ id: 'ds', models: [{ id: 'chat', name: 'chat', images: true, efforts: [] }, { id: 'think', name: 'think', images: true, efforts: ['low', 'high'], defaultEffort: 'high' }, { id: 'pro', name: 'pro', images: true, efforts: ['high', 'max'] }] }],
  }
  const acts = []
  const store = { models: async () => catalog, act: async (action, fields) => (acts.push([action, fields]), {}), subscribe: () => () => {}, getSnapshot: () => ({}) }
  const nodes = (tree, found = []) => {
    if (Array.isArray(tree)) tree.forEach((child) => nodes(child, found))
    else if (tree && typeof tree === 'object') (found.push(tree), nodes(tree.children, found))
    return found
  }
  let drawn
  const draw = async (bot) => {
    let tree
    await render((props) => (tree = BotSettings(props)), { bot, state: { permissionModes: [] }, store, onClose() {} })
    drawn = nodes(tree)
    return drawn.filter((node) => node.type === 'select')
  }
  const levels = (select) => nodes(select.children).filter((node) => node.type === 'option').map((option) => option.props.value)
  const event = (value) => ({ currentTarget: { value } })
  // On the user's default, no level: a level belongs to a chosen model.
  let selects = await draw({ id: 'lia', name: 'Lia', model: null })
  assert.equal(selects.filter((select) => /Raciocínio/.test(select.props['aria-label'] ?? '')).length, 0)
  // The persona has its place in the card, under its own label (0.2.6).
  assert.ok(drawn.some((node) => node.type === exports.internals.PersonaField && node.props.bot.id === 'lia'))
  assert.ok(drawn.some((node) => node.type === 'span' && node.children.join('') === 'Persona'))
  // A chosen model that offers levels: they show next to it, with its default named.
  selects = await draw({ id: 'lia', name: 'Lia', model: { provider: 'ds', model: 'think', reasoningEffort: 'low' } })
  const conversation = selects.find((select) => select.props['aria-label'] === 'Raciocínio do modelo de Lia')
  assert.deepEqual(levels(conversation), ['', 'low', 'high'])
  assert.equal(conversation.props.value, 'low')
  conversation.props.onChange(event(''))
  // A new model keeps the level only if it offers it: pro has no "low", think has.
  const model = selects.find((select) => select.props.id?.endsWith('-modelo'))
  assert.equal(model.props.value, 'ds/think')
  model.props.onChange(event('ds/pro'))
  model.props.onChange(event('ds/think'))
  model.props.onChange(event(''))
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(JSON.parse(JSON.stringify(acts)), [
    ['setModel', { id: 'lia', model: { provider: 'ds', model: 'think' } }],
    ['setModel', { id: 'lia', model: { provider: 'ds', model: 'pro' } }],
    ['setModel', { id: 'lia', model: { provider: 'ds', model: 'think', reasoningEffort: 'low' } }],
    ['setModel', { id: 'lia', model: null }],
  ])
  // A saved level the model does not offer is shown as it is, never as the default.
  selects = await draw({ id: 'lia', name: 'Lia', model: { provider: 'ds', model: 'pro', reasoningEffort: 'low' } })
  const stale = selects.find((select) => select.props['aria-label'] === 'Raciocínio do modelo de Lia')
  assert.equal(stale.props.value, 'low')
  assert.deepEqual(levels(stale), ['', 'high', 'max', 'low'])
  // No brain field in the card (0.3.0).
  assert.equal(selects.some((select) => select.props.id?.endsWith('-cerebro')), false)
})

test('bot settings: the persona has one field for each part, the free text only when there is one, and saves what changed', async () => {
  const { react, render } = hookedReact()
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: () => null, setItem() {} }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { BotSettings, PersonaField } = exports.internals
  const partsWith = (texts) =>
    [['quem', 'Quem eu sou', 1500], ['fala', 'Como eu falo', 1000], ['situacoes', 'O que eu faço em cada situação', 3000], ['trabalho', 'Meu trabalho', 4000]].map(([id, title, limit]) => ({ id, title, limit, text: texts[id] ?? '' }))
  const personas = {
    lia: { parts: partsWith({ quem: 'Sou a Lia.' }), livre: { id: 'livre', title: 'Texto livre', limit: 4000, text: '' } },
    ana: { parts: partsWith({}), livre: { id: 'livre', title: 'Texto livre', limit: 4000, text: 'Jeito antigo.' } },
  }
  const acts = []
  const store = {
    act: async (action, fields) => {
      acts.push([action, fields])
      if (action !== 'setPersonaPart') return personas[fields.id]
      if (fields.parte === 'trabalho') throw new Error('O texto de uma parte não leva o título de outra parte.')
      personas[fields.id] = { ...personas[fields.id], parts: personas[fields.id].parts.map((part) => (part.id === fields.parte ? { ...part, text: fields.texto.trim() } : part)) }
      return { changed: true, persona: personas[fields.id] }
    },
  }
  const nodes = (tree, found = []) => {
    if (Array.isArray(tree)) tree.forEach((child) => nodes(child, found))
    else if (tree && typeof tree === 'object') (found.push(tree), nodes(tree.children, found))
    return found
  }
  let all
  const draw = async (id = 'lia') => {
    let tree
    await render((props) => (tree = PersonaField(props)), { bot: { id, name: id }, store, regionId: 'r', disabled: false })
    all = nodes(tree)
  }
  const areas = () => all.filter((node) => node.type === 'textarea')
  const button = () => all.find((node) => node.type === 'button')
  const status = () => all.find((node) => node.props.role === 'status').children.join('')
  const event = (value) => ({ currentTarget: { value } })

  await draw()
  // The fields come from the page's own context, so they are compared as plain data.
  const plain = (value) => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(acts), [['persona', { id: 'lia' }]], 'the persona is read once, when the card opens')
  assert.deepEqual(areas().map((area) => area.props.id), ['r-persona-quem', 'r-persona-fala', 'r-persona-situacoes', 'r-persona-trabalho'], 'no free text field for a bot without free text')
  assert.equal(areas()[0].props.value, 'Sou a Lia.')
  assert.equal(button().props.disabled, true, 'nothing to save yet')
  assert.ok(all.some((node) => node.type === 'p' && node.children.join('') === '10 de 1500 caracteres'))

  areas()[2].props.onChange(event('- Ele desabafa: primeiro acolho.'))
  await draw()
  assert.equal(button().props.disabled, false)
  await button().props.onClick()
  await draw()
  assert.deepEqual(plain(acts.at(-1)), ['setPersonaPart', { id: 'lia', parte: 'situacoes', texto: '- Ele desabafa: primeiro acolho.', motivo: 'editada no painel' }])
  assert.equal(status(), 'Persona guardada. Vale a partir da próxima mensagem.')
  assert.equal(button().props.disabled, true, 'saved: nothing pending')

  // Over its room: the button stays off and the status says why; nothing is sent.
  areas()[1].props.onChange(event('f'.repeat(1001)))
  await draw()
  assert.equal(button().props.disabled, true)
  assert.equal(status(), 'Um campo passou do tamanho.')
  areas()[1].props.onChange(event(''))
  // A refusal from the plugin becomes the message, and the text typed stays in the field.
  areas()[3].props.onChange(event('## Quem eu sou\nx'))
  await draw()
  await button().props.onClick()
  await draw()
  assert.equal(status(), 'O texto de uma parte não leva o título de outra parte.')
  assert.equal(areas()[3].props.value, '## Quem eu sou\nx')

  // A bot written before the parts: its text shows in a field of its own, last.
  await draw('ana')
  assert.deepEqual(areas().map((area) => area.props.id), ['r-persona-quem', 'r-persona-fala', 'r-persona-situacoes', 'r-persona-trabalho', 'r-persona-livre'])
  assert.equal(areas()[4].props.value, 'Jeito antigo.')

  assert.equal(typeof BotSettings, 'function')
})

test('folder control: shows where the conversation works and, before the first message, starts it in a chosen folder', async () => {
  const { react, render } = hookedReact()
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  const listeners = {}
  const document = { baseURI: 'dsh-app://app/', addEventListener: (name, fn) => (listeners[name] = fn), removeEventListener: (name) => delete listeners[name] }
  const saved = new Map()
  vm.runInNewContext(source, { window, document, localStorage: { getItem: () => null, setItem: (key, value) => saved.set(key, value) }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { FolderControl, folderName } = exports.internals
  assert.equal(folderName('C:\\Projetos\\loja\\'), 'loja')
  assert.equal(folderName('/srv/projetos/site'), 'site')
  assert.equal(folderName(''), '')

  const plain = (value) => JSON.parse(JSON.stringify(value))
  const nodes = (tree, found = []) => {
    if (Array.isArray(tree)) tree.forEach((child) => nodes(child, found))
    else if (tree && typeof tree === 'object') (found.push(tree), nodes(tree.children, found))
    return found
  }
  const textOf = (node) => nodes(node).flatMap((one) => one.children.filter((child) => typeof child === 'string')).join('')
  /** One conversation on screen: its own hooks, as each seat of the slot has. */
  function screen({ sessionId = 's1', info, bot = { id: 'lia', sessionId: 's1' }, pick, startIn }) {
    const acts = []
    const opened = []
    const state = { info }
    const store = {
      subscribe: () => () => {},
      botForSession: (id) => (bot && id === sessionId ? bot : undefined),
      act: async (action, fields) => {
        acts.push([action, fields])
        if (action === 'conversationFolder') return state.info
        return startIn(fields)
      },
    }
    const one = hookedReactFor(react)
    let tree
    const draw = async () => {
      await one.render((props) => (tree = FolderControl(props)), { store, sessionId, pickDirectory: pick, openSession: (id) => opened.push(id) })
      return nodes(tree)
    }
    return { acts, opened, state, draw }
  }
  const button = (all) => all.find((node) => node.props.className === 'dob-folder')
  const menu = (all) => all.find((node) => node.props.className === 'dob-folder-menu')
  const items = (all) => all.filter((node) => node.props.className === 'dob-folder-item')
  const alert = (all) => all.find((node) => node.props.role === 'alert')

  // An ordinary conversation: nothing, and the plugin is not even asked.
  const ordinary = screen({ bot: null, info: null })
  assert.deepEqual(await ordinary.draw(), [])
  assert.deepEqual(ordinary.acts, [])

  // A bot's conversation with no folder, before the first message.
  const own = 'C:\\dados\\bots\\lia\\trabalho'
  let fail = ''
  const fresh = screen({
    info: { botId: 'lia', folder: null, known: true, own, canChoose: true, recent: ['C:\\Projetos\\loja', 'C:\\Projetos\\site'] },
    pick: async () => 'C:\\Projetos\\novo',
    startIn: async (fields) => {
      if (fail) throw new Error(fail)
      return { id: 'lia', sessionId: 's2' }
    },
  })
  let all = await fresh.draw()
  assert.deepEqual(plain(fresh.acts), [['conversationFolder', { sessionId: 's1' }]])
  assert.equal(textOf(button(all)), 'Sem pasta')
  assert.equal(button(all).props['data-empty'], true)
  assert.equal(button(all).props['aria-expanded'], false)
  assert.equal(button(all).props['aria-label'], 'Pasta da conversa: Sem pasta')
  assert.equal(menu(all), undefined, 'closed until asked')

  button(all).props.onClick()
  all = await fresh.draw()
  assert.equal(button(all).props['aria-expanded'], true)
  assert.equal(menu(all).props.role, 'dialog')
  assert.match(textOf(menu(all)), /Sem pasta: o bot trabalha na pasta própria dele\./)
  assert.match(textOf(menu(all)), /Vale para esta conversa\. Uma conversa nova começa sem pasta\./)
  assert.deepEqual(items(all).map((node) => textOf(node)), ['Escolher pasta…', 'lojaC:\\Projetos\\loja', 'siteC:\\Projetos\\site'], 'no "Sem pasta" action when there is no folder')

  // A refusal from the plugin stays in the menu, with what was typed.
  fail = 'A pasta não existe ou não é uma pasta: C:\\nada'
  const input = () => all.find((node) => node.type === 'input')
  input().props.onChange({ currentTarget: { value: '  C:\\nada ' } })
  all = await fresh.draw()
  await all.find((node) => node.type === 'form').props.onSubmit({ preventDefault() {} })
  all = await fresh.draw()
  assert.deepEqual(plain(fresh.acts.at(-1)), ['startIn', { id: 'lia', sessionId: 's1', folder: 'C:\\nada' }])
  assert.equal(textOf(alert(all)), fail)
  assert.equal(input().props.value, '  C:\\nada ')
  assert.deepEqual(fresh.opened, [])

  // The native picker: the chosen folder starts the conversation there, and the screen goes to it.
  fail = ''
  await items(all)[0].props.onClick()
  all = await fresh.draw()
  assert.deepEqual(plain(fresh.acts.at(-1)), ['startIn', { id: 'lia', sessionId: 's1', folder: 'C:\\Projetos\\novo' }])
  assert.deepEqual(fresh.opened, ['s2'])
  assert.equal(menu(all), undefined, 'closed after choosing')
  assert.ok([...saved.values()].includes('lia'), 'the bot stays the one opened last')

  // A recent folder costs one press.
  button(all).props.onClick()
  all = await fresh.draw()
  await items(all)[1].props.onClick()
  assert.deepEqual(plain(fresh.acts.at(-1)), ['startIn', { id: 'lia', sessionId: 's1', folder: 'C:\\Projetos\\loja' }])

  // Esc closes the menu.
  all = await fresh.draw()
  button(all).props.onClick()
  all = await fresh.draw()
  assert.ok(menu(all))
  listeners.keydown({ key: 'Escape', preventDefault() {} })
  all = await fresh.draw()
  assert.equal(menu(all), undefined)

  // In a folder, still before the first message: "Sem pasta" goes back to the bot's own; no picker on this host.
  const chosen = screen({ info: { botId: 'lia', folder: 'C:\\Projetos\\loja', known: true, own, canChoose: true, recent: ['C:\\Projetos\\loja'] }, startIn: async () => ({ id: 'lia', sessionId: 's1' }) })
  all = await chosen.draw()
  assert.equal(textOf(button(all)), 'loja')
  assert.equal(button(all).props.title, 'C:\\Projetos\\loja')
  assert.equal(button(all).props['data-empty'], undefined)
  button(all).props.onClick()
  all = await chosen.draw()
  assert.deepEqual(items(all).map((node) => textOf(node)), ['Sem pasta'], 'no picker without the host\'s, and the current folder is not offered again')
  assert.ok(all.some((node) => node.type === 'input'), 'the typed path is always there')
  await items(all)[0].props.onClick()
  assert.deepEqual(plain(chosen.acts.filter(([action]) => action === 'startIn')), [['startIn', { id: 'lia', sessionId: 's1', folder: null }]])
  assert.equal(chosen.acts.at(-1)[0], 'conversationFolder', 'and the control reads the folder again')
  assert.deepEqual(chosen.opened, [], 'the same conversation came back: nowhere to go')

  // After the first message the control only shows.
  const started = screen({ info: { botId: 'lia', folder: 'C:\\Projetos\\loja', known: true, own, canChoose: false, recent: ['C:\\Projetos\\site'] }, startIn: async () => ({}) })
  all = await started.draw()
  button(all).props.onClick()
  all = await started.draw()
  assert.deepEqual(items(all), [])
  assert.equal(all.some((node) => node.type === 'input'), false)
  assert.match(textOf(menu(all)), /C:\\Projetos\\loja.*Esta conversa já começou, e a pasta de uma conversa não muda\./)

  // A conversation the plugin cannot read yet claims nothing about its folder.
  const cold = screen({ info: { botId: 'lia', folder: null, known: false, own, canChoose: false, recent: [] }, startIn: async () => ({}) })
  all = await cold.draw()
  assert.equal(textOf(button(all)), 'Pasta')
})
test('voice section: where the key comes from and the sentence for each result, in simple words', () => {
  const { keySourceLabel, keyResultMessage: fromClient } = moduleOf().internals
  // The object is born in the screen's context: compares by content.
  const keyResultMessage = (result) => JSON.parse(JSON.stringify(fromClient(result)))
  assert.equal(keySourceLabel({ configured: false, source: null }), 'Sem chave')
  assert.equal(keySourceLabel({ configured: true, source: 'file' }), 'Chave no cofre do Harness')
  assert.equal(keySourceLabel({ configured: true, source: 'env' }), 'Chave no ambiente')
  assert.equal(keySourceLabel({ configured: true, source: 'project-env' }), 'Chave num arquivo .env')
  assert.equal(keySourceLabel({ configured: true, source: 'sem-chave' }), 'Não usa chave')
  const groq = { id: 'groq', name: 'Groq' }
  assert.deepEqual(keyResultMessage({ outcome: 'pronto', provider: groq }), { tone: '', text: 'Chave da Groq aceita. O ditado passou a usar Groq.' })
  assert.equal(keyResultMessage({ outcome: 'pronto', provider: groq, message: 'sem models_read' }).tone, 'warn')
  assert.deepEqual(keyResultMessage({ outcome: 'invalida', provider: groq }), { tone: 'error', text: 'A Groq recusou a chave. Confira se copiou a chave inteira. Nada foi guardado.' })
  assert.match(keyResultMessage({ outcome: 'erro', provider: groq, message: 'HTTP 503' }).text, /usar a chave com a Groq: HTTP 503\. Nada foi guardado\./)
  // Without a provider (error before knowing which), the sentence does not become "com a o serviço".
  assert.equal(keyResultMessage({ outcome: 'erro', message: 'o cofre recusou' }).text, 'Não foi possível usar a chave: o cofre recusou. Nada foi guardado.')
  // Stored in the vault, but without becoming the recognizer: says it was stored and where to choose.
  const kept = keyResultMessage({ outcome: 'guardada', provider: groq, message: 'Speech provider is unavailable: open-bots-groq' })
  assert.equal(kept.tone, 'warn')
  assert.match(kept.text, /^Chave da Groq guardada, mas o ditado não passou a usá-la/)
  assert.equal(keyResultMessage({ outcome: 'recusada', message: 'Cole só a chave.' }).text, 'Cole só a chave.')
  assert.equal(keyResultMessage({ outcome: 'escolher', choices: [groq] }).tone, '')
  assert.deepEqual(keyResultMessage(undefined), { tone: 'error', text: 'O plugin não respondeu. Tente de novo.' })
})

/** A separate set of hooks on a react already given to the client: one per component on screen. */
function hookedReactFor(react) {
  const fresh = hookedReact()
  const hooks = ['useState', 'useRef', 'useCallback', 'useMemo', 'useEffect']
  return {
    async render(component, props, rounds) {
      const before = Object.fromEntries(hooks.map((name) => [name, react[name]]))
      for (const name of hooks) react[name] = fresh.react[name]
      try {
        await fresh.render(component, props, rounds)
      } finally {
        Object.assign(react, before)
      }
    },
  }
}
/** Minimal React with hooks, to render a component and run the effects as the screen would. */
function hookedReact() {
  let hooks = []
  let index = 0
  let effects = []
  let dirty = false
  const same = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  const react = {
    createElement: () => null,
    useState(initial) {
      const i = index++
      if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial
      return [hooks[i], (value) => {
        const next = typeof value === 'function' ? value(hooks[i]) : value
        if (!Object.is(next, hooks[i])) (hooks[i] = next), (dirty = true)
      }]
    },
    useRef(initial) {
      const i = index++
      if (!(i in hooks)) hooks[i] = { current: initial }
      return hooks[i]
    },
    useCallback(fn, deps) {
      const i = index++
      if (hooks[i] && same(hooks[i].deps, deps)) return hooks[i].fn
      hooks[i] = { fn, deps }
      return fn
    },
    useMemo(make, deps) {
      const i = index++
      if (hooks[i] && same(hooks[i].deps, deps)) return hooks[i].value
      hooks[i] = { value: make(), deps }
      return hooks[i].value
    },
    useEffect(fn, deps) {
      const i = index++
      if (hooks[i] && same(hooks[i].deps, deps)) return
      hooks[i] = { deps }
      effects.push(fn)
    },
    useSyncExternalStore: (_subscribe, get) => get(),
  }
  /** Renders, runs the effects and renders again while the state changes, as the screen does. */
  async function render(component, props, rounds = 8) {
    for (let round = 0; round < rounds; round++) {
      dirty = false
      index = 0
      component(props)
      const pending = effects
      effects = []
      pending.forEach((fn) => fn())
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (!dirty && pending.length === 0) break
    }
  }
  return { react, render, reset: () => ((hooks = []), (effects = []), (index = 0), (dirty = false)) }
}

test('voice section: rendering asks for the status only once, with no loop, using the default fetch of the page', async () => {
  const { react, render } = hookedReact()
  let gets = 0
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  const fetch = async () => (gets++, reply({ providers: [{ id: 'groq', name: 'Groq', configured: false, can: ['ditado'] }], selected: null }))
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: () => null, setItem() {} }, URL, fetch, AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  await render(exports.internals.VoiceSection, {})
  assert.equal(gets, 1)
})

test('who read the person\'s last message and passed: covered by the pass, and silent after it', () => {
  const { passersOf } = moduleOf().internals
  const ana = { id: 'ana', name: 'Ana' }
  const bia = { id: 'bia', name: 'Bia' }
  const cris = { id: 'cris', name: 'Cris' }
  const fio = [
    { seq: 1, de: 'usuario', texto: 'oi' },
    { seq: 2, de: 'ana', texto: 'olá' },
    { seq: 3, de: 'usuario', texto: 'e agora?' },
    { seq: 4, de: 'cris', texto: 'respondo' },
  ]
  // Bia passed on #3; Ana's pass is older (#1); Cris passed on #3 but spoke after it.
  assert.deepEqual(passersOf({ fio, passaram: { bia: 3, ana: 1, cris: 3 } }, [ana, bia, cris]).map((bot) => bot.id), ['bia'])
  assert.deepEqual(passersOf({ fio, passaram: { bia: 4 } }, [ana, bia, cris]).map((bot) => bot.id), ['bia'], 'a pass past the message also covers it')
  assert.deepEqual(passersOf({ fio }, [ana, bia]), [], 'an older group file has no passes')
  assert.deepEqual([...passersOf({ fio: [{ seq: 1, de: 'ana', texto: 'x' }], passaram: { bia: 1 } }, [ana, bia])], [], 'no message of the person, no mark')
})

test('group bubbles: the chat\'s Markdown renderer when the screen lends it, with mentions in bold; plain text otherwise', () => {
  const load = (primitives, { component = true } = {}) => {
    const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
    vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: () => null, setItem() {} }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
    // As React's: the constructor keeps the props.
    class Component {
      constructor(props) {
        this.props = props
      }
    }
    const react = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), ...(component ? { Component } : {}), useState: () => [null, () => {}], useEffect() {}, useRef: () => ({}), useMemo: (f) => f(), useCallback: (f) => f, useSyncExternalStore: (_s, get) => get() }
    const exports = window.entry.factory((name) => {
      if (name === 'react') return react
      if (name === '@deepseek-ai/dsh-client-ui-primitives' && primitives) return primitives
      throw new Error(`the Client part does not ask for ${name}`)
    })
    exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
    return exports.internals
  }
  const members = [{ id: 'ana', name: 'Ana' }, { id: 'ap', name: 'Ana Paula' }]
  const MarkdownText = () => null
  const lent = load({ MarkdownText })
  assert.equal(lent.boldMentions('@Ana Paula e @ana, vejam. @todos', members), '**@Ana Paula** e **@ana**, vejam. **@todos**')
  assert.equal(lent.boldMentions('já **@Ana** e email@Ana.com', members), 'já **@Ana** e email@Ana.com', 'already bold or inside a word: untouched')
  assert.equal(lent.boldMentions('veja https://x.com/@Ana e `@Ana` e\n```\n@Ana\n```\n@Ana', members), 'veja https://x.com/@Ana e `@Ana` e\n```\n@Ana\n```\n**@Ana**', 'not in a link address nor in code')
  // The cases the review ran against the first version: none may get asterisks.
  for (const kept of [
    'https://x.com/?to=@Ana',
    '[perfil](https://x.com/u?id=@Ana)',
    '~~~\n@Ana\n~~~',
    '````\n```\n@Ana\n```\n````',
    '``a @Ana b``',
    '`a\n@Ana`',
    'site.com/@Ana',
  ]) assert.equal(lent.boldMentions(kept, members), kept, kept)
  assert.equal(lent.boldMentions('`x` @Ana `y`', members), '`x` **@Ana** `y`', 'between code pieces it is still bold')
  // The second review's rarer cases.
  for (const kept of ['[a](u?id=@Ana "titulo")', 'www.x.com/?to=@Ana', '[1]: /x?u=@Ana', '\\@Ana']) assert.equal(lent.boldMentions(kept, members), kept, kept)
  // The reply preview: a bot's Markdown marks go, the rest stays; the person's text stays as typed.
  assert.equal(lent.previewText('## Título\n**pedido #9** em `a_b.txt`, a > b e snake_case\n| x | y |'), 'Título pedido #9 em a_b.txt, a > b e snake_case x y')
  assert.equal(lent.previewText('**oi** #9 a_b', true), '**oi** #9 a_b')
  assert.equal(lent.previewText('#9 é o pedido\n> citação'), '#9 é o pedido citação', 'a "#" with no space after is no heading')
  // The page's bubble: the person's message plain, a bot's in Markdown.
  assert.equal(lent.bubbleText({ de: 'usuario', texto: '# oi' }, members).props.plain, true)
  assert.equal(lent.bubbleText({ de: 'ana', texto: '# oi' }, members).props.plain, false)
  const guarded = lent.RoomText({ text: '**Oi** @Ana', members })
  assert.ok(guarded.props.fallback, 'guarded, with the plain text as fallback')
  // The guard itself: once the renderer threw, it shows the plain text.
  const Guard = guarded.type
  // React puts the children in the props; this test's createElement keeps them apart.
  const guard = new Guard({ ...guarded.props, children: guarded.children[0] })
  assert.deepEqual({ ...guard.state }, { failed: false })
  assert.equal(guard.render(), guarded.children[0])
  guard.state = { ...Guard.getDerivedStateFromError(new Error('x')) }
  assert.equal(guard.render(), guarded.props.fallback)
  // The person's own message stays as typed.
  const own = lent.RoomText({ text: 'D:\\pasta\\.dados\n# não é título', members, plain: true })
  assert.equal(own.props.className, 'dob-room-text')
  const md = guarded.children[0].children[0]
  assert.equal(md.type, MarkdownText)
  assert.equal(md.props.text, '**Oi** **@Ana**')
  assert.equal(md.props.variant, 'compact')
  assert.deepEqual(Object.keys(md.props.labels), ['code', 'footnotes'])
  const plainOnly = load(undefined).RoomText({ text: '**Oi** @Ana', members })
  assert.equal(plainOnly.type, 'div')
  assert.equal(plainOnly.props.className, 'dob-room-text', 'without the renderer: the plain text, as before')
  const noComponent = load({ MarkdownText }, { component: false }).RoomText({ text: '**Oi**', members })
  assert.equal(noComponent.props.className, 'dob-room-text', 'a screen without React.Component: no renderer, plain text')
})

test('group chip: in the bot\'s own chat while it is in a turn in a group; a click opens the group; nothing elsewhere', async () => {
  const { react, render } = hookedReact()
  let tree = null
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: () => null, setItem() {} }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { GroupChip } = exports.internals
  let state = { bots: [{ id: 'b1', name: 'Nina', sessionId: 's1', previousSessions: ['s0'] }], rooms: [{ id: 'g1', nome: 'Time', membros: ['b1'], pensando: ['b1'] }] }
  const store = { subscribe: () => () => {}, getSnapshot: () => state }
  const opened = []
  const draw = async (sessionId) => {
    tree = null
    await render((props) => (tree = GroupChip(props)), { store, openRoom: (id) => opened.push(id), sessionId })
    return tree
  }
  const chip = await draw('s1')
  assert.equal(chip.type, 'button')
  assert.equal(chip.children.at(-1).children[0], 'Trabalhando no grupo Time…')
  chip.props.onClick()
  assert.deepEqual(opened, ['g1'])
  assert.equal((await draw('s0'))?.type, 'button', 'an older conversation of the bot too')
  assert.equal(await draw('outra'), null, 'not in a conversation that is not the bot\'s')
  state = { ...state, rooms: [{ ...state.rooms[0], pensando: [] }] }
  assert.equal(await draw('s1'), null, 'gone when its turn ends')
})

test('new conversation: one click creates and opens the conversation of the bot; a failure stays on the button, with no confirmation or loss', async () => {
  const { react, render } = hookedReact()
  let tree = null
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  const saved = new Map()
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { HeaderNewChat } = exports.internals
  const bot = { id: 'b1', name: 'Nina', sessionId: 's-velha' }
  const acts = []
  const opened = []
  const notices = []
  let failing = false
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => ({}),
    botForSession: (id) => (id === bot.sessionId ? bot : undefined),
    act: async (action, fields) => {
      acts.push([action, fields])
      if (failing) throw new Error('o Harness recusou')
      return { ...bot, sessionId: 's-nova' }
    },
    notify: (message) => notices.push(message),
  }
  const draw = async () => {
    tree = null
    await render((props) => (tree = HeaderNewChat(props)), { store, openSession: (id) => opened.push(id), sessionId: 's-velha' })
    return tree
  }
  let button = await draw()
  // The component returns the plain button; what matters is the <button> element it draws.
  button = button.type({ ...button.props })
  assert.equal(button.type, 'button')
  assert.equal(button.props['aria-label'], 'Nova conversa com Nina')
  assert.match(button.props.title, /conversa de agora fica guardada.*memória, os arquivos e as rotinas/)
  await button.props.onClick()
  assert.deepEqual(plainOf(acts), [['newConversation', { id: 'b1' }]])
  assert.deepEqual(opened, ['s-nova'], 'the new conversation opens at once')
  assert.equal(saved.get('dsh-open-bots:ultimo'), 'b1', 'the panel marks the bot of the open conversation')
  // In a conversation that is not a bot's, nothing shows up.
  assert.equal(await render((props) => (tree = HeaderNewChat(props)), { store, openSession: () => {}, sessionId: 'outra' }).then(() => tree), null)
  failing = true
  await button.props.onClick()
  assert.deepEqual(opened, ['s-nova'], 'failed: nothing opens')
  assert.match(notices[0], /^A conversa nova de Nina não abriu: o Harness recusou/)
})

test('bots column: leader in front, one row per bot, the open bot marked, a click opens its conversation (or starts one), search and rail', async () => {
  const { react, render } = hookedReact()
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  const saved = new Map()
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { BotsColumn, botMatches } = exports.internals
  const ana ={ id: 'a', name: 'Ana', leader: true, sessionId: 's1', lastMessage: { text: 'Feito' } }
  const bia = { id: 'b', name: 'Bia', title: 'Pesquisadora', sessionId: 's2', previousSessions: ['s2-antiga'] }
  const caio = { id: 'c', name: 'Caio' }
  let state = { loaded: true, bots: [bia, caio, ana] }
  const acts = []
  const notices = []
  let failing = false
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => state,
    botForSession: (id) => state.bots?.find((bot) => bot.sessionId === id || (bot.previousSessions ?? []).includes(id)),
    act: async (action, fields) => {
      acts.push([action, fields])
      if (failing) throw new Error('o Harness recusou')
      return { ...caio, sessionId: 's3' }
    },
    notify: (message) => notices.push(message),
  }
  const opened = []
  // A job in Bia's older conversation still counts as Bia working.
  const useSessionStatus = () => ({ get: (id) => (id === 's2-antiga' ? { running: true } : undefined) })
  let tree = null
  // The open conversation is the one the Harness's main view holds: Bia's.
  let sessions = { s2: { id: 's2', retainedBy: { mainView: 1 } } }
  const useSessions = (pick) => pick({ byId: sessions })
  const draw = (props = {}) => render((p) => (tree = BotsColumn(p)), { store, openSession: (id) => opened.push(id), useSessionStatus, useSessions, ...props }).then(() => tree)
  const all = (node, out = []) => {
    if (Array.isArray(node)) node.forEach((child) => all(child, out))
    else if (node && typeof node === 'object') out.push(node), all(node.children, out)
    return out
  }
  const textOf = (node) => (Array.isArray(node) ? node.map(textOf).join('') : node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : typeof node.type === 'function' ? '' : textOf(node.children))
  const byClass = (root, name) => all(root).filter((node) => String(node.props?.className ?? '').split(' ').includes(name))

  await draw()
  const hero = byClass(tree, 'dob-col-hero')[0]
  // The leader comes first, whatever the order of the list, compact: photo, star and name, without the
  // start of its last message (it stretched the leader, and its active mark, across the column).
  assert.match(textOf(hero), /^Ana, líder$/)
  const rows = byClass(tree, 'dob-col-row')
  assert.deepEqual(rows.map((row) => textOf(row)), ['Bia · PesquisadoraTrabalhando…', 'CaioSem conversa ainda · Modelo padrão'])
  assert.equal(rows[0].props['aria-current'], 'true', 'the bot of the open conversation is marked')
  assert.equal(hero.props['aria-current'], undefined)
  assert.equal(rows[1].props.disabled, undefined, 'a bot without a conversation is not a dead end')
  // A click opens the bot's conversation and remembers it.
  await rows[0].props.onClick()
  assert.deepEqual(opened, ['s2'])
  assert.equal(saved.get('dsh-open-bots:ultimo'), 'b')
  // A bot with no conversation gets one, opened right away.
  await rows[1].props.onClick()
  assert.deepEqual(plainOf(acts), [['newConversation', { id: 'c' }]])
  assert.deepEqual(opened, ['s2', 's3'])
  failing = true
  await draw()
  await byClass(tree, 'dob-col-row')[1].props.onClick()
  assert.deepEqual(opened, ['s2', 's3'], 'failed: nothing opens')
  assert.match(notices[0], /^A conversa de Caio não abriu: o Harness recusou/)

  // Search: name or title, ignoring case and accents.
  assert.equal(botMatches(bia, 'PESQ'), true)
  assert.equal(botMatches({ name: 'João' }, 'joao'), true)
  assert.equal(botMatches(caio, 'x'), false)
  assert.equal(botMatches(caio, '  '), true)
  const toggle = all(tree).find((node) => node.props?.['aria-label'] === 'Buscar bot')
  toggle.props.onClick()
  await draw()
  const input = all(tree).find((node) => node.type === 'input')
  input.props.onChange({ target: { value: 'zé' } })
  await draw()
  assert.equal(byClass(tree, 'dob-col-row').length, 0)
  assert.match(textOf(tree), /Nenhum bot com esse nome\./)
  all(tree).find((node) => node.type === 'input').props.onKeyDown({ key: 'Escape' })
  await draw()
  assert.equal(all(tree).some((node) => node.type === 'input'), false, 'Esc closes the search')
  assert.equal(byClass(tree, 'dob-col-row').length, 2, 'and shows every bot again')

  // Rail: photos only, named for screen readers, the open bot marked.
  await draw({ wide: false })
  const faces = byClass(tree, 'dob-rail-face')
  assert.deepEqual(faces.map((face) => face.props['aria-label']), ['Abrir a conversa com Ana, líder', 'Abrir a conversa com Bia, trabalhando', 'Abrir a conversa com Caio'])
  assert.equal(faces[1].props['aria-current'], 'true')

  // The mark follows the main view: Ana's conversation opened marks Ana; a conversation of no bot marks none.
  sessions = { s1: { id: 's1', retainedBy: { mainView: 1 } }, s2: { id: 's2', retainedBy: {} } }
  await draw()
  assert.equal(byClass(tree, 'dob-col-hero')[0].props['aria-current'], 'true')
  sessions = { s2: { id: 's2', retainedBy: {} }, outra: { id: 'outra', retainedBy: { mainView: 1 } } }
  await draw()
  assert.equal(all(tree).some((node) => node.props?.['aria-current']), false)

  // A live state of the leader does show under its name: working, or a failure the bots explain.
  state = { loaded: true, bots: [{ ...ana, failure: { reason: 'sem saldo' } }, bia, caio] }
  await draw()
  assert.match(textOf(byClass(tree, 'dob-col-hero')[0]), /^Ana, líderNão respondeu agora$/)

  // States: loading, unavailable and empty, in plain words.
  state = { loaded: false, bots: null }
  await draw()
  assert.equal(all(tree).some((node) => node.props?.['aria-busy'] === true), true)
  state = { loaded: true, bots: null }
  await draw()
  assert.match(textOf(tree), /Os bots estão indisponíveis agora/)
  state = { loaded: true, bots: [] }
  await draw()
  assert.match(textOf(tree), /Nenhum bot ainda/)
})

/** Minimal fake page: elements with attributes, children, focus, click and events, and the selectors used. */
function element(attrs = {}, children = []) {
  const node = { attrs, children, parentElement: null, clicks: 0, focused: false, events: [], textContent: attrs.text ?? '', tagName: (attrs.tag ?? 'div').toUpperCase(), isContentEditable: Boolean(attrs.editable) }
  for (const child of children) child.parentElement = node
  const all = () => node.children.flatMap((child) => [child, ...child.all()])
  const matches = (item, selector) => {
    if (selector === 'button') return item.attrs.tag === 'button'
    const [, name, value] = selector.match(/^\[([a-z-]+)(?:="([^"]*)")?\]$/) ?? []
    return name !== undefined && name in item.attrs && (value === undefined || item.attrs[name] === value)
  }
  Object.assign(node, {
    all,
    getAttribute: (name) => node.attrs[name] ?? null,
    click: () => (node.clicks += 1),
    focus: () => (node.focused = true),
    dispatchEvent: (event) => node.events.push(event),
    querySelectorAll: (selector) => all().filter((item) => matches(item, selector)),
    querySelector: (selector) => node.querySelectorAll(selector)[0] ?? null,
    contains: (other) => all().includes(other),
  })
  return node
}

/** A message box with the editor and, if given, the official dictation row in the requested phase. */
function composerWith(phase, text = '') {
  const cancel = element({ tag: 'button' })
  const stop = element({ tag: 'button' })
  const row = phase ? element({ 'data-voice-activity': phase }, [cancel, element({}), stop]) : undefined
  const editor = element({ 'data-composer-input': '', text, editable: true })
  // As on the real page: the editor sits in its own wrapper, smaller than the whole box.
  const wrapper = element({}, [editor])
  const composer = element({}, row ? [wrapper, row] : [wrapper])
  return { composer, editor, row, cancel, stop }
}

function dictationHarness(composers) {
  const timers = []
  const doc = element({}, composers.map((item) => item.composer))
  doc.activeElement = null
  const { createDictationEnter } = moduleOf().internals
  const dictation = createDictationEnter({ doc, setTimer: (fn) => timers.push(fn), clearTimer: () => {} })
  const press = (init = {}) => {
    const event = { isTrusted: true, key: 'Enter', prevented: false, stopped: false, ...init }
    event.preventDefault = () => (event.prevented = true)
    event.stopPropagation = () => (event.stopped = true)
    dictation.onKeyDown(event)
    return event
  }
  const tick = () => timers.shift()?.()
  return { dictation, press, tick, timers, doc }
}

test('Enter in dictation: stops the recording, waits for the text to arrive and sends it like the Enter of the box', () => {
  const box = composerWith('recording', 'oi ')
  const { press, tick, timers } = dictationHarness([box])
  const event = press()
  assert.equal(event.prevented, true, 'the editor does not see that Enter')
  assert.equal(event.stopped, true)
  assert.equal(box.stop.clicks, 1, 'the stop button, the last one in the row')
  assert.equal(box.cancel.clicks, 0)
  // Transcribing: waits.
  box.row.attrs['data-voice-activity'] = 'transcribing'
  tick()
  assert.equal(box.editor.events.length, 0)
  // The text landed in the box and the row disappeared: sends.
  box.composer.children = box.composer.children.filter((child) => child !== box.row)
  box.editor.textContent = 'oi tudo bem?'
  tick()
  assert.equal(box.editor.focused, true)
  assert.equal(box.editor.events.length, 1)
  assert.deepEqual({ type: box.editor.events[0].type, key: box.editor.events[0].key, bubbles: box.editor.events[0].bubbles }, { type: 'keydown', key: 'Enter', bubbles: true })
  assert.equal(timers.length, 0)
})

test('Shift+Enter in dictation only stops and transcribes; outside dictation, Enter is the usual one', () => {
  const box = composerWith('recording')
  const { press, timers } = dictationHarness([box])
  assert.equal(press({ shiftKey: true }).prevented, true)
  assert.equal(box.stop.clicks, 1)
  assert.equal(timers.length, 0, 'does not wait to send')
  const idle = composerWith(undefined, 'rascunho')
  const other = dictationHarness([idle])
  assert.equal(other.press().prevented, false)
  const transcribing = composerWith('transcribing')
  assert.equal(dictationHarness([transcribing]).press().prevented, false, 'only acts while recording')
})

test('Enter in dictation does not send when the transcription fails or is cancelled, nor react to its own send Enter', () => {
  const failing = composerWith('recording', 'oi')
  const first = dictationHarness([failing])
  first.press()
  failing.row.attrs['data-voice-activity'] = 'feedback'
  first.tick()
  assert.equal(failing.editor.events.length, 0)
  assert.equal(first.timers.length, 0)
  const cancelled = composerWith('recording', 'oi')
  const second = dictationHarness([cancelled])
  second.press()
  cancelled.composer.children = cancelled.composer.children.filter((child) => child !== cancelled.row)
  second.tick()
  assert.equal(cancelled.editor.events.length, 0, 'without new text, does not send')
  const synthetic = composerWith('recording')
  const third = dictationHarness([synthetic])
  assert.equal(third.press({ isTrusted: false }).prevented, false)
  assert.equal(third.press({ isComposing: true }).prevented, false)
  assert.equal(third.press({ ctrlKey: true }).prevented, false)
  assert.equal(synthetic.stop.clicks, 0)
})

test('Enter in dictation with two boxes recording only acts on the focused one', () => {
  const left = composerWith('recording')
  const right = composerWith('recording')
  const page = dictationHarness([left, right])
  assert.equal(page.press().prevented, false, 'with no focus on either, it does not guess')
  page.doc.activeElement = right.editor
  page.press({ shiftKey: true })
  assert.equal(right.stop.clicks, 1)
  assert.equal(left.stop.clicks, 0)
})

test('Enter in dictation: Enter in another field belongs to that field; Enter in the box itself acts', () => {
  const box = composerWith('recording')
  const page = dictationHarness([box])
  const rename = element({ tag: 'input' })
  page.doc.children.push(rename)
  rename.parentElement = page.doc
  page.doc.activeElement = rename
  assert.equal(page.press().prevented, false, 'the name field receives the Enter')
  assert.equal(box.stop.clicks, 0)
  page.doc.activeElement = box.editor
  assert.equal(page.press().prevented, true)
  assert.equal(box.stop.clicks, 1)
})

test('Enter in dictation: another Enter while transcribing does not send the draft; the text goes out only once', () => {
  const box = composerWith('recording', 'oi ')
  const page = dictationHarness([box])
  page.doc.activeElement = box.editor
  page.press()
  box.row.attrs['data-voice-activity'] = 'transcribing'
  const again = page.press()
  assert.equal(again.prevented, true, 'the box does not send the draft before the text')
  assert.equal(box.stop.clicks, 1)
  page.tick()
  box.composer.children = box.composer.children.filter((child) => child !== box.row)
  box.editor.textContent = 'oi tudo bem?'
  page.tick()
  assert.equal(box.editor.events.length, 1)
})

test('Enter in dictation: the wait on one box does not cancel the wait on another', () => {
  const left = composerWith('recording', '')
  const right = composerWith('recording', '')
  const page = dictationHarness([left, right])
  page.doc.activeElement = left.editor
  page.press()
  left.row.attrs['data-voice-activity'] = 'transcribing'
  page.doc.activeElement = right.editor
  page.press()
  // Both transcriptions arrive.
  left.composer.children = left.composer.children.filter((child) => child !== left.row)
  left.editor.textContent = 'esquerda'
  right.composer.children = right.composer.children.filter((child) => child !== right.row)
  right.editor.textContent = 'direita'
  while (page.timers.length) page.tick()
  assert.equal(left.editor.events.length, 1)
  assert.equal(right.editor.events.length, 1)
})

test('Enter in dictation: the stop button is found by its label; a row of unknown format is left alone', () => {
  const labelled = composerWith('recording')
  const extra = element({ tag: 'button' })
  labelled.stop.attrs['aria-label'] = 'Stop and transcribe'
  labelled.row.children.push(extra)
  extra.parentElement = labelled.row
  dictationHarness([labelled]).press({ shiftKey: true })
  assert.equal(labelled.stop.clicks, 1, 'found by the label, even with a button after it')
  assert.equal(extra.clicks, 0)
  const unknown = composerWith('recording')
  const third = element({ tag: 'button' })
  unknown.row.children.push(third)
  third.parentElement = unknown.row
  assert.equal(dictationHarness([unknown]).press().prevented, false, 'three buttons with no known label: it does not guess')
  assert.equal(unknown.stop.clicks + third.clicks + unknown.cancel.clicks, 0)
})

/** Fake audio: play resolves, and the test ends each piece by calling onended. */
function fakeAudios() {
  const made = []
  const makeAudio = (src) => {
    const audio = { src, paused: false, play: async () => {}, pause() {
      this.paused = true
    } }
    made.push(audio)
    return audio
  }
  return { made, makeAudio }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('Ouvir: plays the pieces in order, at the speed of the bot, and requests the next one while the current one plays', async () => {
  const { createSpeaker } = moduleOf().internals
  const asked = []
  const { made, makeAudio } = fakeAudios()
  const revoked = []
  const speaker = createSpeaker({
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      asked.push([url, body.part])
      return reply({ audio: Buffer.from(`parte${body.part}`).toString('base64'), mime: 'audio/mpeg', part: body.part, parts: 2, speed: 1.25 })
    },
    makeAudio,
    // A piece becomes the address with its text; the whole stored audio is "blob:inteiro".
    toUrl: (bytes) => (Array.isArray(bytes) ? 'blob:inteiro' : `blob:${Buffer.from(bytes).toString()}`),
    revoke: (url) => revoked.push(url),
  })
  const seen = []
  speaker.subscribe(() => seen.push(speaker.stateOf('m1').state))
  speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  await tick()
  await tick()
  assert.deepEqual(asked, [['dsh-app://app/api/open-bots/speak', 0], ['dsh-app://app/api/open-bots/speak', 1]])
  assert.equal(made.length, 1)
  assert.deepEqual([made[0].src, made[0].playbackRate, made[0].preservesPitch], ['blob:parte0', 1.25, true])
  assert.equal(speaker.stateOf('m1').state, 'tocando')
  made[0].onended()
  await tick()
  await tick()
  assert.equal(made[1].src, 'blob:parte1')
  made[1].onended()
  await tick()
  assert.equal(speaker.stateOf('m1').state, 'parado')
  assert.deepEqual(revoked, ['blob:parte0', 'blob:parte1'])
  assert.deepEqual([...new Set(seen)], ['carregando', 'tocando', 'parado'])
})

test('Ouvir: the same button stops; another reply stops the current one; an error stays on the button until trying again', async () => {
  const { createSpeaker } = moduleOf().internals
  const { made, makeAudio } = fakeAudios()
  let fail = false
  const speaker = createSpeaker({
    fetchImpl: async (_url, init) => (fail ? reply({ error: 'Fala (ElevenLabs): HTTP 401' }, 400) : reply({ audio: 'eA==', part: JSON.parse(init.body).part, parts: 1, speed: 1 })),
    makeAudio,
    toUrl: () => 'blob:x',
    revoke: () => {},
  })
  speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  await tick()
  await tick()
  speaker.toggle('m2', { sessionId: 's1', messageId: 'm2' })
  assert.equal(made[0].paused, true, 'the new reply stops the previous one')
  assert.equal(speaker.stateOf('m1').state, 'parado')
  await tick()
  await tick()
  speaker.toggle('m2', { sessionId: 's1', messageId: 'm2' })
  assert.equal(made[1].paused, true)
  assert.equal(speaker.stateOf('m2').state, 'parado')
  fail = true
  speaker.toggle('m3', { sessionId: 's1', messageId: 'm3' })
  await tick()
  await tick()
  // The object comes from the screen's context: compares by content.
  assert.deepEqual(JSON.parse(JSON.stringify(speaker.stateOf('m3'))), { state: 'erro', message: 'Fala (ElevenLabs): HTTP 401' })
  fail = false
  speaker.toggle('m3', { sessionId: 's1', messageId: 'm3' })
  assert.equal(speaker.stateOf('m3').state, 'carregando')
})

/** Fake MediaSource: records what was appended and whether the stream was ended. */
function fakeMedia() {
  const appended = []
  const buffer = {
    updating: false,
    handlers: [],
    addEventListener(_name, fn) {
      this.handlers.push(fn)
    },
    appendBuffer(bytes) {
      appended.push(Buffer.from(bytes).toString())
      this.updating = true
      setTimeout(() => {
        this.updating = false
        this.handlers.forEach((fn) => fn())
      }, 0)
    },
  }
  const media = {
    readyState: 'open',
    ended: false,
    listeners: {},
    addEventListener(name, fn) {
      this.listeners[name] = fn
    },
    addSourceBuffer(type) {
      this.type = type
      return buffer
    },
    endOfStream() {
      this.ended = true
    },
  }
  return { media, appended }
}

function streamingSpeaker({ answer, media }) {
  const asked = []
  const sockets = []
  const audios = []
  const speaker = moduleOf().internals.createSpeaker({
    fetchImpl: async (_url, init) => (asked.push(JSON.parse(init.body)), answer(JSON.parse(init.body))),
    canStream: () => true,
    makeMedia: () => media,
    mediaUrl: () => 'blob:fluxo',
    makeSocket: (url) => {
      const socket = { url, sent: [], closed: false, send(text) { this.sent.push(JSON.parse(text)) }, close() { this.closed = true } }
      sockets.push(socket)
      return socket
    },
    makeAudio: (src) => {
      const audio = { src, played: 0, paused: false, play: async () => void (audio.played += 1), pause: () => void (audio.paused = true) }
      audios.push(audio)
      return audio
    },
    toUrl: (bytes) => (Array.isArray(bytes) ? `blob:inteiro:${bytes.map((b) => Buffer.from(b).toString()).join('')}` : `blob:${Buffer.from(bytes).toString()}`),
    revoke: () => {},
  })
  return { speaker, asked, sockets, audios }
}
const b64 = (text) => Buffer.from(text).toString('base64')
const STREAM = { stream: { url: 'wss://voz/fluxo?single_use_token=t', voice: 'mf4', texts: ['Oi.', 'Tudo bem?'] }, speed: 1.25, voice: 'MF4' }

test('Ouvir streaming: connection with the token, segments with flush, sound from the first piece, end by the provider and stored audio', async () => {
  const { media, appended } = fakeMedia()
  const { speaker, asked, sockets, audios } = streamingSpeaker({ media, answer: async () => reply(STREAM) })
  speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  await tick()
  await tick()
  assert.deepEqual(asked, [{ sessionId: 's1', messageId: 'm1', stream: true }])
  const [socket] = sockets
  assert.equal(socket.url, 'wss://voz/fluxo?single_use_token=t')
  socket.onopen()
  assert.deepEqual(JSON.parse(JSON.stringify(socket.sent)), [
    { voices: ['mf4'], context_id: 'ouvir' },
    { inputs: [{ text: 'Oi.', voice_id: 'mf4', new_turn: true }], flush: true, context_id: 'ouvir' },
    { inputs: [{ text: 'Tudo bem?', voice_id: 'mf4', new_turn: false }], flush: true, context_id: 'ouvir' },
  ])
  const [audio] = audios
  socket.onmessage({ data: JSON.stringify({ audio: b64('um'), context_id: 'ouvir' }) })
  assert.equal(audio.played, 1, 'sound starts with the first piece, without waiting for the rest')
  // The stream attaches to the <audio> when it starts playing.
  assert.deepEqual([audio.src, audio.playbackRate, audio.preservesPitch], ['blob:fluxo', 1.25, true])
  media.listeners.sourceopen()
  assert.equal(media.type, 'audio/mpeg')
  audio.onplaying()
  assert.equal(speaker.stateOf('m1').state, 'tocando')
  socket.onmessage({ data: JSON.stringify({ is_final_audio_for_turn: true, context_id: 'ouvir' }) })
  assert.equal(socket.closed, false, 'one segment is missing')
  socket.onmessage({ data: JSON.stringify({ audio: b64('dois'), context_id: 'ouvir' }) })
  socket.onmessage({ data: JSON.stringify({ audio: '', context_id: 'ouvir' }) })
  socket.onmessage({ data: JSON.stringify({ is_final_audio_for_turn: true, context_id: 'ouvir' }) })
  assert.equal(socket.closed, true)
  for (let i = 0; i < 4; i++) await tick()
  assert.deepEqual(appended, ['um', 'dois'])
  assert.equal(media.ended, true, 'the stream is ended after the last piece')
  audio.onended()
  await tick()
  assert.equal(speaker.stateOf('m1').state, 'parado')
  // Again: plays the stored audio, without asking the Host or opening a connection.
  speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  await tick()
  assert.equal(asked.length, 1)
  assert.equal(sockets.length, 1)
  assert.equal(audios[1].src, 'blob:inteiro:umdois')
})

test('Ouvir streaming: a connection that drops before the end becomes an error on the button; stopping closes the connection; a provider without streaming uses the pieces', async () => {
  const dropped = streamingSpeaker({ media: fakeMedia().media, answer: async () => reply(STREAM) })
  dropped.speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  await tick()
  await tick()
  dropped.sockets[0].onclose()
  await tick()
  assert.deepEqual(JSON.parse(JSON.stringify(dropped.speaker.stateOf('m1'))), { state: 'erro', message: 'A conexão com o serviço de voz caiu antes do fim.' })

  const stopped = streamingSpeaker({ media: fakeMedia().media, answer: async () => reply(STREAM) })
  stopped.speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  await tick()
  await tick()
  stopped.speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  assert.equal(stopped.sockets[0].closed, true)
  assert.equal(stopped.audios[0].paused, true)
  assert.equal(stopped.speaker.stateOf('m1').state, 'parado')

  const plain = streamingSpeaker({
    media: fakeMedia().media,
    answer: async (body) => reply(body.stream ? { stream: null, speed: 1, voice: 'marin' } : { audio: b64('inteiro'), part: 0, parts: 1, speed: 1 }),
  })
  plain.speaker.toggle('m1', { sessionId: 's1', messageId: 'm1' })
  await tick()
  await tick()
  assert.deepEqual(plain.asked, [{ sessionId: 's1', messageId: 'm1', stream: true }, { sessionId: 's1', messageId: 'm1', part: 0 }])
  assert.equal(plain.sockets.length, 0)
  assert.equal(plain.audios[0].src, 'blob:inteiro')
})

test('voice mode: the cutter releases the first sentence at once, gathers the following ones up to 40 characters and cleans the Markdown', () => {
  const { createSplitter, spokenText } = moduleOf().internals
  const split = createSplitter({ tags: true })
  assert.deepEqual([...split.push('Oi! Tudo')], ['Oi!'])
  assert.deepEqual([...split.push(' bem. Sim.')], [])
  assert.deepEqual([...split.push(' Hoje eu vi **três** coisas muito boas. E')], ['Tudo bem. Sim. Hoje eu vi três coisas muito boas.'])
  assert.deepEqual([...split.flush()], ['E'])
  assert.deepEqual([...split.flush()], [])
  assert.equal(spokenText('[laughs] Veja o [site](https://x.y) e `npm test`.', false), 'Veja o site e npm test.')
  assert.equal(spokenText('[laughs] Pronto.', true), '[laughs] Pronto.')
  assert.equal(spokenText('[low, sensual] Oi. [out of breath after the stairs] Cheguei.', false), 'Oi. Cheguei.', 'combined and described marks also go out')
  assert.equal(spokenText('Vou ver.<|tool_call|>{"name":"x"}<|/tool_call|>', true), 'Vou ver. {"name":"x"}', 'model markers are never spoken')
})

test('voice mode: emojis never reach the live voice, also when one opens a piece; the interface and the Host cut the same text', async () => {
  const { createSplitter, spokenText, withoutEmoji } = moduleOf().internals
  assert.equal(spokenText('[laughs] Oi 😊! Tudo bem? 👍🏽', true), '[laughs] Oi! Tudo bem?')
  assert.equal(spokenText('Item 1, #2 © ™ fim.', false), 'Item 1, #2 © ™ fim.', 'only emojis go')
  const split = createSplitter({ tags: true })
  assert.deepEqual([...split.push('Oi! 😊 Tudo bem')], ['Oi!'])
  assert.deepEqual([...split.push('? 🎉 Sim.')], [])
  assert.deepEqual([...split.flush()], ['Tudo bem? Sim.'])
  // One rule in two places: the same answer for any text.
  const { withoutEmoji: host } = await import('../../src/host/speech.js')
  for (const text of ['Oi 😊! Tudo?', '😊 início\nfim 🎉\n✅ ok', 'Ela 👩‍⚕️ 👨‍👩‍👧 🇧🇷 1️⃣ ❤️', 'Oi😊tudo', 'Item 1, #2 3* © ® ™', '(😊) e [x] 😂.', 'Oi 😊 \n😊 fim 😊😊', 'a  😊  b', `${' '.repeat(5000)}x 😊${' '.repeat(5000)}y`, '']) {
    assert.equal(withoutEmoji(text), host(text), JSON.stringify(text.slice(0, 40)))
  }
  // A long run of spaces is not quadratic on the live text either (the pending text grows with the reply).
  const started = performance.now()
  assert.equal(withoutEmoji(`${' '.repeat(100_000)}x 😊${' '.repeat(100_000)}y`), `${' '.repeat(100_000)}x y`)
  assert.ok(performance.now() - started < 1000)
})

/**
 * Fake pieces of the voice mode engine: Host, conversations, connections, microphone and player.
 * stream: the browser plays MP3 as a stream (desktop); without it, as on the iPhone without
 * MediaSource, segment by segment.
 */
function liveRig({ stream = true, play = async () => {}, conversa } = {}) {
  const live = []
  const languages = []
  const sockets = []
  const audios = []
  const revoked = []
  const sent = []
  /** Which conversation each call to the session services named, and what was held and let go. */
  const used = []
  const held = []
  let feed = () => {}
  let snapshot = null
  const conversation = { send: async (text) => void sent.push(['send', text]), cancel: () => void sent.push(['cancel']) }
  const session = { prompt: async (content, mode) => void sent.push([mode, content[0].text]) }
  const sessions = {
    scope: (id) => (used.push(['scope', id]), { get: () => conversation }),
    binding: (id) => (used.push(['binding', id]), { session, eventSource: { subscribe: (fn) => ((feed = fn), () => (feed = () => {})), getSnapshot: () => snapshot } }),
    retain: (id, options) => {
      held.push(['retain', id, options.source])
      return { sessionId: id, ready: Promise.resolve(), release: () => void held.push(['release', id]) }
    },
  }
  let micData = () => {}
  let micClosed = false
  let clock = 1_000_000
  const timers = new Map()
  let seq = 0
  const engine = moduleOf().internals.createLiveEngine({
    sessionId: 's1',
    sessions,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      live.push(body.action === 'token' ? `token:${body.kind}` : body.action)
      if (body.action === 'token') languages.push([body.kind, body.language])
      if (body.action === 'start') return reply({ on: true, voice: { id: 'mf4', name: 'MF4', speed: 1.25 }, tags: true, renewMs: 60000, ...(conversa ? { conversa } : {}) })
      if (body.action === 'token') return reply({ url: `wss://${body.kind}` })
      return reply({ on: body.action !== 'stop' })
    },
    makeSocket: (url) => {
      const socket = { url, readyState: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)) }, close() { this.readyState = 3 } }
      sockets.push(socket)
      return socket
    },
    makeAudio: () => {
      const audio = { src: '', played: 0, paused: false, play: async () => ((audio.played += 1), play()), pause: () => void (audio.paused = true) }
      audios.push(audio)
      return audio
    },
    canStream: () => stream,
    makeMedia: () => fakeMedia().media,
    mediaUrl: () => `blob:${audios.length}`,
    toUrl: (bytes) => `blob:${bytes.map((b) => Buffer.from(b).toString()).join('+')}`,
    revoke: (url) => void revoked.push(url),
    makeMic: async (onData) => ((micData = onData), { close: () => void (micClosed = true) }),
    setTimer: (fn, ms) => (timers.set(++seq, { fn, ms }), seq),
    clearTimer: (id) => void timers.delete(id),
    setRepeat: () => 0,
    clearRepeat: () => {},
    now: () => clock,
  })
  /** Time passes: the scheduled clocks fire. */
  const wait = () => {
    const all = [...timers.values()]
    timers.clear()
    all.forEach(({ fn }) => fn())
  }
  const chunk = (attemptId, data) => {
    snapshot = { change: { kind: 'append', entries: [{ type: 'transient', event: { type: 'assistant/live-chunk', data: { attemptId, chunk: data } } }] } }
    feed()
  }
  const open = (socket) => {
    socket.readyState = 1
    socket.onopen?.()
  }
  return { engine, live, languages, sockets, audios, revoked, sent, used, held, chunk, open, wait, timers, advance: (ms) => void (clock += ms), mic: (data) => micData(data), micClosed: () => micClosed }
}

test('voice mode: with a voice conversation, the engine holds it, speaks and listens in it and lets it go at the end; the Host part is still asked by the chat', async () => {
  const rig = liveRig({ conversa: 'voz-1' })
  await rig.engine.start()
  assert.deepEqual(rig.held, [['retain', 'voz-1', 'openBotsVoice']], 'held under the plugin\'s own label')
  assert.deepEqual(rig.used.filter(([kind]) => kind === 'binding'), [['binding', 'voz-1']], 'the replies are read from the voice conversation')
  assert.deepEqual(rig.live.filter((action) => action === 'start' || action.startsWith('token')), ['start', 'token:fala', 'token:escuta'])
  rig.engine.write('Oi, tudo bem?')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(rig.sent, [['send', 'Oi, tudo bem?']])
  assert.deepEqual(rig.used.at(-1), ['scope', 'voz-1'], 'what the person says goes to the voice conversation, not to the chat')
  assert.ok(!rig.used.some(([, id]) => id === 's1'), 'the chat is never touched by the call')
  await rig.engine.stop()
  assert.deepEqual(rig.held.at(-1), ['release', 'voz-1'])
  assert.equal(rig.live.at(-1), 'stop')
})

/** Time passes for every clock but the longest wait of a piece of news (which would let it play early). */
const waitButNews = (rig) => {
  for (const [id, timer] of [...rig.timers]) {
    if (timer.ms === 8000) continue
    rig.timers.delete(id)
    timer.fn()
  }
}
const heardBy = (socket, kind, text) => socket.onmessage({ data: JSON.stringify({ message_type: kind, text }) })
const audioFor = (socket, context, text = 'som') => socket.onmessage({ data: JSON.stringify({ audio: b64(text), context_id: context }) })

test('voice conversation: news that arrives while the person talks waits for them and plays ahead of the answer, not cut by their line; left waiting, it plays anyway', async () => {
  const rig = liveRig({ conversa: 'voz-1' })
  await rig.engine.start()
  const [speech, listen] = rig.sockets
  rig.open(speech)
  const before = rig.audios[0].played
  heardBy(listen, 'partial_transcript', 'eu queria')
  // A turn nobody asked for by voice: the result the plugin brought from the bot's chat.
  rig.chunk('n1', { type: 'text-delta', index: 0, text: 'Aquilo da planilha ficou pronto. ' })
  rig.engine.onFeed({ change: { kind: 'settle-assistant', attemptId: 'n1' } })
  audioFor(speech, 'r1')
  assert.equal(rig.audios[0].played, before, 'it gathers its audio and does not talk over the person')
  heardBy(listen, 'committed_transcript', 'eu queria saber as horas')
  waitButNews(rig)
  await tick()
  assert.deepEqual(rig.sent, [['send', 'eu queria saber as horas']], 'the person\'s line goes out and the turn of the news is not cancelled')
  assert.equal(rig.audios[0].played, before + 1, 'the news plays as soon as they stop')
  assert.ok(!speech.sent.some((message) => message.close_context && message.context_id === 'r1'))
  // A caption that never closes does not hold the news forever.
  const stuck = liveRig({ conversa: 'voz-1' })
  await stuck.engine.start()
  const [speech2, listen2] = stuck.sockets
  stuck.open(speech2)
  heardBy(listen2, 'partial_transcript', 'hmm então')
  stuck.chunk('n1', { type: 'text-delta', index: 0, text: 'Ficou pronto. ' })
  audioFor(speech2, 'r1')
  const held = stuck.audios[0].played
  stuck.wait()
  assert.equal(stuck.audios[0].played, held + 1)
})

test('voice conversation: when the person cuts the bot, news they have not heard is kept for after their line and its turn is not cancelled; the stop button stops everything', async () => {
  const scene = async () => {
    const rig = liveRig({ conversa: 'voz-1' })
    await rig.engine.start()
    const [speech, listen] = rig.sockets
    rig.open(speech)
    heardBy(listen, 'committed_transcript', 'Conta uma coisa.')
    waitButNews(rig)
    await tick()
    rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Primeira parte. ' })
    audioFor(speech, 'r1', 'um')
    rig.audios[0].onplaying()
    // The result comes in while the bot is still speaking its answer: it waits behind it.
    rig.chunk('n1', { type: 'text-delta', index: 0, text: 'Aquilo ficou pronto. ' })
    audioFor(speech, 'r2', 'dois')
    return { rig, speech, listen, played: rig.audios[0].played }
  }
  const { rig, speech, listen, played } = await scene()
  heardBy(listen, 'partial_transcript', 'espera aí')
  assert.equal(rig.audios[0].paused, true, 'the answer stops at once')
  assert.ok(speech.sent.some((message) => message.close_context && message.context_id === 'r1'))
  assert.ok(!speech.sent.some((message) => message.close_context && message.context_id === 'r2'), 'the news is kept')
  assert.deepEqual(rig.sent, [['send', 'Conta uma coisa.']], 'the turn writing the news is not cancelled')
  assert.equal(rig.audios[0].played, played, 'and it stays quiet while the person talks')
  heardBy(listen, 'committed_transcript', 'espera aí, deixa pra lá')
  waitButNews(rig)
  await tick()
  assert.deepEqual(rig.sent, [['send', 'Conta uma coisa.'], ['send', 'espera aí, deixa pra lá']])
  assert.equal(rig.audios[0].played, played + 1, 'the news plays after their line')
  // The stop button means stop: nothing is kept.
  const other = await scene()
  other.rig.engine.interrupt()
  assert.ok(other.speech.sent.some((message) => message.close_context && message.context_id === 'r2'))
  assert.deepEqual(other.rig.sent.at(-1), ['cancel'])
})

test('voice mode: without a voice conversation the engine works in the chat and holds nothing', async () => {
  const rig = liveRig()
  await rig.engine.start()
  rig.engine.write('Oi')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(rig.held, [])
  assert.ok(rig.used.every(([, id]) => id === 's1'))
  await rig.engine.stop()
})
const plainOf = (value) => JSON.parse(JSON.stringify(value))

test('voice mode: turns on in the Host, opens speech and listening with a token; the streamed reply becomes speech by sentences, in one context', async () => {
  const rig = liveRig()
  await rig.engine.start()
  assert.deepEqual(rig.live, ['start', 'token:fala', 'token:escuta'])
  // The language does not come from the screen (with Windows set to English, Portuguese speech came out
  // in English): the Host decides.
  assert.deepEqual(rig.languages.map(([kind, language]) => [kind, language]), [['fala', undefined], ['escuta', undefined]])
  const [speech, listen] = rig.sockets
  assert.deepEqual([speech.url, listen.url], ['wss://fala', 'wss://escuta'])
  assert.equal(rig.engine.getSnapshot().phase, 'ouvindo')
  rig.open(speech)
  assert.deepEqual(plainOf(speech.sent[0]), { voices: ['mf4'], context_id: 'espera' })
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Oi! Vou ver ' })
  assert.deepEqual(plainOf(speech.sent.slice(1)), [
    { voices: ['mf4'], context_id: 'r1' },
    { inputs: [{ text: 'Oi!', voice_id: 'mf4', new_turn: true }], flush: true, context_id: 'r1' },
  ])
  // Before a tool, the warning sentence goes out even without a period.
  rig.chunk('a1', { type: 'block-start', index: 1, blockType: 'tool-call' })
  assert.deepEqual(plainOf(speech.sent.at(-1)), { inputs: [{ text: 'Vou ver', voice_id: 'mf4', new_turn: false }], flush: true, context_id: 'r1' })
  // On opening, a moment of silence on the conversation's <audio> unlocks the sound.
  assert.equal(rig.audios.length, 1)
  assert.equal(rig.audios[0].played, 1)
  // The context's audio plays from the first piece, at the voice's speed, on the same <audio>.
  speech.onmessage({ data: JSON.stringify({ audio: b64('um'), context_id: 'r1' }) })
  assert.equal(rig.audios[0].played, 2)
  assert.equal(rig.audios[0].playbackRate, 1.25)
  rig.audios[0].onplaying()
  assert.equal(rig.engine.getSnapshot().phase, 'falando')
  // A context that is not in the queue is ignored.
  speech.onmessage({ data: JSON.stringify({ audio: b64('outro'), context_id: 'zz' }) })
  assert.equal(rig.audios.length, 1)
})

test('voice mode: what the person writes goes the way speech goes, and only while the mode is on', async () => {
  const rig = liveRig()
  assert.equal(rig.engine.write('oi'), false, 'off: nothing is sent')
  await rig.engine.start()
  assert.equal(rig.engine.write('   '), false)
  assert.equal(rig.engine.write('  me conta uma história  '), true)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(rig.sent, [['send', 'me conta uma história']])
  assert.equal(rig.engine.getSnapshot().phase, 'pensando', 'the bot is now preparing its spoken answer')
  // With the bot working, the next written line enters the turn, as speech does.
  rig.engine.write('e depois?')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(rig.sent.at(-1), ['steer', 'e depois?'])
  await rig.engine.stop()
  assert.equal(rig.engine.write('ainda aí?'), false)
})

test('voice screen: the large photo first, the keyboard pauses the microphone and gives it back, Esc in the field only closes the field', async () => {
  const { react, render } = hookedReact()
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: () => null, setItem() {} }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise, Set }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { VoiceView } = exports.internals
  const bot = { id: 'b1', name: 'Nina', sessionId: 's1', photoUrl: '/api/file?path=mini.webp', photoLargeUrl: '/api/file?path=grande.jpg' }
  const store = { subscribe: () => () => {}, getSnapshot: () => ({ speaks: true }), botBySession: () => bot }
  const calls = []
  let state = { phase: 'ouvindo', muted: false, caption: '' }
  const engine = {
    subscribe: () => () => {},
    getSnapshot: () => state,
    onLevel: () => () => {},
    start: () => void calls.push('start'),
    stop: () => void calls.push('stop'),
    mute: (on) => {
      calls.push(`mute:${on}`)
      state = { ...state, muted: on, phase: on ? 'pausado' : 'ouvindo' }
    },
    write: (text) => (calls.push(`write:${text}`), Boolean(text.trim())),
  }
  const liveViews = { add() {}, delete() {} }
  let tree = null
  const draw = () => render((p) => (tree = VoiceView(p)), { sessionId: 's1', store, liveViews, makeEngine: () => engine, openView: () => calls.push('chat') }).then(() => tree)
  const all = (node, out = []) => {
    if (Array.isArray(node)) node.forEach((child) => all(child, out))
    else if (node && typeof node === 'object') out.push(node), all(node.children, out)
    return out
  }
  const find = (test) => all(tree).find(test)
  const textOf = (node) => (Array.isArray(node) ? node.map(textOf).join('') : node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : typeof node.type === 'function' ? '' : textOf(node.children))

  await draw()
  // The large photo, uncropped, with a blurred copy behind; a failure falls back to the thumbnail, then to the initial.
  const photo = () => find((node) => node.props?.className === 'dob-call-photo')
  assert.equal(photo().props.src, 'dsh-app://app/api/file?path=grande.jpg')
  photo().props.onError()
  await draw()
  assert.equal(photo().props.src, 'dsh-app://app/api/file?path=mini.webp')
  photo().props.onError()
  await draw()
  assert.equal(photo(), undefined)
  assert.ok(find((node) => String(node.props?.className).includes('dob-call-initials')))

  // The keyboard: the microphone pauses, the field opens, and the state says the person is writing.
  const keys = () => find((node) => node.props?.['aria-label'] === 'Escrever em vez de falar')
  keys().props.onClick()
  await draw()
  assert.deepEqual(calls.slice(-1), ['mute:true'])
  assert.equal(keys().props['aria-pressed'], true)
  assert.match(textOf(find((node) => node.props?.role === 'status')), /^Escrevendo$/)
  const field = () => find((node) => node.type === 'input')
  assert.equal(field().props.placeholder, 'Mensagem para Nina')
  field().props.onChange({ target: { value: 'oi, tudo bem?' } })
  await draw()
  find((node) => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await draw()
  assert.deepEqual(calls.slice(-1), ['write:oi, tudo bem?'])
  assert.equal(field().props.value, '', 'sent: the field empties and stays open for the next line')
  // Esc in the field closes only the field (the call goes on) and gives the microphone back.
  let prevented = false
  field().props.onKeyDown({ key: 'Escape', preventDefault: () => (prevented = true) })
  await draw()
  assert.equal(prevented, true, 'marked as handled, so the call does not end')
  assert.equal(field(), undefined)
  assert.deepEqual(calls.slice(-1), ['mute:false'])
  assert.equal(calls.includes('chat'), false)

  // Muted by the person before: the keyboard leaves the microphone as it was.
  find((node) => node.props?.['aria-label'] === 'Silenciar o microfone').props.onClick()
  await draw()
  keys().props.onClick()
  await draw()
  keys().props.onClick()
  await draw()
  assert.deepEqual(calls.filter((call) => call.startsWith('mute')).slice(-1), ['mute:true'], 'no unmute the person did not ask for')
  assert.equal(state.muted, true)
})

test('voice mode: the other step of the turn waits its turn; speaking over it silences everything, cancels the turn and ignores the rest', async () => {
  const rig = liveRig()
  await rig.engine.start()
  const [speech, listen] = rig.sockets
  rig.open(speech)
  // The reply is to a user utterance: only that one is interrupted by speaking over it.
  listen.onmessage({ data: JSON.stringify({ message_type: 'committed_transcript', text: 'Conta uma coisa.' }) })
  rig.wait()
  await tick()
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Primeira parte. ' })
  speech.onmessage({ data: JSON.stringify({ audio: b64('um'), context_id: 'r1' }) })
  rig.audios[0].onplaying()
  const first = rig.audios[0].src
  rig.chunk('a2', { type: 'text-delta', index: 0, text: 'Segunda parte. ' })
  speech.onmessage({ data: JSON.stringify({ audio: b64('dois'), context_id: 'r2' }) })
  assert.deepEqual([rig.audios.length, rig.audios[0].played, rig.audios[0].src], [1, 2, first], 'the second reply gathers the audio and waits for the first to finish, without taking the <audio>')
  listen.onmessage({ data: JSON.stringify({ message_type: 'partial_transcript', text: 'espera aí' }) })
  assert.equal(rig.audios[0].paused, true)
  assert.deepEqual(plainOf(rig.sent), [['send', 'Conta uma coisa.'], ['cancel']])
  assert.ok(speech.sent.some((message) => message.close_context && message.context_id === 'r1'))
  assert.equal(rig.engine.getSnapshot().phase, 'ouvindo')
  speech.onmessage({ data: JSON.stringify({ audio: b64('tarde'), context_id: 'r1' }) })
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'mais texto. ' })
  assert.equal(rig.audios[0].played, 2, 'nothing from the interrupted reply plays again')
})

test('voice on the iPhone: the stream uses the regular MediaSource or ManagedMediaSource; without MP3 in either, there is no stream', () => {
  const { streamingSource } = moduleOf().internals
  const kind = (mp3) => class {
    static isTypeSupported = (type) => mp3 && type === 'audio/mpeg'
  }
  const Comum = kind(true)
  const Gerido = kind(true)
  assert.ok(streamingSource({ MediaSource: Comum, ManagedMediaSource: Gerido })() instanceof Comum)
  assert.ok(streamingSource({ ManagedMediaSource: Gerido })() instanceof Gerido, 'the iPhone only has ManagedMediaSource')
  assert.equal(streamingSource({ MediaSource: kind(false) }), null)
  assert.equal(streamingSource({}), null)
})

test('voice mode without MediaSource (older iPhone): each segment closed by the provider plays whole, in order, and the reply leaves the queue at the end', async () => {
  const rig = liveRig({ stream: false })
  await rig.engine.start()
  const [speech] = rig.sockets
  rig.open(speech)
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Oi! Tudo certo. ' })
  rig.engine.onFeed({ change: { kind: 'settle-assistant', attemptId: 'a1' } })
  const audio = (text) => speech.onmessage({ data: JSON.stringify({ audio: b64(text), context_id: 'r1' }) })
  const final = () => speech.onmessage({ data: JSON.stringify({ is_final_audio_for_turn: true, context_id: 'r1' }) })
  audio('a')
  audio('b')
  assert.equal(rig.audios[0].played, 1, 'without streaming, the segment waits for the end marked by the provider (1 is the opening silence)')
  final()
  assert.deepEqual([rig.audios.length, rig.audios[0].src, rig.audios[0].played, rig.audios[0].playbackRate, rig.audios[0].preservesPitch, rig.audios[0].disableRemotePlayback], [1, 'blob:a+b', 2, 1.25, true, true])
  rig.audios[0].onplaying()
  assert.equal(rig.engine.getSnapshot().phase, 'falando')
  audio('c')
  final()
  assert.equal(rig.audios[0].src, 'blob:a+b', 'the second segment waits for the first to finish')
  rig.audios[0].onended()
  // The same <audio> plays the next segment: unlocked by one tap, valid for all.
  assert.deepEqual([rig.audios.length, rig.audios[0].src, rig.audios[0].played], [1, 'blob:c', 3])
  rig.audios[0].onended()
  assert.equal(rig.engine.getSnapshot().phase, 'ouvindo')
  // The end comes only once, even if the speech connection closes afterwards.
  speech.onclose()
  assert.deepEqual(rig.revoked.filter(Boolean), ['blob:a+b', 'blob:c'])
})

test('voice mode: sound refused without a tap (iPhone rule) asks for just one tap, which covers the whole conversation', async () => {
  // Like the iPhone: the <audio> refuses until the first tap and is unlocked afterwards.
  let unlocked = false
  let touching = false
  const refused = () => Object.assign(new Error('The request is not allowed by the user agent'), { name: 'NotAllowedError' })
  const rig = liveRig({
    play: async () => {
      if (touching) unlocked = true
      if (!unlocked) throw refused()
    },
  })
  await rig.engine.start()
  await tick()
  assert.equal(rig.engine.getSnapshot().blocked, true, 'the opening silence was refused: the screen asks for the tap before the bot speaks')
  touching = true
  rig.engine.unblock()
  touching = false
  await tick()
  assert.equal(rig.engine.getSnapshot().blocked, false)
  const [speech] = rig.sockets
  rig.open(speech)
  for (const [attempt, context] of [['a1', 'r1'], ['a2', 'r2']]) {
    rig.chunk(attempt, { type: 'text-delta', index: 0, text: 'Oi! ' })
    rig.engine.onFeed({ change: { kind: 'settle-assistant', attemptId: attempt } })
    speech.onmessage({ data: JSON.stringify({ audio: b64('um'), context_id: context }) })
    speech.onmessage({ data: JSON.stringify({ is_final_audio_for_turn: true, context_id: context }) })
    await tick()
    assert.equal(rig.engine.getSnapshot().blocked, false, `reply ${context} plays without asking for another tap`)
    rig.audios[0].onplaying()
    assert.equal(rig.engine.getSnapshot().phase, 'falando')
    rig.audios[0].onended()
  }
  assert.equal(rig.audios.length, 1)
})

test('voice mode: a reply refused mid-conversation waits for the tap and plays that same one, without asking for the voice again', async () => {
  let refuse = 0
  const rig = liveRig({
    play: async () => {
      if (refuse === 0) return
      refuse -= 1
      throw Object.assign(new Error('not allowed'), { name: 'NotAllowedError' })
    },
  })
  await rig.engine.start()
  const [speech] = rig.sockets
  rig.open(speech)
  refuse = 1
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Oi! ' })
  speech.onmessage({ data: JSON.stringify({ audio: b64('um'), context_id: 'r1' }) })
  await tick()
  assert.equal(rig.engine.getSnapshot().blocked, true)
  const played = rig.audios[0].played
  rig.engine.unblock()
  assert.equal(rig.audios[0].played, played + 1, 'the tap plays the reply that was waiting')
  rig.audios[0].onplaying()
  assert.deepEqual([rig.engine.getSnapshot().blocked, rig.engine.getSnapshot().phase], [false, 'falando'])
})

test('echo: the bot voice coming back through the microphone is recognized; speech with new words is not', () => {
  const { isEcho } = moduleOf().internals
  // Modeled on a real case (iPhone, 2026-11-02): the echo comes back partly mistranscribed.
  const spoken = ['[sighs] Calma, sem pressa — acho que a chuva atrasou o ônibus de todo mundo hoje.', 'Por aqui tá tudo certo: guardei a sua lista de compras e a gente segue.']
  assert.equal(isEcho('É, sem preço. Acho que pode ser a chuva no ônibus de todo mundo.', spoken), true)
  assert.equal(isEcho('Tudo certo.', spoken), true, 'short and entirely said by the bot')
  assert.equal(isEcho('Não, espera, me fala do prato.', spoken), false)
  assert.equal(isEcho('Quero uma logo para a padaria da minha tia.', spoken), false)
  assert.equal(isEcho('', spoken), false)
  assert.equal(isEcho('Certo.', spoken), true, 'short and said by the bot')
  assert.equal(isEcho('Agora.', spoken), false, 'short, but the bot did not say it')
  // With headphones (iPhone, 2026-11-02): the start of a reply came back as "Ééé..." and "É." (repeated letters).
  assert.equal(isEcho('Ééé...', ['É, o trânsito tá parado mesmo.']), true)
  assert.equal(isEcho('É.', ['[laughs] "Ééé" é o quê, hein?']), true)
  // A stop command always belongs to the person, even with words the bot said.
  assert.equal(isEcho('Para, para!', ['Vou fazer isso para você, não se preocupa.']), false)
  assert.equal(isEcho('Não, espera.', ['Não, espera, deixa eu ver.']), false)
})

test('voice mode: the echo neither becomes a message nor interrupts; the person speaking over it does; once the echo window has passed, the same words count', async () => {
  const rig = liveRig()
  await rig.engine.start()
  const [speech, listen] = rig.sockets
  rig.open(speech)
  const say = (type, text) => listen.onmessage({ data: JSON.stringify({ message_type: type, text }) })
  say('committed_transcript', 'Me conta.')
  rig.wait()
  await tick()
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Nervoso não, acho que o áudio tá cochichando errado no seu ouvido. ' })
  speech.onmessage({ data: JSON.stringify({ audio: b64('um'), context_id: 'r1' }) })
  rig.audios[0].onplaying()
  say('partial_transcript', 'acho que pode ser errado no seu ouvido')
  assert.equal(rig.engine.getSnapshot().phase, 'falando', 'the echo does not interrupt')
  assert.equal(rig.engine.getSnapshot().caption, '', 'nor does it show up as speech from the person')
  say('committed_transcript', 'É, muito, não. Acho que pode ser a posição errada do seu ouvido.')
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent), [['send', 'Me conta.']], 'the echo does not go to the conversation')
  // A short "hum" while the bot speaks (noise or an echo that got through) neither cuts the reply nor
  // becomes a message.
  say('committed_transcript', 'Hum.')
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent), [['send', 'Me conta.']])
  assert.equal(rig.engine.getSnapshot().phase, 'falando')
  // The person speaks over it, with new words: interrupts as before.
  say('partial_transcript', 'para tudo')
  assert.equal(rig.engine.getSnapshot().phase, 'ouvindo')
  // Once the echo window has passed, the same words belong to the person.
  rig.advance(5000)
  say('committed_transcript', 'Acho que é no seu ouvido.')
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent.at(-1)), ['send', 'Acho que é no seu ouvido.'])
  // Another reply playing: what the bot said before does not count as echo now.
  rig.chunk('a2', { type: 'text-delta', index: 0, text: 'Bora desenhar a padaria então. ' })
  speech.onmessage({ data: JSON.stringify({ audio: b64('dois'), context_id: 'r2' }) })
  say('committed_transcript', 'Acho que o áudio está no seu ouvido.')
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent.at(-1)), ['send', 'Acho que o áudio está no seu ouvido.'])
})

test('voice mode: with the bot speaking, the listening only receives sound as strong as the voice of the person; weak leaks become silence', async () => {
  const rig = liveRig()
  await rig.engine.start()
  const [speech, listen] = rig.sockets
  rig.open(speech)
  listen.readyState = 1
  const voice = new Int16Array([900, -900, 900, -900]).buffer
  const sentAudio = () => listen.sent.at(-1).audio_base_64
  const real = Buffer.from(voice).toString('base64')
  // Noise without speech (a TV) goes through, but does not teach the voice strength.
  for (let i = 0; i < 40; i++) rig.mic({ pcm: voice, level: 0.015 })
  // The person speaks (the listening shows what they say): everything goes through, and their voice strength is measured.
  listen.onmessage({ data: JSON.stringify({ message_type: 'partial_transcript', text: 'conta uma história' }) })
  for (let i = 0; i < 20; i++) rig.mic({ pcm: voice, level: 0.08 })
  assert.equal(sentAudio(), real)
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Era uma sexta de calor. ' })
  speech.onmessage({ data: JSON.stringify({ audio: b64('um'), context_id: 'r1' }) })
  rig.audios[0].onplaying()
  // The bot's voice leaking into the microphone, weak: becomes silence.
  rig.mic({ pcm: voice, level: 0.012 })
  assert.notEqual(sentAudio(), real)
  // The person speaks over it, at their strength: goes through, and the barrier stays open for a moment.
  rig.mic({ pcm: voice, level: 0.06 })
  assert.equal(sentAudio(), real)
  rig.mic({ pcm: voice, level: 0.012 })
  assert.equal(sentAudio(), real, 'the end of the syllable, weaker, still goes through')
  rig.advance(600)
  rig.mic({ pcm: voice, level: 0.012 })
  assert.notEqual(sentAudio(), real)
  // The device's automatic gain raises the leak little by little, until it passes half of the person's voice:
  // the barrier follows and holds; the person, coming in all at once, goes through.
  for (const level of [0.02, 0.028, 0.034, 0.04, 0.044, 0.046, 0.048, 0.05]) {
    rig.advance(600)
    rig.mic({ pcm: voice, level })
    assert.notEqual(sentAudio(), real, `growing leak (${level}) does not go through`)
  }
  rig.mic({ pcm: voice, level: 0.2 })
  assert.equal(sentAudio(), real)
})

test('voice mode: the closed speech goes to the conversation; with the bot working silently, it enters the turn (steer); the level goes to the screen', async () => {
  const rig = liveRig()
  await rig.engine.start()
  const [, listen] = rig.sockets
  listen.readyState = 1
  const levels = []
  rig.engine.onLevel((level) => levels.push(level))
  rig.mic({ pcm: new Int16Array(4).buffer, level: 0.1 })
  assert.equal(listen.sent[0].message_type, 'input_audio_chunk')
  assert.ok(Math.abs(levels.at(-1) - 0.6) < 1e-9)
  listen.onmessage({ data: JSON.stringify({ message_type: 'partial_transcript', text: 'que horas' }) })
  assert.equal(rig.engine.getSnapshot().caption, 'que horas')
  listen.onmessage({ data: JSON.stringify({ message_type: 'committed_transcript', text: 'Que horas são?' }) })
  assert.deepEqual(rig.sent, [], 'the closed segment waits a little: the person may continue')
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent), [['send', 'Que horas são?']])
  assert.equal(rig.engine.getSnapshot().phase, 'pensando')
  listen.onmessage({ data: JSON.stringify({ message_type: 'committed_transcript', text: 'E amanhã?' }) })
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent.at(-1)), ['steer', 'E amanhã?'])
  // Paused: silence goes to the listening and the level stays at zero.
  rig.engine.mute(true)
  rig.mic({ pcm: new Int16Array(4).buffer, level: 0.5 })
  assert.equal(levels.at(-1), 0)
  await rig.engine.stop()
  assert.deepEqual(rig.live.slice(-1), ['stop'])
  assert.equal(rig.micClosed(), true)
  assert.equal(rig.engine.getSnapshot().phase, 'parado')
})

test('voice mode: consecutive segments of the same speech go in a single message; empty noise releases what was waiting', async () => {
  const rig = liveRig()
  await rig.engine.start()
  const [, listen] = rig.sockets
  const say = (type, text) => listen.onmessage({ data: JSON.stringify({ message_type: type, text }) })
  say('committed_transcript', 'Do ComfyUI.')
  assert.equal([...rig.timers.values()].at(-1).ms, 1200)
  // The person continues: the first segment waits for the second to close (with a deadline, if it never closes).
  say('partial_transcript', 'E depois você')
  assert.equal(rig.engine.getSnapshot().caption, 'Do ComfyUI. E depois você')
  assert.equal(rig.timers.size, 1)
  assert.equal([...rig.timers.values()][0].ms, 4000)
  say('committed_transcript', 'E depois você gera o vídeo.')
  assert.equal(rig.timers.size, 1, 'only one clock at a time')
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent), [['send', 'Do ComfyUI. E depois você gera o vídeo.']])
  assert.equal(rig.engine.getSnapshot().caption, '')
  // A segment that started and closed empty does not hold back the previous one.
  say('committed_transcript', 'Obrigado.')
  say('partial_transcript', 'hm')
  say('committed_transcript', '')
  // The previous reply's slow-response clock (8 s) goes on separately; the speech one is the 1.2 s clock.
  assert.deepEqual([...rig.timers.values()].map((timer) => timer.ms).sort((a, b) => a - b), [1200, 8000])
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent.at(-1)), ['steer', 'Obrigado.'])
})

test('voice mode: a model that takes more than 8 s with no text gets a discreet warning, which goes away when the text arrives', async () => {
  const rig = liveRig()
  await rig.engine.start()
  const [speech, listen] = rig.sockets
  rig.open(speech)
  const say = (text) => listen.onmessage({ data: JSON.stringify({ message_type: 'committed_transcript', text }) })
  const fireSlow = () => {
    const slow = [...rig.timers.entries()].filter(([, timer]) => timer.ms === 8000)
    assert.equal(slow.length, 1, 'one slow-response clock per wait')
    for (const [id, timer] of slow) rig.timers.delete(id), timer.fn()
  }
  say('Conta uma história.')
  rig.wait()
  await tick()
  assert.equal(rig.engine.getSnapshot().phase, 'pensando')
  assert.equal(rig.engine.getSnapshot().slow, false)
  fireSlow()
  assert.equal(rig.engine.getSnapshot().slow, true)
  // The text arrives: the warning goes away, even before the voice starts.
  rig.chunk('a1', { type: 'text-delta', index: 0, text: 'Era uma vez. ' })
  assert.equal(rig.engine.getSnapshot().slow, false)
  // Fast reply: the clock is undone and the warning does not even appear.
  rig.audios[0].onended?.()
  say('Outra.')
  rig.wait()
  await tick()
  rig.chunk('a2', { type: 'text-delta', index: 0, text: 'Pronto. ' })
  assert.equal([...rig.timers.values()].filter((timer) => timer.ms === 8000).length, 0)
  assert.equal(rig.engine.getSnapshot().slow, false)
  // Ending cleans everything up.
  await rig.engine.stop()
  assert.equal(rig.engine.getSnapshot().slow, false)
})

test('voice mode: ending while the bot thinks and restarting does not inherit the wait (the first utterance does not go as a steer)', async () => {
  const rig = liveRig()
  await rig.engine.start()
  const sayOn = (socket, text) => socket.onmessage({ data: JSON.stringify({ message_type: 'committed_transcript', text }) })
  sayOn(rig.sockets[1], 'Conta uma história.')
  rig.wait()
  await tick()
  assert.equal(rig.engine.getSnapshot().phase, 'pensando')
  await rig.engine.stop()
  await rig.engine.start()
  sayOn(rig.sockets.at(-1), 'Oi de novo.')
  rig.wait()
  await tick()
  assert.deepEqual(plainOf(rig.sent.at(-1)), ['send', 'Oi de novo.'])
})

test('voice mode: a denied microphone becomes an error in simple words, closes the connections and "Tentar de novo" starts clean', async () => {
  let denied = true
  const sockets = []
  const engine = moduleOf().internals.createLiveEngine({
    sessionId: 's1',
    sessions: { scope: () => ({ get: () => ({}) }), binding: () => ({ eventSource: { subscribe: () => () => {}, getSnapshot: () => null } }) },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.action === 'start') return reply({ on: true, voice: { id: 'mf4', name: 'MF4', speed: 1 }, tags: true, renewMs: 60000 })
      return reply(body.action === 'token' ? { url: `wss://${body.kind}` } : { on: false })
    },
    makeSocket: (url) => {
      const socket = { url, readyState: 0, send() {}, close() { this.closed = true } }
      sockets.push(socket)
      return socket
    },
    makeMic: async () => {
      if (denied) throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
      return { close() {} }
    },
    makeAudio: () => ({ play: async () => {}, pause() {} }),
    setTimer: () => 0,
    clearTimer: () => {},
    setRepeat: () => 0,
    clearRepeat: () => {},
  })
  await engine.start()
  assert.equal(engine.getSnapshot().phase, 'erro')
  assert.match(engine.getSnapshot().message, /^O microfone foi negado\. Libere o microfone para o Harness/)
  assert.ok(sockets.every((socket) => socket.closed), 'the open connections close with the error')
  denied = false
  await engine.start()
  assert.equal(engine.getSnapshot().phase, 'ouvindo')
  assert.equal(sockets.length, 4, 'trying again opens speech and listening once more')
})

test('media strip: gallery layout, video length, and the turns asked in batches per conversation', async () => {
  const { galleryLayout, formatDuration, turnOf, createMediaStore } = moduleOf().internals
  // Objects made inside the script context have another prototype: compare their JSON form.
  const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
  assert.deepEqual(plain(galleryLayout(1)), { tiles: 1, single: true, more: 0 })
  assert.deepEqual(plain(galleryLayout(3)), { tiles: 3, single: false, more: 0 })
  assert.deepEqual(plain(galleryLayout(4)), { tiles: 4, single: false, more: 0 })
  assert.deepEqual(plain(galleryLayout(9)), { tiles: 4, single: false, more: 6 }, 'three tiles and a +6 that opens the rest')
  assert.equal(formatDuration(5.2), '0:05')
  assert.equal(formatDuration(62), '1:02')
  assert.equal(formatDuration(3723), '1:02:03')
  assert.equal(formatDuration(NaN), '')
  assert.equal(formatDuration(Infinity), '')
  // The end-of-turn slot hands the whole turn (seen in dsh web 0.2.2-rc.1); a bare number also works.
  assert.deepEqual(plain(turnOf({ turn: 3, status: 'closed', start: { seq: 4 }, end: { seq: 25 } }, 23)), { number: 3, closed: true, version: 25 })
  assert.deepEqual(plain(turnOf({ start: { data: { turn: 4 } }, status: 'open' }, 30)), { number: 4, closed: false, version: 30 })
  assert.deepEqual(plain(turnOf(5, 9)), { number: 5, version: 9 })
  assert.equal(turnOf({ turn: 6, status: 'interrupted', end: { seq: 40 } }, 1).closed, true, 'a stopped turn is asked too')
  assert.equal(turnOf({ turn: 7, status: 'running' }, 1).closed, false)

  const calls = []
  const answers = { s1: { turns: [{ turn: 2, items: [{ id: 'a' }], more: 0 }, { turn: 3, items: [], more: 0 }] } }
  let flushNow
  const store = createMediaStore(
    async (url) => {
      calls.push(url)
      const session = new URL(url).searchParams.get('session')
      return answers[session] ? reply(answers[session]) : reply({ error: 'essa conversa não existe' }, 400)
    },
    (fn) => (flushNow = fn),
  )
  let changes = 0
  store.subscribe(() => changes++)
  store.request('s1', 2, 10)
  store.request('s1', 3, 20)
  store.request('s1', 2, 10)
  store.request('s9', 1, 5)
  store.request('s1', 0, 1)
  store.request('', 1, 1)
  assert.equal(store.get('s1', 2, 10).status, 'loading')
  await flushNow()
  assert.equal(calls.length, 2, 'one request per conversation')
  assert.ok(calls[0].endsWith('/api/open-bots/media?session=s1&turns=2,3'), calls[0])
  assert.deepEqual(plain(store.get('s1', 2, 10)), { status: 'ready', value: { turn: 2, items: [{ id: 'a' }], more: 0 } })
  assert.equal(store.get('s1', 3, 20).value.items.length, 0)
  assert.deepEqual(plain(store.get('s9', 1, 5)), { status: 'error', error: 'essa conversa não existe' })
  assert.equal(store.get('s1', 0, 1), undefined, 'an invalid turn is not asked')
  assert.ok(changes > 0)

  // A turn that grows: the older sequence still waiting is dropped and only the newest is asked.
  store.request('s1', 4, 1)
  store.request('s1', 4, 2)
  assert.equal(store.get('s1', 4, 1), undefined)
  answers.s1 = { turns: [{ turn: 4, items: [{ id: 'b' }], more: 0 }] }
  await flushNow()
  assert.match(calls.at(-1), /turns=4$/)
  assert.equal(store.get('s1', 4, 2).value.items[0].id, 'b')

  // A file that vanished: the turn is asked again.
  answers.s1 = { turns: [{ turn: 4, items: [], more: 0 }] }
  store.refresh('s1', 4, 2)
  assert.equal(store.get('s1', 4, 2).status, 'loading')
  await flushNow()
  assert.deepEqual(plain(store.get('s1', 4, 2)).value.items, [])
})

test('media viewer: a named close button, a click on the backdrop or Esc closes it; a click on the image zooms', async () => {
  const { react, render } = hookedReact()
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  const keyListeners = new Set()
  const document = {
    baseURI: 'dsh-app://app/',
    activeElement: null,
    body: { style: {} },
    addEventListener: (type, fn) => type === 'keydown' && keyListeners.add(fn),
    removeEventListener: (type, fn) => keyListeners.delete(fn),
  }
  vm.runInNewContext(source, { window, document, localStorage: { getItem: () => null, setItem() {} }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const { MediaViewer } = exports.internals
  const find = (node, test) => {
    if (!node || typeof node !== 'object') return undefined
    if (Array.isArray(node)) return node.map((child) => find(child, test)).find(Boolean)
    return test(node) ? node : find(node.children, test)
  }
  const text = (node) => (typeof node === 'string' ? node : Array.isArray(node) ? node.map(text).join('') : node?.children ? text(node.children) : '')
  let closes = 0
  let tree
  const props = { items: [{ id: 'a', name: 'a.png', path: '/tmp/a.png', url: '/api/open-bots/media/file?id=a' }], index: 0, onIndex() {}, onClose: () => closes++, menus: { current: undefined }, sessionId: 's1' }
  const draw = () => render((given) => (tree = MediaViewer(given)), props)
  await draw()
  const close = find(tree, (node) => node.props?.className === 'dob-viewer-close')
  assert.equal(close.type, 'button')
  assert.equal(text(close), 'Fechar', 'the close button says what it does')
  close.props.onClick()
  assert.equal(closes, 1)

  const stage = () => find(tree, (node) => node.props?.className === 'dob-viewer-stage')
  const press = (target, at = { x: 10, y: 10 }) => {
    const currentTarget = { setPointerCapture() {} }
    stage().props.onPointerDown({ button: 0, clientX: 10, clientY: 10, pointerId: 1, target: target ?? currentTarget, currentTarget })
    stage().props.onPointerUp({ clientX: at.x, clientY: at.y })
  }
  // On the image: zooms, does not close.
  press({ tagName: 'IMG' })
  await draw()
  assert.equal(closes, 1)
  assert.equal(stage().props['data-zoom'], true)
  // Zoomed, a click on the backdrop only fits the image back.
  press()
  await draw()
  assert.equal(closes, 1)
  assert.equal(stage().props['data-zoom'], undefined)
  // A drag that starts on the backdrop is not a click.
  press(undefined, { x: 30, y: 12 })
  assert.equal(closes, 1)
  // A click on the backdrop closes.
  press()
  assert.equal(closes, 2)
  find(tree, (node) => node.props?.role === 'dialog').props.onKeyDown({ key: 'Escape', stopPropagation() {} })
  assert.equal(closes, 3)
  // Focus left the view (a click on the window's title strip): Esc on the page still closes it.
  assert.equal(keyListeners.size, 1)
  for (const listener of keyListeners) listener({ key: 'Escape', target: {} })
  assert.equal(closes, 4)
})

test('no two style blocks give the same class its own top-level look', () => {
  // All the blocks share one page: the voice screen once named its frame like the "working" line of a bot,
  // and the line in the column took the frame's full-height centred column (maintainer, 2026-11-17).
  const owners = new Map()
  for (const [, name, css] of source.matchAll(/const (\w*CSS) = `([\s\S]*?)`/g)) {
    const rules = css.replace(/@keyframes[^{]*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, '').replace(/@media[^{]*\{/g, '').match(/[^{}]+\{/g) ?? []
    for (const rule of rules) {
      for (const selector of rule.slice(0, -1).split(',').map((part) => part.trim())) {
        if (!/^\.[\w-]+$/.test(selector)) continue
        const owner = owners.get(selector)
        assert.ok(!owner || owner === name, `${selector} tem visual próprio em ${owner} e em ${name}`)
        owners.set(selector, name)
      }
    }
  }
  assert.ok(owners.has('.dob-live') && owners.has('.dob-live-view'))
})

/** A value made inside the script's own context, as a plain one of this context. */
const plain = (value) => JSON.parse(JSON.stringify(value))

/** The client with a hooked fake react whose elements are plain nodes, plus tree helpers. */
function groupUiSetup() {
  const { react, render, reset } = hookedReact()
  react.createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const window = { __ModuleLoader__: { load: (entry) => (window.entry = entry) } }
  vm.runInNewContext(source, { window, document: { baseURI: 'dsh-app://app/' }, localStorage: { getItem: () => null, setItem() {} }, URL, fetch: async () => reply({}), AbortController, setTimeout, clearTimeout, console, JSON, Promise }, { filename: 'client.js' })
  const exports = window.entry.factory((name) => {
    if (name === 'react') return react
    throw new Error(`the Client part does not ask for ${name}`)
  })
  exports.apply({ slots: { inject() {}, register() {} }, effect: () => {}, uiWorkspace: {}, sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } })
  const all = (node, out = []) => {
    if (Array.isArray(node)) node.forEach((child) => all(child, out))
    else if (node && typeof node === 'object') out.push(node), all(node.children, out)
    return out
  }
  const textOf = (node) => (Array.isArray(node) ? node.map(textOf).join('') : node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : typeof node.type === 'function' ? '' : textOf(node.children))
  const byClass = (root, name) => all(root).filter((node) => String(node.props?.className ?? '').split(' ').includes(name))
  const buttonWith = (root, text) => all(root).find((node) => node.type === 'button' && textOf(node) === text)
  return { exports, render, reset, all, textOf, byClass, buttonWith }
}

test('group in the bots column: the open group is marked (and the bot is not), the gear opens its form, deleting from there leaves its page', async () => {
  // (The narrow rail is not part of this: it shows bots only.)
  const { exports, render, all, textOf, byClass } = groupUiSetup()
  const { BotsColumn, GroupDialog, RoomRow, ROOM_PANEL } = exports.internals
  const ana = { id: 'a', name: 'Ana', leader: true, sessionId: 's1' }
  const bia = { id: 'b', name: 'Bia', sessionId: 's2' }
  const sala = { id: 'r1', nome: 'Dupla', membros: ['a', 'b'], criadaEm: '2026-12-01T00:00:00Z' }
  const outra = { id: 'r2', nome: 'Trio', membros: ['a', 'b'], criadaEm: '2026-12-02T00:00:00Z' }
  const state = { loaded: true, bots: [ana, bia], rooms: [sala, outra] }
  const store = { subscribe: () => () => {}, getSnapshot: () => state, botForSession: (id) => state.bots.find((bot) => bot.sessionId === id), act: async () => ({}), notify() {} }
  let selected = 'r1'
  const roomSelection = { subscribe: () => () => {}, get: () => selected }
  let panel = ROOM_PANEL
  const usePanelInfo = (pick) => pick({ activePanelId: panel })
  // The Harness's own list reads it the same way: with a panel open, no conversation stays marked.
  const useSessions = (pick) => pick({ byId: { s2: { id: 's2', retainedBy: { mainView: 1 } } } })
  const closed = []
  let tree = null
  const draw = (props = {}) => render((p) => (tree = BotsColumn(p)), { store, openSession() {}, openRoom() {}, closeRoom: () => closed.push('fechou'), roomSelection, usePanelInfo, useSessions, useSessionStatus: () => ({ get: () => undefined }), ...props }).then(() => tree)

  // The group rows are components the fake tree does not expand: draw each one with the props the column gave it.
  const roomItems = () => all(tree).filter((node) => node.type === RoomRow).map((node) => RoomRow(node.props))
  const roomRows = () => roomItems().flatMap((item) => byClass(item, 'dob-room-row'))
  await draw()
  const rows = roomRows()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].props['aria-current'], 'true', 'the open group is marked')
  assert.ok(rows[0].props.className.split(' ').includes('dob-current'), 'with the same look as the open conversation')
  assert.ok(roomItems()[0].props.className.split(' ').includes('dob-room-active'), 'and its gear stays in sight')
  assert.equal(rows[1].props['aria-current'], undefined, 'the other group is not')
  assert.equal(byClass(tree, 'dob-col-row').some((row) => row.props['aria-current']), false, 'no bot stays marked while a group page is open')
  assert.equal(byClass(tree, 'dob-col-hero')[0].props['aria-current'], undefined)

  // The page of another panel, or no group chosen: no group is marked; the bot of the open conversation is again.
  panel = null
  await draw()
  assert.equal(roomRows().some((row) => row.props['aria-current']), false)
  assert.equal(byClass(tree, 'dob-col-row').filter((row) => row.props['aria-current']).length, 1)
  panel = ROOM_PANEL
  selected = ''
  await draw()
  assert.equal(roomRows().some((row) => row.props['aria-current']), false, 'a group page with no group chosen marks none')
  selected = 'r1'

  // Each group row carries a labelled gear; it opens the form of that group, over the column.
  await draw()
  const gears = roomItems().flatMap((item) => byClass(item, 'dob-room-gear'))
  assert.deepEqual(gears.map((gear) => gear.props['aria-label']), ['Configurar ou apagar o grupo Dupla', 'Configurar ou apagar o grupo Trio'])
  let stopped = 0
  gears[0].props.onClick({ stopPropagation: () => stopped++ })
  assert.equal(stopped, 1, 'the click does not also open the group')
  await draw()
  const dialog = all(tree).find((node) => node.type === GroupDialog)
  assert.equal(dialog.props.room.id, 'r1')
  // Deleting the group that is open leaves its page; deleting another one does not touch the open page.
  dialog.props.onDone(null)
  assert.deepEqual(closed, ['fechou'])
  gears[1].props.onClick({ stopPropagation() {} })
  await draw()
  const other = all(tree).find((node) => node.type === GroupDialog)
  assert.equal(other.props.room.id, 'r2')
  other.props.onDone(null)
  assert.deepEqual(closed, ['fechou'], 'another group deleted: the open page stays')
  // Closing the form puts it away.
  other.props.onClose()
  await draw()
  assert.equal(all(tree).some((node) => node.type === GroupDialog), false)

  // The narrow rail is photos of bots only, as before: no bot is marked while a group page is open.
  await draw({ wide: false })
  const faces = byClass(tree, 'dob-rail-face')
  assert.equal(faces.length, 2)
  assert.equal(faces.some((face) => face.props['aria-current']), false)
  // Without the page hook (an older screen), the column still draws and marks what it can.
  await draw({ usePanelInfo: undefined })
  assert.equal(textOf(roomRows()[0]).includes('Dupla'), true)
})

test('group form: delete sits apart and asks once more, in red; opened from the trash it starts on the question; Esc and "Manter grupo" back out', async () => {
  const { exports, render, reset, all, textOf, byClass, buttonWith } = groupUiSetup()
  const { GroupDialog } = exports.internals
  const ana = { id: 'a', name: 'Ana', leader: true }
  const bia = { id: 'b', name: 'Bia' }
  const sala = { id: 'r1', nome: 'Dupla', membros: ['a', 'b'] }
  const acts = []
  const store = { act: async (action, fields) => (acts.push([action, plain(fields)]), null) }
  const log = []
  let tree = null
  const draw = (props = {}) => render((p) => (tree = GroupDialog(p)), { store, state: { bots: [ana, bia] }, room: sala, onClose: () => log.push('close'), onDone: (value) => log.push(['done', value]), ...props }).then(() => tree)
  const dialog = () => all(tree).find((node) => node.props?.role === 'dialog')

  // Editing: a form first; delete is a quiet red link at the foot, away from Cancel and Save.
  await draw()
  assert.equal(textOf(all(tree).find((node) => node.props?.id === 'dob-group-title')), 'Configurar grupo')
  const actions = byClass(tree, 'dob-group-actions')[0]
  assert.deepEqual(all(actions).filter((node) => node.type === 'button').map(textOf), ['Cancelar', 'Salvar'], 'no delete among the everyday buttons')
  const danger = byClass(tree, 'dob-group-danger')[0]
  assert.deepEqual(all(danger).filter((node) => node.type === 'button').map(textOf), ['Apagar grupo'])
  // One click only asks: nothing is deleted.
  buttonWith(tree, 'Apagar grupo').props.onClick()
  await draw()
  assert.deepEqual(acts, [])
  assert.equal(textOf(all(tree).find((node) => node.props?.id === 'dob-group-title')), 'Apagar o grupo "Dupla"?')
  assert.match(textOf(byClass(tree, 'dob-group-confirm')[0]), /O grupo e a conversa dele somem da tela\. Os bots e as conversas individuais deles continuam intactos\. Não dá para desfazer\./)
  assert.equal(all(tree).some((node) => node.type === 'input'), false, 'the form is out of the way while asking')
  assert.deepEqual(all(byClass(tree, 'dob-group-actions')[0]).filter((node) => node.type === 'button').map(textOf), ['Manter grupo', 'Apagar de vez'])
  // Esc, or "Manter grupo", goes back to the form (it was opened from the form).
  dialog().props.onKeyDown({ key: 'Escape', stopPropagation() {} })
  await draw()
  assert.equal(textOf(all(tree).find((node) => node.props?.id === 'dob-group-title')), 'Configurar grupo')
  assert.deepEqual(log, [], 'the form is still open')
  buttonWith(tree, 'Apagar grupo').props.onClick()
  await draw()
  buttonWith(tree, 'Manter grupo').props.onClick()
  await draw()
  assert.equal(textOf(all(tree).find((node) => node.props?.id === 'dob-group-title')), 'Configurar grupo')
  // The second, explicit click deletes, closes the form and tells the caller the group is gone.
  buttonWith(tree, 'Apagar grupo').props.onClick()
  await draw()
  await buttonWith(tree, 'Apagar de vez').props.onClick()
  await draw()
  assert.deepEqual(acts, [['roomRemove', { id: 'r1' }]])
  assert.deepEqual(log, ['close', ['done', null]])

  // Opened from the trash: straight on the question; "Manter grupo" and Esc close the form, with nothing deleted.
  log.length = 0
  acts.length = 0
  reset() // a new form: the one above is gone from the screen with its state
  await draw({ initialConfirm: true })
  assert.equal(textOf(all(tree).find((node) => node.props?.id === 'dob-group-title')), 'Apagar o grupo "Dupla"?')
  buttonWith(tree, 'Manter grupo').props.onClick()
  assert.deepEqual(log, ['close'])
  dialog().props.onKeyDown({ key: 'Escape', stopPropagation() {} })
  assert.deepEqual(log, ['close', 'close'])
  assert.deepEqual(acts, [])

  // A failure stays in the form, with the buttons back, and nothing closes.
  log.length = 0
  store.act = async () => {
    throw new Error('o Harness recusou')
  }
  reset()
  await draw({ initialConfirm: true })
  await buttonWith(tree, 'Apagar de vez').props.onClick()
  await draw()
  assert.match(textOf(byClass(tree, 'dob-group-error')[0]), /o Harness recusou/)
  assert.deepEqual(log, [])
  assert.equal(Boolean(buttonWith(tree, 'Apagar de vez')), true, 'it can be tried again')

  // A new group has no delete at all, and "initialConfirm" is ignored without a group.
  reset()
  await draw({ room: undefined, initialConfirm: true })
  assert.equal(textOf(all(tree).find((node) => node.props?.id === 'dob-group-title')), 'Novo grupo')
  assert.equal(byClass(tree, 'dob-group-danger').length, 0)
  assert.equal(all(tree).some((node) => node.type === 'button' && node.props.type === 'submit' && textOf(node) === 'Criar grupo'), true)
})

test('group page: the header offers settings and a trash can; the trash opens the form already asking; the box is the official composer surface', async () => {
  const { exports, render, all, textOf, byClass } = groupUiSetup()
  const { RoomPage, GroupDialog } = exports.internals
  const ana = { id: 'a', name: 'Ana', leader: true, sessionId: 's1' }
  const sala = { id: 'r1', nome: 'Dupla', membros: ['a'], fio: [], pensando: [], fila: [], avisos: [] }
  const state = { loaded: true, bots: [ana], rooms: [sala] }
  const store = { subscribe: () => () => {}, getSnapshot: () => state, act: async (action) => (action === 'room' ? sala : null), notify() {} }
  const selection = { subscribe: () => () => {}, get: () => 'r1' }
  let tree = null
  const draw = () => render((p) => (tree = RoomPage(p)), { store, selection, openSession() {}, closeRoom() {} }).then(() => tree)
  await draw()
  const pill = byClass(tree, 'dob-room-pill')[0]
  const main = byClass(pill, 'dob-room-pill-main')[0]
  assert.equal(main.props.title, 'Configurar grupo: nome e bots')
  assert.match(textOf(main), /Dupla/)
  const trash = byClass(pill, 'dob-room-pill-remove')[0]
  assert.equal(trash.props['aria-label'], 'Apagar o grupo Dupla')
  assert.equal(trash.props.title, 'Apagar grupo')
  // The name opens the form; the trash opens it on the confirmation.
  main.props.onClick()
  await draw()
  assert.equal(all(tree).find((node) => node.type === GroupDialog).props.initialConfirm, false)
  all(tree).find((node) => node.type === GroupDialog).props.onClose()
  await draw()
  byClass(tree, 'dob-room-pill-remove')[0].props.onClick()
  await draw()
  assert.equal(all(tree).find((node) => node.type === GroupDialog).props.initialConfirm, true)
  // The message box: a column with the input and a footer row (hint and send), the send button with its arrow.
  const form = byClass(tree, 'dob-room-form')[0]
  const row = byClass(form, 'dob-room-form-row')[0]
  assert.match(textOf(byClass(row, 'dob-room-form-hint')[0]), /@ para chamar um bot/)
  const send = byClass(row, 'dob-room-send')[0]
  assert.equal(send.props.type, 'submit')
  assert.equal(send.props.disabled, true, 'nothing to send yet')
  assert.equal(textOf(send), 'Enviar')
  const css = source.match(/const ROOM_CSS = `([\s\S]*?)`/)[1]
  // The surface and the stroke are the official composer's tokens, and no token the screen does not define.
  assert.match(css, /\.dob-room-form\{[^}]*border:1px solid var\(--dsw-alias-border-l2\)[^}]*background:var\(--dsw-specific-input-major/)
  assert.match(css, /\.dob-room-send\{[^}]*background:var\(--dsw-alias-button-primary-fill/)
  assert.doesNotMatch(source, /--dsw-alias-bg-primary|--dsw-alias-state-danger-primary/, 'tokens the Harness does not define left the styles')
})
