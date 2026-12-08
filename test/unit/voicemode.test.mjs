// Voice mode, host part: the mode's instructions, turning it on and off without touching the model,
// the single-use tokens for the screen, turning off by itself and recovery on startup.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelService } from '../../src/host/model.js'
import { parseBot } from '../../src/host/storage.js'
import { voiceEntries } from '../../src/host/voice.js'
import { DELIVERY } from '../../src/host/delivery.js'
import { RECENT_MARKS, RECENT_REPLIES, createVoiceMode, marksOf, turnLine, voicePrompt } from '../../src/host/voicemode.js'

const TAGS = DELIVERY['audio-tags']

const ELEVEN = { provider: 'elevenlabs', id: 'thais', name: 'Thais', speed: 1.25, language: '' }

function fakeShared({ voice = ELEVEN, voiceMode = null, lower = async () => true } = {}) {
  const table = new Map([['b1', { id: 'b1', name: 'Ana', sessionId: 's1', model: null, voice, voiceMode }]])
  const calls = { lowered: [], restored: [] }
  const shared = {
    roster: {
      get: (id) => table.get(id),
      list: () => [...table.values()],
      bySession: (sessionId) => [...table.values()].find((bot) => bot.sessionId === sessionId),
      async setVoiceMode(id, mode) {
        table.set(id, { ...table.get(id), voiceMode: mode })
        return table.get(id)
      },
    },
    speech: { ensure: async (bot) => bot.voice },
    model: {
      lowestEffort: async (bot) => (calls.lowered.push(bot.id), lower(bot)),
      restoreEffort: async (bot) => void calls.restored.push(bot.id),
    },
  }
  return { shared, table, calls }
}

function fakeTimers() {
  const pending = new Map()
  let seq = 0
  return {
    setTimer: (fn, ms) => (pending.set(++seq, { fn, ms }), seq),
    clearTimer: (id) => pending.delete(id),
    fire() {
      const all = [...pending.values()]
      pending.clear()
      all.forEach(({ fn }) => fn())
    },
    pending,
  }
}

