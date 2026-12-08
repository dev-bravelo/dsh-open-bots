// Voice mode, host part: the mode's instructions, turning it on and off without touching the model,
// the single-use tokens for the screen, turning off by itself and recovery on startup.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createModelService } from '../../src/host/model.js'
import { parseBot } from '../../src/host/storage.js'
import { voiceEntries } from '../../src/host/voice.js'
import { DELIVERY } from '../../src/host/delivery.js'
import { VOICE_HEADER, VOICE_RESULT_HEADER, lastAsker } from '../../src/host/said.js'
import { botMainSend, spokeThisTurn, withoutWorkTools } from '../../src/host/tools.js'
import { RECORD_HEADER } from '../../src/host/outside.js'
import { CALL_RECORD_CHARS, CALL_RECORD_LINES, HANDOVER_LIMIT, HANDOVER_LINES, RECENT_MARKS, RECENT_REPLIES, callLines, callRecord, conclusionsOf, createVoiceMode, finishedJobs, marksOf, turnLine, voicePrompt } from '../../src/host/voicemode.js'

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

function modeWith({ keys = { ELEVENLABS_API_KEY: 'sk_teste' }, config = {}, shared, tokenStatus = 200, openCopy, closeCopy, toChat, toVoice, readCall, approvalGraceMs } = {}) {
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
    toChat,
    toVoice,
    readCall,
    ...(approvalGraceMs === undefined ? {} : { approvalGraceMs }),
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

const personLine = (text, source = { kind: 'user' }) => ({ type: 'user/message', data: { message: { content: [{ type: 'text', text }], source } } })
const botLine = (text) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })

test('voice conversation: the work rules are to talk here and hand work over; the ordinary mode keeps its background rules', () => {
  const inCall = voicePrompt({ capability: TAGS, conversation: true })
  assert.match(inCall, /O que é conversa você responde aqui, na hora/)
  assert.match(inCall, /vai para a sua conversa principal, com bot_main_send/)
  assert.match(inCall, /diga ao usuário numa frase curta, do seu jeito, que já está mandando/, 'always said, in the bot\'s own words: no fixed phrase')
  assert.match(inCall, /não espere nem fique conferindo\. Siga a conversa: puxe outro assunto/)
  assert.match(inCall, /Fale primeiro, sempre\./)
  assert.doesNotMatch(inCall, /run_in_background|subagente/, 'the work is not done in the call')
  const plain = voicePrompt({ capability: TAGS })
  assert.match(plain, /run_in_background/)
  assert.doesNotMatch(plain, /bot_main_send/)
})

