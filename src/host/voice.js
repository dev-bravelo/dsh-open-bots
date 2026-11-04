// Voice through the user's own provider, with no fixed provider. First step:
// dictation. The Harness already has official dictation, with the speechToText service and the
// microphone button in the message box ("Voice Input" package, turned on by the user in the Plugins
// panel), but the recognizer that comes with it does not understand Portuguese.
//
// Voice starts from a key: each provider in the list (voice-providers.js) with a key stored in the
// Harness vault, in the environment or in a .env becomes a recognizer in the official list, under its
// real name ("Groq (dsh-open-bots)"). Without a key, nothing is announced. The plugin screen takes the
// pasted key, recognizes the provider by its format, tests the key only against that provider and
// stores it in the vault under the right name. A server of the user's own in the OpenAI format
// (voice.custom) is added without a key. The key stays in the host part and never goes back to the
// screen.
//
// The "Voice input" package ships with the local recognizer selected, and the microphone button uses
// only the selected one: until the local one is prepared, the button tells the user to download
// models. So, with a key present, the plugin selects itself through the same path as the screen
// (configure) when the selected one does not work, once per installation (see createAdoption). A
// choice that works, or that is getting ready, is left as it is.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { dataRoot } from '../shared/paths.js'
import { FORMATS, VOICE_PROVIDERS, suspects } from './voice-providers.js'

export const name = 'voice'
export const inject = ['speechToText', 'credentials']

/** The plugin's recognizers in the official list: open-bots-<provider>. */
export const PROVIDER_PREFIX = 'open-bots-'
export const ownId = (entry) => `${PROVIDER_PREFIX}${entry.id}`
/** Time limit for each provider request; the official service records up to 120 s of audio. */
export const REQUEST_TIMEOUT_MS = 60_000
/** Time limit for testing a pasted key. */
export const CHECK_TIMEOUT_MS = 15_000

/** Language hints the official service accepts for these providers ("auto" lets the provider decide). */
export const LANGUAGES = ['auto', 'pt', 'en', 'es', 'fr', 'de', 'it', 'nl', 'ja', 'ko', 'zh', 'ru', 'ar', 'hi']

/** Accepted key: visible ASCII, no spaces or quotes, as the Harness vault requires. */
const KEY_VALUE = /^[!#-&(-~]+$/
/** A whole pasted .env line (NAME=value): the vault refuses it, and the key is just the value. */
const ENV_LINE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]*=/

/** In-progress states: the recognizer may still become ready. */
const SETTLING = new Set(['checking', 'loading', 'downloading', 'cancelling'])
/**
 * States in which the microphone button does not record with the recognizer. Only these give way to
 * the plugin: a state this version does not know, from a newer Harness, keeps the choice.
 */
const UNUSABLE = new Set(['unprepared', 'cancelled', 'failed'])
/** How long to wait, at startup, for the selected recognizer to appear and finish checking itself. */
export const ADOPT_WAIT_MS = 30_000
/** Minimum interval between selection attempts that failed or found no key. */
export const ADOPT_RETRY_MS = 10_000

/** A time limit with its own timer: the signal aborts when it expires, and clear() stops the timer. */
function deadline(ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return { signal: controller.signal, clear: () => clearTimeout(timer) }
}

const trimSlash = (url) => String(url).replace(/\/+$/, '')
const isLocalURL = (url) => /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(url)

/**
 * This installation's voice providers: the known list, with the configuration's adjustments
 * (voice.providers.<id>: sttModel, ttsModel, baseURL), and the user's own server (voice.custom), if
 * any. The own server speaks when the configuration gives the speech model and the voices.
 */
export function voiceEntries(config = {}) {
  const voice = config.voice ?? {}
  const entries = VOICE_PROVIDERS.map((provider) => {
    const own = voice.providers?.[provider.id] ?? {}
    return {
      ...provider,
      baseURL: trimSlash(own.baseURL || provider.baseURL),
      sttModel: own.sttModel || provider.sttModel,
      ...(provider.ttsModel ? { ttsModel: own.ttsModel || provider.ttsModel } : {}),
    }
  })
  const custom = voice.custom
  if (custom?.baseURL) {
    const speaks = Boolean(custom.ttsModel) && Array.isArray(custom.voices) && custom.voices.length > 0
    entries.push({
      id: 'proprio',
      name: custom.name || 'Servidor próprio',
      keyName: custom.apiKeyEnv || '',
      format: 'openai',
      baseURL: trimSlash(custom.baseURL),
      sttModel: custom.sttModel || 'whisper-1',
      ...(speaks ? { ttsModel: custom.ttsModel, voices: custom.voices.map(String) } : {}),
      can: speaks ? ['ditado', 'fala'] : ['ditado'],
    })
  }
  return entries
}

