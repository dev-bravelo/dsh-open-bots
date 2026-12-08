// Adapter for Harness storage (ctx.storageDomain) for the bot roster.
//
// The domain validates each stored record by calling the schema's parse, on open, and the global
// one also with safeParse, when declared. The documentation talks about zod schemas, but the code
// only calls these two methods (checked in 0.2.1-rc.3 and in 0.2.2-alpha.2). Instead of bringing
// zod in as a dependency, the plugin passes its own validators with parse and safeParse; tests
// against the npm Harness warn if a new version asks for more than that.
//
// Writing validates nothing: whoever writes passes the record through parseBot first.
//
// The domain validates each record on open, and an error there stops the whole roster from opening.
// That is why parseBot fixes what it can (cuts long text, replaces non-text with empty, gives a
// name to those without one) and only refuses what cannot be a bot: no object or no id.
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { parseAppearance } from './appearance.js'

/** Version of the stored format. Raising it requires a migration (the architecture's update rule). */
export const FORMAT = 1

export const LIMITS = { name: 60, title: 80, description: 500, role: 80, metodo: 300 }

function invalid(what) {
  throw new Error(`registro inválido no cadastro do dsh-open-bots: ${what}`)
}

function text(value, field, max, { optional = false } = {}) {
  if (value === undefined && optional) return ''
  if (typeof value !== 'string') invalid(`${field} deve ser texto`)
  if (value.length > max) invalid(`${field} passa de ${max} caracteres`)
  return value
}

/** Model chosen for the bot, or null to use the user's default. */
export function parseModel(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) invalid('model deve ser um objeto ou null')
  if (typeof value.provider !== 'string' || typeof value.model !== 'string') invalid('model precisa de provider e model')
  const provider = text(value.provider, 'model.provider', 100).trim()
  const model = text(value.model, 'model.model', 200).trim()
  if (!provider || !model) invalid('model precisa de provider e model')
  const effort = text(value.reasoningEffort, 'model.reasoningEffort', 40, { optional: true }).trim()
  return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
}

/** Voice speeds the UI plays (playbackRate). */
export const SPEED = { min: 0.5, max: 2 }

/**
 * The bot's voice: provider, the voice id at the provider, the name the user sees, speed and
 * language ('' lets the provider decide). null: the bot has no voice yet.
 */
export function parseVoice(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) invalid('voice deve ser um objeto ou null')
  const provider = text(value.provider, 'voice.provider', 40).trim()
  const id = text(value.id, 'voice.id', 200).trim()
  if (!provider || !id) invalid('voice precisa de provider e id')
  const speed = Number(value.speed ?? 1)
  if (!Number.isFinite(speed) || speed < SPEED.min || speed > SPEED.max) invalid(`a velocidade da voz vai de ${SPEED.min} a ${SPEED.max}`)
  return {
    provider,
    id,
    // The name comes from the provider and may be long: it is cut, so it does not keep the voice from being saved.
    name: fixText(value.name, 80).trim(),
    speed: Math.round(speed * 100) / 100,
    language: text(value.language, 'voice.language', 20, { optional: true }).trim(),
  }
}

/** Stored text, fixed: what is not text becomes empty, and what is too long is cut. */
const fixText = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '')

/** How many chosen folders a bot remembers, and the longest path it keeps. */
export const RECENT_FOLDERS = 5
export const FOLDER_MAX = 1000

/** Validates and fixes a stored bot. Fields this version does not know pass through intact. */
export function parseBot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('o bot não é um objeto')
  const bot = { ...raw }
  if (typeof bot.id !== 'string' || !bot.id.trim() || bot.id.length > 40) invalid('id vazio ou inválido')
  bot.name = fixText(bot.name, LIMITS.name).trim() || `Bot ${bot.id}`
  bot.title = fixText(bot.title, LIMITS.title)
  bot.description = fixText(bot.description, LIMITS.description)
  bot.role = fixText(bot.role, LIMITS.role)
  bot.metodo = fixText(bot.metodo, LIMITS.metodo)
  bot.leader = bot.leader === true
  let model = null
  try {
    model = parseModel(bot.model)
  } catch {
    // A corrupted model becomes the user's default.
  }
  bot.model = model
  // The brain left in 0.3.0: its model and on/off fields are dropped here, so they leave the stored
  // record at its next save.
  delete bot.brain
  delete bot.brainMode
  // The current conversation once had a chosen model and no longer follows the default on its own.
  bot.modelPinned = bot.modelPinned === true
  bot.appearance = parseAppearance(bot.appearance)
  let voice = null
  try {
    voice = parseVoice(bot.voice)
  } catch {
    // A corrupted voice becomes "no voice": the bot gets another one the next time it speaks.
  }
  bot.voice = voice
  // Voice mode turned on in the bot's conversation, with the time and whether the reasoning was
  // lowered; kept so the next open can undo it, if the app closed in the middle of the mode.
  const mode = bot.voiceMode
  // conversa: the voice conversation opened for this call (voice.conversation), so a restart can retire it.
  bot.voiceMode =
    mode && typeof mode === 'object' && typeof mode.since === 'string'
      ? {
          since: mode.since.slice(0, 40),
          lowered: mode.lowered === true,
          // base: how many events the voice conversation was born with (the chat's history), for the record of the call.
          ...(typeof mode.conversa === 'string' && mode.conversa ? { conversa: mode.conversa.slice(0, 80), ...(Number.isInteger(mode.base) && mode.base > 0 ? { base: mode.base } : {}) } : {}),
        }
      : null
  // Own permission mode, or null to follow the user's default. The name is checked against the
  // Harness modes at apply time, because the profile may change the list.
  bot.permission = typeof bot.permission === 'string' && bot.permission && bot.permission.length <= 60 ? bot.permission : null
  // Beginning of the bot's last message, for the panel list; whatever does not fit becomes null.
  const last = bot.lastMessage
  bot.lastMessage = last && typeof last.text === 'string' && last.text.length <= 400 && typeof last.at === 'string' ? { text: last.text, at: last.at } : null
  // Folders the person chose for this bot's conversations, newest first (docs/bots-only.md): only a
  // shortcut for the folder menu. The folder of each conversation is the Harness's, not this list.
  bot.recentFolders = Array.isArray(bot.recentFolders)
    ? bot.recentFolders.filter((folder) => typeof folder === 'string' && folder && folder.length <= FOLDER_MAX).slice(0, RECENT_FOLDERS)
    : []
  bot.sessionId = fixText(bot.sessionId, 200)
  bot.previousSessions = Array.isArray(bot.previousSessions) ? bot.previousSessions.filter((id) => typeof id === 'string') : []
  bot.createdAt = fixText(bot.createdAt, 40) || new Date(0).toISOString()
  bot.updatedAt = fixText(bot.updatedAt, 40) || bot.createdAt
  return bot
}

/** Validates the general state: for now, only whether the leader has already been born once. */
export function parseSetup(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('o estado geral não é um objeto')
  return { ...raw, leaderCreated: raw.leaderCreated === true }
}

function schema(parse) {
  return {
    parse,
    safeParse(value) {
      try {
        return { success: true, data: parse(value) }
      } catch (error) {
        return { success: false, error }
      }
    },
  }
}

/** The domain only accepts lowercase letters, digits and "_" in the name. */
export const DOMAIN = defineDomain({
  name: 'open_bots',
  version: FORMAT,
  tables: { bots: domainTable(schema(parseBot)) },
  global: { schema: schema(parseSetup), initial: { leaderCreated: false } },
})
