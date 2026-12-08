// UI channel: exact routes on the official /api (ctx.connection.fetch.register): module state
// with the notices, the bot list (with the photo address through the official /api/file route),
// the model catalog and the UI actions. The list is a response that waits for a change: the UI
// sends the last revision it saw (since) and the deadline (wait), and the response goes out
// when something changes.
import path from 'node:path'
import { json } from '../shared/http.js'
import { dataRoot } from '../shared/paths.js'
import { appearancePatch, largePhoto, photosDir } from './appearance.js'
import { USER } from './rooms.js'

export const name = 'api'
export const inject = ['connection']

export const STATUS_PATH = '/api/open-bots/status'
export const BOTS_PATH = '/api/open-bots/bots'
export const ACTION_PATH = '/api/open-bots/action'
export const MODELS_PATH = '/api/open-bots/models'
export const VOICE_PATH = '/api/open-bots/voice'
export const SPEAK_PATH = '/api/open-bots/speak'
export const VOICES_PATH = '/api/open-bots/voices'
export const LIVE_PATH = '/api/open-bots/live'
export const MEDIA_PATH = '/api/open-bots/media'
export const MEDIA_FILE_PATH = '/api/open-bots/media/file'
/** Maximum deadline of the waiting response; the UI asks again right after. */
export const MAX_WAIT_MS = 25_000

/** The UI reads the photo through the Harness's official route, which already serves local files. */
const fileUrl = (root, bot, file) => (file ? `/api/file?path=${encodeURIComponent(path.join(photosDir(root, bot.id), file))}` : '')
const photoUrl = (root, bot) => fileUrl(root, bot, bot.appearance?.photo)
/** The large photo, for the voice screen; empty when the photo predates it (the screen uses the thumbnail). */
const photoLargeUrl = (root, bot) => fileUrl(root, bot, largePhoto(root, bot.id, bot.appearance?.photo))

/** The speech service, or the reason there is none. */
function speechOf(shared) {
  if (!shared.speech) throw new Error('a fala está indisponível: o módulo de fala do plugin não está ativo')
  return shared.speech
}

/** The rooms of bots, or the reason there are none. */
function meetingOf(shared) {
  if (!shared.meeting) throw new Error('os grupos de bots estão indisponíveis: o módulo de grupos do plugin não está ativo')
  return shared.meeting
}