test('hand-over: the job goes to the chat at once, numbered, as the person\'s request, with the call\'s last lines and not the chat\'s', async () => {
  const { shared } = fakeShared()
  const sent = []
  const { mode } = modeWith({ shared, config: VOICE_ON, openCopy: async () => ({ sessionId: 'voz-1', baseline: 2 }), toChat: async (bot, text, voiceId) => void sent.push({ bot: bot.id, text, voiceId }) })
  await assert.rejects(mode.handOver('voz-1', 'x'), /só funciona numa conversa de voz/, 'no call yet')
  await mode.start('s1')
  assert.match(mode.contextFor('voz-1'), /bot_main_send/)
  const events = [
    personLine('fala antiga do chat'),
    botLine('resposta antiga do chat'),
    personLine('Soma os gastos de novembro pra mim.'),
    personLine('contexto do Harness', { kind: 'runtime-context' }),
    botLine('[warm, a little amused] Já tô levando isso pra minha mesa.'),
  ]
  assert.deepEqual(await mode.handOver('voz-1', '  Somar os gastos de novembro da planilha e dizer o total.  ', events), { number: 1, bot: 'Ana' })
  assert.deepEqual([sent[0].bot, sent[0].voiceId], ['b1', 'voz-1'])
  const text = sent[0].text
  assert.match(text, VOICE_HEADER)
  assert.match(text, /trabalho de voz #1/)
  assert.match(text, /O pedido, como você o escreveu na chamada:\nSomar os gastos de novembro da planilha e dizer o total\./)
  assert.match(text, /Usuário: Soma os gastos de novembro pra mim\.\nVocê: Já tô levando isso pra minha mesa\./, 'the call\'s lines, the bot\'s without its marks')
  assert.doesNotMatch(text, /fala antiga do chat|contexto do Harness/, 'what the copy was born with is already in the chat; the Harness blocks are not lines')
  assert.match(text, /Termine com um parágrafo que comece com "Conclusão para a voz:"/)
  // In the chat, the turn it opens was asked by the person, not by a bot.
  assert.deepEqual(lastAsker([personLine(text, { kind: 'agent-message', form: 'relay' })], {}), { by: 'person' })
  assert.equal((await mode.handOver('voz-1', 'Outro trabalho.', events)).number, 2)
  assert.deepEqual(mode.jobsOf('s1').map((job) => [job.number, job.request, job.state]), [[1, 'Somar os gastos de novembro da planilha e dizer o total.', 'andamento'], [2, 'Outro trabalho.', 'andamento']])
  assert.equal(mode.jobsOf('voz-1').length, 2)
  await assert.rejects(mode.handOver('voz-1', '   '), /Escreva o pedido completo/)
  await assert.rejects(mode.handOver('voz-1', 'x'.repeat(HANDOVER_LIMIT + 1)), /passa de 8000 caracteres/)
  await assert.rejects(mode.handOver('s1', 'x'), /só funciona numa conversa de voz/, 'the chat itself hands nothing over')
  // Renewing the call keeps its jobs; turning it off ends them with it.
  mode.renew('s1')
  assert.equal(mode.jobsOf('s1').length, 2)
  await mode.stop('s1')
  assert.deepEqual(mode.jobsOf('s1'), [])
})

test('hand-over: a job the chat did not get is not counted, and the bot is told to say so', async () => {
  const { shared } = fakeShared()
  let fail = true
  const { mode } = modeWith({ shared, config: VOICE_ON, openCopy: async () => 'voz-1', toChat: async () => { if (fail) throw new Error('conversa fechada') } })
  await mode.start('s1')
  await assert.rejects(mode.handOver('voz-1', 'Somar os gastos.'), /O trabalho não chegou à sua conversa principal: conversa fechada\. Diga isso ao usuário/)
  assert.deepEqual(mode.jobsOf('s1'), [])
  // Two handed over together, the first of which does not arrive: the other stays, and no number is given twice.
  let calls = 0
  const { mode: both } = modeWith({ shared: fakeShared().shared, config: VOICE_ON, openCopy: async () => 'voz-3', toChat: async () => { if (++calls === 1) { await new Promise((resolve) => setTimeout(resolve, 5)); throw new Error('caiu') } } })
  await both.start('s1')
  const results = await Promise.allSettled([both.handOver('voz-3', 'Primeiro.'), both.handOver('voz-3', 'Segundo.')])
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'fulfilled'])
  assert.deepEqual(both.jobsOf('s1').map((job) => [job.number, job.request]), [[2, 'Segundo.']])
  assert.equal((await both.handOver('voz-3', 'Terceiro.')).number, 3)
  fail = false
  // With no way to hand over, the call keeps the ordinary work rules.
  const none = fakeShared()
  const bare = modeWith({ shared: none.shared, config: VOICE_ON, openCopy: async () => 'voz-2' })
  await bare.mode.start('s1')
  assert.doesNotMatch(bare.mode.contextFor('voz-2'), /bot_main_send/)
})

const relayed = (text) => personLine(text, { kind: 'agent-message', form: 'relay' })
const turnEnd = (kind = 'completed', error) => ({ type: 'turn/end', data: { reason: { kind, ...(error ? { error: { message: error } } : {}) } } })
/** A call in a voice conversation, with what went to the chat and what came back to the call. */
async function callWith({ mark = 0, toVoice } = {}) {
  const { shared } = fakeShared()
  const toChatTexts = []
  const news = []
  const rig = modeWith({
    shared,
    config: VOICE_ON,
    openCopy: async () => 'voz-1',
    toChat: async (_bot, text) => (toChatTexts.push(text), mark),
    toVoice: toVoice ?? (async (voiceId, text, bot) => void news.push({ voiceId, text, bot: bot.id })),
    approvalGraceMs: 0,
  })
  await rig.mode.start('s1')
  return { ...rig, toChatTexts, news }
}

