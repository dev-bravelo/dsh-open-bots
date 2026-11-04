// Voice with no fixed provider: the provider list as data, each key's format, the request in each
// provider's format, the key test against the right provider only, one recognizer per provider with a
// key, the key pasted in the screen, the status for the screen and the automatic choice, once only.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  LANGUAGES,
  adoptIfUnusable,
  adoption,
  apply,
  checkKey,
  createAdoption,
  createSpeechProvider,
  createVoiceRegistry,
  ownId,
  saveKey,
  voiceEntries,
  voiceStatus,
  wavSeconds,
} from '../../src/host/voice.js'
import { VOICE_PROVIDERS, suspects } from '../../src/host/voice-providers.js'

/** A 1 s WAV of silence: 44-byte header and 32,000 bytes of data. */
const SECOND = new Uint8Array(44 + 32000)
const byId = (id, entries = voiceEntries()) => entries.find((entry) => entry.id === id)
const settled = () => new Promise((resolve) => setTimeout(resolve, 10))

function fakeFetch(reply = { status: 200, body: { text: ' Olá, mundo. ' } }) {
  const calls = []
  const impl = async (url, init) => {
    const fields = init.body instanceof FormData ? Object.fromEntries([...init.body.entries()].map(([key, value]) => [key, typeof value === 'string' ? value : `<${value.type}>`])) : undefined
    calls.push({ url, init, fields })
    return { ok: reply.status < 400, status: reply.status, json: async () => reply.body }
  }
  return { impl, calls }
}

test('the list: known providers with the Harness key names; adjustments and own server through the configuration', () => {
  assert.deepEqual(
    VOICE_PROVIDERS.map((provider) => [provider.id, provider.keyName, provider.format]),
    [
      ['elevenlabs', 'ELEVENLABS_API_KEY', 'elevenlabs'],
      ['openai', 'OPENAI_API_KEY', 'openai'],
      ['groq', 'GROQ_API_KEY', 'openai'],
      ['mistral', 'MISTRAL_API_KEY', 'openai'],
      ['deepgram', 'DEEPGRAM_API_KEY', 'deepgram'],
    ],
  )
  const entries = voiceEntries({
    voice: { providers: { groq: { sttModel: 'whisper-large-v3', baseURL: 'https://proxy.local/v1/' } }, custom: { baseURL: 'http://localhost:8000/v1/', name: 'Whisper da casa' } },
  })
  assert.equal(byId('groq', entries).sttModel, 'whisper-large-v3')
  assert.equal(byId('groq', entries).baseURL, 'https://proxy.local/v1')
  assert.deepEqual(byId('proprio', entries), { id: 'proprio', name: 'Whisper da casa', keyName: '', format: 'openai', baseURL: 'http://localhost:8000/v1', sttModel: 'whisper-1', can: ['ditado'] })
  assert.equal(byId('proprio'), undefined, 'without voice.custom, there is no own server')
  assert.equal(wavSeconds(SECOND), 1)
  assert.equal(wavSeconds(new Uint8Array(10)), 0)
})

test('the key format points to the provider; a key from another service or with no known format points to none', () => {
  const ids = (key) => suspects(key).map((provider) => provider.id)
  assert.deepEqual(ids(`sk_${'a1'.repeat(24)}`), ['elevenlabs'])
  assert.deepEqual(ids(`sk-proj-${'A'.repeat(40)}`), ['openai'])
  assert.deepEqual(ids(`sk-${'b'.repeat(20)}T3BlbkFJ${'b'.repeat(20)}`), ['openai'], 'old OpenAI key')
  assert.deepEqual(ids(`sk-${'0f'.repeat(16)}`), [], 'DeepSeek also uses sk-: it does not go to OpenAI')
  assert.deepEqual(ids(`gsk_${'C'.repeat(52)}`), ['groq'])
  assert.deepEqual(ids(`sk-ant-${'d'.repeat(40)}`), [], 'Anthropic')
  assert.deepEqual(ids(`sk-or-${'d'.repeat(40)}`), [], 'OpenRouter')
  assert.deepEqual(ids('0123456789abcdef0123456789abcdef01234567'), [])
})

