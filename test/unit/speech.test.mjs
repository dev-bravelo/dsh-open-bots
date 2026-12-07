// Bot speech: the text ready to be spoken, the parts, the message by id, the cast, the voice
// that no other bot uses, speech in each provider's format, the voice change and the service errors,
// which go to the bots.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { castOf, createSpeech, messageText, pickVoice, speakable, splitParts, streamTexts, withoutEmoji } from '../../src/host/speech.js'
import { createListen } from '../../src/host/listen.js'
import { parseBot, parseVoice } from '../../src/host/storage.js'
import { botVoice } from '../../src/host/tools.js'
import { voiceEntries } from '../../src/host/voice.js'

const VOICES = {
  voices: [
    { voice_id: 'premade1', name: 'Roger - Laid-Back, Casual', category: 'premade', labels: { language: 'en', gender: 'male' } },
    { voice_id: 'mf4', name: 'MF4', category: 'cloned', labels: { language: 'pt', gender: 'female' } },
    { voice_id: 'thais', name: 'Thais - Youthful and Feminine', category: 'professional', labels: { language: 'pt', gender: 'female' } },
    { voice_id: 'grave', name: 'Masculina grave (open-bots)', category: 'generated', labels: {} },
    { voice_id: 'savio', name: 'Sávio F', category: 'professional', labels: { language: 'pt', gender: 'male' } },
  ],
}

/** Fake fetch: the voice list and speech answer; each request is stored. */
function fakeFetch({ speechStatus = 200, voicesStatus = 200 } = {}) {
  const calls = []
  const impl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined })
    if (url.includes('/single-use-token/')) return { ok: true, status: 200, json: async () => ({ token: 'tok' }) }
    if (/\/voices$/.test(url)) return { ok: voicesStatus < 400, status: voicesStatus, json: async () => (voicesStatus < 400 ? VOICES : { detail: { message: 'invalid_api_key' } }) }
    if (speechStatus >= 400) return { ok: false, status: speechStatus, json: async () => ({ detail: { message: 'quota_exceeded' } }) }
    return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(`mp3:${calls.length}`).buffer }
  }
  return { impl, calls }
}

/** Fake roster with two bots and each one's conversation; setVoice stores like the real one. */
function fakeShared(bots = [{ id: 'b1', name: 'Ana', sessionId: 's1', voice: null }, { id: 'b2', name: 'Beto', sessionId: 's2', voice: null }]) {
  const table = new Map(bots.map((bot) => [bot.id, { previousSessions: [], ...bot }]))
  const roster = {
    get: (id) => table.get(id),
    list: () => [...table.values()],
    bySession: (sessionId) => [...table.values()].find((bot) => bot.sessionId === sessionId),
    async setVoice(id, voice) {
      const bot = table.get(id)
      const after = parseVoice(voice)
      table.set(id, { ...bot, voice: after })
      return { before: bot.voice, after, bot: table.get(id) }
    },
  }
  const records = []
  const identity = {
    async updateVoice(id, voice, reason) {
      const { before, after, bot } = await roster.setVoice(id, voice)
      const changed = JSON.stringify(before) !== JSON.stringify(after)
      if (changed) records.push({ id, before, after, reason })
      return { bot, changed }
    },
  }
  return { shared: { roster, identity }, records, table }
}

const conversation = (messages) => ({
  session: {
    snapshotEvents: () => messages.map(([id, text]) => ({ type: 'assistant/message', data: { message: { id, content: [{ type: 'text', text }] } } })),
  },
})

function speechWith({ keys = { ELEVENLABS_API_KEY: 'sk_teste' }, config = {}, fetchOptions, bots, messages = [['m1', 'Oi! [laughs] Tudo bem?']], listen, now } = {}) {
  const fetch = fakeFetch(fetchOptions)
  const { shared, records, table } = fakeShared(bots)
  const reports = []
  let spoken = 0
  const speech = createSpeech({
    entries: voiceEntries(config),
    resolveKey: async (name) => keys[name] ?? '',
    eventsOf: async () => conversation(messages).session.snapshotEvents(),
    shared,
    cast: config.voice?.cast,
    fallback: config.voice?.default,
    listen,
    ...(now ? { now } : {}),
    language: config.voice?.language ?? '',
    report: (message) => reports.push(message),
    spoke: () => (spoken += 1),
    fetchImpl: fetch.impl,
  })
  return { speech, fetch, records, table, reports, spoken: () => spoken }
}

