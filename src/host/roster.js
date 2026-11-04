// Roster: a bot is a record in the Harness storage plus a real conversation, created by the
// conversation controller in the bot's working folder. On the first open, with no bots at all, the
// leader is born. The roster recognizes each bot's conversation when it is born or reopens
// and hands it to the other modules through the scope registry (shared.scopes).
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { botPaths, dataRoot } from '../shared/paths.js'
import { DOMAIN, LIMITS, parseBot, parseModel, parseVoice } from './storage.js'
import { PERMISSION_OFF } from './permission.js'

export const name = 'roster'
export const inject = ['agents', 'sessionController', 'storageDomain']

/** Name the leader is born with; it changes through conversation (decision of 2026-10-31). */
export const LEADER_NAME = 'Assistente'

const MODEL_OFF = "O modelo não pode ser escolhido agora: o módulo de modelo está esperando um serviço do Harness."

/** First message of each new bot conversation. */
export function introduction(bot) {
  if (bot.leader) {
    return `Você é ${bot.name}, o bot líder. Apresente-se ao usuário em poucas frases: diga seu nome, o que sabe fazer e que pode criar outros bots quando ele pedir.`
  }
  return `Você é ${bot.name}${bot.title ? `, ${bot.title}` : ''}, um bot novo. Apresente-se ao usuário em poucas frases e diga como pode ajudar.`
}

/**
 * Opening of a new conversation of the same bot. It cannot be left empty: the Harness shows a
 * conversation with no turns as a blank session, which only accepts text after choosing a
 * workspace, and the bot's working folder is not one (seen in 0.2.1-rc.3, on 2026-11-01).
 */
export function freshStart(bot) {
  return `O usuário abriu uma conversa nova com você, ${bot.name}, para começar do zero. O que foi dito na conversa anterior não está aqui; seu perfil, sua memória, seus arquivos e suas rotinas continuam. Cumprimente em uma frase curta e pergunte em que pode ajudar.`
}

function cleanText(value, max, label) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length > max) throw new Error(`${label} passa de ${max} caracteres.`)
  return text
}

