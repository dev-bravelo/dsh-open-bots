// Known voice providers, as data: the voice code is the same for all. A new provider is a line in
// VOICE_PROVIDERS; a new request format is an adapter in FORMATS. Key names match the Harness model
// catalog's when the provider is there (OPENAI_API_KEY, GROQ_API_KEY, MISTRAL_API_KEY), so the same
// key serves both.
//
// A key pasted by the user is only tested against the provider whose format it has, or the one the
// user picks: testing one service's key on another's server would hand it to a third party. That is
// why a format only points to a provider when it is certainly theirs; when in doubt, the user chooses.
// No provider documents its key format: the formats below come from what the keys look like
// (survey of 2026-11-01) and serve only as a hint, never to reject a key.
//
// Models checked against each provider's documentation on 2026-11-01.
import { DELIVERY } from './delivery.js'

/**
 * @typedef {object} VoiceProvider
 * @property {string} id - short identity, part of the recognizer id (open-bots-<id>).
 * @property {string} name - name the user sees.
 * @property {string} keyName - key name in the Harness vault and in the environment.
 * @property {RegExp} [keyPattern] - key format, when it belongs to this provider alone; without it, the user chooses.
 * @property {keyof typeof FORMATS} format - request format.
 * @property {string} baseURL - API address.
 * @property {string} sttModel - default dictation model.
 * @property {string} [languageField] - language hint field, when the provider uses another name.
 * @property {string} [ttsModel] - default speech model; without it, the plugin does not speak through this provider.
 * @property {string[]} [voices] - fixed voices, for a provider that does not list the account's voices.
 * @property {string} [liveSttModel] - live listening model for voice mode; with a format that has live.
 * @property {string[]} can - what the provider can do: 'ditado' (dictation), 'fala' (speech), 'ao-vivo' (live).
 */

/** @type {VoiceProvider[]} */
/** The listening keywords as the provider accepts them: no repeats, up to 50, up to 20 letters each. */
export function keytermsOf(terms) {
  const seen = new Set()
  // A single word, written without a list in the configuration, counts as a list of one.
  for (const term of typeof terms === 'string' ? [terms] : terms ?? []) {
    const text = String(term ?? '').trim()
    if (text && text.length <= 20) seen.add(text)
  }
  return [...seen].slice(0, 50)
}

export const VOICE_PROVIDERS = [
  {
    id: 'elevenlabs',
    name: 'ElevenLabs',
    keyName: 'ELEVENLABS_API_KEY',
    keyPattern: /^sk_[A-Za-z0-9]{32,}$/,
    format: 'elevenlabs',
    baseURL: 'https://api.elevenlabs.io/v1',
    sttModel: 'scribe_v2',
    // Speech with emotion tags ([laughs], [sighs]...), in Portuguese.
    ttsModel: 'eleven_v4_turbo',
    // Live listening for voice mode, over WebSocket.
    liveSttModel: 'scribe_v2_realtime',
    can: ['ditado', 'fala', 'ao-vivo'],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    keyName: 'OPENAI_API_KEY',
    // Project, service and admin keys, and the old ones, which carry "OpenAI" in base64
    // (T3BlbkFJ). Any "sk-" is not enough: DeepSeek also uses "sk-".
    keyPattern: /^sk-(?:(?:proj|svcacct|None|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]*T3BlbkFJ[A-Za-z0-9_-]*)$/,
    format: 'openai',
    baseURL: 'https://api.openai.com/v1',
    sttModel: 'gpt-transcribe',
    // With gpt-transcribe, the language hint goes in languages[], instead of language.
    languageField: 'languages[]',
    ttsModel: 'gpt-4o-mini-tts',
    // The stock voices; the documentation recommends marin and cedar.
    voices: ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'],
    can: ['ditado', 'fala', 'ao-vivo'],
  },
  {
    id: 'groq',
    name: 'Groq',
    keyName: 'GROQ_API_KEY',
    keyPattern: /^gsk_[A-Za-z0-9]{20,}$/,
    format: 'openai',
    baseURL: 'https://api.groq.com/openai/v1',
    sttModel: 'whisper-large-v3-turbo',
    can: ['ditado'],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    keyName: 'MISTRAL_API_KEY',
    format: 'openai',
    baseURL: 'https://api.mistral.ai/v1',
    sttModel: 'voxtral-mini-transcribe-latest',
    // Mistral speech (/audio/speech) has its own fields, not yet checked with a real key.
    can: ['ditado', 'ao-vivo'],
  },
  {
    id: 'deepgram',
    name: 'Deepgram',
    keyName: 'DEEPGRAM_API_KEY',
    format: 'deepgram',
    baseURL: 'https://api.deepgram.com/v1',
    sttModel: 'nova-3',
    can: ['ditado', 'ao-vivo'],
  },
]