test('text to speak: no code, links, images or Markdown; emotion tags only for voices that understand them', () => {
  const text = [
    '# Resumo',
    'Veja **isto** e o [site](https://exemplo.com) com `npm test`.',
    '```js\nconsole.log(1)\n```',
    '- primeiro item',
    '| Nome | Valor |',
    '|---|---|',
    '| a | 1 |',
    '![foto](x.png) Fim. https://exemplo.com/longo',
    '[laughs] Pronto!',
  ].join('\n')
  const clean = speakable(text, { tags: true })
  assert.equal(clean, ['Resumo', 'Veja isto e o site com npm test.', 'primeiro item', 'Nome, Valor', 'a, 1', 'Fim.', '[laughs] Pronto!'].join('\n'))
  assert.equal(speakable('[laughs] Pronto! [short pause] Fim.', { tags: false }), 'Pronto! Fim.')
  // The forms the delivery direction asks for (0.0.19) also come out on a voice with no tags.
  assert.equal(speakable('[low, sensual] Oi. [starting calm, then losing patience] Chega.', { tags: false }), 'Oi. Chega.')
  // A task checkbox does not become an emotion tag for v4.
  assert.equal(speakable('- [x] comprar pão\n- [ ] lavar o carro', { tags: true }), 'comprar pão\nlavar o carro')
  assert.equal(speakable('Pronto.<|tool_call|>', { tags: true }), 'Pronto.', 'model markers are never spoken')
})

test('emojis never reach the audio: the reply keeps them, the speech loses them and only them', () => {
  // The case that came from a real listening session (2026-12-07): raw emojis went to the v4 voice.
  assert.equal(speakable('Oi 😊! Tudo bem? 👍🏽 Bora 🇧🇷 já.', { tags: true }), 'Oi! Tudo bem? Bora já.')
  assert.equal(speakable('[laughs] Que legal 😂😂 mesmo.', { tags: true }), '[laughs] Que legal mesmo.')
  assert.equal(speakable('Ela 👩‍⚕️ e a família 👨‍👩‍👧 chegaram ❤️', { tags: false }), 'Ela e a família chegaram')
  assert.equal(speakable('1️⃣ primeiro e 2️⃣ segundo', { tags: true }), 'primeiro e segundo')
  assert.equal(speakable('😊 Começo\nMeio 🎉\n✅ Fim', { tags: true }), 'Começo\nMeio\nFim')
  assert.equal(speakable('Oi😊tudo bem', { tags: true }), 'Oi tudo bem', 'an emoji glued between two words does not glue them')
  // Only emojis go: digits, #, *, (c), (r), TM and the text around them stay as written.
  assert.equal(speakable('Item 1, #2 e 3* © ® ™ → fim.', { tags: true }), 'Item 1, #2 e 3* © ® ™ → fim.')
  assert.equal(speakable('😊😊', { tags: true }), '', 'a reply of only emojis has nothing to speak')
  assert.equal(withoutEmoji('Oi 😊 [laughs] tchau'), 'Oi [laughs] tchau')
  assert.equal(withoutEmoji(null), '')
  assert.equal(withoutEmoji('Oi 😊 \n😊 fim 😊😊'), 'Oi\nfim', 'a run of emojis with spaces, at a line edge and at the end of the text')
  assert.equal(withoutEmoji('a  😊  b'), 'a b', 'the spaces around an emoji become one')
  assert.equal(withoutEmoji('(😊) fim.'), '() fim.')
})

test('emojis: a long run of spaces does not freeze the speech (it was quadratic: 100,000 spaces took 3.5 s)', () => {
  const started = performance.now()
  // The spaces outside an emoji's reach are the text's own and stay; the ones around the emoji become one.
  assert.equal(withoutEmoji(`${' '.repeat(100_000)}x 😊${' '.repeat(100_000)}y`), `${' '.repeat(100_000)}x y`)
  assert.ok(performance.now() - started < 1000, 'linear: a few milliseconds')
})

// ---- The second pass of "Listen" (listen.js) inside the speech: what reaches the voice, the cache and the failures.
const FLAT = 'Eu não acredito que você fez isso 😤. Depois de tudo que eu te disse, de novo. Tá bom, eu aceito.'
const CLEAN = 'Eu não acredito que você fez isso. Depois de tudo que eu te disse, de novo. Tá bom, eu aceito.'
const MARKED = 'Eu não acredito [stunned] que você fez isso. Depois de tudo que eu te disse, [sighs] de novo. Tá bom, eu aceito.'
const LISTENER = { id: 'b1', name: 'Ana', sessionId: 's1', voice: { provider: 'elevenlabs', id: 'mf4', name: 'MF4', speed: 1, language: '' } }

/** A second pass with a fake model: answers with `answer(text)` and counts the calls and the texts it received. */
function listenWith({ answer = () => MARKED, now, settings = { listen: true } } = {}) {
  const asked = []
  const llm = {
    async prepareCall(config) {
      return {
        config,
        stream: (options) =>
          (async function* () {
            asked.push(options.messages[0].content[0].text)
            await new Promise((resolve) => setImmediate(resolve))
            const reply = await answer(options.messages[0].content[0].text)
            yield { type: 'text-delta', index: 0, text: reply }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })(),
      }
    },
  }
  const warnings = []
  const listen = createListen({ llm, selectionOf: async () => ({ provider: 'rota', model: 'm' }), settings, warn: (message) => warnings.push(message) })
  return { listen, asked, warnings, now }
}