test('result: when the chat turn that answered the job ends, its conclusion goes to the call at once; the news is owed until a voice turn ends well', async () => {
  const { mode, toChatTexts, news } = await callWith({ mark: 3 })
  await mode.handOver('voz-1', 'Somar os gastos de novembro.')
  const chat = [personLine('conversa antiga'), botLine('resposta antiga'), turnEnd(), relayed(toChatTexts[0])]
  // The job came in after the last step of a turn: that turn's end is not the job's.
  await mode.turnEnded('s1', chat, turnEnd())
  assert.deepEqual(news, [])
  assert.equal(mode.turnFor('voz-1').includes('ainda não ouviu'), false)
  chat.push(botLine('Abri a planilha e somei.\n\nConclusão para a voz: Deu mil e duzentos reais, e o maior gasto foi o mercado.\n\nDetalhes: linha a linha…'), turnEnd())
  await mode.turnEnded('s1', chat, chat.at(-1))
  assert.equal(news.length, 1)
  assert.deepEqual([news[0].voiceId, news[0].bot], ['voz-1', 'b1'])
  assert.match(news[0].text, VOICE_RESULT_HEADER)
  assert.match(news[0].text, /^Da sua conversa principal: o trabalho de voz #1 terminou\./)
  assert.match(news[0].text, /O que você tinha mandado para lá:\n#1: Somar os gastos de novembro\./)
  assert.match(news[0].text, /A conclusão, como você a escreveu lá:\nDeu mil e duzentos reais, e o maior gasto foi o mercado\.\n\nConte agora ao usuário/)
  assert.doesNotMatch(news[0].text, /Detalhes|linha a linha/, 'only the conclusion: the whole result stays written in the chat')
  assert.deepEqual(lastAsker([relayed(news[0].text)], {}), { by: 'person' })
  assert.deepEqual(mode.jobsOf('s1').map((job) => [job.number, job.state, job.outcome]), [[1, 'pronto', 'Deu mil e duzentos reais, e o maior gasto foi o mercado.']])
  await mode.turnEnded('s1', chat, chat.at(-1))
  assert.equal(news.length, 1, 'told once')
  // Until the call tells it, the line of each turn carries it.
  assert.match(mode.turnFor('voz-1'), /Notícia da sua conversa principal que o usuário ainda não ouviu \(trabalho de voz #1\): abra esta fala com ela, em uma frase, e depois siga\. Deu mil e duzentos reais/)
  const voice = [{ type: 'turn/start' }, relayed(news[0].text), botLine('[bright] Ah, aquilo da')]
  await mode.turnEnded('voz-1', [...voice, turnEnd('aborted')], turnEnd('aborted'))
  assert.match(mode.turnFor('voz-1'), /ainda não ouviu/, 'cut by the person: still owed')
  await mode.turnEnded('voz-1', [{ type: 'turn/start' }, relayed('x'), turnEnd()], turnEnd())
  assert.match(mode.turnFor('voz-1'), /ainda não ouviu/, 'a turn with no word said tells nothing')
  await mode.turnEnded('voz-1', [...voice, turnEnd()], turnEnd())
  assert.doesNotMatch(mode.turnFor('voz-1'), /ainda não ouviu/)
  assert.equal(mode.turnFor('s1'), '', 'the chat carries nothing of this')
})

test('result: several jobs answered in one turn come back together and in order; a failure is an outcome too; a chat that wrote no conclusion gives the end of its reply', async () => {
  const { mode, toChatTexts, news } = await callWith()
  await mode.handOver('voz-1', 'Primeiro trabalho.')
  await mode.handOver('voz-1', 'Segundo trabalho.')
  const chat = [relayed(toChatTexts[0]), relayed(toChatTexts[1]), botLine('Feito.\n\nConclusão para a voz: O primeiro ficou pronto.'), botLine('Feito também.\n\nConclusão para a voz: O segundo ficou pronto.'), turnEnd()]
  await mode.turnEnded('s1', chat, chat.at(-1))
  assert.equal(news.length, 1, 'one piece of news')
  assert.match(news[0].text, /os trabalhos de voz #1 e #2 terminaram\./)
  assert.match(news[0].text, /As conclusões, como você as escreveu lá, em ordem:\nO primeiro ficou pronto\.\nO segundo ficou pronto\./)
  await mode.handOver('voz-1', 'Terceiro trabalho.')
  chat.push(relayed(toChatTexts[2]), turnEnd('error', 'limite de uso atingido'))
  await mode.turnEnded('s1', chat, chat.at(-1))
  assert.match(news[1].text, /^Da sua conversa principal: o trabalho de voz #3 não terminou: deu erro \(limite de uso atingido\)\./)
  assert.match(news[1].text, /sem inventar resultado, e pergunte se ele quer que você tente de novo/)
  assert.equal(mode.jobsOf('s1')[2].state, 'falhou')
  await mode.handOver('voz-1', 'Quarto trabalho.')
  chat.push(relayed(toChatTexts[3]), botLine('Somei e deu mil.'), turnEnd())
  await mode.turnEnded('s1', chat, chat.at(-1))
  assert.match(news[2].text, /Você não escreveu a conclusão lá; este é o fim da sua resposta:\nSomei e deu mil\./)
  await mode.handOver('voz-1', 'Quinto trabalho.')
  chat.push(relayed(toChatTexts[4]), turnEnd('aborted'))
  await mode.turnEnded('s1', chat, chat.at(-1))
  assert.match(news[3].text, /o trabalho de voz #5 não terminou: foi parado antes de terminar\./)
})

test('result: a job of an earlier call with the same number is not this one; a line typed by the person is not a job; a result that does not reach the call goes in the next line', async () => {
  const old = 'Da sua conversa por voz: a pedido do usuário, você trouxe um trabalho de lá para cá (trabalho de voz #1). Antigo.'
  const { mode, news } = await callWith({ mark: 3 })
  await mode.handOver('voz-1', 'Trabalho novo.')
  await mode.turnEnded('s1', [relayed(old), botLine('Conclusão para a voz: resultado antigo.'), turnEnd(), personLine(old), botLine('ok'), turnEnd()], turnEnd())
  assert.deepEqual(news, [], 'before the mark, or typed by the person')
  assert.equal(finishedJobs([personLine(old), botLine('ok')], [{ number: 1, mark: 0 }], turnEnd()), null)
  assert.deepEqual(conclusionsOf(['Nada aqui.', 'A.\n\nConclusão para a voz:  Uma.\n\nresto', `Conclusão para a voz: ${'x'.repeat(900)}`]).map((text) => text.length), [4, 600])
  const failing = await callWith({ toVoice: async () => { throw new Error('conversa fechada') } })
  await failing.mode.handOver('voz-1', 'Somar.')
  const chat = [relayed(failing.toChatTexts[0]), botLine('Conclusão para a voz: Deu mil.'), turnEnd()]
  await failing.mode.turnEnded('s1', chat, chat.at(-1))
  assert.match(failing.warnings.join('\n'), /o resultado do trabalho de voz não chegou à chamada agora e vai na próxima fala: conversa fechada/)
  assert.match(failing.mode.turnFor('voz-1'), /que o usuário ainda não ouviu \(trabalho de voz #1\).* Deu mil\./, 'the line of the turn carries the result itself')
  await failing.mode.turnEnded('voz-1', [{ type: 'turn/start' }, personLine('e aí?'), botLine('[bright] Ah, deu mil!'), turnEnd()], turnEnd())
  assert.doesNotMatch(failing.mode.turnFor('voz-1'), /ainda não ouviu/)
  // With no way back to the call, the jobs are still closed and nothing is owed.
  const { shared } = fakeShared()
  const bare = modeWith({ shared, config: VOICE_ON, openCopy: async () => 'voz-2', toChat: async () => 0 })
  await bare.mode.start('s1')
  await bare.mode.handOver('voz-2', 'Somar.')
  await bare.mode.turnEnded('s1', chat, chat.at(-1))
  assert.equal(bare.mode.jobsOf('s1')[0].state, 'pronto')
  assert.doesNotMatch(bare.mode.turnFor('voz-2'), /ainda não ouviu/)
})

test('the record of a call: when the call ends, what was said goes to the chat as a record, before the copy is retired; a call with nothing said leaves none', async () => {
  const { shared, table } = fakeShared()
  const order = []
  const records = []
  shared.outside = { add: async (record) => (order.push('record'), records.push(record), true) }
  let events = [personLine('do chat, antes da chamada'), botLine('resposta do chat'), personLine('Oi! Combinado: reunião na quinta às dez.'), botLine('[warm] Fechado, quinta às dez.'), relayed('Da sua conversa principal: o trabalho de voz #1 terminou.')]
  const rig = modeWith({ shared, config: VOICE_ON, openCopy: async () => ({ sessionId: 'voz-1', baseline: 2 }), closeCopy: async () => void order.push('retire'), toChat: async () => 0, readCall: async (id) => (assert.equal(id, 'voz-1'), events) })
  await rig.mode.start('s1')
  assert.equal(table.get('b1').voiceMode.base, 2, 'kept in the roster, so a restart can still tell the call apart from the chat')
  await rig.mode.handOver('voz-1', 'Marcar a reunião de quinta na agenda.')
  await rig.mode.stop('s1')
  assert.deepEqual(order, ['record', 'retire'], 'read before the copy goes')
  assert.deepEqual([records[0].bot, records[0].fluxo, records[0].chave, records[0].dados], ['b1', 'voz', 'voz:voz-1', { falas: 2, trabalhos: 1 }])
  const text = records[0].texto
  assert.ok(text.startsWith(RECORD_HEADER))
  assert.match(text, /Fluxo: chamada de voz entre você e o usuário, numa conversa de voz separada desta/)
  assert.match(text, /Trabalhos que você mandou de lá para cá:\n#1: Marcar a reunião de quinta na agenda\. \(ainda não tinha terminado quando a chamada acabou\)/)
  assert.match(text, /O que foi dito na chamada \(as suas falas, sem as marcas de voz\):\nUsuário: Oi! Combinado: reunião na quinta às dez\.\nVocê: Fechado, quinta às dez\./)
  assert.doesNotMatch(text, /do chat, antes da chamada|Da sua conversa principal/, 'not the history the copy was born with, nor the plugin\'s own messages')
  // Nothing said by the person: no record. A record that cannot be made never keeps the call from ending.
  events = [personLine('x'), botLine('y'), botLine('[warm] Oi?')]
  await rig.mode.start('s1')
  await rig.mode.stop('s1')
  assert.equal(records.length, 1)
  shared.outside = { add: async () => { throw new Error('disco cheio') } }
  events = [personLine('x'), botLine('y'), personLine('Oi')]
  await rig.mode.start('s1')
  assert.deepEqual(await rig.mode.stop('s1'), { on: false })
  assert.match(rig.warnings.join('\n'), /a chamada de voz de Ana não ficou registrada na conversa dele: disco cheio/)
  // A call the app closed on: recorded at startup from what the roster kept, then retired.
  const left = fakeShared({ voiceMode: { since: '2026-12-08T03:00:00.000Z', lowered: false, conversa: 'voz-velha', base: 2 } })
  const late = []
  left.shared.outside = { add: async (record) => void late.push(record.chave) }
  const closed = []
  const recovering = modeWith({ shared: left.shared, config: VOICE_ON, closeCopy: async (id) => void closed.push(id), readCall: async () => [personLine('x'), botLine('y'), personLine('Me lembra de ligar pro João.')] })
  await recovering.mode.recover()
  assert.deepEqual([late, closed], [['voz:voz-velha'], ['voz-velha']])
})

test('callRecord: the latest lines within the size, with how many came before', () => {
  assert.equal(callRecord({ header: 'H', lines: ['Você: Oi?'] }), '', 'the person said nothing')
  const lines = Array.from({ length: CALL_RECORD_LINES + 5 }, (_, n) => (n % 2 ? `Você: resposta ${n}` : `Usuário: fala ${n}`))
  const text = callRecord({ header: 'H', lines, startedAt: Date.parse('2026-12-08T03:00:00'), endedAt: Date.parse('2026-12-08T03:07:00') })
  assert.match(text, /Início 08\/12, 03:00, fim 08\/12, 03:07\./)
  assert.match(text, /antes destas houve mais 5\)/)
  assert.ok(!text.includes('Usuário: fala 0\n') && text.includes(`resposta ${CALL_RECORD_LINES + 3}`))
  const long = callRecord({ header: 'H', lines: Array.from({ length: 30 }, (_, n) => `Usuário: ${n} ${'x'.repeat(290)}`) })
  assert.ok(long.length < CALL_RECORD_CHARS + 800, 'the total is bounded')
})

test('approval: when the chat stops to ask for an approval during a job of the call, the call is told, once, and it stays owed until the person answers', async () => {
  const { mode, news } = await callWith()
  mode.approvalAsked('s1', { id: 'a0', toolName: 'pwsh' })
  await new Promise((resolve) => setTimeout(resolve, 2))
  assert.deepEqual(news, [], 'no job of the call is running: the approval is the chat\'s own business')
  await mode.handOver('voz-1', 'Rodar o relatório.')
  mode.approvalAsked('s1', { id: 'a1', toolName: 'pwsh' })
  mode.approvalAsked('s1', { id: 'a1', toolName: 'pwsh' })
  await new Promise((resolve) => setTimeout(resolve, 2))
  assert.equal(news.length, 1, 'once per request')
  assert.match(news[0].text, /^Da sua conversa principal: o trabalho de voz #1 parou esperando uma aprovação do usuário na tela \(para usar pwsh\)\. Enquanto ele não aprovar ou recusar lá, o trabalho não anda\./)
  assert.match(news[0].text, VOICE_RESULT_HEADER)
  assert.match(mode.turnFor('voz-1'), /ainda não ouviu \(trabalho de voz #1\).*parou esperando uma aprovação dele na tela/)
  mode.approvalDecided('s1', 'a1')
  assert.doesNotMatch(mode.turnFor('voz-1'), /ainda não ouviu/, 'answered: nothing to tell any more')
  assert.equal(mode.jobsOf('s1')[0].state, 'andamento', 'the job goes on and its result comes as always')
})

test('approval: the person who answers at once is not told anything', async () => {
  const { shared } = fakeShared()
  const news = []
  const { mode, timers } = modeWith({ shared, config: VOICE_ON, openCopy: async () => 'voz-1', toChat: async () => 0, toVoice: async (_id, text) => void news.push(text), approvalGraceMs: 5000 })
  await mode.start('s1')
  await mode.handOver('voz-1', 'Rodar o relatório.')
  const before = timers.pending.size
  mode.approvalAsked('s1', { id: 'a1', toolName: 'pwsh' })
  assert.equal(timers.pending.size, before + 1, 'waits a little first')
  mode.approvalDecided('s1', 'a1')
  assert.equal(timers.pending.size, before)
  assert.deepEqual(news, [])
  // Left unanswered, the notice goes out when the grace ends; ending the call drops one still waiting.
  mode.approvalAsked('s1', { id: 'a2', toolName: 'write' })
  const [graceId, grace] = [...timers.pending].find(([, timer]) => timer.ms === 5000)
  timers.pending.delete(graceId)
  grace.fn()
  await new Promise((resolve) => setTimeout(resolve, 2))
  assert.match(news[0], /para usar write/)
  mode.approvalAsked('s1', { id: 'a3', toolName: 'write' })
  await mode.stop('s1')
  assert.ok(![...timers.pending.values()].some((timer) => timer.ms === 5000))
})

test('callLines: only the latest lines of the call, each cut', () => {
  const events = Array.from({ length: HANDOVER_LINES + 3 }, (_, n) => personLine(`fala ${n + 1}`))
  const lines = callLines(events)
  assert.equal(lines.length, HANDOVER_LINES)
  assert.equal(lines.at(-1), `Usuário: fala ${HANDOVER_LINES + 3}`)
  assert.equal(callLines([botLine('x'.repeat(500))])[0].length, 'Você: '.length + 300)
  assert.deepEqual(callLines([botLine('[sighs]'), { type: 'tool/call' }]), [], 'a line with only a mark, or no line, is nothing')
})

test('bot_main_send: returns at once with the job\'s number; a hand-over with no word before it is told to the bot', async () => {
  const calls = []
  const shared = { voiceMode: { handOver: async (id, pedido, events) => (calls.push([id, pedido, events.length]), { number: 3, bot: 'Ana' }) } }
  const tool = botMainSend(shared)
  const spoke = [{ type: 'turn/start' }, personLine('Soma os gastos.'), botLine('[warm] Já tô mandando.')]
  const silent = [{ type: 'turn/start' }, botLine('Fala do turno anterior.'), { type: 'turn/end' }, { type: 'turn/start' }, personLine('Soma os gastos.')]
  assert.equal(spokeThisTurn(spoke), true)
  assert.equal(spokeThisTurn(silent), false, 'what it said in an earlier turn does not count')
  const exec = (events) => ({ agent: { id: 'voz-1', session: { snapshotEvents: () => events } } })
  const said = await tool.execute({ pedido: 'Somar os gastos.' }, exec(spoke))
  assert.match(said, /^Mandado para a sua conversa principal \(trabalho de voz #3\)\. Não espere nem confira: siga a conversa/)
  assert.doesNotMatch(said, /ainda não ouviu/)
  assert.match(await tool.execute({ pedido: 'Somar os gastos.' }, exec(silent)), /O usuário ainda não ouviu que você mandou: diga agora, numa frase curta e do seu jeito\./)
  assert.deepEqual(calls[0], ['voz-1', 'Somar os gastos.', 3])
  await assert.rejects(botMainSend({}).execute({ pedido: 'x' }, exec([])), /conversa por voz está indisponível/)
})

test("a voice conversation keeps none of the Harness's work tools: the global ones are denied, again when the list changes, and given back at the end", () => {
  // As in the real Harness (found on 2026-12-08): the conversation sees tools the global list does not have,
  // and one registered in the conversation itself cannot be hidden.
  let seen = ['write', 'pwsh', 'run_code', 'bot_main_send', 'bot_memory_write', 'local']
  const listeners = []
  const ctx = { tools: { definitions: () => [{ name: 'web_search' }] }, on: (event, fn) => (listeners.push([event, fn]), () => listeners.splice(0)) }
  const log = []
  let guard
  const agent = {
    ctx: {
      tools: {
        definitions: (scope) => (assert.equal(scope, agent), seen.map((name) => ({ name }))),
        restrict: ({ deny }) => {
          if (deny[0] === 'local') throw new Error('scope-local')
          log.push(`hide ${deny.join(',')}`)
          // The real service announces a change when a restriction goes in: no name is hidden twice for it.
          listeners[0]?.[1]()
          return () => void log.push(`show ${deny.join(',')}`)
        },
        guard: (fn) => ((guard = fn), () => void log.push('guard off')),
      },
    },
  }
  const keep = new Set(['bot_main_send', 'bot_memory_write'])
  const undo = withoutWorkTools(ctx, agent, { keep })
  assert.deepEqual(log, ['hide write', 'hide pwsh', 'hide web_search'], "one by one: the bot's own, the reserved name and what cannot be hidden are left")
  // The guard is the layer that holds: whatever is not the bot's own is refused, with what to do instead.
  assert.equal(guard({ name: 'bot_main_send' }), undefined)
  assert.equal(guard({ name: 'bot_memory_write' }), undefined)
  for (const name of ['write', 'local', 'mcp__agenda__criar']) assert.match(guard({ name }), new RegExp(`"${name}" é trabalho e não roda aqui\\. Mande o pedido para a sua conversa principal com bot_main_send`))
  assert.equal(listeners[0][0], 'tools/change')
  listeners[0][1]()
  assert.equal(log.length, 3, 'nothing new: nothing done, and what failed is not tried again')
  seen = [...seen, 'mcp__agenda__criar']
  listeners[0][1]()
  assert.equal(log.at(-1), 'hide mcp__agenda__criar', 'a tool that comes later is hidden too')
  undo()
  assert.deepEqual(log.slice(4).sort(), ['guard off', 'show mcp__agenda__criar', 'show pwsh', 'show web_search', 'show write'])
  assert.equal(listeners.length, 0)
  // A Harness without the pieces: the conversation still works, and the missing guard is told.
  const warnings = []
  assert.equal(typeof withoutWorkTools({}, { ctx: { tools: {} } }, { warn: (message) => warnings.push(message) }), 'function')
  assert.match(warnings[0], /não tem a guarda de ferramentas/)
})

test('the bot record keeps the voice conversation of the call, and only as a short text', () => {
  const base = { id: 'b000000000001', name: 'Ana', createdAt: '2026-12-08T00:00:00.000Z' }
  assert.deepEqual(parseBot({ ...base, voiceMode: { since: '2026-12-08T03:00:00.000Z', lowered: false, conversa: 'voz-1' } }).voiceMode, { since: '2026-12-08T03:00:00.000Z', lowered: false, conversa: 'voz-1' })
  assert.deepEqual(parseBot({ ...base, voiceMode: { since: '2026-12-08T03:00:00.000Z', conversa: 42 } }).voiceMode, { since: '2026-12-08T03:00:00.000Z', lowered: false })
  assert.deepEqual(parseBot({ ...base, voiceMode: { since: '2026-12-08T03:00:00.000Z', conversa: 'voz-1', base: 120 } }).voiceMode, { since: '2026-12-08T03:00:00.000Z', lowered: false, conversa: 'voz-1', base: 120 })
  assert.equal(parseBot({ ...base, voiceMode: { since: '2026-12-08T03:00:00.000Z', conversa: 'voz-1', base: 'x' } }).voiceMode.base, undefined)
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
