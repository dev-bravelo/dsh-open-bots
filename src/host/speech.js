// Bot speech: each bot has a voice (provider, voice, speed and language), and the
// "Listen" button on each reply asks for that reply's audio here, in the bot's voice. The key stays
// in this host part; the interface only receives the audio. No fixed provider: speech comes from the
// provider in the list (voice-providers.js) that has a speech model and a key. A module of its own,
// independent of dictation: "Listen" works even with "Voice input" turned off.
//
// A bot without a voice gets one from the cast that no other bot uses. The cast is the voice.cast
// list from the configuration (voice ids or names, in order of preference) or, without it, the
// voices the user saved in the provider account (the stock voices are left out).
//
// "Listen" also works in ordinary conversations (added 2026-11-01): they speak in the default
// voice, voice.default from the configuration or the first one in the cast.
//
// The "Listen" reply is the text of the turn's final message, the same one the official "Copy"
// copies: the id that the conversation.chat.assistant-actions slot gives the interface is the id of
// that message (assistant/message), seen in the 0.2.1-rc.3 code on 2026-11-01. The text comes from
// the official history service (sessionQuery.readSession), which reads a live or stopped
// conversation without waking it, and so also works for a bot's old conversations.
import { createHash } from 'node:crypto'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { SPEED } from './storage.js'
import { deliveryFor } from './delivery.js'
import { LISTEN_FAILURE_TTL_MS, createListen } from './listen.js'
import { botSelection } from './selection.js'
import { FORMATS } from './voice-providers.js'
import { bodyOf, detailOf, fetchWithin, voiceEntries } from './voice.js'
import { languageCode, liveUrl } from './voicemode.js'

export const name = 'speech'
// llm and agents: only for the second pass of "Listen" (listen.js), which asks the bot's own model.
export const inject = ['credentials', 'sessionQuery', 'llm', 'agents']

/** Characters per audio part: the interface plays the first while the next one is made. */
export const PART_CHARS = 1200
/** Time limit for each speech request to the provider. */
export const SPEECH_TIMEOUT_MS = 60_000
/** The voice list is valid for 5 minutes: a new voice in the account shows up without a restart. */
export const VOICES_TTL_MS = 5 * 60_000
/** Audio parts kept: listening to the same reply again costs no extra credit. */
export const AUDIO_CACHE_SIZE = 24
/** Previews of a voice created from a description wait half an hour for a choice. */
export const DESIGN_TTL_MS = 30 * 60_000
/** Creating the previews and saving the voice take longer than an ordinary speech request. */
export const DESIGN_TIMEOUT_MS = 120_000

const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()

/**
 * One emoji with what is glued to it: variation selector, skin tone, keycap, tag characters and
 * the joined sequences (family, profession). A flag is two regional indicators. (c), (r) and TM are
 * pictographs for Unicode but ordinary text for speech, so they stay. Same rule as withoutEmoji in
 * client.js (the interface cannot import this module); a test keeps the two equal.
 */
const EMOJI =
  '(?:(?![\\u00A9\\u00AE\\u2122])\\p{Extended_Pictographic}(?:[\\uFE0F\\u20E3\\u{1F3FB}-\\u{1F3FF}\\u{E0020}-\\u{E007F}]|\\u200D\\p{Extended_Pictographic})*|\\p{Regional_Indicator}+|[0-9#*]\\uFE0F?\\u20E3)'
const EMOJI_RUN = new RegExp(`${EMOJI}(?:[ \\t]*${EMOJI})*`, 'gu')

/**
 * The text without emojis: a speech model reads them aloud or makes a noise of them, and the text
 * of the conversation stays as it was (only the audio loses them). The space around an emoji
 * collapses to one, or to none before punctuation and at the edge of a line. The regular expression
 * finds only the emojis and the spaces around them are taken by hand: a pattern that began with the
 * spaces was quadratic on a long run of them (20,000 spaces took 140 ms, 100,000 took 3.5 s).
 */
export function withoutEmoji(text) {
  const source = String(text ?? '')
  let out = ''
  let kept = 0
  for (const run of source.matchAll(EMOJI_RUN)) {
    let start = run.index
    let end = start + run[0].length
    while (start > kept && (source[start - 1] === ' ' || source[start - 1] === '\t')) start--
    while (source[end] === ' ' || source[end] === '\t') end++
    const before = start > 0 ? source[start - 1] : ''
    const after = source[end] ?? ''
    const joiner = !before || /[\r\n]/.test(before) || !after || /[\r\n]/.test(after) || /[.,;:!?…)\]}»”"']/.test(after) ? '' : ' '
    out += source.slice(kept, start) + joiner
    kept = end
  }
  return out + source.slice(kept)
}