test('Listen with the second pass: the voice receives the marked text, emojis already out, and the model asks once per reply', async () => {
  const pass = listenWith()
  const { speech, fetch } = speechWith({ bots: [LISTENER], messages: [['m1', FLAT]], listen: pass.listen })
  await speech.speak({ sessionId: 's1', messageId: 'm1', part: 0 })
  const call = fetch.calls.find((item) => item.url.includes('/text-to-speech/'))
  assert.deepEqual(call.body, { text: MARKED, model_id: 'eleven_v4_turbo' })
  assert.deepEqual(pass.asked, [CLEAN], 'the model saw the cleaned text: no emoji, no Markdown')
  // The same reply again, and the stream of it: the same marks, no second call to the model, no second audio.
  const before = fetch.calls.length
  await speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.equal(fetch.calls.length, before)
  const streamed = await speech.stream({ sessionId: 's1', messageId: 'm1' })
  assert.equal(streamed.stream.texts.join(' ').replace(/\s+/g, ' '), MARKED, 'the pieces of the stream are the marked text')
  assert.equal(pass.asked.length, 1)
})

test('Listen with the second pass: it is off by default, and does not apply to a voice with no marks, an ordinary conversation or a bot with tags in the chat', async () => {
  const off = listenWith({ settings: {} })
  const plain = speechWith({ bots: [LISTENER], messages: [['m1', FLAT]], listen: off.listen })
  await plain.speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.deepEqual(plain.fetch.calls.find((item) => item.url.includes('/text-to-speech/')).body.text, CLEAN, 'off: the cleaned plain text, and the emoji is gone')
  assert.equal(off.asked.length, 0)

  const on = listenWith()
  // A voice that would read the brackets aloud (OpenAI): no marks, no call.
  const openai = speechWith({ keys: { OPENAI_API_KEY: 'sk-proj-x' }, bots: [{ ...LISTENER, voice: { provider: 'openai', id: 'marin', name: 'marin', speed: 1, language: '' } }], messages: [['m1', FLAT]], listen: on.listen })
  await openai.speech.speak({ sessionId: 's1', messageId: 'm1' })
  // An ordinary conversation has no bot, so no model of its own to ask.
  const ordinary = speechWith({ bots: [LISTENER], messages: [['m1', FLAT]], listen: on.listen })
  await ordinary.speech.speak({ sessionId: 'conversa-comum', messageId: 'm1' })
  // The bot already put marks in the chat: it directed the reading itself.
  const directed = speechWith({ bots: [LISTENER], messages: [['m1', 'Eu aceito, [sighs] mas não gostei nada disso.']], listen: on.listen })
  await directed.speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.equal(directed.fetch.calls.find((item) => item.url.includes('/text-to-speech/')).body.text, 'Eu aceito, [sighs] mas não gostei nada disso.')
  assert.equal(on.asked.length, 0, 'none of those asked the model')
})

test('Listen with the second pass: a model that changes a word is never spoken, the failure is remembered for a while, and then asked again', async () => {
  let clock = 1_000_000
  let good = false
  const pass = listenWith({ answer: () => (good ? MARKED : MARKED.replace('fez', 'fiz')) })
  const { speech, fetch } = speechWith({ bots: [LISTENER], messages: [['m1', FLAT]], listen: pass.listen, now: () => clock })
  const spoken = () => fetch.calls.filter((item) => item.url.includes('/text-to-speech/')).at(-1).body.text
  await speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.equal(spoken(), CLEAN, 'the original words, not the model\'s')
  assert.equal(pass.warnings.length, 1)
  // Listening again right away does not wait for the model again.
  await speech.speak({ sessionId: 's1', messageId: 'm1', part: 0 })
  assert.equal(pass.asked.length, 1)
  // After the wait, with a model that behaves, the reply gets its marks.
  good = true
  clock += 130_000
  await speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.equal(pass.asked.length, 2)
  assert.equal(spoken(), MARKED)
})

test('Listen with the second pass: two clicks at once share one call to the model', async () => {
  const pass = listenWith()
  const { speech } = speechWith({ bots: [LISTENER], messages: [['m1', FLAT]], listen: pass.listen })
  const [a, b] = await Promise.all([speech.speak({ sessionId: 's1', messageId: 'm1' }), speech.speak({ sessionId: 's1', messageId: 'm1' })])
  assert.equal(pass.asked.length, 1)
  assert.equal(a.parts, b.parts)
})

test('parts: up to the limit, at sentence ends; a sentence that is too long is cut at spaces', () => {
  assert.deepEqual(splitParts('Um. Dois! Três?', 10), ['Um. Dois!', 'Três?'])
  const long = `${'palavra '.repeat(40).trim()}.`
  const parts = splitParts(long, 50)
  assert.ok(parts.every((part) => part.length <= 50))
  assert.equal(parts.join(' ').replace(/\s+/g, ' '), long)
  assert.deepEqual(splitParts(''), [])
})