test('dictation in the ElevenLabs format: WAV file, model and language; "auto" leaves the language to the provider', async () => {
  const { impl, calls } = fakeFetch()
  const provider = createSpeechProvider({ entry: byId('elevenlabs'), resolveKey: async (name) => (name === 'ELEVENLABS_API_KEY' ? 'chave-teste' : ''), fetchImpl: impl })
  assert.deepEqual(provider.info, { id: 'open-bots-elevenlabs', name: 'ElevenLabs (dsh-open-bots)', location: 'cloud', languages: LANGUAGES })
  const result = await provider.transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal)
  assert.equal(result.text, 'Olá, mundo.')
  assert.equal(result.audioSeconds, 1)
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/speech-to-text')
  assert.deepEqual(calls[0].init.headers, { 'xi-api-key': 'chave-teste' })
  assert.deepEqual(calls[0].fields, { file: '<audio/wav>', model_id: 'scribe_v2', language_code: 'pt' })
  await provider.transcribe({ audio: SECOND, language: 'auto' }, new AbortController().signal)
  assert.equal(calls[1].fields.language_code, undefined)
})

test('dictation in the OpenAI format (Groq): /audio/transcriptions with Bearer; a local own server without a key is "local"', async () => {
  const { impl, calls } = fakeFetch()
  await createSpeechProvider({ entry: byId('groq'), resolveKey: async () => 'k', fetchImpl: impl }).transcribe({ audio: SECOND, language: 'en' }, new AbortController().signal)
  assert.equal(calls[0].url, 'https://api.groq.com/openai/v1/audio/transcriptions')
  assert.deepEqual(calls[0].init.headers, { authorization: 'Bearer k' })
  assert.deepEqual(calls[0].fields, { file: '<audio/wav>', model: 'whisper-large-v3-turbo', language: 'en' })
  const own = byId('proprio', voiceEntries({ voice: { custom: { baseURL: 'http://127.0.0.1:9000/v1' } } }))
  const local = createSpeechProvider({ entry: own, resolveKey: async () => assert.fail('no key, does not read the vault'), fetchImpl: impl })
  assert.equal(local.info.location, 'host-local')
  await local.transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal)
  assert.deepEqual(calls[1].init.headers, {})
})

test('with no key, or a provider error, the message says what happened and which provider it was', async () => {
  const noKey = createSpeechProvider({ entry: byId('openai'), resolveKey: async () => '', fetchImpl: fakeFetch().impl })
  await assert.rejects(noKey.transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal), /Ditado \(OpenAI\): falta a chave OPENAI_API_KEY/)
  const quota = fakeFetch({ status: 401, body: { detail: { status: 'quota_exceeded', message: 'This request exceeds your quota.' } } })
  const failing = createSpeechProvider({ entry: byId('elevenlabs'), resolveKey: async () => 'k', fetchImpl: quota.impl })
  await assert.rejects(failing.transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal), /Ditado \(ElevenLabs\): HTTP 401: This request exceeds your quota\./)
})