function modeWith({ keys = { ELEVENLABS_API_KEY: 'sk_teste' }, config = {}, shared, tokenStatus = 200, openCopy, closeCopy } = {}) {
  const requests = []
  const timers = fakeTimers()
  const warnings = []
  const mode = createVoiceMode({
    entries: voiceEntries(config),
    resolveKey: async (name) => keys[name] ?? '',
    shared,
    conversation: config.voice?.conversation === true,
    openCopy,
    closeCopy,
    language: config.voice?.language ?? '',
    keyterms: config.voice?.keyterms ?? [],
    delivery: config.voice?.delivery ?? {},
    warn: (message) => warnings.push(message),
    fetchImpl: async (url, init) => {
      requests.push({ url, init })
      return { ok: tokenStatus < 400, status: tokenStatus, json: async () => (tokenStatus < 400 ? { token: `tok-${requests.length}` } : { detail: { message: 'invalid_api_key' } }) }
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  return { mode, requests, timers, warnings }
}

test('mode instructions: speak first, background work, no Markdown; tags only with a voice that understands them', () => {
  const withTags = voicePrompt({ capability: TAGS })
  assert.match(withTags, /^Você está numa conversa por voz, ao vivo\./)
  assert.match(withTags, /Fale primeiro, sempre\./)
  assert.match(withTags, /run_in_background/)
  assert.match(withTags, /marcações em inglês entre colchetes/)
  assert.match(withTags, /Abra cada fala com a entrega em que ela começa\. A marca vale até a próxima/, 'the mark carries forward; it opens the speech and comes again where the delivery shifts')
  assert.equal((withTags.match(/reticências/g) ?? []).length, 1, 'punctuation is said once, by the delivery direction')
  assert.doesNotMatch(withTags, /no máximo uma por frase/)
  assert.doesNotMatch(voicePrompt({ capability: null }), /colchetes/)
  assert.match(voicePrompt({ capability: null }), /Use reticências e travessões para pausas/, 'a voice with no marks still gets the punctuation rule')
  assert.match(voicePrompt({ capability: null }), /Fale primeiro, sempre\./, 'without tags, the mode rules stay')
  assert.match(voicePrompt({ capability: null }), /chega pelo reconhecimento de fala e às vezes vem trocado\. Se uma palavra ou frase não fizer sentido na conversa, pergunte o que ela quis dizer/, 'a misheard word is asked about, not built upon')
})

test('delivery direction: the user vocabulary and the intensity go into the prompt of the conversation that is on', async () => {
  const { shared } = fakeShared()
  const { mode } = modeWith({ shared, config: { voice: { delivery: { intensity: 'rich', extra: { timidez: '[timid, hesitant]' } } } } })
  await mode.start('s1')
  const instructions = mode.contextFor('s1')
  assert.match(instructions, /cada oração que muda de tom/)
  assert.match(instructions, /timidez → \[timid, hesitant\]/)
})

test('voice.delivery.off removes the delivery direction and keeps the mode rules', async () => {
  const { shared } = fakeShared()
  const { mode } = modeWith({ shared, config: { voice: { delivery: { off: true } } } })
  await mode.start('s1')
  const instructions = mode.contextFor('s1')
  assert.doesNotMatch(instructions, /colchetes/)
  assert.match(instructions, /Fale primeiro, sempre\./)
})

test('turning on: marks the roster and the instructions come in, without touching the model or the reasoning; turning off removes everything', async () => {
  const { shared, table, calls } = fakeShared()
  const { mode } = modeWith({ shared })
  assert.equal(mode.contextFor('s1'), '')
  const started = await mode.start('s1')
  assert.deepEqual(started.voice, { id: 'thais', name: 'Thais', speed: 1.25 })
  assert.equal(started.tags, true)
  assert.equal(started.provider.id, 'elevenlabs')
  assert.deepEqual(calls.lowered, [], 'changing the reasoning mid-conversation broke tool calls on Nemotron')
  assert.equal(table.get('b1').voiceMode.lowered, false)
  assert.match(mode.contextFor('s1'), /marcações em inglês entre colchetes/)
  await mode.start('s1')
  await mode.stop('s1')
  assert.deepEqual(calls.restored, [])
  assert.equal(table.get('b1').voiceMode, null)
  assert.equal(mode.contextFor('s1'), '')
})

test('turning on for a bot that 0.0.8 left with lowered reasoning restores the reasoning first', async () => {
  const { shared, table, calls } = fakeShared({ voiceMode: { since: '2026-11-01T22:01:41.000Z', lowered: true } })
  const { mode } = modeWith({ shared })
  await mode.start('s1')
  assert.deepEqual(calls.restored, ['b1'])
  assert.equal(table.get('b1').voiceMode.lowered, false)
})

test('tokens: one per connection, of the right kind; listening carries the model, the format, 1.2 s of silence, the background filter and the keywords', async () => {
  const { shared } = fakeShared()
  const { mode, requests } = modeWith({ shared, config: { voice: { language: 'pt', keyterms: ['Marina', 'Ana', 'um termo comprido demais pra caber'] } } })
  await assert.rejects(mode.token('s1', 'fala'), /não está ligado/)
  await mode.start('s1')
  await assert.rejects(mode.token('s1', 'video'), /"fala" ou de "escuta"/)
  const speak = await mode.token('s1', 'fala')
  assert.equal(requests[0].url, 'https://api.elevenlabs.io/v1/single-use-token/ttd_websocket')
  assert.equal(requests[0].init.headers['xi-api-key'], 'sk_teste')
  const speakUrl = new URL(speak.url)
  assert.equal(`${speakUrl.origin}${speakUrl.pathname}`, 'wss://api.elevenlabs.io/v1/text-to-dialogue/multi-stream-input')
  assert.deepEqual(Object.fromEntries(speakUrl.searchParams), { model_id: 'eleven_v4_turbo', output_format: 'mp3_44100_64', single_use_token: 'tok-1', language_code: 'pt' })
  assert.equal(speak.voice, 'thais')
  const listen = new URL((await mode.token('s1', 'escuta')).url)
  assert.equal(requests[1].url, 'https://api.elevenlabs.io/v1/single-use-token/realtime_scribe')
  assert.equal(`${listen.origin}${listen.pathname}`, 'wss://api.elevenlabs.io/v1/speech-to-text/realtime')
  assert.deepEqual(Object.fromEntries(listen.searchParams), {
    model_id: 'scribe_v2_realtime',
    token: 'tok-2',
    audio_format: 'pcm_16000',
    commit_strategy: 'vad',
    vad_silence_threshold_secs: '1.2',
    filter_background_audio: 'true',
    language_code: 'pt',
    keyterms: 'Marina',
  })
  // The bot names and the configuration ones, without repeats and without the ones too long (up to 20 letters).
  assert.deepEqual(listen.searchParams.getAll('keyterms'), ['Ana', 'Marina'])
})

test('keywords: a single word in the configuration counts as a list of one', async () => {
  const { keytermsOf } = await import('../../src/host/voice-providers.js')
  assert.deepEqual(keytermsOf('Marina'), ['Marina'])
  assert.deepEqual(keytermsOf(['  Ana ', 'Ana', '', null]), ['Ana'])
})

test('listening language: from the bot voice, then dictation, then the configuration and, finally, the one the provider marks on the voice', async () => {
  const languageOf = async (shared, config) => {
    const { mode } = modeWith({ shared, config })
    await mode.start('s1')
    return new URL((await mode.token('s1', 'escuta')).url).searchParams.get('language_code')
  }
  // A voice can come labeled "pt" in the ElevenLabs list: with nothing chosen, the voice label counts.
  const marked = fakeShared().shared
  marked.speech.voiceLanguage = async (voice) => (voice.id === 'thais' ? 'pt' : '')
  assert.equal(await languageOf(marked), 'pt', 'without a language, a short utterance can be transcribed in the wrong language')
  // Official dictation on "automatic" does not decide; with a language chosen, it counts before the label.
  marked.voice = { language: () => '' }
  assert.equal(await languageOf(marked), 'pt')
  marked.voice = { language: () => 'es' }
  assert.equal(await languageOf(marked), 'es')
  assert.equal(await languageOf(fakeShared({ voice: { ...ELEVEN, language: 'it' } }).shared), 'it', 'the language chosen for the bot voice comes first')
  assert.equal(await languageOf(fakeShared().shared, { voice: { language: 'fr' } }), 'fr')
  // With nothing, listening detects on its own; an odd label from the provider does not pass.
  assert.equal(await languageOf(fakeShared().shared), null)
  const odd = fakeShared().shared
  odd.speech.voiceLanguage = async () => 'pt&x=1'
  assert.equal(await languageOf(odd), null)
  // Every source goes through the same check: "pt-BR" becomes "pt", and a loose name is skipped.
  assert.equal(await languageOf(fakeShared({ voice: { ...ELEVEN, language: 'pt-BR' } }).shared), 'pt')
  const loose = fakeShared({ voice: { ...ELEVEN, language: 'português' } }).shared
  loose.voice = { language: () => { throw new Error('serviço saindo') } }
  assert.equal(await languageOf(loose, { voice: { language: 'es' } }), 'es', 'a dictation that fails does not take listening down')
})

test('the listening language is found on turning on: the token does not wait for the voice list', async () => {
  const { shared } = fakeShared()
  let lookups = 0
  shared.speech.voiceLanguage = async () => (lookups++, 'pt')
  const { mode } = modeWith({ shared })
  await mode.start('s1')
  await mode.token('s1', 'escuta')
  await mode.token('s1', 'escuta')
  assert.equal(lookups, 1)
})

test('a token refused by the provider comes back with the reason; with no key, the mode does not turn on', async () => {
  const failing = modeWith({ shared: fakeShared().shared, tokenStatus: 401 })
  await failing.mode.start('s1')
  await assert.rejects(failing.mode.token('s1', 'escuta'), /recusou o token de escuta: HTTP 401: invalid_api_key/)
  const keyless = modeWith({ shared: fakeShared().shared, keys: {} })
  await assert.rejects(keyless.mode.start('s1'), /Falta a chave ELEVENLABS_API_KEY/)
})

test('a voice from a service with no live conversation, and a conversation that is not a bot one, are refused', async () => {
  const { shared } = fakeShared({ voice: { provider: 'openai', id: 'marin', name: 'marin', speed: 1, language: '' } })
  const { mode } = modeWith({ shared, keys: { OPENAI_API_KEY: 'sk-proj-x', ELEVENLABS_API_KEY: 'sk_teste' } })
  await assert.rejects(mode.start('s1'), /ainda não faz conversa ao vivo/)
  await assert.rejects(mode.start('outra'), /conversa atual de um bot/)
})

test('with no signal from the screen, the mode turns itself off; renewing postpones it', async () => {
  const { shared, table, calls } = fakeShared()
  const { mode, timers } = modeWith({ shared })
  await mode.start('s1')
  assert.equal(timers.pending.size, 1)
  assert.deepEqual(mode.renew('s1'), { on: true })
  assert.equal(timers.pending.size, 1, 'renewing replaces the timer, without accumulating')
  timers.fire()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(mode.isOn('s1'), false)
  assert.equal(table.get('b1').voiceMode, null)
  assert.deepEqual(calls.restored, [], 'the reasoning was not lowered, so there is nothing to restore')
  assert.deepEqual(mode.renew('s1'), { on: false })
})

test('on startup, a mode left on (the app closed midway) is undone', async () => {
  const { shared, table, calls } = fakeShared({ voiceMode: { since: '2026-11-01T20:00:00.000Z', lowered: true } })
  const { mode } = modeWith({ shared })
  await mode.recover()
  assert.deepEqual(calls.restored, ['b1'])
  assert.equal(table.get('b1').voiceMode, null)
})

test('roster: the voice mode mark is stored or becomes null when broken', () => {
  assert.deepEqual(parseBot({ id: 'b1', name: 'Ana', voiceMode: { since: '2026-11-01T20:00:00Z', lowered: true } }).voiceMode, { since: '2026-11-01T20:00:00Z', lowered: true })
  assert.equal(parseBot({ id: 'b1', name: 'Ana', voiceMode: { lowered: true } }).voiceMode, null)
})

test('reasoning lowered by 0.0.8: goes back to the bot reasoning (or the default, which it now follows)', async () => {
  const selected = []
  const pinned = []
  const ctx = {
    agentDefaultModel: { currentSelection: () => ({ provider: 'nvidia', model: 'padrao', reasoningEffort: 'high' }), saveSelection: async () => {} },
    sessionController: { selectModel: async (request) => (selected.push(request), { selected: request }) },
  }
  const service = createModelService(ctx, () => {}, { onPinned: (bot) => pinned.push(bot.id) })
  assert.equal(service.lowestEffort, undefined, 'voice mode no longer lowers the reasoning')
  await service.restoreEffort({ id: 'b1', sessionId: 's1', model: null })
  assert.deepEqual(selected.at(-1), { sessionId: 's1', provider: 'nvidia', model: 'padrao', reasoningEffort: 'high' })
  assert.deepEqual(pinned, ['b1'], 'with no model of its own, the conversation is pinned to the default and now follows it')
  await service.restoreEffort({ id: 'b4', sessionId: 's4', model: { provider: 'x', model: 'm', reasoningEffort: 'medium' } })
  assert.deepEqual(selected.at(-1), { sessionId: 's4', provider: 'x', model: 'm', reasoningEffort: 'medium' })
  assert.deepEqual(pinned, ['b1'])
})

test('the mode instructions go in the system prompt, at the end, and only in bot conversations with the mode on', async () => {
  const { apply } = await import('../../src/host/voicemode.js')
  const registered = []
  const { shared } = fakeShared()
  const listeners = []
  const ctx = {
    systemPrompt: { section: (entry) => registered.push(['section', entry]), context: (entry) => registered.push(['context', entry]) },
    on: (name, listener) => (listeners.push([name, listener]), () => {}),
  }
  shared.scopes = { use: (register) => (register({ id: 's1', ctx }), () => {}) }
  const effects = []
  const config = { voice: { delivery: { intensity: 'rich', extra: { timidez: '[timid, hesitant]' } } } }
  apply({ credentials: { resolve: async () => ({ value: 'sk_teste' }) }, effect: (run) => effects.push(run()) }, config, shared)
  // The direction is a section (as a fixed context, the rule went in once and lost force); the line of the
  // turn is a context, new on every voice turn.
  assert.deepEqual(registered.map(([kind, entry]) => [kind, entry.name, entry.order]), [['section', 'open-bots:modo-voz', 10300], ['context', 'open-bots:modo-voz-turno', 330]])
  const [[, section], [, turn]] = registered
  assert.equal(section.text(), '')
  assert.equal(turn.text(), '')
  await shared.voiceMode.start('s1')
  assert.match(section.text(), /^Você está numa conversa por voz, ao vivo\./)
  assert.match(section.text(), /timidez → \[timid, hesitant\]/, 'the configuration path reaches the prompt')
  assert.match(section.text(), /cada oração que muda de tom/, 'the configuration intensity too')
  assert.equal(turn.text(), 'Modo voz, fala 1: esta resposta será falada. Abra com a entrega que ela pede.')
  // The bot's replies reach the line through the conversation's events; another conversation's do not.
  const [[eventName, onEvent]] = listeners
  assert.equal(eventName, 'session/event')
  const reply = (sessionId, text) => onEvent({ id: sessionId }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
  reply('s1', '[Warm, a little amused] Oi! [pause] Tudo certo.')
  reply('outra', '[shouts] Nada a ver.')
  onEvent({ id: 's1' }, { type: 'user/message', data: { message: { content: [{ type: 'text', text: '[x] oi' }] } } })
  const second = turn.text()
  assert.equal(second, 'Modo voz, fala 2: esta resposta será falada. Abra com a entrega que ela pede. Suas últimas marcas foram [warm, a little amused] e [pause]; se o momento mudou, a voz muda também.')
  reply('s1', '[warm, a little amused] De novo assim.')
  assert.notEqual(turn.text(), second, 'the line changes on every turn, even when the marks repeat, so the Harness sends it again')
  await shared.voiceMode.stop('s1')
  assert.equal(section.text(), '')
  assert.equal(turn.text(), '')
  for (const dispose of effects) await dispose()
})

const VOICE_ON = { voice: { conversation: true } }

test('voice conversation: the call runs in a copy of the chat; the instructions, the line of each turn and the replies are the copy\'s, and the chat carries no voice rule', async () => {
  const { shared, table } = fakeShared()
  const opened = []
  const closed = []
  const { mode, timers } = modeWith({ shared, config: VOICE_ON, openCopy: async (bot) => (opened.push(bot.id), 'voz-1'), closeCopy: async (id) => void closed.push(id) })
  const started = await mode.start('s1')
  assert.equal(started.conversa, 'voz-1', 'the screen is told where to speak and listen')
  assert.deepEqual(opened, ['b1'])
  assert.equal(table.get('b1').voiceMode.conversa, 'voz-1', 'kept in the roster, so a restart can retire it')
  assert.equal(mode.contextFor('s1'), '', 'the chat is not in voice mode: nothing changes in it')
  assert.match(mode.contextFor('voz-1'), /^Você está numa conversa por voz, ao vivo\./)
  assert.equal(mode.turnFor('s1'), '')
  assert.match(mode.turnFor('voz-1'), /^Modo voz, fala 1:/)
  mode.heardReply('s1', '[excited] Digitado no chat durante a chamada.')
  mode.heardReply('voz-1', '[warm] Oi!')
  assert.match(mode.turnFor('voz-1'), /^Modo voz, fala 2: .*foram \[warm\];/, 'only what was spoken in the call counts')
  // The token, the renewal and turning off are asked by the chat's id, as before.
  assert.deepEqual(mode.renew('s1'), { on: true })
  await mode.token('s1', 'fala')
  assert.equal((await mode.start('s1')).conversa, 'voz-1', 'turning on again in the same call keeps the same copy')
  assert.deepEqual(opened, ['b1'])
  await mode.stop('s1')
  assert.deepEqual(closed, ['voz-1'], 'the copy is retired with the call')
  assert.equal(mode.contextFor('voz-1'), '')
  assert.equal(table.get('b1').voiceMode, null)
  // Left idle, the mode turns itself off and retires the copy too.
  await mode.start('s1')
  timers.fire()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(closed, ['voz-1', 'voz-1'])
})

test('voice conversation: off by default; and when the copy cannot be made the call runs in the chat, as before, with a warning', async () => {
  const off = fakeShared()
  const never = modeWith({ shared: off.shared, openCopy: async () => assert.fail('the setting is off') })
  const plain = await never.mode.start('s1')
  assert.equal(plain.conversa, undefined)
  assert.match(never.mode.contextFor('s1'), /^Você está numa conversa por voz/)
  const { shared, table } = fakeShared()
  const { mode, warnings } = modeWith({ shared, config: VOICE_ON, openCopy: async () => { throw new Error('fork indisponível') } })
  const started = await mode.start('s1')
  assert.equal(started.on, true)
  assert.equal(started.conversa, undefined)
  assert.match(mode.contextFor('s1'), /^Você está numa conversa por voz/, 'the chat itself is the call')
  assert.equal(table.get('b1').voiceMode.conversa, undefined)
  assert.match(warnings.join('\n'), /a conversa de voz de Ana não abriu, e a chamada segue na conversa dele: fork indisponível/)
})

test('voice conversation: a copy left by a call that never ended (the app closed) is retired at startup and before a new call', async () => {
  const left = { since: '2026-12-08T03:00:00.000Z', lowered: false, conversa: 'voz-velha' }
  const first = fakeShared({ voiceMode: left })
  const closedAtStart = []
  const recovering = modeWith({ shared: first.shared, config: VOICE_ON, closeCopy: async (id) => void closedAtStart.push(id) })
  await recovering.mode.recover()
  assert.deepEqual(closedAtStart, ['voz-velha'])
  assert.equal(first.table.get('b1').voiceMode, null)
  const second = fakeShared({ voiceMode: left })
  const closed = []
  const { mode, warnings } = modeWith({ shared: second.shared, config: VOICE_ON, openCopy: async () => 'voz-nova', closeCopy: async (id) => { closed.push(id); throw new Error('já arquivada') } })
  assert.equal((await mode.start('s1')).conversa, 'voz-nova')
  assert.deepEqual(closed, ['voz-velha'])
  assert.match(warnings.join('\n'), /a conversa de voz de Ana não foi encerrada: já arquivada/, 'a retirement that fails never keeps the call from starting')
})

test('the bot record keeps the voice conversation of the call, and only as a short text', () => {
  const base = { id: 'b000000000001', name: 'Ana', createdAt: '2026-12-08T00:00:00.000Z' }
  assert.deepEqual(parseBot({ ...base, voiceMode: { since: '2026-12-08T03:00:00.000Z', lowered: false, conversa: 'voz-1' } }).voiceMode, { since: '2026-12-08T03:00:00.000Z', lowered: false, conversa: 'voz-1' })
  assert.deepEqual(parseBot({ ...base, voiceMode: { since: '2026-12-08T03:00:00.000Z', conversa: 42 } }).voiceMode, { since: '2026-12-08T03:00:00.000Z', lowered: false })
})

test('marksOf: each mark once, lower case, with the shape the speech cleaner uses', () => {
  assert.deepEqual(marksOf('[Warm] Oi. [warm] De novo. [pause] Tá. [Sem acento é] [low,  steady voice] fim'), ['[warm]', '[pause]', '[low, steady voice]'])
  assert.deepEqual(marksOf('Sem marca nenhuma.'), [])
  assert.deepEqual(marksOf(undefined), [])
})

test('turnLine: the first reply, replies with marks, replies without, and at most RECENT_MARKS named', () => {
  assert.equal(turnLine(), 'Modo voz, fala 1: esta resposta será falada. Abra com a entrega que ela pede.')
  assert.equal(turnLine([[], []], 3), 'Modo voz, fala 3: esta resposta será falada. Abra com a entrega que ela pede. Suas últimas falas saíram sem marca.')
  assert.match(turnLine([['[sighs]']], 2), /Suas últimas marcas foram \[sighs\]; se o momento mudou/)
  assert.match(turnLine([['[a]', '[b]'], ['[b]', '[c]']], 3), /foram \[a\], \[b\] e \[c\];/, 'each mark once, in order')
  const many = turnLine([['[a]', '[b]', '[c]'], ['[d]', '[e]', '[f]'], ['[g]', '[h]']], 4)
  assert.equal((many.match(/\[/g) ?? []).length, RECENT_MARKS, 'the newest ones')
  assert.match(many, /\[h\]/)
  assert.doesNotMatch(many, /\[a\]/)
  // A mark from an old reply used again in the newest one is kept: it is the repetition the line exists to show.
  const repeated = turnLine([['[a]', '[b]', '[c]'], ['[d]', '[e]', '[f]'], ['[g]', '[a]']], 4)
  assert.match(repeated, /\[a\]/)
  assert.match(repeated, /foram \[c\], \[d\], \[e\], \[f\], \[g\] e \[a\];/, 'each mark at its newest use')
})

test('the line of the turn: only with the mode on and a voice that takes marks; it counts only replies spoken with the mode on', async () => {
  const { shared } = fakeShared()
  const { mode } = modeWith({ shared })
  assert.equal(mode.turnFor('s1'), '')
  mode.heardReply('s1', '[excited] Antes do modo.')
  await mode.start('s1')
  assert.equal(mode.turnFor('s1'), 'Modo voz, fala 1: esta resposta será falada. Abra com a entrega que ela pede.', 'a reply before the mode does not count')
  mode.heardReply('s1', '   ')
  assert.match(mode.turnFor('s1'), /fala 1:/, 'a reply with no text (only a tool call) is not a spoken reply')
  for (const text of ['[one] a', '[two] b', '[three] c', 'sem marca']) mode.heardReply('s1', text)
  assert.match(mode.turnFor('s1'), /^Modo voz, fala 5: .* Suas últimas marcas foram \[two\] e \[three\];/, `only the last ${RECENT_REPLIES} replies`)
  await mode.start('s1')
  assert.match(mode.turnFor('s1'), /fala 5:/, 'turning on again in the same call keeps the count')
  await mode.stop('s1')
  assert.equal(mode.turnFor('s1'), '')
  mode.heardReply('s1', '[after] off')
  await mode.start('s1')
  assert.equal(mode.turnFor('s1'), 'Modo voz, fala 1: esta resposta será falada. Abra com a entrega que ela pede.', 'a new call starts over')
})

test('the line of the turn is empty with voice.delivery.off or with a voice that takes no marks', async () => {
  const off = modeWith({ shared: fakeShared().shared, config: { voice: { delivery: { off: true } } } })
  await off.mode.start('s1')
  assert.equal(off.mode.turnFor('s1'), '')
  const { shared, table } = fakeShared()
  const { mode } = modeWith({ shared })
  await mode.start('s1')
  table.set('b1', { ...table.get('b1'), voice: { ...ELEVEN, provider: 'sem-marcas' } })
  assert.equal(mode.turnFor('s1'), '', 'a voice from a provider with no live marks gets no line')
})