test('the message by id: the text of the final reply, or undefined if it is not in the conversation', () => {
  const events = conversation([['m1', 'primeira'], ['m2', 'segunda']]).session.snapshotEvents()
  assert.equal(messageText(events, 'm2'), 'segunda')
  assert.equal(messageText(events, 'outra'), undefined)
})

test('cast: from the configuration, in order (id or name); without it, the voices the user saved; the free voice first', () => {
  const list = [
    { id: 'p', name: 'Roger', own: false },
    { id: 'a', name: 'Thais', own: true },
    { id: 'b', name: 'Sávio F', own: true },
  ]
  assert.deepEqual(castOf(list, ['savio f', 'a', 'nao-existe']).map((voice) => voice.id), ['b', 'a'])
  assert.deepEqual(castOf(list, undefined).map((voice) => voice.id), ['a', 'b'])
  assert.deepEqual(castOf([{ id: 'p', name: 'Roger', own: false }]).map((voice) => voice.id), ['p'])
  // With a language, the voices in that language and those with no language set stay; with none, all the user's voices.
  const mixed = [{ id: 'en', name: 'Christopher', own: true, language: 'en' }, { id: 'pt', name: 'Thais', own: true, language: 'pt' }, { id: 'x', name: 'Criada', own: true, language: '' }]
  assert.deepEqual(castOf(mixed, undefined, 'pt').map((voice) => voice.id), ['pt', 'x'])
  assert.deepEqual(castOf(mixed, undefined, 'ja').map((voice) => voice.id), ['x'])
  assert.deepEqual(castOf([mixed[0]], undefined, 'pt').map((voice) => voice.id), ['en'])
  assert.equal(pickVoice(castOf(list), ['a']).id, 'b')
  assert.equal(pickVoice(castOf(list), ['a', 'b', 'a']).id, 'b')
})

test('saved voice: provider and id required, speed from 0.5 to 2; a broken voice becomes "no voice" in the roster', () => {
  assert.deepEqual(parseVoice({ provider: 'elevenlabs', id: 'x', name: 'Thais', speed: 1.25 }), { provider: 'elevenlabs', id: 'x', name: 'Thais', speed: 1.25, language: '' })
  assert.throws(() => parseVoice({ provider: 'elevenlabs', id: 'x', speed: 3 }), /velocidade/)
  // A long provider name is cut, without preventing the voice from being saved.
  assert.equal(parseVoice({ provider: 'elevenlabs', id: 'x', name: 'n'.repeat(120) }).name.length, 80)
  assert.equal(parseBot({ id: 'b1', name: 'Ana', voice: { provider: '', id: '' } }).voice, null)
  assert.equal(parseBot({ id: 'b1', name: 'Ana' }).voice, null)
})

test('Listen: a bot with no voice gets one from the cast that no other bot uses, and the reply becomes speech on v4 Turbo with the tags', async () => {
  const bots = [
    { id: 'b1', name: 'Ana', sessionId: 's1', voice: null },
    { id: 'b2', name: 'Beto', sessionId: 's2', voice: { provider: 'elevenlabs', id: 'mf4', name: 'MF4', speed: 1, language: '' } },
  ]
  const { speech, fetch, table } = speechWith({ bots })
  const result = await speech.speak({ sessionId: 's1', messageId: 'm1', part: 0 })
  assert.equal(table.get('b1').voice.id, 'thais', 'MF4 already belongs to Beto; the next user voice is Thais')
  assert.equal(table.get('b1').voice.name, 'Thais')
  assert.deepEqual([result.part, result.parts, result.speed, result.voice], [0, 1, 1, 'Thais'])
  const call = fetch.calls.find((item) => item.url.includes('/text-to-speech/'))
  assert.match(call.url, /\/text-to-speech\/thais\?output_format=mp3_44100_64$/)
  assert.equal(call.init.headers['xi-api-key'], 'sk_teste')
  assert.deepEqual(call.body, { text: 'Oi! [laughs] Tudo bem?', model_id: 'eleven_v4_turbo' })
  // The same reply again costs no credit: the audio already made comes back from memory.
  const before = fetch.calls.length
  await speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.equal(fetch.calls.length, before)
})

test('the configuration cast rules; an old conversation of the bot speaks in its voice; a reply that does not exist is refused', async () => {
  const bots = [{ id: 'b1', name: 'Ana', sessionId: 's-nova', previousSessions: ['s-velha'], voice: null }]
  const { speech, table } = speechWith({ bots, config: { voice: { cast: ['Sávio F', 'mf4'] } } })
  await speech.speak({ sessionId: 's-velha', messageId: 'm1' })
  assert.equal(table.get('b1').voice.id, 'savio')
  await assert.rejects(speech.speak({ sessionId: 's-velha', messageId: 'outra' }), /Não achei essa resposta/)
})