test('a provider that does not respond becomes a timeout error; cancelling is still cancelling', async () => {
  // Like the real fetch: an already aborted signal refuses at once; otherwise, it waits for the cancellation.
  const hang = async (url, init) =>
    new Promise((_resolve, reject) => {
      if (init.signal.aborted) return reject(init.signal.reason)
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
  const slow = createSpeechProvider({ entry: byId('elevenlabs'), resolveKey: async () => 'k', fetchImpl: hang, timeoutMs: 20 })
  await assert.rejects(slow.transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal), /não respondeu em 0.02 s/)
  const abort = new AbortController()
  const pending = createSpeechProvider({ entry: byId('elevenlabs'), resolveKey: async () => 'k', fetchImpl: hang, timeoutMs: 10_000 }).transcribe({ audio: SECOND, language: 'pt' }, abort.signal)
  abort.abort()
  await assert.rejects(pending, (error) => !/não respondeu/.test(String(error?.message ?? error)))
})

test('key test: a light request on the provider itself; valid, no permission, invalid or error', async () => {
  const ok = fakeFetch({ status: 200, body: {} })
  assert.deepEqual(await checkKey(byId('groq'), 'gsk_x', { fetchImpl: ok.impl }), { verdict: 'ok', detail: '' })
  assert.equal(ok.calls[0].url, 'https://api.groq.com/openai/v1/models')
  assert.equal(ok.calls[0].init.method, 'GET')
  assert.deepEqual(ok.calls[0].init.headers, { authorization: 'Bearer gsk_x' })
  const bad = fakeFetch({ status: 401, body: { error: { message: 'Invalid API Key' } } })
  assert.deepEqual(await checkKey(byId('openai'), 'sk-x', { fetchImpl: bad.impl }), { verdict: 'invalida', detail: 'Invalid API Key' })
  const scoped = fakeFetch({ status: 401, body: { detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission models_read.' } } })
  assert.equal((await checkKey(byId('elevenlabs'), 'sk_x', { fetchImpl: scoped.impl })).verdict, 'sem-permissao')
  assert.equal(scoped.calls[0].url, 'https://api.elevenlabs.io/v1/user')
  assert.equal(scoped.calls[0].init.headers['xi-api-key'], 'sk_x')
  const forbidden = fakeFetch({ status: 403, body: { detail: { code: 'insufficient_permissions' } } })
  assert.equal((await checkKey(byId('elevenlabs'), 'sk_x', { fetchImpl: forbidden.impl })).verdict, 'sem-permissao')
  const wrong = fakeFetch({ status: 401, body: { detail: { code: 'invalid_api_key', message: 'Invalid API key' } } })
  assert.equal((await checkKey(byId('elevenlabs'), 'sk_x', { fetchImpl: wrong.impl })).verdict, 'invalida')
  // Real ElevenLabs response to a tampered key (2026-11-01): 400, not 401.
  const tampered = fakeFetch({ status: 400, body: { detail: { message: 'API key is invalid.' } } })
  assert.deepEqual(await checkKey(byId('elevenlabs'), 'sk_x', { fetchImpl: tampered.impl }), { verdict: 'invalida', detail: 'API key is invalid.' })
  const deepgram = fakeFetch({ status: 401, body: { err_code: 'INVALID_AUTH', err_msg: 'Invalid credentials.' } })
  assert.equal((await checkKey(byId('deepgram'), 'dg', { fetchImpl: deepgram.impl })).verdict, 'invalida')
  assert.equal(deepgram.calls[0].url, 'https://api.deepgram.com/v1/auth/token')
  assert.deepEqual(deepgram.calls[0].init.headers, { authorization: 'Token dg' })
  const down = fakeFetch({ status: 503, body: { message: 'manutenção' } })
  assert.deepEqual(await checkKey(byId('openai'), 'sk-x', { fetchImpl: down.impl }), { verdict: 'erro', detail: 'HTTP 503: manutenção' })
  const offline = await checkKey(byId('openai'), 'sk-x', { fetchImpl: async () => Promise.reject(new Error('getaddrinfo ENOTFOUND')) })
  assert.deepEqual(offline, { verdict: 'erro', detail: 'getaddrinfo ENOTFOUND' })
})

/** Fake voice service: stores registrations, yields the given readings, then waits like the real one when nothing changes. */
function fakeSpeech(snapshots = [], selection = { providerId: 'sensevoice-local', language: 'auto' }) {
  const speech = {
    configured: [],
    registered: new Map(),
    followed: 0,
    register(provider) {
      if (speech.registered.has(provider.info.id)) throw new Error(`Speech provider already registered: ${provider.info.id}`)
      speech.registered.set(provider.info.id, provider)
      return async () => speech.registered.delete(provider.info.id)
    },
    snapshot: () => ({ providers: [], selection }),
    async *follow(signal) {
      speech.followed += 1
      signal.throwIfAborted()
      for (const snapshot of snapshots) yield snapshot
      await new Promise((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })))
    },
    async configure(patch) {
      speech.configured.push(patch)
    },
  }
  return speech
}

/** Fake vault: keys by name, with writing and a description without the value. */
function fakeVault(values = {}) {
  const vault = {
    values: { ...values },
    sets: [],
    resolve: async (ref) => (vault.values[String(ref)] ? { value: vault.values[String(ref)], source: 'file' } : undefined),
    describe: async (ref) => (vault.values[String(ref)] ? { configured: true, source: 'file', writable: true } : { configured: false, writable: true }),
    set: async (ref, value) => {
      vault.sets.push(String(ref))
      vault.values[String(ref)] = value
    },
  }
  return vault
}

const makeProvider = (entry) => ({ info: { id: ownId(entry), name: entry.name } })

test('one recognizer per provider with a key; a new key registers, a deleted one removes; an own server without a key is included', async () => {
  const speech = fakeSpeech()
  const keys = new Set(['GROQ_API_KEY'])
  const warnings = []
  const entries = voiceEntries({ voice: { custom: { baseURL: 'http://localhost:8000/v1' } } })
  const registry = createVoiceRegistry({ speech, entries, hasKey: async (name) => keys.has(name), makeProvider, warn: (message) => warnings.push(message) })
  await registry.refresh()
  assert.deepEqual([...speech.registered.keys()], ['open-bots-groq', 'open-bots-proprio'])
  assert.deepEqual(registry.active().map((entry) => entry.id), ['groq', 'proprio'])
  keys.add('ELEVENLABS_API_KEY')
  keys.delete('GROQ_API_KEY')
  await registry.refresh()
  assert.deepEqual([...speech.registered.keys()].sort(), ['open-bots-elevenlabs', 'open-bots-proprio'])
  assert.deepEqual(registry.active().map((entry) => entry.id), ['elevenlabs', 'proprio'], 'in list order')
  // An id already taken by another plugin becomes a warning, without taking the others down.
  speech.registered.set('open-bots-openai', {})
  keys.add('OPENAI_API_KEY')
  await registry.refresh()
  assert.match(warnings[0], /não foi possível registrar OpenAI para o ditado: Speech provider already registered/)
  await registry.dispose()
  assert.deepEqual([...speech.registered.keys()], ['open-bots-openai'])
})

test('pasted key: the format points to the provider, the key is tested only there, stored under the right name and the recognizer is selected', async () => {
  const speech = fakeSpeech([], { providerId: 'sensevoice-local', language: 'pt' })
  const credentials = fakeVault()
  const entries = voiceEntries()
  const registry = createVoiceRegistry({ speech, entries, hasKey: async (name) => Boolean(credentials.values[name]), makeProvider, warn: () => {} })
  const checked = []
  let remembered = 0
  const deps = { entries, credentials, registry, speech, check: async (entry) => (checked.push(entry.id), { verdict: 'ok', detail: '' }), remember: () => (remembered += 1) }
  const key = `gsk_${'C'.repeat(52)}`
  const result = await saveKey({ key: `  ${key}\n` }, deps)
  assert.deepEqual(result, { outcome: 'pronto', provider: { id: 'groq', name: 'Groq' } })
  assert.ok(!JSON.stringify(result).includes(key), 'the key never comes back in the response')
  assert.deepEqual(checked, ['groq'], 'tested only on the provider that matches the format')
  assert.deepEqual(credentials.sets, ['GROQ_API_KEY'])
  assert.equal(credentials.values.GROQ_API_KEY, key)
  assert.ok(speech.registered.has('open-bots-groq'))
  assert.deepEqual(speech.configured, [{ providerId: 'open-bots-groq' }])
  assert.equal(remembered, 1)
})

test('key with no known format: asks for the provider and tests none; once the provider is chosen, tests only it', async () => {
  const speech = fakeSpeech()
  const credentials = fakeVault()
  const entries = voiceEntries({ voice: { custom: { baseURL: 'http://localhost:8000/v1' } } })
  const registry = createVoiceRegistry({ speech, entries, hasKey: async () => false, makeProvider, warn: () => {} })
  const checked = []
  const deps = { entries, credentials, registry, speech, check: async (entry) => (checked.push(entry.id), { verdict: 'invalida', detail: 'Invalid API Key' }) }
  const unknown = await saveKey({ key: '0123456789abcdef0123456789abcdef01234567' }, deps)
  assert.deepEqual(unknown, {
    outcome: 'escolher',
    choices: [
      { id: 'elevenlabs', name: 'ElevenLabs' },
      { id: 'openai', name: 'OpenAI' },
      { id: 'groq', name: 'Groq' },
      { id: 'mistral', name: 'Mistral' },
      { id: 'deepgram', name: 'Deepgram' },
    ],
  })
  assert.deepEqual(checked, [])
  const refused = await saveKey({ key: '0123456789abcdef0123456789abcdef01234567', provider: 'openai' }, deps)
  assert.deepEqual(refused, { outcome: 'invalida', provider: { id: 'openai', name: 'OpenAI' }, message: 'Invalid API Key' })
  assert.deepEqual(checked, ['openai'])
  assert.deepEqual(credentials.sets, [], 'a refused key does not go to the vault')
  assert.deepEqual(speech.configured, [])
})

test('a key with spaces, quotes or NAME= is refused before leaving the computer; no test permission is still valid', async () => {
  const deps = { entries: voiceEntries(), credentials: fakeVault(), registry: { refresh: async () => {} }, speech: fakeSpeech(), check: async () => assert.fail('does not test') }
  for (const key of ['', 'sk_abc def', '"sk_abc"', `ELEVENLABS_API_KEY=sk_${'a'.repeat(48)}`]) {
    assert.equal((await saveKey({ key }, deps)).outcome, 'recusada', key)
  }
  const scoped = await saveKey({ key: `sk_${'a'.repeat(48)}` }, { ...deps, check: async () => ({ verdict: 'sem-permissao', detail: 'missing the permission models_read' }) })
  assert.deepEqual(scoped, { outcome: 'pronto', provider: { id: 'elevenlabs', name: 'ElevenLabs' }, message: 'missing the permission models_read' })
})

test('status for the screen: each provider with the key stored or not, registered and selected, with no key value', async () => {
  const speech = fakeSpeech([], { providerId: 'open-bots-elevenlabs', language: 'pt' })
  const credentials = fakeVault({ ELEVENLABS_API_KEY: 'segredo-que-nao-volta' })
  const entries = voiceEntries()
  const registry = createVoiceRegistry({ speech, entries, hasKey: async (name) => Boolean(credentials.values[name]), makeProvider, warn: () => {} })
  await registry.refresh()
  const status = await voiceStatus({ entries, credentials, registry, speech })
  assert.ok(!JSON.stringify(status).includes('segredo-que-nao-volta'))
  assert.equal(status.selected, 'open-bots-elevenlabs')
  assert.deepEqual(status.providers[0], { id: 'elevenlabs', name: 'ElevenLabs', keyName: 'ELEVENLABS_API_KEY', can: ['ditado', 'fala', 'ao-vivo'], configured: true, source: 'file', active: true, selected: true })
  assert.deepEqual(status.providers[1], { id: 'openai', name: 'OpenAI', keyName: 'OPENAI_API_KEY', can: ['ditado', 'fala', 'ao-vivo'], configured: false, source: null, active: false, selected: false })
})

/** Reading from the official service: recognizers [id, phase] and the current choice. */
function snap(chosen, providers, language = 'auto') {
  return { providers: providers.map(([id, phase]) => ({ id, preparation: { phase } })), selection: { providerId: chosen, language } }
}

const LOCAL = 'sensevoice-local'
const OWN = 'open-bots-elevenlabs'
const pick = async () => byId('elevenlabs')

test('selection rule: what works or is getting ready stays; what does not work or is missing gives way to the plugin', () => {
  assert.equal(adoption(snap(OWN, [[OWN, 'ready']])), 'manter')
  for (const phase of ['ready', 'standby', 'waking']) assert.equal(adoption(snap(LOCAL, [[LOCAL, phase]])), 'manter', phase)
  for (const phase of ['unprepared', 'cancelled', 'failed']) assert.equal(adoption(snap(LOCAL, [[LOCAL, phase]])), 'assumir', phase)
  for (const phase of ['checking', 'loading', 'downloading', 'cancelling']) {
    assert.equal(adoption(snap(LOCAL, [[LOCAL, phase]])), 'esperar', phase)
    assert.equal(adoption(snap(LOCAL, [[LOCAL, phase]]), { expired: true }), 'manter', `${phase} at the end of the time limit`)
  }
  assert.equal(adoption(snap(LOCAL, [[OWN, 'ready']])), 'esperar')
  assert.equal(adoption(snap(LOCAL, [[OWN, 'ready']]), { expired: true }), 'assumir')
  // A state this version does not know, from a newer Harness: the choice stays.
  assert.equal(adoption(snap(LOCAL, [[LOCAL, 'warming']])), 'manter')
  // A recognizer with no preparation counts as ready, same as the official service.
  assert.equal(adoption({ providers: [{ id: 'nuvem' }], selection: { providerId: 'nuvem', language: 'auto' } }), 'manter')
})

test('the unprepared local gives way to the first provider with a key, through the screen path, with the language kept', async () => {
  const speech = fakeSpeech([snap(LOCAL, [[LOCAL, 'checking']], 'pt'), snap(LOCAL, [[LOCAL, 'unprepared'], [OWN, 'ready']], 'pt')])
  const result = await adoptIfUnusable({ speech, pick, signal: new AbortController().signal, waitMs: 1000 })
  assert.equal(result.outcome, 'assumiu')
  assert.equal(result.provider.id, 'elevenlabs')
  assert.deepEqual(speech.configured, [{ providerId: OWN }])
})

test('a prepared local, or one that finishes checking as ready, stays selected', async () => {
  for (const snapshots of [[snap(LOCAL, [[LOCAL, 'standby']])], [snap(LOCAL, [[LOCAL, 'checking']]), snap(LOCAL, [[LOCAL, 'standby']])]]) {
    const speech = fakeSpeech(snapshots)
    assert.deepEqual(await adoptIfUnusable({ speech, pick, signal: new AbortController().signal, waitMs: 1000 }), { outcome: 'manteve' })
    assert.deepEqual(speech.configured, [])
  }
  // Download in progress at the end of the time limit: the user is preparing the local one.
  const downloading = fakeSpeech([snap(LOCAL, [[LOCAL, 'downloading']])])
  assert.deepEqual(await adoptIfUnusable({ speech: downloading, pick, signal: new AbortController().signal, waitMs: 20 }), { outcome: 'manteve' })
  assert.deepEqual(downloading.configured, [])
})

test('a selected one that does not appear in time gives way to the plugin; a language the plugin does not accept goes back to "auto"', async () => {
  const speech = fakeSpeech([snap('sumiu', [[OWN, 'ready']], 'yue')])
  assert.equal((await adoptIfUnusable({ speech, pick, signal: new AbortController().signal, waitMs: 20 })).outcome, 'assumiu')
  assert.deepEqual(speech.configured, [{ providerId: OWN, language: 'auto' }])
})

test('with no provider that has a key, no API, or the plugin leaving, the choice does not change', async () => {
  const noKey = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  assert.deepEqual(await adoptIfUnusable({ speech: noKey, pick: async () => undefined, signal: new AbortController().signal }), { outcome: 'sem-chave' })
  assert.equal(noKey.followed, 0)
  assert.deepEqual(await adoptIfUnusable({ speech: { register() {} }, pick, signal: new AbortController().signal }), { outcome: 'manteve' })
  const leaving = new AbortController()
  const pending = adoptIfUnusable({ speech: fakeSpeech([snap('sumiu', [])]), pick, signal: leaving.signal, waitMs: 1000 })
  leaving.abort()
  assert.deepEqual(await pending, { outcome: 'manteve' })
})

test('a refused selection stays pending: tries again after the interval, with one notice per reason', async () => {
  let clock = 0
  const warnings = []
  let refusals = 2
  let remembered = 0
  const speech = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  speech.configure = async (patch) => {
    if (refusals-- > 0) throw new Error('HMR transactions cannot be nested')
    speech.configured.push(patch)
  }
  const adopt = createAdoption({ speech, pick, warn: (message) => warnings.push(message), remember: () => (remembered += 1), now: () => clock, retryMs: 1000 })
  adopt.settle()
  await settled()
  adopt.settle()
  await settled()
  assert.equal(speech.followed, 1, 'before the interval, it does not try again')
  clock = 1000
  adopt.settle()
  await settled()
  assert.equal(speech.followed, 2)
  assert.deepEqual(warnings, ['não foi possível escolher um reconhecedor do plugin para o ditado: HMR transactions cannot be nested'])
  assert.equal(remembered, 0)
  clock = 2000
  adopt.settle()
  await settled()
  assert.deepEqual(speech.configured, [{ providerId: OWN }])
  assert.equal(remembered, 1)
  assert.match(warnings.at(-1), /^o ditado passou a usar ElevenLabs, porque/)
  // Unmounted, it no longer tries.
  const idle = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  const gone = createAdoption({ speech: idle, pick, warn: () => {} })
  gone.dispose()
  gone.settle()
  await settled()
  assert.equal(idle.followed, 0)
})

test('with no key yet, the selection stays pending and happens when the key arrives; with the marker, it does not even try', async () => {
  let clock = 0
  let ready
  const speech = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  const adopt = createAdoption({ speech, pick: async () => ready, warn: () => {}, now: () => clock, retryMs: 1000 })
  adopt.settle()
  await settled()
  assert.equal(speech.followed, 0)
  ready = byId('groq')
  clock = 1000
  adopt.settle()
  await settled()
  assert.deepEqual(speech.configured, [{ providerId: 'open-bots-groq' }])
  const marked = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  createAdoption({ speech: marked, pick, warn: () => {}, chosenBefore: () => true }).settle()
  await settled()
  assert.equal(marked.followed, 0)
})

/** Fake module context: voice service, vault, effects and events. */
function fakeContext({ speech, credentials }) {
  const listeners = []
  const effects = []
  return {
    ctx: {
      speechToText: speech,
      credentials,
      effect: (make) => effects.push(make()),
      on: (name, listener) => (listeners.push({ name, listener }), () => {}),
    },
    effects,
    emit: (name, ...args) => listeners.filter((item) => item.name === name).forEach((item) => item.listener(...args)),
  }
}

test('the module: a key in the vault becomes a recognizer; mounting already selects, stores the marker and warns; a new key registers; unmounting removes everything', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-voz-'))
  const speech = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  const credentials = fakeVault({ ELEVENLABS_API_KEY: 'k' })
  const { ctx, effects, emit } = fakeContext({ speech, credentials })
  const warnings = []
  const shared = { warn: (message, options) => warnings.push({ message, ...options }) }
  apply(ctx, { home }, shared)
  await settled()
  assert.deepEqual([...speech.registered.keys()], ['open-bots-elevenlabs'], 'only the provider with a key')
  assert.deepEqual(speech.configured, [{ providerId: OWN }])
  assert.deepEqual(warnings, [
    { message: 'o ditado passou a usar ElevenLabs, porque o reconhecedor escolhido ainda não estava pronto. O áudio do microfone vai para esse serviço.', user: true },
  ])
  assert.ok(JSON.parse(readFileSync(path.join(home, 'ditado.json'), 'utf8')).escolhidoEm)
  // New key in the vault (through the Models page or the plugin screen): the recognizer comes in.
  credentials.values.GROQ_API_KEY = 'g'
  emit('credentials/reference-updated', 'GROQ_API_KEY')
  await settled()
  assert.ok(speech.registered.has('open-bots-groq'))
  assert.equal((await shared.voice.status()).providers.find((row) => row.id === 'groq').active, true)
  await effects[0]()
  assert.equal(speech.registered.size, 0)
  assert.equal(shared.voice, undefined)
  // Mounted again (app reopened), with the marker: the user's choice stays, even an unprepared local one.
  const again = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  const reopened = fakeContext({ speech: again, credentials })
  apply(reopened.ctx, { home }, shared)
  await settled()
  assert.deepEqual(again.configured, [])
  // Unmounting at the end: the automatic choice does not sit waiting out the 30 s limit once the test is over.
  await Promise.all(reopened.effects.map((dispose) => dispose()))
  rmSync(home, { recursive: true, force: true })
})

test('the module: with no key, no recognizer is announced; an invalid key name on the own server warns', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-voz-'))
  const speech = fakeSpeech([snap(LOCAL, [[LOCAL, 'unprepared']])])
  const warnings = []
  const { ctx, effects } = fakeContext({ speech, credentials: fakeVault() })
  apply(ctx, { home, voice: { custom: { baseURL: 'https://minha.voz/v1', apiKeyEnv: 'chave-minha' } } }, { warn: (message, options) => warnings.push({ message, ...options }) })
  await settled()
  assert.equal(speech.registered.size, 0)
  assert.deepEqual(speech.configured, [])
  assert.deepEqual(warnings, [{ message: 'o nome da chave de voz "chave-minha" não vale: use letras maiúsculas, números e _, como ELEVENLABS_API_KEY.', user: true }])
  await Promise.all(effects.map((dispose) => dispose()))
  rmSync(home, { recursive: true, force: true })
})