/** What the UI can ask of the roster, with the fields of each request. */
const ACTIONS = {
  create: (roster, p) => roster.create({ name: p.name, title: p.title, description: p.description, model: p.model }),
  setLeader: (roster, p) => roster.setLeader(p.id),
  setModel: (roster, p) => roster.setModel(p.id, p.model ?? null),
  newConversation: (roster, p) => roster.newConversation(p.id),
  conversationFolder: (roster, p) => roster.conversationFolder(p.sessionId),
  startIn: (roster, p) => roster.startIn(p.id, { sessionId: p.sessionId, folder: p.folder ?? null }),
  focus: (roster, p) => roster.focus(p.id),
  remove: (roster, p) => roster.remove(p.id),
  updateIdentity: (_roster, p, shared) =>
    shared.identity.updateIdentity(p.id, Object.fromEntries(['name', 'title', 'description', 'role', 'metodo'].filter((f) => p[f] !== undefined).map((f) => [f, p[f]])), p.motivo),
  updateProfile: (_roster, p, shared) => shared.identity.updateProfile(p.id, { trecho: p.trecho, novo: p.novo, motivo: p.motivo }),
  persona: (_roster, p, shared) => shared.identity.persona(p.id),
  setPersonaPart: (_roster, p, shared) => shared.identity.setPersonaPart(p.id, { parte: p.parte, texto: p.texto, motivo: p.motivo }),
  undo: (_roster, p, shared) => shared.identity.undo(p.id),
  setAppearance: async (roster, p, shared) => {
    if (!roster.get(p.id)) throw new Error('Bot não encontrado.')
    const patch = appearancePatch(p)
    if (p.foto !== undefined) {
      if (p.foto === '' || p.foto === 'nenhuma') patch.photo = ''
      else if (!shared.photos) throw new Error('as fotos estão indisponíveis: o serviço de anexos do Harness não está ativo')
      // Through the UI, the photo arrives as a data URL; "conversa" is not valid outside a conversation.
      else if (!String(p.foto).startsWith('data:')) throw new Error('pela tela, a foto vai como data URL')
      else patch.photo = await shared.photos.save(p.id, { foto: p.foto })
    }
    return shared.identity.updateAppearance(p.id, patch, p.motivo)
  },
  setPermission: (_roster, p, shared) => shared.identity.updatePermission(p.id, p.permission ?? null, p.motivo),
  setVoice: (_roster, p, shared) => speechOf(shared).choose(p.id, { voz: p.voice, velocidade: p.speed, motivo: p.motivo }),
  // New voices via the UI: searching and listening are free; adopting, generating previews and saving are user clicks.
  voiceLibrary: (_roster, p, shared) => speechOf(shared).library(p.id, { busca: p.busca, genero: p.genero }),
  voiceAdopt: (_roster, p, shared) => speechOf(shared).adopt(p.id, { voz: p.voice, motivo: p.motivo ?? 'escolhida na biblioteca, pelo painel' }),
  voiceDesign: (_roster, p, shared) => speechOf(shared).design(p.id, { descricao: p.descricao, amostra: p.amostra }),
  voicePreviews: (_roster, p, shared) => ({ ...speechOf(shared).previews(p.id), found: speechOf(shared).lastSearch(p.id) }),
  voicePreview: (_roster, p, shared) => {
    const { bytes, mediaType } = speechOf(shared).previewAudio(p.id, p.previa)
    return { audio: bytes.toString('base64'), mime: mediaType }
  },
  voiceKeep: (_roster, p, shared) => speechOf(shared).keep(p.id, { previa: p.previa, nome: p.nome, motivo: p.motivo ?? 'prévia escolhida no painel' }),
  // Rooms of bots (meeting.js): create, read, the person's message, and one member's turn.
  rooms: (_roster, _p, shared) => meetingOf(shared).rooms.list(),
  room: (_roster, p, shared) => {
    const room = meetingOf(shared).rooms.get(p.id)
    return room ? { ...room, ...meetingOf(shared).live(p.id) } : null
  },
  roomSay: (_roster, p, shared) => meetingOf(shared).say(p.id, p.texto, { respondeA: p.respondeA }),
  // Editing a group from the screen (plan MT-85): its name, its bots, or the group itself.
  roomEdit: async (_roster, p, shared) => {
    const meeting = meetingOf(shared)
    if (p.nome !== undefined) await meeting.rooms.rename(p.id, p.nome)
    const room = p.membros !== undefined ? await meeting.setMembers(p.id, p.membros) : meeting.rooms.get(p.id)
    shared.pulse?.bump()
    return room ?? null
  },
  roomRemove: (_roster, p, shared) => meetingOf(shared).remove(p.id),
  roomCreate: async (roster, p, shared) => {
    const room = await meetingOf(shared).rooms.create({ nome: p.nome, membros: p.membros, nomes: (p.membros ?? []).map((id) => roster.get(id)?.name).filter(Boolean) })
    // The column shows the new room at once.
    shared.pulse?.bump()
    return room
  },
  roomPost: (_roster, p, shared) => meetingOf(shared).rooms.post(p.id, { de: USER, texto: p.texto, respondeA: p.respondeA }),
  roomTurn: (_roster, p, shared) => meetingOf(shared).turn(p.id, p.bot),
  roomRound: (_roster, p, shared) => meetingOf(shared).round(p.id),
  send: (roster, p, shared) => {
    if (!shared.messages) throw new Error('as mensagens entre bots estão indisponíveis')
    const from = roster.get(p.from)
    if (!from) throw new Error('Bot de origem não encontrado.')
    return shared.messages.send(from, p.to, p.text, { wait: p.wait !== false })
  },
}

/**
 * Write requests only with a body declared as JSON: the browser asks the server first (CORS)
 * before sending that type from another site, so an outside site cannot write or delete anything.
 */