test('ordinary conversation: speaks in the default voice (voice.default, or the first in the cast), at normal speed, without giving a voice to anyone', async () => {
  const bots = [{ id: 'b1', name: 'Ana', sessionId: 's1', voice: { provider: 'elevenlabs', id: 'savio', name: 'Sávio F', speed: 1.5, language: '' } }]
  const first = speechWith({ bots, config: { voice: { cast: ['MF4', 'Thais'] } } })
  const spoken = await first.speech.speak({ sessionId: 'conversa-comum', messageId: 'm1' })
  assert.deepEqual([spoken.voice, spoken.speed], ['MF4', 1])
  assert.match(first.fetch.calls.at(-1).url, /\/text-to-speech\/mf4\?/)
  assert.equal(first.table.get('b1').voice.id, 'savio', 'the voices of the bots do not change')
  const chosen = speechWith({ bots, config: { voice: { cast: ['MF4', 'Thais'], default: 'thais' } } })
  assert.equal((await chosen.speech.speak({ sessionId: 'conversa-comum', messageId: 'm1' })).voice, 'Thais')
  // A default voice that is not in the account falls back to the first in the cast.
  const missing = speechWith({ bots, config: { voice: { cast: ['MF4'], default: 'Zeca' } } })
  assert.equal((await missing.speech.speak({ sessionId: 'conversa-comum', messageId: 'm1' })).voice, 'MF4')
})

test('OpenAI format: fixed voices, no emotion tags, text in input', async () => {
  const { speech, fetch, table } = speechWith({ keys: { OPENAI_API_KEY: 'sk-proj-teste' } })
  await speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.equal(table.get('b1').voice.provider, 'openai')
  assert.equal(table.get('b1').voice.id, 'marin')
  const call = fetch.calls.at(-1)
  assert.equal(call.url, 'https://api.openai.com/v1/audio/speech')
  assert.equal(call.init.headers.authorization, 'Bearer sk-proj-teste')
  assert.deepEqual(call.body, { model: 'gpt-4o-mini-tts', voice: 'marin', input: 'Oi! Tudo bem?', response_format: 'mp3' })
})

test('changing the voice: by name without accents, by a unique part of the name, speed at the limit; goes to the history', async () => {
  const { speech, records } = speechWith()
  const { voice, changed } = await speech.choose('b1', { voz: 'savio f', velocidade: '1,5', motivo: 'pedido' })
  assert.equal(changed, true)
  assert.deepEqual([voice.id, voice.name, voice.speed], ['savio', 'Sávio F', 1.5])
  assert.equal(records.at(-1).reason, 'pedido')
  assert.equal((await speech.choose('b1', { voz: 'grave' })).voice.id, 'grave')
  assert.equal((await speech.choose('b1', { voz: 'grave' })).changed, false)
  await assert.rejects(speech.choose('b1', { voz: 'a' }), /Mais de uma voz/)
  await assert.rejects(speech.choose('b1', { voz: 'Zeca' }), /Não achei a voz "Zeca". Vozes do elenco: MF4, Thais, Masculina grave \(open-bots\), Sávio F/)
  await assert.rejects(speech.choose('b1', { velocidade: 3 }), /de 0.5 a 2/)
})

test('options: the cast first, who already uses each voice and the current voice', async () => {
  const bots = [
    { id: 'b1', name: 'Ana', sessionId: 's1', voice: null },
    { id: 'b2', name: 'Beto', sessionId: 's2', voice: { provider: 'elevenlabs', id: 'savio', name: 'Sávio F', speed: 1, language: '' } },
  ]
  const { speech } = speechWith({ bots })
  const options = await speech.options('b1')
  assert.deepEqual(options.provider, { id: 'elevenlabs', name: 'ElevenLabs' })
  assert.equal(options.current.id, 'mf4')
  assert.deepEqual(
    options.voices.map((voice) => [voice.name, voice.cast, voice.usedBy]),
    [['MF4', true, null], ['Thais', true, null], ['Masculina grave (open-bots)', true, null], ['Sávio F', true, 'Beto'], ['Roger', false, null]],
  )
  // With a cast in the configuration, the list follows its order.
  const ordered = speechWith({ config: { voice: { cast: ['Sávio F', 'Thais'] } } })
  assert.deepEqual((await ordered.speech.options('b1')).voices.map((voice) => voice.name), ['Sávio F', 'Thais', 'Roger', 'MF4', 'Masculina grave (open-bots)'])
})