test('a dictation failure becomes a notice of interest to the user, for the leader to tell', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'open-bots-voz-'))
  const speech = fakeSpeech()
  const warnings = []
  const vault = fakeVault({ OPENAI_API_KEY: 'k' })
  const { ctx, effects } = fakeContext({ speech, credentials: vault })
  apply(ctx, { home }, { warn: (message, options) => warnings.push({ message, ...options }) })
  await settled()
  delete vault.values.OPENAI_API_KEY
  await assert.rejects(speech.registered.get('open-bots-openai').transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal), /falta a chave/)
  assert.deepEqual(warnings.at(-1), { message: 'o ditado não funcionou: Ditado (OpenAI): falta a chave OPENAI_API_KEY (cofre do Harness, ambiente ou .env).', user: true })
  await Promise.all(effects.map((dispose) => dispose()))
  rmSync(home, { recursive: true, force: true })
})

test('OpenAI: gpt-transcribe model with the language hint in languages[]', async () => {
  const { impl, calls } = fakeFetch()
  await createSpeechProvider({ entry: byId('openai'), resolveKey: async () => 'k', fetchImpl: impl }).transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal)
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/transcriptions')
  assert.deepEqual(calls[0].fields, { file: '<audio/wav>', model: 'gpt-transcribe', 'languages[]': 'pt' })
})