/** A voice's short name: the ElevenLabs library appends the style to the name ("Thais - Youthful and Feminine"). */
export const shortName = (name) => String(name ?? '').split(' - ')[0].trim()

/** The providers whose key format matches the given key. */
export function suspects(key, providers = VOICE_PROVIDERS) {
  return providers.filter((provider) => provider.keyPattern?.test(key))
}

/** Common verdict for the key test: 2xx is valid, 401 is an invalid key, 403 is a key without the test permission. */
function httpVerdict(status) {
  if (status >= 200 && status < 300) return 'ok'
  if (status === 401) return 'invalida'
  if (status === 403) return 'sem-permissao'
  return undefined
}

/**
 * Request formats. Each one builds the dictation request (multipart with fields, or raw audio with
 * raw), says where the text comes from, builds the key test and says what the test response
 * means: 'ok', 'sem-permissao' (the key is valid but does not open the test) or 'invalida'. Any
 * other status is a provider or network error.
 */
export const FORMATS = {
  elevenlabs: {
    transcription: ({ baseURL, key, model, language }) => ({
      url: `${baseURL}/speech-to-text`,
      headers: { 'xi-api-key': key },
      fields: { model_id: model, ...(language ? { language_code: language } : {}) },
    }),
    // Reading the account costs no credit. A restricted key without read permission is still valid.
    check: ({ baseURL, key }) => ({ url: `${baseURL}/user`, headers: { 'xi-api-key': key } }),
    // Seen on 2026-11-01: a tampered key returns HTTP 400 and "API key is invalid.", not the 401
    // from the documentation; the text decides before the status.
    verdict(status, body) {
      const detail = JSON.stringify(body?.detail ?? body ?? '')
      if (status >= 200 && status < 300) return 'ok'
      if (/missing_permissions|insufficient_permissions/.test(detail)) return 'sem-permissao'
      if (/invalid_api_key|missing_api_key|api key is invalid/i.test(detail)) return 'invalida'
      return httpVerdict(status)
    },
    // Speech without streaming, the whole audio in one response: v4 Turbo speaks through here (seen on 2026-11-01).
    speech: ({ baseURL, key, model, voice, text, language }) => ({
      url: `${baseURL}/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_64`,
      headers: { 'xi-api-key': key, 'content-type': 'application/json' },
      body: { text, model_id: model, ...(language ? { language_code: language } : {}) },
    }),
    voiceList: ({ baseURL, key }) => ({ url: `${baseURL}/voices`, headers: { 'xi-api-key': key } }),
    // Stock voices (premade) speak English by default; the others are the ones the user saved.
    voicesOf: (body) =>
      (body?.voices ?? []).map((voice) => ({
        id: voice.voice_id,
        name: shortName(voice.name),
        language: voice.labels?.language ?? '',
        gender: voice.labels?.gender ?? '',
        own: voice.category !== 'premade',
      })),
    // The ElevenLabs voice library (GET /v1/shared-voices, read on 2026-11-01). Listening is free
    // (preview_url). Adding to the account takes no slot, but only works on a paid plan; rate is the
    // per-character price multiplier (2 = double the credit).
    library: {
      search: ({ baseURL, key, language, query, gender, pageSize = 12 }) => {
        const params = new URLSearchParams({ page_size: String(pageSize), sort: 'trending' })
        if (language) params.set('language', language)
        if (gender) params.set('gender', gender)
        if (query) params.set('search', query)
        return { url: `${baseURL}/shared-voices?${params}`, headers: { 'xi-api-key': key } }
      },
      voicesOf: (body) =>
        (body?.voices ?? []).map((voice) => ({
          id: voice.voice_id,
          ownerId: voice.public_owner_id,
          name: shortName(voice.name),
          language: voice.language ?? '',
          accent: voice.accent ?? '',
          gender: voice.gender ?? '',
          age: voice.age ?? '',
          descriptive: voice.descriptive ?? '',
          useCase: voice.use_case ?? '',
          preview: voice.preview_url ?? '',
          rate: Number(voice.rate) > 0 ? Number(voice.rate) : 1,
        })),
      add: ({ baseURL, key, ownerId, id, name }) => ({
        url: `${baseURL}/voices/add/${encodeURIComponent(ownerId)}/${encodeURIComponent(id)}`,
        headers: { 'xi-api-key': key, 'content-type': 'application/json' },
        body: { new_name: name },
      }),
      addedId: (body) => body?.voice_id,
    },
    // Voice created from a description (POST /v1/text-to-voice/design generates 3 previews and costs credit;
    // POST /v1/text-to-voice saves the chosen one and takes an account slot).
    design: {
      model: 'eleven_ttv_v3',
      previews: ({ baseURL, key, description, text, model }) => ({
        url: `${baseURL}/text-to-voice/design`,
        headers: { 'xi-api-key': key, 'content-type': 'application/json' },
        body: { voice_description: description, model_id: model, ...(text ? { text } : { auto_generate_text: true }) },
      }),
      previewsOf: (body) =>
        (body?.previews ?? []).map((preview) => ({
          id: preview.generated_voice_id,
          audio: preview.audio_base_64 ?? '',
          mediaType: preview.media_type || 'audio/mpeg',
          seconds: Number(preview.duration_secs) || 0,
        })),
      save: ({ baseURL, key, generatedId, name, description }) => ({
        url: `${baseURL}/text-to-voice`,
        headers: { 'xi-api-key': key, 'content-type': 'application/json' },
        body: { voice_name: name, voice_description: description, generated_voice_id: generatedId },
      }),
      savedId: (body) => body?.voice_id,
      // Account voice slots: how many are used and the plan limit.
      slots: ({ baseURL, key }) => ({ url: `${baseURL}/user/subscription`, headers: { 'xi-api-key': key } }),
      slotsOf: (body) => ({ used: Number(body?.voice_slots_used) || 0, limit: Number(body?.voice_limit) || 0 }),
    },
    // v3 and v4 understand the emotion tags in square brackets; the other models would read them aloud.
    // Tagging is not only emotion: pauses, breaths and delivery come along (see delivery.js).
    delivery: (model) => (/^eleven_v[34]/.test(model) ? DELIVERY['audio-tags'] : null),
    // Voice mode: the interface talks straight to ElevenLabs over WebSocket, with a single-use token per
    // connection (15 min). Speech uses the multi-context dialogue, which accepts v4 Turbo; its token
    // is of type ttd_websocket, which the documentation does not list (tested on 2026-11-01).
    live: {
      token: ({ baseURL, key, kind }) => ({
        url: `${baseURL}/single-use-token/${kind === 'fala' ? 'ttd_websocket' : 'realtime_scribe'}`,
        headers: { 'xi-api-key': key },
      }),
      tokenOf: (body) => body?.token,
      // output: 'pcm' for voice mode (plays without decoding) or 'mp3' for streamed "Listen", which the
      // browser plays at the bot's speed without changing the pitch.
      url({ baseURL, kind, token, ttsModel, sttModel, language, output = 'pcm', keyterms = [] }) {
        const base = baseURL.replace(/^http/, 'ws')
        if (kind === 'fala') {
          const params = new URLSearchParams({ model_id: ttsModel, output_format: output === 'mp3' ? 'mp3_44100_64' : 'pcm_24000', single_use_token: token })
          if (language) params.set('language_code', language)
          return `${base}/text-to-dialogue/multi-stream-input?${params}`
        }
        // End of a chunk after 1.2 s of silence: 0.5 cut the sentence at a natural pause, in testing; with
        // 0.7 the speaker felt they were not allowed to finish; and short chunks are transcribed without
        // the rest of the sentence, making more mistakes (2026-11-02). The interface still waits 1.2 s
        // for more speech.
        // filter_background_audio: the provider ignores background voices (TV, the bot's voice leaking
        // from the headphones).
        const params = new URLSearchParams({ model_id: sttModel, token, audio_format: 'pcm_16000', commit_strategy: 'vad', vad_silence_threshold_secs: '1.2', filter_background_audio: 'true' })
        if (language) params.set('language_code', language)
        // Words to recognize better (bot and user names): up to 50, up to 20 letters each.
        for (const term of keytermsOf(keyterms)) params.append('keyterms', term)
        return `${base}/speech-to-text/realtime?${params}`
      },
    },
  },
  openai: {
    transcription: ({ baseURL, key, model, language, languageField = 'language' }) => ({
      url: `${baseURL}/audio/transcriptions`,
      headers: key ? { authorization: `Bearer ${key}` } : {},
      fields: { model, ...(language ? { [languageField]: language } : {}) },
    }),
    check: ({ baseURL, key }) => ({ url: `${baseURL}/models`, headers: { authorization: `Bearer ${key}` } }),
    verdict: httpVerdict,
    speech: ({ baseURL, key, model, voice, text }) => ({
      url: `${baseURL}/audio/speech`,
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' },
      body: { model, voice, input: text, response_format: 'mp3' },
    }),
    // The OpenAI format understands no markup at all; the text goes in as is.
    delivery: () => null,
  },
  deepgram: {
    // The audio goes raw; with no language, Deepgram assumes English, so "auto" asks for detection.
    transcription: ({ baseURL, key, model, language }) => ({
      url: `${baseURL}/listen?${new URLSearchParams({ model, ...(language ? { language } : { detect_language: 'true' }) })}`,
      headers: { authorization: `Token ${key}`, 'content-type': 'audio/wav' },
      raw: true,
    }),
    text: (body) => body?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? '',
    check: ({ baseURL, key }) => ({ url: `${baseURL}/auth/token`, headers: { authorization: `Token ${key}` } }),
    verdict: httpVerdict,
  },
}