test('voice service errors go to report (and from there to the bots); a bot voice without a key stays, without switching on its own', async () => {
  const none = speechWith({ keys: {} })
  await assert.rejects(none.speech.speak({ sessionId: 's1', messageId: 'm1' }), /Nenhum serviço de voz com fala tem chave/)
  assert.equal(none.reports.length, 1)

  const failing = speechWith({ fetchOptions: { speechStatus: 401 } })
  await assert.rejects(failing.speech.speak({ sessionId: 's1', messageId: 'm1' }), /Fala \(ElevenLabs\): HTTP 401: quota_exceeded/)
  assert.match(failing.reports.at(-1), /HTTP 401/)
  assert.equal(failing.spoken(), 0)
  const working = speechWith()
  await working.speech.speak({ sessionId: 's1', messageId: 'm1' })
  assert.equal(working.spoken(), 1, 'a speech that worked signals it, so the same failure is reported again')

  const bots = [{ id: 'b1', name: 'Ana', sessionId: 's1', voice: { provider: 'elevenlabs', id: 'mf4', name: 'MF4', speed: 1, language: '' } }]
  const keyless = speechWith({ keys: { OPENAI_API_KEY: 'sk-proj-teste' }, bots })
  await assert.rejects(keyless.speech.speak({ sessionId: 's1', messageId: 'm1' }), /A voz de Ana é da ElevenLabs, que está sem chave/)
  assert.equal(keyless.table.get('b1').voice.provider, 'elevenlabs')

  // Opening the settings with no key shows the reason right there, without notifying the bots; a usage error does not either.
  const quiet = speechWith({ keys: {} })
  await assert.rejects(quiet.speech.options('b1'), /Nenhum serviço de voz/)
  await assert.rejects(quiet.speech.speak({ sessionId: 's1', messageId: 'outra' }), /Não achei essa resposta/)
  assert.deepEqual(quiet.reports, [])
})

test('bot_voice: with no arguments shows the voice and the options; with a voice, switches', async () => {
  const { speech } = speechWith()
  const { shared } = fakeShared()
  const tool = botVoice({ roster: shared.roster, speech })
  const exec = { agent: { id: 's1' } }
  const listing = await tool.execute({}, exec)
  assert.match(listing, /^Voz atual: MF4, velocidade 1x, pela ElevenLabs\./)
  assert.match(listing, /- Roger \(fora do elenco\)/)
  assert.match(await tool.execute({ voz: 'Thais', velocidade: 1.25 }, exec), /Voz trocada: Thais, velocidade 1,25x/)
})

test('stream: the first piece short, the others larger, with no text lost', () => {
  const long = `Primeira frase bem curta. ${'Outra frase com bastante texto para encher o trecho seguinte. '.repeat(12)}`
  const pieces = streamTexts(long)
  assert.equal(pieces[0], 'Primeira frase bem curta. Outra frase com bastante texto para encher o trecho seguinte.')
  assert.ok(pieces[0].length <= 140)
  assert.ok(pieces.slice(1).every((piece) => piece.length <= 320))
  assert.equal(pieces.join(' ').replace(/\s+/g, ' '), long.trim())
  assert.deepEqual(streamTexts(''), [])
})

test('Listen as a stream: speech token, MP3 output, pieces with tags and the voice; with no stream at the provider, stream null', async () => {
  const { speech, fetch } = speechWith({ config: { voice: { cast: ['Thais'], language: 'pt' } } })
  const result = await speech.stream({ sessionId: 'conversa-comum', messageId: 'm1' })
  const tokenCall = fetch.calls.find((call) => call.url.includes('/single-use-token/'))
  assert.equal(tokenCall.url, 'https://api.elevenlabs.io/v1/single-use-token/ttd_websocket')
  const url = new URL(result.stream.url)
  assert.equal(`${url.origin}${url.pathname}`, 'wss://api.elevenlabs.io/v1/text-to-dialogue/multi-stream-input')
  assert.deepEqual(Object.fromEntries(url.searchParams), { model_id: 'eleven_v4_turbo', output_format: 'mp3_44100_64', single_use_token: 'tok', language_code: 'pt' })
  assert.deepEqual(result.stream.texts, ['Oi! [laughs] Tudo bem?'])
  assert.deepEqual([result.stream.voice, result.voice, result.speed], ['thais', 'Thais', 1])
  const sample = await speech.stream({ sample: { botId: 'b1' } })
  assert.deepEqual(sample.stream.texts, ['Oi! Eu sou Ana, e esta é a minha voz.'])
  const openai = speechWith({ keys: { OPENAI_API_KEY: 'sk-proj-x' } })
  assert.deepEqual(await openai.speech.stream({ sessionId: 's1', messageId: 'm1' }), { stream: null, speed: 1, voice: 'marin' })
})

test('voice language: the one saved on the bot or the one the provider marks on the voice (for voice mode listening)', async () => {
  const { speech } = speechWith()
  assert.equal(await speech.voiceLanguage({ provider: 'elevenlabs', id: 'mf4', language: '' }), 'pt')
  assert.equal(await speech.voiceLanguage({ provider: 'elevenlabs', id: 'grave', language: '' }), '', 'voice with no language label')
  assert.equal(await speech.voiceLanguage({ provider: 'elevenlabs', id: 'mf4', language: 'es' }), 'es')
  assert.equal(await speech.voiceLanguage({ provider: 'sumiu', id: 'x', language: '' }), '')
})