/**
 * The text ready to be spoken: no code, links, images, emojis or Markdown marks. Emotion tags
 * ([laughs], [sighs]...) are kept only for the speech model that understands them; the others
 * would read them aloud.
 */
export function speakable(text, { tags = false } = {}) {
  // Model markers that leak into the text (such as <|tool_call|>) are never spoken.
  let out = withoutEmoji(String(text ?? '').replace(/\r\n/g, '\n').replace(/<\|[^|<>]{0,40}\|>/g, ' '))
  // A code block is not read aloud; what matters from it is written in the conversation.
  out = out.replace(/```[\s\S]*?(?:```|$)/g, '\n')
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  out = out.replace(/<?https?:\/\/[^\s>)]+>?/g, ' ')
  out = out.replace(/`([^`\n]*)`/g, '$1')
  out = out
    .split('\n')
    .map((line) => {
      // Task checkbox ("- [x] item") must not turn into an emotion tag.
      line = line.replace(/^(\s*[-*+]\s+)\[[ xX]\]\s+/, '$1')
      // Table row: the separator row disappears, the others become comma-separated items.
      if (/^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-*:?\s*\|?\s*$/.test(line)) return ''
      if (/^\s*\|.*\|\s*$/.test(line)) line = line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()).filter(Boolean).join(', ')
      return line.replace(/^\s*(#{1,6}|[-*+]|\d+[.)]|>)\s+/, '').replace(/^\s*([-*_]\s*){3,}$/, '')
    })
    .join('\n')
  out = out.replace(/(\*\*|__|~~)/g, '').replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
  // For a voice that does not understand tags, they are removed, including the combined form ([low, sensual])
  // and the natural-language form ([starting calm, then losing patience]). Same rule as spokenText in client.js.
  if (!tags) out = out.replace(/\[[a-z][a-z' ,-]{0,60}\]/gi, ' ')
  return out
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

/** Splits the text into parts of up to max characters, at sentence ends. */
export function splitParts(text, max = PART_CHARS) {
  const sentences = String(text ?? '').match(/[^.!?…\n]+(?:[.!?…]+|\n|$)/g) ?? []
  const parts = []
  let current = ''
  const push = () => {
    if (current.trim()) parts.push(current.trim())
    current = ''
  }
  for (const raw of sentences) {
    const sentence = raw.replace(/\n/g, ' ')
    if ((current + sentence).length <= max) {
      current += sentence
      continue
    }
    push()
    // A sentence longer than one part: cut at spaces.
    let rest = sentence
    while (rest.length > max) {
      const cut = rest.lastIndexOf(' ', max) > max / 2 ? rest.lastIndexOf(' ', max) : max
      parts.push(rest.slice(0, cut).trim())
      rest = rest.slice(cut)
    }
    current = rest
  }
  push()
  return parts
}

/** Characters in the first stream piece: short, so the sound starts soon. */
export const FIRST_PIECE_CHARS = 140
/** Characters in the following stream pieces. */
export const STREAM_PIECE_CHARS = 320

/** The stream pieces: a short first one (the first sentence, or the start of it), larger ones after. */
export function streamTexts(text) {
  const [first, ...rest] = splitParts(text, STREAM_PIECE_CHARS)
  if (!first) return []
  if (first.length <= FIRST_PIECE_CHARS) return [first, ...rest]
  const [head, ...tail] = splitParts(first, FIRST_PIECE_CHARS)
  return [head, tail.join(' '), ...rest].filter(Boolean)
}

/** The text of the assistant message with this id, in the conversation records, or undefined. */
export function messageText(events, messageId) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'assistant/message' || event.data?.message?.id !== messageId) continue
    return (event.data.message.content ?? [])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
  }
  return undefined
}

/**
 * The cast: the voices in voice.cast, in the given order, or the ones the user saved in the account.
 * With a language (voice.language), the saved ones keep only that language and those with none set.
 */
export function castOf(voices, cast, language = '') {
  if (Array.isArray(cast) && cast.length) {
    const picked = []
    for (const ref of cast) {
      const voice = voices.find((item) => item.id === ref) ?? voices.find((item) => fold(item.name) === fold(ref))
      if (voice && !picked.includes(voice)) picked.push(voice)
    }
    if (picked.length) return picked
  }
  const own = voices.filter((voice) => voice.own)
  const spoken = language ? own.filter((voice) => !voice.language || voice.language === language) : own
  return spoken.length ? spoken : own.length ? own : voices
}

/** The cast voice that no other bot uses; with all in use, the least used one. */
export function pickVoice(cast, usedIds) {
  const uses = (voice) => usedIds.filter((id) => id === voice.id).length
  return cast.find((voice) => !usedIds.includes(voice.id)) ?? [...cast].sort((a, b) => uses(a) - uses(b))[0]
}

/** Short list of finished values, oldest to newest: audio and reply texts. */
function createCache(size = AUDIO_CACHE_SIZE) {
  const items = new Map()
  return {
    get(key) {
      const value = items.get(key)
      if (value) {
        items.delete(key)
        items.set(key, value)
      }
      return value
    },
    set(key, value) {
      items.delete(key)
      items.set(key, value)
      while (items.size > size) items.delete(items.keys().next().value)
    },
  }
}

/**
 * Bot speech. entries: the providers (voiceEntries); resolveKey: the key by name; eventsOf: the
 * records of a conversation; shared: the roster and the identity, used to save each bot's voice;
 * report: receives the voice service errors (key, provider, network); spoke: signals that speech
 * works again; listen: the second pass of "Listen" (createListen), or nothing for the plain text.
 */
export function createSpeech({
  entries,
  resolveKey,
  eventsOf,
  shared,
  cast,
  fallback,
  listen,
  language = '',
  report = () => {},
  spoke = () => {},
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = SPEECH_TIMEOUT_MS,
}) {
  const speakers = entries.filter((entry) => entry.ttsModel && FORMATS[entry.format]?.speech)
  const lists = new Map()
  const audio = createCache()
  // The text of each reply already read: the following parts do not reread the whole conversation.
  const texts = createCache(16)
  // The text of each reply after the second pass (or plain, when it did not apply), by conversation and
  // message: the parts of one reply, the stream and a second listening all speak the same marks, and the
  // model is asked once. A failure is remembered for LISTEN_FAILURE_TTL_MS, so listening again does not wait again.
  const marked = createCache(16)
  const marking = new Map()
  let queue = Promise.resolve()
  const serial = (task) => {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }
  const roster = () => {
    if (!shared.roster) throw new Error('O cadastro de bots está indisponível agora. Tente de novo em instantes.')
    return shared.roster
  }
  const keyOf = async (entry) => (entry.keyName ? await resolveKey(entry.keyName).catch(() => '') : '')
  const tagsOf = (entry) => Boolean(deliveryFor(FORMATS[entry.format], entry.ttsModel))
  /**
   * Voice service error (key, provider, network). When it prevents speaking (Listen or sample), it
   * also goes to report, which hands it to the bots; opening the settings bothers nobody.
   */
  const serviceError = (message) => Object.assign(new Error(message), { service: true })
  const reporting = async (task) => {
    try {
      const result = await task()
      spoke()
      return result
    } catch (error) {
      if (error?.service) report(error.message)
      throw error
    }
  }
  /** Request to the provider; a network failure or timeout is also a service error. */
  const ask = async (url, init, timeoutMessage) => {
    try {
      return await fetchWithin(fetchImpl, url, init, { timeoutMs, timeoutMessage })
    } catch (error) {
      throw serviceError(error?.message ?? String(error))
    }
  }

  /** The providers that can speak now: with a speech model and a key. */
  async function available() {
    const ready = []
    for (const entry of speakers) if (!entry.keyName || (await keyOf(entry))) ready.push(entry)
    return ready
  }

  async function voices(entry) {
    if (entry.voices) return entry.voices.map((id) => ({ id, name: id, language: '', gender: '', own: true }))
    const saved = lists.get(entry.id)
    if (saved && now() - saved.at < VOICES_TTL_MS) return saved.voices
    const format = FORMATS[entry.format]
    const request = format.voiceList({ baseURL: entry.baseURL, key: await keyOf(entry) })
    const response = await ask(request.url, { method: 'GET', headers: request.headers }, `Fala (${entry.name}): a lista de vozes não chegou em ${timeoutMs / 1000} s.`)
    const body = await bodyOf(response)
    if (!response.ok) throw serviceError(`Fala (${entry.name}): a lista de vozes voltou com HTTP ${response.status}: ${detailOf(body)}`)
    const list = format.voicesOf(body)
    lists.set(entry.id, { at: now(), voices: list })
    return list
  }

  async function synthesize(entry, voice, text) {
    const key = await keyOf(entry)
    if (entry.keyName && !key) throw serviceError(`Fala (${entry.name}): falta a chave ${entry.keyName} (cofre do Harness, ambiente ou .env).`)
    const spoken = voice.language || language
    const cacheKey = createHash('sha256').update(JSON.stringify([entry.id, entry.ttsModel, voice.id, spoken, text])).digest('hex')
    const cached = audio.get(cacheKey)
    if (cached) return cached
    const request = FORMATS[entry.format].speech({ baseURL: entry.baseURL, key, model: entry.ttsModel, voice: voice.id, text, language: spoken })
    const response = await ask(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body) }, `Fala (${entry.name}): o provedor não respondeu em ${timeoutMs / 1000} s.`)
    if (!response.ok) {
      const detail = detailOf(await bodyOf(response))
      throw serviceError(`Fala (${entry.name}): HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    audio.set(cacheKey, bytes)
    return bytes
  }

  /**
   * The bot's voice. Without one, or with a voice from a provider that left the list, it gets one from
   * the cast that no other bot uses, saved in the roster. One choice at a time, so two bots do not
   * take the same one. A voice from a provider that only lacks a key stays: the choice is the user's.
   */
  function ensure(bot) {
    return serial(async () => {
      const fresh = roster().get(bot.id) ?? bot
      const ready = await available()
      const known = fresh.voice && speakers.find((entry) => entry.id === fresh.voice.provider)
      if (known && ready.includes(known)) return fresh.voice
      if (known) throw serviceError(`A voz de ${fresh.name} é da ${known.name}, que está sem chave. Cole a chave na seção "Voz" do plugin, no painel de Plugins.`)
      if (!ready.length) throw serviceError('Nenhum serviço de voz com fala tem chave. Cole uma chave na seção "Voz" do plugin, no painel de Plugins.')
      const entry = ready[0]
      const list = await voices(entry)
      if (!list.length) throw serviceError(`Fala (${entry.name}): a conta não tem nenhuma voz.`)
      const used = roster()
        .list()
        .filter((other) => other.id !== fresh.id && other.voice?.provider === entry.id)
        .map((other) => other.voice.id)
      const voice = pickVoice(castOf(list, cast, language), used)
      const { after } = await roster().setVoice(fresh.id, { provider: entry.id, id: voice.id, name: voice.name, speed: fresh.voice?.speed ?? 1 })
      return after
    })
  }

  const entryOf = async (id) => {
    const entry = (await available()).find((item) => item.id === id)
    if (!entry) throw serviceError('O serviço de voz deste bot não fala agora: falta a chave dele.')
    return entry
  }

  // ---- New voices: the provider library and creation from a description (added 2026-11-01).
  // Listening and searching are free; adding or creating changes the account and only happens at the
  // user's request (the tool tells the bot so; in the interface, the user is the one who clicks).
  /** The voices found in the library, by id: "adopt" needs the owner and name of one of them. */
  const found = createCache(64)
  /** Previews created from a description, per bot, until someone picks one or DESIGN_TTL_MS passes. */
  const designs = new Map()
  /** Each bot's latest library search: the interface shows the voices it found, to listen to. */
  const searches = new Map()

  /** The bot, its voice and that voice's provider, which must be able to do what is asked (part). */
  async function providerFor(botId, part, missing) {
    const bot = roster().get(botId)
    if (!bot) throw new Error('Bot não encontrado.')
    const current = await ensure(bot)
    const entry = await entryOf(current.provider)
    const format = FORMATS[entry.format]
    if (!format[part]) throw new Error(`${missing} A voz de ${bot.name} é da ${entry.name}.`)
    return { bot, current, entry, format: format[part] }
  }

  /** JSON request to the provider; a non-2xx response becomes an error with its reason. */
  async function call(entry, request, label, ms = timeoutMs) {
    const init = { method: request.body ? 'POST' : 'GET', headers: request.headers, ...(request.body ? { body: JSON.stringify(request.body) } : {}) }
    let response
    try {
      response = await fetchWithin(fetchImpl, request.url, init, { timeoutMs: ms, timeoutMessage: `${label} (${entry.name}): sem resposta em ${ms / 1000} s.` })
    } catch (error) {
      throw serviceError(error?.message ?? String(error))
    }
    const body = await bodyOf(response)
    if (!response.ok) throw serviceError(`${label} (${entry.name}): HTTP ${response.status}${detailOf(body) ? `: ${detailOf(body)}` : ''}`)
    return body
  }

  /** Before spending credit on a voice that will take a slot: the account needs a free one. */
  async function roomFor(entry, format) {
    if (!format.slots) return
    const { used, limit } = format.slotsOf(await call(entry, format.slots({ baseURL: entry.baseURL, key: await keyOf(entry) }), 'Vagas de voz'))
    if (limit && used >= limit) {
      throw new Error(`A conta da ${entry.name} não tem vaga para voz nova (${used} de ${limit} em uso). Apague uma voz criada na ${entry.name} ou escolha uma da biblioteca, que não ocupa vaga.`)
    }
  }

  /** The bot's previews that are still valid, or nothing. */
  function designOf(botId) {
    const design = designs.get(botId)
    if (design && now() - design.at <= DESIGN_TTL_MS) return design
    designs.delete(botId)
    return undefined
  }

  /**
   * The default voice, for "Listen" in conversations that are not a bot's: voice.default from the
   * configuration (id or name) or, without it, the first in the cast, on the first provider that
   * speaks. Normal speed.
   */
  async function defaultVoice() {
    const ready = await available()
    if (!ready.length) throw serviceError('Nenhum serviço de voz com fala tem chave. Cole uma chave na seção "Voz" do plugin, no painel de Plugins.')
    const entry = ready[0]
    const list = await voices(entry)
    if (!list.length) throw serviceError(`Fala (${entry.name}): a conta não tem nenhuma voz.`)
    const wanted = String(fallback ?? '').trim()
    const voice = (wanted && (list.find((item) => item.id === wanted) ?? list.find((item) => fold(item.name) === fold(wanted)))) || castOf(list, cast, language)[0]
    return { provider: entry.id, id: voice.id, name: voice.name, speed: 1, language: '' }
  }

  /** The bot that owns this conversation, including one of its old conversations. */
  const botOfSession = (sessionId) => roster().bySession(sessionId) ?? roster().list().find((bot) => bot.previousSessions?.includes(sessionId))

  /**
   * What is spoken of a reply: the text cleaned for this voice (speakable) and, when the second pass of
   * "Listen" is on and applies (listen.js), with the delivery marks the bot's model inserted, locked so
   * that no word changed. Only a bot's reply, and only for a voice that understands marks: the others
   * would read them aloud. Never throws and never waits for a failed pass again: it gives the plain text.
   */
  async function spokenOf({ sessionId, messageId, bot, entry, text }) {
    const tags = tagsOf(entry)
    const plain = speakable(text, { tags })
    if (!listen?.enabled || !tags || !bot || !plain) return plain
    const key = `${sessionId}|${messageId}|${entry.id}|${entry.ttsModel}`
    const saved = marked.get(key)
    if (saved && saved.plain === plain && (!saved.failed || now() - saved.at < LISTEN_FAILURE_TTL_MS)) return saved.text
    // Two requests for the same reply at once (a double click) share one call to the model.
    if (!marking.has(key)) {
      const capability = deliveryFor(FORMATS[entry.format], entry.ttsModel)
      const run = listen
        .annotate({ bot, capability, text: plain })
        .then((result) => {
          marked.set(key, { plain, text: result.text, failed: result.failed, at: now() })
          return result.text
        })
        .finally(() => marking.delete(key))
      marking.set(key, run)
    }
    return marking.get(key)
  }

  /** A reply's spoken text and the voice that reads it: the owning bot's, or the default. */
  async function replyOf(sessionId, messageId) {
    // Without the roster, ordinary conversations still speak in the default voice.
    const bot = shared.roster ? botOfSession(sessionId) : undefined
    const textKey = `${sessionId}|${messageId}`
    let text = texts.get(textKey)
    if (text === undefined) {
      text = messageText(await eventsOf(sessionId), messageId)
      if (text !== undefined) texts.set(textKey, text)
    }
    if (text === undefined) throw new Error('Não achei essa resposta na conversa.')
    const voice = bot ? await ensure(bot) : await defaultVoice()
    const entry = await entryOf(voice.provider)
    return { voice, entry, spoken: await spokenOf({ sessionId, messageId, bot, entry, text }) }
  }

  /** The sample: a short sentence in the given voice, or the bot's, at its speed. */
  async function sampleOf(botId, voiceId) {
    const bot = roster().get(botId)
    if (!bot) throw new Error('Bot não encontrado.')
    const current = await ensure(bot)
    const entry = await entryOf(current.provider)
    const voice = voiceId ? (await voices(entry)).find((item) => item.id === voiceId) : current
    if (!voice) throw new Error('Essa voz não está na conta.')
    // The bot's name goes through the same cleaning as a reply: a name with an emoji is not read aloud.
    return { voice: { ...current, id: voice.id, name: voice.name }, entry, spoken: speakable(`Oi! Eu sou ${bot.name}, e esta é a minha voz.`, { tags: tagsOf(entry) }) }
  }

  return {
    available,
    ensure,
    /**
     * Searches the bot's provider voice library, in its language. busca: free text (name, style,
     * use); genero: feminine or masculine. Each voice comes with its price (rate, 1 = normal) and
     * whether it is already in the account.
     */
    async library(botId, { busca = '', genero = '' } = {}) {
      const { current, entry, format } = await providerFor(botId, 'library', 'Este serviço de voz não tem biblioteca pelo plugin.')
      const spoken = languageCode(await this.voiceLanguage(current).catch(() => '')) || languageCode(language)
      const gender = { feminina: 'female', feminino: 'female', mulher: 'female', masculina: 'male', masculino: 'male', homem: 'male' }[fold(String(genero))] ?? ''
      const body = await call(entry, format.search({ baseURL: entry.baseURL, key: await keyOf(entry), language: spoken, query: String(busca ?? '').trim().slice(0, 100), gender }), 'Biblioteca de vozes')
      const owned = new Set((await voices(entry)).map((voice) => voice.id))
      const list = format.voicesOf(body)
      for (const voice of list) found.set(voice.id, voice)
      const result = { provider: { id: entry.id, name: entry.name }, language: spoken, query: String(busca ?? '').trim(), voices: list.map((voice) => ({ ...voice, owned: owned.has(voice.id) })) }
      searches.set(botId, { at: now(), result })
      return result
    },
    /** The bot's latest library search, while it is valid (the same half hour as the previews). */
    lastSearch(botId) {
      const search = searches.get(botId)
      if (search && now() - search.at <= DESIGN_TTL_MS) return search.result
      searches.delete(botId)
      return null
    },
    /** Starts using a voice found in the library: it joins the account (taking no slot) and becomes the bot's. */
    async adopt(botId, { voz, motivo = '' }) {
      const { current, entry, format } = await providerFor(botId, 'library', 'Este serviço de voz não tem biblioteca pelo plugin.')
      const chosen = found.get(String(voz ?? '').trim())
      if (!chosen) throw new Error('Essa voz não está numa busca recente da biblioteca. Busque de novo e use o id que a lista mostra.')
      let id = (await voices(entry)).find((voice) => voice.id === chosen.id)?.id
      if (!id) {
        const body = await call(entry, format.add({ baseURL: entry.baseURL, key: await keyOf(entry), ownerId: chosen.ownerId, id: chosen.id, name: chosen.name }), 'Adicionar voz da biblioteca')
        id = format.addedId(body) || chosen.id
        lists.delete(entry.id)
      }
      const { bot: saved, changed } = await shared.identity.updateVoice(botId, { ...current, id, name: chosen.name }, motivo)
      return { voice: saved.voice, changed, rate: chosen.rate }
    },
    /**
     * Generates previews of a voice from a description (costs credit). descricao: the voice in
     * English, as the provider recommends (native language, gender and age, quality, persona,
     * emotion, timbre and pace); amostra: the text the previews speak, 100 to 1000 characters, in
     * the bot's language.
     */
    async design(botId, { descricao, amostra = '' }) {
      const { entry, format } = await providerFor(botId, 'design', 'Este serviço de voz não cria vozes pelo plugin.')
      const description = String(descricao ?? '').trim()
      if (description.length < 20 || description.length > 1000) throw new Error('Descreva a voz em 20 a 1000 caracteres: língua nativa, gênero e idade, persona, emoção, timbre e ritmo.')
      const text = String(amostra ?? '').trim()
      if (text && (text.length < 100 || text.length > 1000)) throw new Error('A amostra precisa ter de 100 a 1000 caracteres.')
      await roomFor(entry, format)
      const body = await call(entry, format.previews({ baseURL: entry.baseURL, key: await keyOf(entry), description, text, model: format.model }), 'Criar voz', DESIGN_TIMEOUT_MS)
      const previews = format.previewsOf(body).map((preview) => ({ ...preview, audio: Buffer.from(preview.audio, 'base64') }))
      if (!previews.length) throw serviceError(`Criar voz (${entry.name}): nenhuma prévia voltou.`)
      designs.set(botId, { at: now(), description, previews })
      return { count: previews.length, seconds: previews.map((preview) => preview.seconds) }
    },
    /** The previews still valid for the bot (without the audio). */
    previews(botId) {
      const design = designOf(botId)
      // "at" tells which batch each preview is from: the interface does not play the stored audio of
      // an earlier batch.
      return { description: design?.description ?? '', previews: (design?.previews ?? []).map((preview, index) => ({ n: index + 1, seconds: preview.seconds, at: design.at })) }
    },
    /** The audio of a preview (n starts at 1). */
    previewAudio(botId, n) {
      const preview = designOf(botId)?.previews[Number(n) - 1]
      if (!preview) throw new Error('Essa prévia não existe mais. Gere as prévias de novo.')
      return { bytes: preview.audio, mediaType: preview.mediaType }
    },
    /** Keeps a preview: the voice is saved in the account (taking a slot) and becomes the bot's. */
    async keep(botId, { previa, nome = '', motivo = '' }) {
      const { bot, current, entry, format } = await providerFor(botId, 'design', 'Este serviço de voz não cria vozes pelo plugin.')
      const design = designOf(botId)
      const preview = design?.previews[Number(previa) - 1]
      if (!preview) throw new Error(design ? `Escolha a prévia 1 a ${design.previews.length}.` : 'Não há prévias para escolher. Gere as prévias primeiro.')
      await roomFor(entry, format)
      const name = String(nome ?? '').trim().slice(0, 60) || `${bot.name} (open-bots)`
      const body = await call(entry, format.save({ baseURL: entry.baseURL, key: await keyOf(entry), generatedId: preview.id, name, description: design.description }), 'Salvar voz', DESIGN_TIMEOUT_MS)
      const id = format.savedId(body)
      if (!id) throw serviceError(`Salvar voz (${entry.name}): a resposta não trouxe o id da voz.`)
      designs.delete(botId)
      lists.delete(entry.id)
      const { bot: saved, changed } = await shared.identity.updateVoice(botId, { ...current, id, name }, motivo)
      return { voice: saved.voice, changed }
    },
    /** The voice's language: the one saved on the bot or the one the provider marks on the voice (empty if none). */
    async voiceLanguage(voice) {
      if (voice?.language) return voice.language
      const entry = voice && speakers.find((item) => item.id === voice.provider)
      if (!entry) return ''
      return (await voices(entry)).find((item) => item.id === voice.id)?.language ?? ''
    },
    /** The voices of the bot's provider to choose from, cast first and who already uses each one. */
    async options(botId) {
      const bot = roster().get(botId)
      if (!bot) throw new Error('Bot não encontrado.')
      const current = await ensure(bot)
      const entry = await entryOf(current.provider)
      const list = await voices(entry)
      const castList = castOf(list, cast, language)
      const castIds = new Set(castList.map((voice) => voice.id))
      const users = new Map()
      for (const other of roster().list()) if (other.id !== botId && other.voice?.provider === entry.id) users.set(other.voice.id, other.name)
      // The cast in order of preference, then the account's other voices.
      const shown = [...castList, ...list.filter((voice) => !castIds.has(voice.id))]
      return {
        provider: { id: entry.id, name: entry.name },
        current,
        speed: SPEED,
        voices: shown.map((voice) => ({ id: voice.id, name: voice.name, cast: castIds.has(voice.id), usedBy: users.get(voice.id) ?? null })),
      }
    },
    /**
     * Changes the bot's voice or speed. voz: name or id of a voice from its provider; velocidade
     * from SPEED.min to SPEED.max. Goes to the history and is undone with bot_undo.
     */
    async choose(botId, { voz, velocidade, motivo = '' }) {
      const bot = roster().get(botId)
      if (!bot) throw new Error('Bot não encontrado.')
      const current = await ensure(bot)
      const next = { ...current }
      if (voz !== undefined && String(voz).trim()) {
        const entry = await entryOf(current.provider)
        const list = await voices(entry)
        const wanted = String(voz).trim()
        const exact = list.find((voice) => voice.id === wanted) ?? list.find((voice) => fold(voice.name) === fold(wanted))
        const partial = exact ? [] : list.filter((voice) => fold(voice.name).includes(fold(wanted)))
        const voice = exact ?? (partial.length === 1 ? partial[0] : undefined)
        if (!voice) {
          if (partial.length > 1) throw new Error(`Mais de uma voz tem "${wanted}" no nome: ${partial.map((item) => item.name).join(', ')}.`)
          throw new Error(`Não achei a voz "${wanted}". Vozes do elenco: ${castOf(list, cast, language).map((item) => item.name).join(', ')}.`)
        }
        next.id = voice.id
        next.name = voice.name
      }
      if (velocidade !== undefined && velocidade !== null && velocidade !== '') {
        // "1,25" is also valid: it is how it is written in Portuguese.
        const speed = Number(String(velocidade).replace(',', '.'))
        if (!Number.isFinite(speed) || speed < SPEED.min || speed > SPEED.max) throw new Error(`A velocidade vai de ${SPEED.min} a ${SPEED.max} (1 é a normal).`)
        next.speed = speed
      }
      const { bot: saved, changed } = await shared.identity.updateVoice(botId, next, motivo)
      return { voice: saved.voice, changed }
    },
    /**
     * The audio of a part of the reply (part starts at 0): in the voice of the bot that owns the
     * conversation, or in the default voice in an ordinary conversation.
     * @returns audio (mp3), part, parts, speed and the voice name.
     */
    speak: ({ sessionId, messageId, part = 0 }) => reporting(async () => {
      const { voice, entry, spoken } = await replyOf(sessionId, messageId)
      const parts = splitParts(spoken)
      if (!parts.length) throw new Error('Esta resposta não tem texto para falar.')
      const index = Math.min(Math.max(0, Math.trunc(Number(part) || 0)), parts.length - 1)
      return { audio: await synthesize(entry, voice, parts[index]), part: index, parts: parts.length, speed: voice.speed, voice: voice.name }
    }),
    /** A short sentence in the given voice (or the bot's), to listen to before choosing. */
    sample: (botId, voiceId) => reporting(async () => {
      const { voice, entry, spoken } = await sampleOf(botId, voiceId)
      return { audio: await synthesize(entry, voice, spoken), part: 0, parts: 1, speed: voice.speed, voice: voice.name }
    }),
    /**
     * "Listen" as a stream (added 2026-11-01: the sound starts while the provider generates): the
     * address with a single-use token so the interface talks straight to the provider, the voice
     * and the pieces of the text, the first one short. stream is null when the voice's provider
     * does not stream; then the interface asks for whole parts (speak).
     * @param request - { sessionId, messageId } of a reply, or { sample: { botId, voice? } }.
     */
    stream: (request) => reporting(async () => {
      const { voice, entry, spoken } = request.sample ? await sampleOf(request.sample.botId, request.sample.voice) : await replyOf(request.sessionId, request.messageId)
      if (!FORMATS[entry.format].live) return { stream: null, speed: voice.speed, voice: voice.name }
      const pieces = streamTexts(spoken)
      if (!pieces.length) throw new Error('Esta resposta não tem texto para falar.')
      let url
      try {
        url = await liveUrl({ entry, key: await keyOf(entry), kind: 'fala', language: voice.language || language, output: 'mp3', fetchImpl })
      } catch (error) {
        throw serviceError(error?.message ?? String(error))
      }
      return { stream: { url, voice: voice.id, texts: pieces }, speed: voice.speed, voice: voice.name }
    }),
  }
}