const isJson = (request) => (request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')

export function apply(ctx, config, shared) {
  const root = dataRoot(config)
  // UI requests arrive from outside the Harness reloads: this is where dictation can save
  // the recognizer choice to the profile (see createAdoption in the voice module).
  const route = (routePath, label, fetch, methods = ['GET', 'HEAD']) =>
    ctx.effect(
      () =>
        ctx.connection.fetch.register({
          path: routePath,
          methods,
          requestBody: 'buffered',
          fetch: (request) => {
            shared.voice?.settle()
            return fetch(request)
          },
        }),
      label,
    )

  // UI requests to the roster: { action, ...fields }. Rule errors come back with 400 and the message.
  route(
    ACTION_PATH,
    'dsh-open-bots: rota de ações',
    async (request) => {
      const roster = shared.roster
      if (!roster) return json({ ok: false, error: 'o cadastro de bots está indisponível' }, 503)
      if (!isJson(request)) return json({ ok: false, error: 'o pedido precisa ser JSON (content-type: application/json)' }, 415)
      let body
      try {
        body = await request.json()
      } catch {
        return json({ ok: false, error: 'o pedido não é JSON' }, 400)
      }
      const action = Object.hasOwn(ACTIONS, body?.action) ? ACTIONS[body.action] : undefined
      if (!action) return json({ ok: false, error: `ação desconhecida: ${body?.action}` }, 400)
      try {
        return json({ ok: true, value: (await action(roster, body, shared)) ?? null })
      } catch (error) {
        return json({ ok: false, error: error?.message ?? String(error) }, 400)
      }
    },
    ['POST'],
  )

  route(STATUS_PATH, 'dsh-open-bots: rota de estado', () =>
    json({ plugin: 'dsh-open-bots', modules: shared.status.list(), notices: shared.notices ?? [] }),
  )
  // Bot list with everything the UI shows. With since equal to the current revision, it waits for the
  // next change, up to wait (25 s at most). Without a roster, bots is null and the status says what is missing.
  route(BOTS_PATH, 'dsh-open-bots: rota de bots', async (request) => {
    const params = new URL(request.url, 'http://local').searchParams
    const since = params.get('since')
    if (since && shared.pulse) await shared.pulse.wait(since, Math.min(Number(params.get('wait')) || 0, MAX_WAIT_MS), request.signal)
    const roster = shared.roster
    return json({
      rev: shared.pulse?.rev ?? '',
      modules: shared.status.list(),
      notices: shared.notices ?? [],
      permissionModes: shared.permission?.choices() ?? [],
      // A voice service that speaks exists (with a key): the UI shows "Ouvir" on every conversation.
      speaks: shared.speech ? (await shared.speech.available().catch(() => [])).length > 0 : false,
      // Each bot's failure that has not been explained yet, for a discreet signal in the UI.
      bots: roster
        ? roster.list().map((bot) => ({ ...bot, photoUrl: photoUrl(root, bot), photoLargeUrl: photoLargeUrl(root, bot), failure: shared.failures?.get(bot.id) ?? null }))
        : null,
      // Requests between bots, running and lately ended, so the screen shows the conversation between them.
      requests: shared.messages?.board?.() ?? [],
      // What happened outside a bot's own conversation and entered its history, by conversation and turn (outside.js).
      records: shared.outside?.board?.() ?? [],
      // Rooms of bots, for the column: name, members, the last message and who is taking a turn now.
      rooms: (shared.meeting?.rooms.list() ?? []).map((room) => {
        const live = shared.meeting.live(room.id)
        return { ...room, pensando: live.pensando, trabalhando: live.trabalhando }
      }),
    })
  })
  route(MODELS_PATH, 'dsh-open-bots: rota de modelos', async () => {
    if (!shared.model) return json({ error: 'o módulo de modelo está indisponível' }, 503)
    return json(await shared.model.catalog())
  })
  // Speech: POST { sessionId, messageId, part } gives a chunk of a reply's audio, in the bot's
  // voice; POST { sample: { botId, voice? } } gives a short phrase in a voice, for choosing. The
  // audio goes as base64 inside the JSON, the format the Desktop bridge already carries. With
  // stream: true, the response carries an address with a token so the UI can listen as a stream,
  // straight from the provider.
  route(
    SPEAK_PATH,
    'dsh-open-bots: rota de fala',
    async (request) => {
      if (!shared.speech) return json({ error: 'a fala está indisponível: o módulo de fala do plugin não está ativo' }, 503)
      if (!isJson(request)) return json({ error: 'o pedido precisa ser JSON (content-type: application/json)' }, 415)
      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'o pedido não é JSON' }, 400)
      }
      try {
        // As a stream: the address with a token for the UI to talk straight to the provider, with no audio here.
        if (body?.stream) {
          const sample = body.sample ? { botId: String(body.sample.botId ?? ''), voice: body.sample.voice ? String(body.sample.voice) : undefined } : undefined
          return json(await shared.speech.stream(sample ? { sample } : { sessionId: String(body.sessionId ?? ''), messageId: String(body.messageId ?? '') }))
        }
        const result = body?.sample
          ? await shared.speech.sample(String(body.sample.botId ?? ''), body.sample.voice ? String(body.sample.voice) : undefined)
          : await shared.speech.speak({ sessionId: String(body?.sessionId ?? ''), messageId: String(body?.messageId ?? ''), part: body?.part })
        return json({ ...result, audio: result.audio.toString('base64'), mime: 'audio/mpeg' })
      } catch (error) {
        return json({ error: error?.message ?? String(error) }, 400)
      }
    },
    ['POST'],
  )
  // Voice mode: POST { action, sessionId, kind? }. start turns the mode on in the conversation
  // (its instructions; the model and its reasoning stay as they are) and returns the voice; renew
  // postpones the automatic shutoff; stop turns it off; token gives the single-use address
  // with a token for the UI to speak ('fala') or listen ('escuta') straight to the provider.
  // The key never leaves here.
  route(
    LIVE_PATH,
    'dsh-open-bots: rota do modo voz',
    async (request) => {
      const mode = shared.voiceMode
      if (!mode) return json({ error: 'o modo voz está indisponível: o módulo dele não está ativo' }, 503)
      if (!isJson(request)) return json({ error: 'o pedido precisa ser JSON (content-type: application/json)' }, 415)
      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'o pedido não é JSON' }, 400)
      }
      const sessionId = String(body?.sessionId ?? '')
      const actions = {
        start: () => mode.start(sessionId),
        renew: () => mode.renew(sessionId),
        stop: () => mode.stop(sessionId),
        token: () => mode.token(sessionId, body?.kind),
      }
      const action = Object.hasOwn(actions, body?.action) ? actions[body.action] : undefined
      if (!action) return json({ error: `ação desconhecida: ${body?.action}` }, 400)
      try {
        return json(await action())
      } catch (error) {
        return json({ error: error?.message ?? String(error) }, 400)
      }
    },
    ['POST'],
  )
  // Media of the turns of any conversation (docs/media.md): GET ?session=<id>&turn=<n> gives one turn's
  // images and videos, each with its address on the file route; with turns=<n,m,...> (up to 200) it
  // gives several, reading the log once. The Host part reads them from the log; the interface never
  // sends a path.
  route(MEDIA_PATH, 'dsh-open-bots: rota de mídia', async (request) => {
    if (!shared.media) return json({ error: 'a mídia está indisponível: o módulo de mídia do plugin não está ativo' }, 503)
    const params = new URL(request.url, 'http://local').searchParams
    const session = params.get('session') ?? ''
    try {
      if (params.has('turns')) return json({ turns: await shared.media.listTurns(session, params.get('turns').split(',').map(Number)) })
      return json(await shared.media.list(session, Number(params.get('turn'))))
    } catch (error) {
      return json({ error: error?.message ?? String(error) }, 400)
    }
  })
  // The bytes of one listed file, by id, with byte ranges (206) for the video player.
  route(MEDIA_FILE_PATH, 'dsh-open-bots: rota de arquivo de mídia', async (request) => {
    if (!shared.media) return json({ error: 'a mídia está indisponível: o módulo de mídia do plugin não está ativo' }, 503)
    return shared.media.serve(request)
  })
  // Voices a bot can use: GET ?bot=<id> gives the provider, the current voice and the list, with the cast first.
  route(VOICES_PATH, 'dsh-open-bots: rota de vozes', async (request) => {
    if (!shared.speech) return json({ error: 'a fala está indisponível: o módulo de fala do plugin não está ativo' }, 503)
    const botId = new URL(request.url, 'http://local').searchParams.get('bot') ?? ''
    try {
      return json(await shared.speech.options(botId))
    } catch (error) {
      return json({ error: error?.message ?? String(error) }, 400)
    }
  })
  // Voice: GET gives the status of each provider (no key value); POST { key, provider? } receives
  // the key pasted in the UI. The key never comes back in the response.
  route(
    VOICE_PATH,
    'dsh-open-bots: rota de voz',
    async (request) => {
      if (!shared.voice) return json({ error: 'a voz está indisponível: ligue o "Voice input" no painel de Plugins' }, 503)
      if (request.method !== 'POST') return json(await shared.voice.status())
      if (!isJson(request)) return json({ outcome: 'recusada', message: 'o pedido precisa ser JSON (content-type: application/json)' }, 415)
      let body
      try {
        body = await request.json()
      } catch {
        return json({ outcome: 'recusada', message: 'o pedido não é JSON' }, 400)
      }
      try {
        return json(await shared.voice.saveKey({ key: body?.key, provider: body?.provider }))
      } catch (error) {
        return json({ outcome: 'erro', message: error?.message ?? String(error) }, 500)
      }
    },
    ['GET', 'HEAD', 'POST'],
  )
}