/** Fake fetch for the new voices: library, add, slots, previews and save. */
function newVoicesFetch({ slots = { voice_slots_used: 3, voice_limit: 30 } } = {}) {
  const calls = []
  const impl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ url, method: init.method, body })
    const reply = (value, status = 200) => ({ ok: status < 400, status, json: async () => value })
    if (url.includes('/shared-voices?')) {
      return reply({
        voices: [
          { voice_id: 'lib1', public_owner_id: 'dono1', name: 'Clara - Calm narrator', language: 'pt', accent: 'brazilian', gender: 'female', age: 'young', descriptive: 'calm', use_case: 'narrative_story', preview_url: 'https://cdn/lib1.mp3', rate: 1 },
          { voice_id: 'lib2', public_owner_id: 'dono2', name: 'Premium', language: 'pt', gender: 'male', preview_url: 'https://cdn/lib2.mp3', rate: 2 },
          { voice_id: 'mf4', public_owner_id: 'eu', name: 'MF4', language: 'pt', rate: 1 },
        ],
      })
    }
    if (url.includes('/voices/add/')) return reply({ voice_id: 'lib1-na-conta' })
    if (url.endsWith('/user/subscription')) return reply(slots)
    if (url.endsWith('/text-to-voice/design')) {
      return reply({ previews: [1, 2, 3].map((n) => ({ generated_voice_id: `gen${n}`, audio_base_64: Buffer.from(`audio${n}`).toString('base64'), media_type: 'audio/mpeg', duration_secs: 7 + n })) })
    }
    if (url.endsWith('/text-to-voice')) return reply({ voice_id: 'voz-criada' })
    if (/\/voices$/.test(url)) return reply(VOICES)
    return reply({}, 404)
  }
  return { impl, calls }
}

function newVoicesWith(options) {
  const fetch = newVoicesFetch(options)
  const { shared, records, table } = fakeShared([{ id: 'b1', name: 'Ana', sessionId: 's1', voice: { provider: 'elevenlabs', id: 'mf4', name: 'MF4', speed: 1, language: '' } }])
  const speech = createSpeech({ entries: voiceEntries({}), resolveKey: async () => 'sk_teste', eventsOf: async () => [], shared, fetchImpl: fetch.impl })
  return { speech, fetch, records, table }
}

test('library: search in the language of the bot voice, with gender; a higher price and a voice already in the account come marked', async () => {
  const { speech, fetch } = newVoicesWith()
  const result = await speech.library('b1', { busca: 'calma narradora', genero: 'Feminina' })
  const url = new URL(fetch.calls.find((call) => call.url.includes('/shared-voices?')).url)
  assert.deepEqual(Object.fromEntries(url.searchParams), { page_size: '12', sort: 'trending', language: 'pt', gender: 'female', search: 'calma narradora' })
  assert.equal(result.language, 'pt', 'MF4 comes labeled as pt')
  assert.deepEqual(result.voices.map((voice) => [voice.id, voice.name, voice.rate, voice.owned, voice.preview]), [
    ['lib1', 'Clara', 1, false, 'https://cdn/lib1.mp3'],
    ['lib2', 'Premium', 2, false, 'https://cdn/lib2.mp3'],
    ['mf4', 'MF4', 1, true, ''],
  ])
  assert.equal(speech.lastSearch('b1').query, 'calma narradora', 'the screen shows what the bot found')
})

test('adopt: the found voice joins the account (no slot) and becomes the bot voice; with no earlier search, it refuses', async () => {
  const { speech, fetch, table, records } = newVoicesWith()
  await assert.rejects(speech.adopt('b1', { voz: 'lib1' }), /busca recente da biblioteca/)
  await speech.library('b1', {})
  const { voice, changed, rate } = await speech.adopt('b1', { voz: 'lib1', motivo: 'pedido do usuário' })
  const add = fetch.calls.find((call) => call.url.includes('/voices/add/'))
  assert.equal(add.url, 'https://api.elevenlabs.io/v1/voices/add/dono1/lib1')
  assert.deepEqual(add.body, { new_name: 'Clara' })
  assert.equal(changed, true)
  assert.equal(rate, 1)
  assert.deepEqual([voice.id, voice.name, table.get('b1').voice.id], ['lib1-na-conta', 'Clara', 'lib1-na-conta'])
  assert.equal(records.at(-1).reason, 'pedido do usuário')
  // A voice already in the account is not added again.
  const adds = fetch.calls.filter((call) => call.url.includes('/voices/add/')).length
  await speech.adopt('b1', { voz: 'mf4' })
  assert.equal(fetch.calls.filter((call) => call.url.includes('/voices/add/')).length, adds)
  assert.equal(table.get('b1').voice.id, 'mf4')
})