export function apply(ctx, config, shared) {
  // A key name the vault does not accept already became a warning in the voice module; here it is
  // just left out.
  const entries = voiceEntries(config).filter((entry) => {
    if (!entry.keyName) return true
    try {
      credentialRef(entry.keyName)
      return true
    } catch {
      return false
    }
  })
  const resolveKey = async (keyName) => (await ctx.credentials.resolve(credentialRef(keyName)))?.value || ''
  const eventsOf = async (sessionId) => (await ctx.sessionQuery.readSession(sessionId))?.events ?? []
  ctx.effect(() => {
    // A speech failure matters to the user: the leader tells them, in plain words (plugin rule).
    // The same repeated reason becomes a single notice, not one per click on "Listen".
    let last = ''
    const report = (message) => {
      if (message === last) return
      last = message
      shared.warn?.(`a fala não funcionou: ${message}`, { user: true })
    }
    // After a speech that worked, the same failure is reported again.
    const spoke = () => {
      last = ''
    }
    // The second pass of "Listen" (voice.delivery.listen, off by default): asks the model the bot thinks with.
    const listen = createListen({
      llm: ctx.llm,
      selectionOf: (bot) => botSelection(ctx, shared, bot),
      settings: config.voice?.delivery ?? {},
      warn: (message) => shared.warn?.(message),
    })
    const speech = createSpeech({ entries, resolveKey, eventsOf, shared, cast: config.voice?.cast, fallback: config.voice?.default, listen, language: config.voice?.language ?? '', report, spoke })
    shared.speech = speech
    // Voice key saved or deleted: the interface rereads the list and shows or hides "Listen".
    const keyNames = new Set(entries.map((entry) => entry.keyName).filter(Boolean))
    const offKeys = ctx.on?.('credentials/reference-updated', (ref) => {
      if (keyNames.has(String(ref))) shared.pulse?.bump()
    })
    return () => {
      offKeys?.()
      if (shared.speech === speech) shared.speech = undefined
    }
  }, 'dsh-open-bots: fala dos bots')
}