function newBot({ name, title = '', description = '', role = '', metodo = '', leader = false, model = null }) {
  const now = new Date().toISOString()
  return {
    id: `b${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    name,
    title,
    description,
    role,
    metodo,
    leader,
    model,
    brain: null,
    sessionId: '',
    previousSessions: [],
    createdAt: now,
    updatedAt: now,
  }
}

export function apply(ctx, config, shared) {
  const root = dataRoot(config)
  const warn = shared.warn ?? ((message) => ctx.logger?.warn?.(`dsh-open-bots: ${message}`))
  const stop = new AbortController()
  const listeners = new Set()
  let domain
  let closed = false
  let version = 0
  let queue = Promise.resolve()

  const table = () => domain.table('bots')
  const all = () => [...table().entries()].map(([, bot]) => bot)
  const find = (id) => {
    const bot = table().get(id)
    if (!bot) throw new Error('Bot não encontrado.')
    return bot
  }
  const changed = () => {
    version += 1
    for (const listener of listeners) listener(version)
    shared.pulse?.bump()
  }
  // One change at a time: two creations at once do not fight over the leader or the name.
  const serial = (task) => {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }
  const save = async (bot) => {
    const valid = parseBot({ ...bot, updatedAt: new Date().toISOString() })
    await table().put(valid.id, valid)
    return valid
  }

  function attachIfBot(agent) {
    if (domain && !closed && all().some((bot) => bot.sessionId === agent.id)) shared.scopes.attach(agent)
  }

  /**
   * The introduction arrives as an agent message (from whoever created the bot, or from the bot
   * itself), not as a user bubble. Without the messages module, it falls back to the ordinary prompt.
   */
  function introduce(bot, fromSessionId, text = introduction(bot)) {
    const failed = (error) => warn(`${bot.name} não conseguiu se apresentar: ${error?.message ?? error}`)
    const prompt = () => ctx.sessionController.prompt({ sessionId: bot.sessionId, content: [{ type: 'text', text }], requestId: randomUUID() }, stop.signal)
    // Without the messages module, or if it fails, it goes through the ordinary prompt: the conversation is not left empty.
    const sent = shared.messages ? shared.messages.notify(bot, text, fromSessionId ?? bot.sessionId).catch(prompt) : prompt()
    sent.catch(failed)
  }

  async function openConversation(bot, { introduce: greet, createdBy, opening }) {
    const cwd = path.join(root, 'bots', bot.id, 'trabalho')
    mkdirSync(cwd, { recursive: true })
    const created = await ctx.sessionController.create({ sessionId: randomUUID(), cwd })
    const previousSessions = bot.sessionId ? [...bot.previousSessions, bot.sessionId] : bot.previousSessions
    const saved = await save({ ...bot, sessionId: created.sessionId, previousSessions, lastMessage: null, modelPinned: Boolean(bot.model) })
    if (bot.sessionId) shared.scopes.detach(bot.sessionId)
    try {
      // The given name pins the title: new messages do not change it.
      await ctx.sessionController.rename({ sessionId: saved.sessionId, title: saved.name })
    } catch (error) {
      warn(`não foi possível dar o nome de ${saved.name} à conversa: ${error?.message ?? error}`)
    }
    const agent = ctx.agents.get(saved.sessionId)
    if (agent) shared.scopes.attach(agent)
    // The conversation is born with the user's default; a bot with its own model or mode switches before speaking.
    if (saved.model) await applyModel(saved)
    if (saved.permission) await applyPermission(saved)
    changed()
    if (greet) introduce(saved, createdBy, opening)
    return saved
  }

  /** Refuses a model that cannot be used now, instead of saving a choice that does not apply. */
  async function checkModel(model) {
    if (!model) return
    if (!shared.model) throw new Error(MODEL_OFF)
    if (!(await shared.model.available(model))) throw new Error(`O modelo ${model.provider}/${model.model} não está no catálogo do Harness.`)
  }

  async function applyModel(bot) {
    if (!shared.model) return warn(`o modelo de ${bot.name} vale quando o módulo de modelo estiver ativo`)
    try {
      await shared.model.applyToBot(bot)
    } catch (error) {
      warn(`não foi possível pôr o modelo de ${bot.name}: ${error?.message ?? error}`)
    }
  }

  async function applyPermission(bot) {
    if (!shared.permission) return warn(`o modo de permissão de ${bot.name} vale quando o módulo de permissão estiver ativo`)
    try {
      await shared.permission.applyToBot(bot)
    } catch (error) {
      warn(`não foi possível pôr o modo de permissão de ${bot.name}: ${error?.message ?? error}`)
    }
  }

  const api = {
    get version() {
      return version
    },
    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    /** The leader first, then by creation order. */
    list: () => all().sort((a, b) => Number(b.leader) - Number(a.leader) || a.createdAt.localeCompare(b.createdAt)),
    get: (id) => table().get(id),
    bySession: (sessionId) => all().find((bot) => bot.sessionId === sessionId),
    leader: () => all().find((bot) => bot.leader),
    /** Creates a bot with its own conversation. With no leader, the new bot becomes the leader. */
    create: (fields, { introduce: greet = true, createdBy } = {}) =>
      serial(async () => {
        const name = cleanText(fields.name, LIMITS.name, 'O nome')
        if (!name) throw new Error('O nome do bot é obrigatório.')
        if (all().some((bot) => bot.name.toLowerCase() === name.toLowerCase())) throw new Error(`Já existe um bot chamado ${name}.`)
        const model = parseModel(fields.model ?? null)
        await checkModel(model)
        const bot = await save(
          newBot({
            name,
            title: cleanText(fields.title, LIMITS.title, 'O título'),
            description: cleanText(fields.description, LIMITS.description, 'A descrição'),
            role: cleanText(fields.role, LIMITS.role, 'O papel'),
            metodo: cleanText(fields.metodo, LIMITS.metodo, 'O método'),
            leader: !api.leader(),
            model,
          }),
        )
        changed()
        return openConversation(bot, { introduce: greet, createdBy })
      }),
    setLeader: (id) =>
      serial(async () => {
        // Promote before demoting: if something fails midway, two leaders remain, never none,
        // and the next open fixes it.
        const target = find(id)
        const saved = target.leader ? target : await save({ ...target, leader: true })
        for (const bot of all()) if (bot.leader && bot.id !== target.id) await save({ ...bot, leader: false })
        changed()
        return saved
      }),
    /**
     * Chooses the bot's model (null goes back to the user's default) and puts it on the current
     * conversation. A model outside the catalog is refused.
     */
    setModel: (id, selection) =>
      serial(async () => {
        const bot = find(id)
        const model = parseModel(selection ?? null)
        if (!shared.model) throw new Error(MODEL_OFF)
        await checkModel(model)
        // The conversation first: if the switch fails, the roster stays as it was. After a
        // switch, the conversation stays pinned to the choice (modelPinned), even going back to the default.
        if (bot.sessionId) await shared.model.apply(bot.sessionId, model)
        const saved = await save({ ...bot, model, modelPinned: Boolean(bot.sessionId) || Boolean(bot.modelPinned) })
        changed()
        return saved
      }),
    /**
     * Chooses the bot's brain model (null uses the bot's). Applies to the next brain, without
     * touching the conversation (decisions 6 and 19 of docs/brain.md). Outside the catalog, refused.
     */
    setBrainModel: (id, selection) =>
      serial(async () => {
        const bot = find(id)
        const brain = parseModel(selection ?? null)
        await checkModel(brain)
        const saved = await save({ ...bot, brain })
        changed()
        return saved
      }),
    /**
     * Changes name, title, description or role; only the fields present. A new name renames the
     * conversation. Returns the before and the after, for the history.
     */
    updateIdentity: (id, patch) =>
      serial(async () => {
        const bot = find(id)
        const next = { ...bot }
        if (patch.name !== undefined) {
          const name = cleanText(patch.name, LIMITS.name, 'O nome')
          if (!name) throw new Error('O nome do bot é obrigatório.')
          if (all().some((other) => other.id !== bot.id && other.name.toLowerCase() === name.toLowerCase())) throw new Error(`Já existe um bot chamado ${name}.`)
          next.name = name
        }
        if (patch.title !== undefined) next.title = cleanText(patch.title, LIMITS.title, 'O título')
        if (patch.description !== undefined) next.description = cleanText(patch.description, LIMITS.description, 'A descrição')
        if (patch.role !== undefined) next.role = cleanText(patch.role, LIMITS.role, 'O papel')
        if (patch.metodo !== undefined) next.metodo = cleanText(patch.metodo, LIMITS.metodo, 'O método')
        const fields = ['name', 'title', 'description', 'role', 'metodo']
        const pick = (value) => Object.fromEntries(fields.map((field) => [field, value[field]]))
        if (fields.every((field) => next[field] === bot[field])) return { before: pick(bot), after: pick(bot), bot }
        const saved = await save(next)
        if (saved.name !== bot.name && saved.sessionId) {
          try {
            await ctx.sessionController.rename({ sessionId: saved.sessionId, title: saved.name })
          } catch (error) {
            warn(`não foi possível renomear a conversa de ${saved.name}: ${error?.message ?? error}`)
          }
        }
        changed()
        return { before: pick(bot), after: pick(saved), bot: saved }
      }),
    /** Replaces the whole appearance (shape, color, emoji and photo); returns the before and the after. */
    updateAppearance: (id, appearance) =>
      serial(async () => {
        const bot = find(id)
        const saved = await save({ ...bot, appearance: { ...bot.appearance, ...appearance } })
        changed()
        return { before: bot.appearance, after: saved.appearance, bot: saved }
      }),
    /**
     * Chooses the bot's permission mode (null goes back to the user's default) and puts it on the
     * current conversation. The caller decides whether the user's "yes" is needed. Returns the before
     * and the after.
     */
    setPermission: (id, mode) =>
      serial(async () => {
        const bot = find(id)
        if (!shared.permission) throw new Error(PERMISSION_OFF)
        const permission = shared.permission.check(mode)
        const same = permission === bot.permission
        // The conversation first: if it does not accept the mode, the roster stays as it was. The same mode
        // is only reapplied with the conversation open, without waking a stopped conversation for nothing.
        if (!same || shared.permission.live(bot)) await shared.permission.applyToBot({ ...bot, permission })
        const saved = same ? bot : await save({ ...bot, permission })
        if (!same) changed()
        return { before: bot.permission, after: saved.permission, bot: saved }
      }),
    /** Changes the bot's voice (null removes the voice); returns the before and the after, for the history. */
    setVoice: (id, voice) =>
      serial(async () => {
        const bot = find(id)
        const next = parseVoice(voice ?? null)
        if (JSON.stringify(next) === JSON.stringify(bot.voice)) return { before: bot.voice, after: bot.voice, bot }
        const saved = await save({ ...bot, voice: next })
        changed()
        return { before: bot.voice, after: saved.voice, bot: saved }
      }),
    /** Turns the voice mode mark on ({ since, lowered }) or off (null); it does not go in the history. */
    setVoiceMode: (id, mode) =>
      serial(async () => {
        const bot = table().get(id)
        if (!bot) return bot
        const saved = await save({ ...bot, voiceMode: mode })
        changed()
        return saved
      }),
    /** Marks that the bot's conversation got pinned to a model choice (to follow the default). */
    notePinned: (id) =>
      serial(async () => {
        const bot = table().get(id)
        if (!bot || bot.modelPinned) return bot
        return save({ ...bot, modelPinned: true })
      }),
    /** Saves the beginning of the bot's last message, for the panel list; it does not go in the history. */
    setLastMessage: (id, lastMessage) =>
      serial(async () => {
        const bot = table().get(id)
        if (!bot || bot.lastMessage?.text === lastMessage.text) return bot
        const saved = await save({ ...bot, lastMessage })
        changed()
        return saved
      }),
    /** New conversation for the bot, which opens by greeting; the old one stays as an ordinary conversation, with its history. */
    newConversation: (id) =>
      serial(() => {
        const bot = find(id)
        return openConversation(bot, { introduce: true, opening: freshStart(bot) })
      }),
    /**
     * Deletes the bot (decision of 2026-11-01: only the shared memory stays). It leaves the
     * roster, its conversations are archived (the Harness does not delete conversations; archiving
     * takes them off the list and stops what runs in them) and its folder goes away: profile,
     * own memory, skills, files, photos and history. The user's memory, which the other bots read,
     * stays. Returns how many conversations were archived and how many were not.
     */
    remove: (id) =>
      serial(async () => {
        const bot = find(id)
        if (bot.leader && table().size > 1) throw new Error('Troque o líder antes de apagá-lo.')
        if (bot.sessionId) await Promise.resolve(shared.voiceMode?.stop?.(bot.sessionId)).catch(() => {})
        await table().delete(bot.id)
        if (bot.sessionId) shared.scopes.detach(bot.sessionId)
        changed()
        const sessions = [bot.sessionId, ...(bot.previousSessions ?? [])].filter(Boolean)
        const missed = shared.archive ? await shared.archive.sessions(sessions) : sessions
        if (!shared.archive && sessions.length) warn(`as conversas de ${bot.name} não foram arquivadas: o registro de workspaces do Harness está indisponível`)
        // Only the folder of an id from the plugin itself, inside the data root. The bot has already left the
        // roster: a stuck folder (on Windows, a job still stopping in it) becomes a warning, not an error.
        let folderKept = false
        if (/^b[0-9a-f]{12}$/.test(bot.id)) {
          try {
            rmSync(botPaths(root, bot.id).dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
          } catch (error) {
            folderKept = true
            warn(`a pasta de ${bot.name} não foi apagada inteira (${error?.code ?? error?.message ?? error}); apague à mão: ${botPaths(root, bot.id).dir}`, { user: true })
          }
        }
        return { name: bot.name, archived: sessions.length - missed.length, notArchived: missed.length, folderKept }
      }),
  }

  async function start() {
    const opened = await ctx.storageDomain.open(DOMAIN)
    if (closed) return opened.close()
    domain = opened
    shared.roster = api
    await serial(async () => {
      if (!domain.global.get().leaderCreated && table().size === 0) {
        await save(newBot({ name: LEADER_NAME, leader: true }))
        await domain.global.set({ ...domain.global.get(), leaderCreated: true })
        changed()
      }
      // Always exactly one leader when there are bots: the oldest one, if there is none;
      // the first in the list, if an interrupted switch left two.
      const leaders = api.list().filter((bot) => bot.leader)
      const keep = leaders[0] ?? api.list()[0]
      if (keep && (!keep.leader || leaders.length > 1)) {
        if (!keep.leader) await save({ ...keep, leader: true })
        for (const bot of leaders.slice(1)) await save({ ...bot, leader: false })
        changed()
      }
      // A bot without a conversation, such as the newly created leader or a bot whose creation stopped midway.
      for (const bot of all()) {
        if (bot.sessionId) continue
        try {
          await openConversation(bot, { introduce: true })
        } catch (error) {
          warn(`não foi possível criar a conversa de ${bot.name}: ${error?.message ?? error}`)
        }
      }
    })
    for (const agent of ctx.agents.list()) attachIfBot(agent)
    // If the model module opened before the roster, the models check happens here.
    await shared.model?.checkBots(api.list())
  }

  ctx.on('agent/created', ({ agent }) => attachIfBot(agent))
  ctx.on('agent/disposed', ({ agent }) => shared.scopes.detach(agent.id))
  ctx.effect(
    () => () => {
      closed = true
      stop.abort()
      shared.scopes.detachAll()
      if (shared.roster === api) shared.roster = undefined
      domain?.close().catch(() => {})
    },
    'dsh-open-bots: cadastro',
  )
  start().catch((error) => warn(`o cadastro não abriu: ${error?.message ?? error}`))
}