test('create: checks the slot, generates 3 previews (saving nothing), plays each one and saves only the chosen one', async () => {
  const { speech, fetch, table } = newVoicesWith()
  await assert.rejects(speech.design('b1', { descricao: 'curta' }), /20 a 1000 caracteres/)
  await assert.rejects(speech.design('b1', { descricao: 'Native Brazilian Portuguese. Female, 30.', amostra: 'curta' }), /100 a 1000 caracteres/)
  const description = 'Native Brazilian Portuguese. Female, 30. Calm narrator, warm timbre, slow pace.'
  const made = await speech.design('b1', { descricao: description })
  assert.deepEqual(made, { count: 3, seconds: [8, 9, 10] })
  const design = fetch.calls.find((call) => call.url.endsWith('/text-to-voice/design'))
  assert.deepEqual(design.body, { voice_description: description, model_id: 'eleven_ttv_v3', auto_generate_text: true })
  assert.equal(table.get('b1').voice.id, 'mf4', 'generating previews does not switch the voice')
  assert.deepEqual(speech.previews('b1').previews.map(({ n, seconds }) => ({ n, seconds })), [{ n: 1, seconds: 8 }, { n: 2, seconds: 9 }, { n: 3, seconds: 10 }])
  assert.equal(speech.previews('b1').description, description)
  assert.equal(typeof speech.previews('b1').previews[0].at, 'number', 'the screen knows which batch each preview is from')
  assert.equal(speech.previewAudio('b1', 2).bytes.toString(), 'audio2')
  await assert.rejects(speech.keep('b1', { previa: 4 }), /prévia 1 a 3/)
  const { voice } = await speech.keep('b1', { previa: 2 })
  const save = fetch.calls.find((call) => call.url.endsWith('/text-to-voice'))
  assert.deepEqual(save.body, { voice_name: 'Ana (open-bots)', voice_description: description, generated_voice_id: 'gen2' })
  assert.deepEqual([voice.id, voice.name], ['voz-criada', 'Ana (open-bots)'])
  assert.deepEqual(speech.previews('b1').previews, [], 'after choosing, the previews disappear')
  assert.equal(fetch.calls.filter((call) => call.url.endsWith('/user/subscription')).length, 2, 'the slot is checked before spending credit and before saving')
})

test('create with no slot in the account: refuses before spending credit, explaining the library path', async () => {
  const { speech, fetch } = newVoicesWith({ slots: { voice_slots_used: 30, voice_limit: 30 } })
  await assert.rejects(speech.design('b1', { descricao: 'Native Brazilian Portuguese. Male, 40. Deep voice.' }), /não tem vaga para voz nova \(30 de 30 em uso\).*biblioteca, que não ocupa vaga/)
  assert.equal(fetch.calls.some((call) => call.url.endsWith('/text-to-voice/design')), false)
})

test('bot_voice: search with a price warning, adopt, create previews and keep the chosen one, as text for the bot', async () => {
  const { speech, table } = newVoicesWith()
  const { shared } = { shared: { roster: { get: (id) => table.get(id), bySession: (sessionId) => [...table.values()].find((bot) => bot.sessionId === sessionId) } } }
  const tool = botVoice({ roster: shared.roster, speech })
  const exec = { agent: { id: 's1' } }
  const found = await tool.execute({ buscar: 'narradora', genero: 'feminina' }, exec)
  assert.match(found, /^Vozes da biblioteca da ElevenLabs em "pt"/)
  assert.match(found, /- Clara \(id lib1\): female, young, brazilian, calm, narrative_story/)
  assert.match(found, /- Premium \(id lib2\): male; custa 2x por caractere/)
  assert.match(found, /- MF4 \(id mf4\); já está na conta/)
  assert.match(await tool.execute({ adotar: 'lib2' }, exec), /Voz trocada pela da biblioteca: Premium\. Ela custa 2x por caractere\./)
  assert.match(await tool.execute({ criar: 'Native Brazilian Portuguese. Female, 30. Calm narrator.' }, exec), /^3 prévias prontas \(8 s, 9 s, 10 s\)\. O usuário ouve nos ajustes deste bot/)
  assert.match(await tool.execute({ previa: 1, nome: 'Narradora calma' }, exec), /Voz criada e salva na conta: Narradora calma\./)
})

test("bot_voice in a work conversation: at another bot's request it also adopts, creates and keeps a voice (the person's decision)", async () => {
  const { speech, table } = newVoicesWith()
  const roster = { get: (id) => table.get(id), bySession: (sessionId) => [...table.values()].find((bot) => bot.sessionId === sessionId), isWork: () => true }
  const tool = botVoice({ roster, speech })
  const exec = { agent: { id: 's1' } }
  assert.match(await tool.execute({ buscar: 'narradora' }, exec), /^Vozes da biblioteca/)
  assert.match(await tool.execute({ adotar: 'lib2' }, exec), /Voz trocada pela da biblioteca: Premium\./)
  // Nobody hears the previews there: keep one only when the request names it, never blind.
  const created = await tool.execute({ criar: 'Native Brazilian Portuguese. Female, 30. Calm narrator.' }, exec)
  assert.match(created, /^3 prévias prontas/)
  assert.match(created, /Ninguém ouve as prévias nesta conversa: diga a quem pediu .* Use previa só se o pedido já trouxer o número escolhido\./)
  assert.doesNotMatch(created, /depois, use previa com o número/)
  assert.match(await tool.execute({ previa: 1, nome: 'Narradora calma' }, exec), /Voz criada e salva na conta: Narradora calma\./, 'with a number the request names')
  assert.match(await tool.execute({ velocidade: 1.2 }, exec), /^Voz trocada: .*velocidade 1,2x/)
})