/** Duration of a 16 kHz mono PCM16 WAV, from the size of the data block. */
export function wavSeconds(audio) {
  const bytes = audio?.byteLength ?? 0
  return bytes > 44 ? (bytes - 44) / (16000 * 2) : 0
}

/** The reason the provider gave, short, for the error message. */
export function detailOf(body) {
  const detail = body?.detail?.message ?? body?.detail ?? body?.error?.message ?? body?.message
  return typeof detail === 'string' ? detail.slice(0, 200) : JSON.stringify(detail ?? body ?? '').slice(0, 200)
}

export async function bodyOf(response) {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/** A request with a time limit: stops at the limit or when the caller cancels. */
export async function fetchWithin(fetchImpl, url, init, { signal, timeoutMs, timeoutMessage }) {
  const limit = deadline(timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: signal ? AbortSignal.any([signal, limit.signal]) : limit.signal })
  } catch (error) {
    if (limit.signal.aborted && !signal?.aborted) throw new Error(timeoutMessage)
    throw error
  } finally {
    limit.clear()
  }
}

/** A provider's recognizer, under the official service contract (SpeechProvider). */
export function createSpeechProvider({ entry, resolveKey, fetchImpl = (...args) => fetch(...args), now = () => Date.now(), timeoutMs = REQUEST_TIMEOUT_MS }) {
  const format = FORMATS[entry.format]
  return {
    info: { id: ownId(entry), name: `${entry.name} (dsh-open-bots)`, location: isLocalURL(entry.baseURL) ? 'host-local' : 'cloud', languages: LANGUAGES },
    async transcribe(input, signal) {
      const key = entry.keyName ? await resolveKey(entry.keyName) : ''
      if (entry.keyName && !key) throw new Error(`Ditado (${entry.name}): falta a chave ${entry.keyName} (cofre do Harness, ambiente ou .env).`)
      const language = input.language && input.language !== 'auto' ? input.language : ''
      const request = format.transcription({ baseURL: entry.baseURL, key, model: entry.sttModel, language, languageField: entry.languageField })
      let payload = input.audio
      if (!request.raw) {
        payload = new FormData()
        payload.append('file', new Blob([input.audio], { type: 'audio/wav' }), 'ditado.wav')
        for (const [field, value] of Object.entries(request.fields)) payload.append(field, value)
      }
      const started = now()
      const response = await fetchWithin(fetchImpl, request.url, { method: 'POST', headers: request.headers, body: payload }, {
        signal,
        timeoutMs,
        timeoutMessage: `Ditado (${entry.name}): o provedor não respondeu em ${timeoutMs / 1000} s.`,
      })
      const body = await bodyOf(response)
      if (!response.ok) {
        const detail = detailOf(body)
        throw new Error(`Ditado (${entry.name}): HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
      }
      const text = format.text ? format.text(body) : body?.text
      return { text: String(text ?? '').trim(), audioSeconds: wavSeconds(input.audio), inferenceSeconds: (now() - started) / 1000 }
    },
  }
}

/**
 * Tests a key against the provider, with its lightest request.
 * @returns verdict 'ok', 'sem-permissao' (the key is valid but does not open the test), 'invalida'
 *   or 'erro' (the provider or the network did not let us know), and detail with the provider's reason.
 */
export async function checkKey(entry, key, { fetchImpl = (...args) => fetch(...args), timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  const format = FORMATS[entry.format]
  const request = format.check({ baseURL: entry.baseURL, key })
  let response
  try {
    response = await fetchWithin(fetchImpl, request.url, { method: 'GET', headers: request.headers }, {
      timeoutMs,
      timeoutMessage: `${entry.name} não respondeu em ${timeoutMs / 1000} s.`,
    })
  } catch (error) {
    return { verdict: 'erro', detail: error?.message ?? String(error) }
  }
  const body = await bodyOf(response)
  const verdict = format.verdict(response.status, body)
  if (verdict) return { verdict, detail: verdict === 'ok' ? '' : detailOf(body) }
  return { verdict: 'erro', detail: `HTTP ${response.status}${body ? `: ${detailOf(body)}` : ''}` }
}

/**
 * The recognizers registered in the official service: one per provider with a key. refresh() checks
 * the keys and registers or removes each one; checks run in a queue, one at a time, and onChange
 * signals when a recognizer came in or went out. A registration failure becomes a warning once per
 * reason, not on every check.
 */
export function createVoiceRegistry({ speech, entries, hasKey, makeProvider, warn, onChange = () => {} }) {
  const active = new Map()
  const failed = new Map()
  let queue = Promise.resolve()
  return {
    refresh() {
      queue = queue.then(async () => {
        let changed = false
        for (const entry of entries) {
          try {
            const present = !entry.keyName || (await hasKey(entry.keyName))
            const current = active.get(entry.id)
            if (present && !current) {
              active.set(entry.id, { entry, dispose: speech.register(makeProvider(entry)) })
              changed = true
            } else if (!present && current) {
              active.delete(entry.id)
              changed = true
              await current.dispose()
            }
            failed.delete(entry.id)
          } catch (error) {
            const message = `não foi possível registrar ${entry.name} para o ditado: ${error?.message ?? error}`
            if (failed.get(entry.id) !== message) warn(message)
            failed.set(entry.id, message)
          }
        }
        if (changed) onChange()
      })
      return queue
    },
    /** Waits for the check in progress, without starting another. */
    idle: () => queue,
    /** The providers registered now, in list order. */
    active: () => entries.filter((entry) => active.has(entry.id)),
    async dispose() {
      await queue
      const all = [...active.values()]
      active.clear()
      await Promise.allSettled(all.map((item) => item.dispose()))
    },
  }
}

/**
 * What to do with the current dictation choice.
 * @param snapshot - reading from the official service (recognizers and choice).
 * @param expired - the waiting time is over.
 * @returns 'manter' (keep), 'esperar' (wait) or 'assumir' (take over).
 */
export function adoption(snapshot, { expired = false } = {}) {
  const chosen = snapshot.selection.providerId
  const provider = snapshot.providers.find((item) => item.id === chosen)
  if (!provider) return expired ? 'assumir' : 'esperar'
  const phase = provider.preparation?.phase ?? 'ready'
  if (UNUSABLE.has(phase)) return 'assumir'
  if (SETTLING.has(phase)) return expired ? 'manter' : 'esperar'
  // Ready (ready, standby, waking), including a plugin recognizer, or an unknown state: the choice stays.
  return 'manter'
}

/** Selects a recognizer in the official service, keeping the language if it accepts it. */
async function select(speech, entry, language) {
  await speech.configure(LANGUAGES.includes(language) ? { providerId: ownId(entry) } : { providerId: ownId(entry), language: 'auto' })
}

/**
 * Selects a plugin recognizer in the official service when the selected one does not work.
 * @param pick - returns the plugin provider to select (the first with a key), or nothing.
 * @returns outcome 'assumiu' (changed the choice, to provider), 'sem-chave' (worth trying again when
 *   there is a key) or 'manteve' (kept).
 */
export async function adoptIfUnusable({ speech, pick, signal, waitMs = ADOPT_WAIT_MS }) {
  // Without the follow and select API, in a Harness version that changes the service, nothing changes.
  if (typeof speech.follow !== 'function' || typeof speech.configure !== 'function') return { outcome: 'manteve' }
  // With no provider that has a key, the plugin has nothing to offer: the choice stays with the user, for now.
  const provider = await pick()
  if (!provider) return { outcome: 'sem-chave' }
  if (signal.aborted) return { outcome: 'manteve' }
  const limit = deadline(waitMs)
  let last
  let verdict = 'esperar'
  try {
    for await (const snapshot of speech.follow(AbortSignal.any([signal, limit.signal]))) {
      last = snapshot
      verdict = adoption(snapshot)
      if (verdict !== 'esperar') break
    }
  } catch (error) {
    // The service refuses to follow with an already cancelled signal: the plugin leaving changes nothing.
    if (signal.aborted) return { outcome: 'manteve' }
    throw error
  } finally {
    limit.clear()
  }
  if (signal.aborted || !last) return { outcome: 'manteve' }
  if (verdict === 'esperar') verdict = adoption(last, { expired: true })
  if (verdict !== 'assumir') return { outcome: 'manteve' }
  await select(speech, provider, last.selection.language)
  return { outcome: 'assumiu', provider }
}

/**
 * The automatic dictation choice, made once per installation.
 *
 * When: settle() runs on mount and on each request from the screen to the plugin. The Harness loader
 * refuses to write to the profile during a reload ("HMR transactions cannot be nested"), and
 * everything born inside one inherits that mark, even timers and waits. When the app opens, the
 * mount happens outside a reload, and the first attempt succeeds. Turning on "Voice input", or
 * installing or updating the plugin with the app open, mounts the module inside a reload; then a
 * request from the screen resolves it, since it comes from outside (the screen polls constantly once
 * it opens). An attempt that fails, or that still finds no key, comes back on a later request, at
 * most every retryMs; each failure reason becomes a warning only once.
 *
 * Only once: after choosing, the plugin stores a marker (remember) and never switches again. If the
 * user goes back to another recognizer, even a local one that is not yet prepared, the choice is
 * theirs, and the audio does not go to a cloud service against their wishes.
 */
export function createAdoption({
  speech,
  pick,
  warn,
  chosenBefore = () => false,
  remember = () => {},
  now = () => Date.now(),
  retryMs = ADOPT_RETRY_MS,
  waitMs,
}) {
  const stop = new AbortController()
  let state = 'pendente'
  let lastTry = -Infinity
  let lastError = ''
  return {
    settle() {
      if (state !== 'pendente' || stop.signal.aborted || now() - lastTry < retryMs) return
      if (chosenBefore()) {
        state = 'feito'
        return
      }
      state = 'tentando'
      lastTry = now()
      adoptIfUnusable({ speech, pick, signal: stop.signal, waitMs })
        .then(({ outcome, provider }) => {
          state = outcome === 'sem-chave' ? 'pendente' : 'feito'
          if (outcome !== 'assumiu') return
          remember()
          // The user is told that microphone audio now goes to a cloud service.
          warn(`o ditado passou a usar ${provider.name}, porque o reconhecedor escolhido ainda não estava pronto. O áudio do microfone vai para esse serviço.`, { user: true })
        })
        .catch((error) => {
          state = 'pendente'
          const message = error?.message ?? String(error)
          if (!stop.signal.aborted && message !== lastError) warn(`não foi possível escolher um reconhecedor do plugin para o ditado: ${message}`)
          lastError = message
        })
    },
    dispose: () => stop.abort(),
  }
}

/**
 * The key pasted in the screen: recognizes the provider by its format (or uses the one the user
 * picked), tests the key only against it, stores it in the vault under the right name and selects
 * its recognizer.
 * @returns outcome 'pronto' (ready), 'guardada' (stored in the vault, but not selected), 'escolher'
 *   (choose, with choices), 'invalida', 'erro' (nothing stored) or 'recusada' (refused).
 */
export async function saveKey({ key, provider: chosenId }, { entries, credentials, registry, speech, check = checkKey, remember = () => {} }) {
  const value = String(key ?? '').trim()
  if (!value || !KEY_VALUE.test(value) || ENV_LINE.test(value)) return { outcome: 'recusada', message: 'Cole só a chave, sem espaço, aspas ou "NOME=".' }
  const withKeys = entries.filter((entry) => entry.keyName)
  const brief = ({ id, name }) => ({ id, name })
  const candidates = chosenId ? withKeys.filter((entry) => entry.id === chosenId) : suspects(value, withKeys)
  if (candidates.length !== 1) return { outcome: 'escolher', choices: (candidates.length > 1 ? candidates : withKeys).map(brief) }
  const entry = candidates[0]
  const { verdict, detail } = await check(entry, value)
  if (verdict === 'invalida' || verdict === 'erro') return { outcome: verdict, provider: brief(entry), message: detail }
  try {
    await credentials.set(credentialRef(entry.keyName), value)
  } catch (error) {
    return { outcome: 'erro', provider: brief(entry), message: `o cofre do Harness não guardou a chave: ${error?.message ?? error}` }
  }
  // From here on the key is already in the vault: a failure must not say nothing was stored.
  try {
    await registry.refresh()
    if (typeof speech.configure === 'function') {
      const language = typeof speech.snapshot === 'function' ? speech.snapshot().selection.language : 'auto'
      await select(speech, entry, language)
    }
  } catch (error) {
    return { outcome: 'guardada', provider: brief(entry), message: error?.message ?? String(error) }
  }
  remember()
  return { outcome: 'pronto', provider: brief(entry), ...(verdict === 'sem-permissao' ? { message: detail } : {}) }
}

/** Each provider's status for the screen, with no key value. */
export async function voiceStatus({ entries, credentials, registry, speech }) {
  const selected = typeof speech.snapshot === 'function' ? speech.snapshot().selection.providerId : undefined
  const active = new Set(registry.active().map((entry) => entry.id))
  const providers = []
  for (const entry of entries) {
    let key = { configured: true, source: 'sem-chave' }
    if (entry.keyName) {
      try {
        const info = await credentials.describe(credentialRef(entry.keyName))
        key = { configured: Boolean(info?.configured), source: info?.source ?? null }
      } catch {
        key = { configured: false, source: null }
      }
    }
    providers.push({
      id: entry.id,
      name: entry.name,
      keyName: entry.keyName || null,
      can: entry.can,
      configured: key.configured,
      source: key.source,
      active: active.has(entry.id),
      selected: selected === ownId(entry),
    })
  }
  return { providers, selected: selected ?? null }
}

export function apply(ctx, config, shared) {
  const entries = []
  for (const entry of voiceEntries(config)) {
    if (!entry.keyName) {
      entries.push(entry)
      continue
    }
    try {
      credentialRef(entry.keyName)
      entries.push(entry)
    } catch {
      shared.warn?.(`o nome da chave de voz "${entry.keyName}" não vale: use letras maiúsculas, números e _, como ELEVENLABS_API_KEY.`, { user: true })
    }
  }
  const resolveKey = async (keyName) => (await ctx.credentials.resolve(credentialRef(keyName)))?.value || ''
  const hasKey = async (keyName) => Boolean(await resolveKey(keyName).catch(() => ''))
  // A dictation failure also becomes a notice of interest to the user: the leader tells them, in plain words.
  const makeProvider = (entry) => {
    const provider = createSpeechProvider({ entry, resolveKey })
    const transcribe = provider.transcribe
    provider.transcribe = async (input, signal) => {
      try {
        return await transcribe(input, signal)
      } catch (error) {
        if (!signal?.aborted) shared.warn?.(`o ditado não funcionou: ${error?.message ?? error}`, { user: true })
        throw error
      }
    }
    return provider
  }
  // Marker that the plugin has already selected itself once in this Harness installation.
  const marker = path.join(dataRoot(config), 'ditado.json')
  const remember = () => {
    mkdirSync(path.dirname(marker), { recursive: true })
    writeFileSync(marker, `${JSON.stringify({ escolhidoEm: new Date().toISOString() })}\n`)
  }
  ctx.effect(() => {
    const warn = (message, options) => shared.warn?.(message, options)
    // The screen rereads the voice status when the bots list revision changes.
    const bump = () => shared.pulse?.bump()
    const registry = createVoiceRegistry({ speech: ctx.speechToText, entries, hasKey, makeProvider, warn, onChange: bump })
    const keyNames = new Set(entries.map((entry) => entry.keyName).filter(Boolean))
    // Key saved or deleted in the vault (by the plugin screen, the Models page or by hand): check again.
    const offKeys = ctx.on?.('credentials/reference-updated', (ref) => {
      if (keyNames.has(String(ref))) registry.refresh()
    })
    const adoption = createAdoption({
      speech: ctx.speechToText,
      // The check at mount and the vault notices are enough: here we only wait for the one in progress.
      pick: async () => {
        await registry.idle()
        return registry.active()[0]
      },
      warn,
      chosenBefore: () => existsSync(marker),
      remember,
    })
    const deps = { entries, credentials: ctx.credentials, registry, speech: ctx.speechToText, remember }
    const voice = {
      /** The language chosen in official dictation, or empty when it is on "automatic". */
      language() {
        const chosen = typeof ctx.speechToText.snapshot === 'function' ? ctx.speechToText.snapshot()?.selection?.language : ''
        return chosen && chosen !== 'auto' ? chosen : ''
      },
      settle: () => adoption.settle(),
      status: () => voiceStatus(deps),
      saveKey: (input) => saveKey(input, deps),
    }
    shared.voice = voice
    // Choice changed in the official list (by the "Voice input" screen or by the plugin): the screen rereads.
    const watch = new AbortController()
    if (typeof ctx.speechToText.follow === 'function') {
      ;(async () => {
        let chosen
        for await (const snapshot of ctx.speechToText.follow(watch.signal)) {
          if (chosen !== undefined && snapshot.selection.providerId !== chosen) bump()
          chosen = snapshot.selection.providerId
        }
      })().catch(() => {})
    }
    // When the app opens, the mount is outside a reload: this attempt already succeeds. Inside a
    // reload, it is refused, and a request from the screen tries again.
    registry.refresh()
    adoption.settle()
    return async () => {
      watch.abort()
      offKeys?.()
      adoption.dispose()
      if (shared.voice === voice) shared.voice = undefined
      await registry.dispose()
    }
  }, 'dsh-open-bots: ditado pelos provedores do usuário')
}