test('own format (Deepgram): raw audio, Token key, language in the URL and text at the response path', async () => {
  const reply = { status: 200, body: { results: { channels: [{ alternatives: [{ transcript: ' Bom dia. ' }] }] } } }
  const { impl, calls } = fakeFetch(reply)
  const provider = createSpeechProvider({ entry: byId('deepgram'), resolveKey: async () => 'dg', fetchImpl: impl })
  assert.equal((await provider.transcribe({ audio: SECOND, language: 'pt' }, new AbortController().signal)).text, 'Bom dia.')
  assert.equal(calls[0].url, 'https://api.deepgram.com/v1/listen?model=nova-3&language=pt')
  assert.deepEqual(calls[0].init.headers, { authorization: 'Token dg', 'content-type': 'audio/wav' })
  assert.equal(calls[0].init.body, SECOND, 'the audio goes raw, without multipart')
  await provider.transcribe({ audio: SECOND, language: 'auto' }, new AbortController().signal)
  assert.equal(calls[1].url, 'https://api.deepgram.com/v1/listen?model=nova-3&detect_language=true')
})

test('key accepted but not stored, or stored but not selected: each case with what actually happened', async () => {
  const entries = voiceEntries()
  const key = `gsk_${'C'.repeat(52)}`
  const base = { entries, registry: { refresh: async () => {} }, check: async () => ({ verdict: 'ok', detail: '' }) }
  const lockedVault = { set: async () => Promise.reject(new Error('cofre só de leitura')) }
  assert.deepEqual(await saveKey({ key }, { ...base, credentials: lockedVault, speech: fakeSpeech() }), {
    outcome: 'erro',
    provider: { id: 'groq', name: 'Groq' },
    message: 'o cofre do Harness não guardou a chave: cofre só de leitura',
  })
  const vault = fakeVault()
  const busy = fakeSpeech()
  busy.configure = async () => Promise.reject(new Error('Speech provider is unavailable: open-bots-groq'))
  let remembered = 0
  const kept = await saveKey({ key }, { ...base, credentials: vault, speech: busy, remember: () => (remembered += 1) })
  assert.deepEqual(kept, { outcome: 'guardada', provider: { id: 'groq', name: 'Groq' }, message: 'Speech provider is unavailable: open-bots-groq' })
  assert.equal(vault.values.GROQ_API_KEY, key, 'the key stayed in the vault')
  assert.equal(remembered, 0)
})

test('registry: a repeated failure warns once; a recognizer coming in or going out notifies the screen', async () => {
  const speech = fakeSpeech()
  speech.registered.set('open-bots-groq', {})
  const warnings = []
  let changes = 0
  const keys = new Set(['GROQ_API_KEY'])
  const registry = createVoiceRegistry({ speech, entries: voiceEntries(), hasKey: async (name) => keys.has(name), makeProvider, warn: (message) => warnings.push(message), onChange: () => (changes += 1) })
  await registry.refresh()
  await registry.refresh()
  assert.equal(warnings.length, 1)
  assert.equal(changes, 0)
  keys.add('ELEVENLABS_API_KEY')
  await registry.refresh()
  assert.equal(changes, 1)
  await registry.refresh()
  assert.equal(changes, 1, 'no change, no notice')
})
