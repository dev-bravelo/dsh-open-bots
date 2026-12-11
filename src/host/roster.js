// Roster: a bot is a record in the Harness storage plus a real conversation, created by the
// conversation controller in the bot's working folder. On the first open, with no bots at all, the
// leader is born. The roster recognizes each bot's conversation when it is born or reopens
// and hands it to the other modules through the scope registry (shared.scopes).
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { botPaths, dataRoot, isInside, samePath } from '../shared/paths.js'
import { personSaid } from './said.js'
import { botSelection, chatSelection, sameSelection } from './selection.js'
import { DOMAIN, FOLDER_MAX, LIMITS, RECENT_FOLDERS, parseBot, parseModel, parseVoice } from './storage.js'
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

/**
 * agent/created for a conversation that is only being reopened, not created. In 0.2.2-rc.1 the
 * agent loop announces a new conversation with "startup" and a reopened one with "resume" (seen in
 * the code and on dsh web, 2026-11-11).
 */
export function isResume(source) {
  const kind = typeof source === 'string' ? source : (source?.kind ?? source?.type)
  return kind === 'resume'
}

/** A conversation with no message yet, from the person or the model. Unknown history counts as not a draft. */
export function isDraft(agent) {
  let events
  try {
    events = agent?.session?.snapshotEvents?.()
  } catch {
    return false
  }
  if (!Array.isArray(events)) return false
  return !events.some((event) => event?.type === 'user/message' || event?.type === 'assistant/message')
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

  /**
   * Work conversations: a child the plugin opens when one bot asks another (messages.js), which runs as
   * the asked bot without being one of its conversations. Registered before the child is born, so the
   * persona, the memory and the tools are there from its first step; kept out of the bot's record.
   */
  const works = new Map()
  /**
   * Voice conversations: a copy of a bot's chat that the live voice mode opens for one call (voicemode.js,
   * 2026-12-08). It runs as the bot with everything its chat has (unlike a work conversation, it is the bot
   * talking to the person), and it never enters the bot's record: the chat stays the bot's current one.
   */
  const voices = new Map()
  /** Copies being made now: a conversation born with a history meanwhile is the copy, never a chat to adopt. */
  let voiceForks = 0
  /** The bot that owns a conversation: its current one, any earlier one (bots only, 2026-11-11), a work or a voice one. */
  const ownerOf = (sessionId) => {
    if (!sessionId) return undefined
    if (works.has(sessionId)) return table().get(works.get(sessionId))
    if (voices.has(sessionId)) return table().get(voices.get(sessionId))
    return all().find((bot) => bot.sessionId === sessionId || (bot.previousSessions ?? []).includes(sessionId))
  }
  /** Conversations the roster is creating itself: their creation is not an adoption. */
  const creating = new Set()
  /** The bot the person opened last, told by the interface; the leader when none (in memory only). */
  let currentBotId = ''

  function attachIfBot(agent) {
    if (domain && !closed && ownerOf(agent.id)) shared.scopes.attach(agent)
  }

  /**
   * Bots only (docs/bots-only.md): a root conversation the person starts outside the plugin
   * ("New Session", the shortcut, the blank screen, a fork, the Automation) becomes the newest
   * conversation of the bot opened last, or of the leader. A reopened conversation, a subagent or
   * a conversation the roster is creating is not adopted.
   */
  function adoptable(agent, source) {
    if (!domain || closed || !agent?.id || creating.has(agent.id) || ownerOf(agent.id)) return false
    // The copy the voice mode is making (its id is only known when the copy is done): not a chat to adopt.
    if (voiceForks > 0 && !isDraft(agent)) return false
    // A reopened conversation stays out, unless it is a blank draft: the Harness reopens the draft it
    // left at start, and the person's first message reaches it as a "resume" (dsh web, 2026-11-11).
    if (isResume(source) && !isDraft(agent)) return false
    const header = agent.session?.header
    return header?.origin !== 'subagent' && !header?.parentSessionId
  }

  const adopt = (agent) =>
    serial(async () => {
      if (closed || ownerOf(agent.id)) return
      const bot = (currentBotId && table().get(currentBotId)) || api.leader()
      if (!bot) return
      try {
        ensureOwnFolders(bot.id)
      } catch (error) {
        warn(`não foi possível preparar a pasta de ${bot.name}: ${error?.message ?? error}`)
      }
      // Read the previous conversation's model before this adoption replaces bot.sessionId; skip disk I/O
      // when the adopted conversation already carries its own choice.
      const inherited = sessionSelection(agent) ? null : await inheritedModel(bot)
      if (closed || ownerOf(agent.id)) return
      // A blank draft (each "New Session", the one the Harness opens at start) is the bot's at once, so
      // its first step already runs with the bot's persona, model and mode. It becomes the bot's
      // current conversation only with the person's first message: until then the real one stays
      // current, and drafts left unused leave the list instead of piling up.
      const draft = isDraft(agent)
      let saved
      if (draft) {
        const unused = bot.previousSessions.filter((id) => isDraft(ctx.agents.get(id)))
        for (const id of unused) shared.scopes.detach(id)
        saved = await save({ ...bot, previousSessions: [...bot.previousSessions.filter((id) => !unused.includes(id)), agent.id] })
      } else {
        const previousSessions = bot.sessionId ? [...bot.previousSessions, bot.sessionId] : bot.previousSessions
        saved = await save({ ...bot, sessionId: agent.id, previousSessions, lastMessage: null, modelPinned: Boolean(bot.model) })
      }
      // Before the first step: the persona, the memory and the tools are in place when the turn runs.
      shared.scopes.attach(agent)
      // The bot's name pins the title, as in the conversations the roster creates: the Harness's
      // automatic title ("PRONTO" in the trial of 2026-11-11) would otherwise read, on screen, as
      // the person renaming the bot. Not awaited: the conversation is still being created.
      Promise.resolve(ctx.sessionController.rename({ sessionId: agent.id, title: saved.name })).catch((error) =>
        warn(`não foi possível dar o nome de ${saved.name} à conversa: ${error?.message ?? error}`),
      )
      // The model and the mode go on this conversation, current or not, before its first step,
      // without overriding a choice the adopted conversation already carries.
      const onThis = { ...saved, sessionId: agent.id }
      if (inherited && !sessionSelection(agent)) await applyModel(onThis, inherited)
      if (saved.permission) await applyPermission(onThis)
      if (draft) promoteOnFirstMessage(agent, saved.id)
      changed()
    })

  /** The person's first message makes an adopted draft the bot's current conversation. */
  function promoteOnFirstMessage(agent, botId) {
    const off = agent.ctx?.on?.('session/event', (session, event) => {
      if (event?.type !== 'user/message' || session?.id !== agent.id) return
      if (typeof off === 'function') off()
      serial(async () => {
        const bot = table().get(botId)
        if (closed || !bot || bot.sessionId === agent.id) return
        // An unused draft leaves the list when a newer one comes; written in after all, it is the
        // bot's again instead of an ownerless conversation (its agent/created has already gone by).
        const orphan = !bot.previousSessions.includes(agent.id)
        if (orphan && ownerOf(agent.id)) return
        const previousSessions = [...bot.previousSessions.filter((id) => id !== agent.id), ...(bot.sessionId ? [bot.sessionId] : [])]
        await save({ ...bot, sessionId: agent.id, previousSessions, lastMessage: null, modelPinned: Boolean(bot.model) })
        if (orphan) shared.scopes.attach(agent)
        changed()
      }).catch((error) => warn(`a conversa nova não virou a atual do bot: ${error?.message ?? error}`))
    })
  }

  async function onCreated({ agent, source }) {
    if (adoptable(agent, source)) {
      try {
        await adopt(agent)
      } catch (error) {
        warn(`a conversa nova não passou a um bot: ${error?.message ?? error}`)
      }
      return
    }
    attachIfBot(agent)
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

  /** The bot's own folder: where its conversations are born when the person chooses no folder. */
  const botsFolder = path.join(root, 'bots')
  const ownFolder = (botId) => botPaths(root, botId).work
  const ensureOwnFolders = (botId) => {
    const paths = botPaths(root, botId)
    if (!isInside(paths.dir, botsFolder) || samePath(paths.dir, botsFolder)) {
      throw new Error('Identificador de bot fora da pasta do plugin.')
    }
    mkdirSync(paths.work, { recursive: true })
    try {
      mkdirSync(paths.tmp, { recursive: true })
    } catch (error) {
      warn(`não foi possível preparar a subpasta tmp de ${botId}: ${error?.message ?? error}`)
    }
    return paths.work
  }
  /**
   * The folder a conversation was born in (the Harness never moves it) and its history: from its
   * agent when it is loaded, otherwise from the stored log. After the app starts, a conversation
   * shown on screen has no agent until its next turn.
   */
  async function conversationOf(sessionId) {
    const session = ctx.agents.get(sessionId)?.session
    let events
    try {
      events = session?.snapshotEvents?.()
    } catch {
      // Unreadable: the stored log answers, below.
    }
    let cwd = session?.header?.cwd
    if (!Array.isArray(events) || !cwd) {
      const stored = await shared.sessionLog?.read(sessionId)
      if (!Array.isArray(events)) events = stored?.events
      // The snapshot carries the conversation's header as session.
      cwd ||= stored?.session?.cwd
    }
    return { events: Array.isArray(events) ? events : undefined, folder: typeof cwd === 'string' && cwd ? cwd : undefined }
  }
  /**
   * A conversation the person has not written in yet: only then can its folder still be chosen
   * (docs/bots-only.md). The opening the roster itself sends is not the person's line, even when it
   * went through the ordinary prompt. Unknown history counts as started.
   */
  function untouched(events, bot) {
    if (!Array.isArray(events)) return false
    const openings = bot ? [freshStart(bot), introduction(bot)] : []
    return !events.some((event) => {
      const said = personSaid(event)
      return said && !openings.includes(said)
    })
  }
  /** The folder the person asked for, checked: absolute, existing, a directory, outside the plugin's data. */
  function checkFolder(folder) {
    const text = typeof folder === 'string' ? folder.trim() : ''
    if (!text) throw new Error('Diga a pasta.')
    if (text.length > FOLDER_MAX) throw new Error(`O caminho da pasta passa de ${FOLDER_MAX} caracteres.`)
    if (!path.isAbsolute(text)) throw new Error('A pasta precisa de um caminho completo, desde a raiz do disco.')
    const resolved = path.resolve(text)
    let isDirectory = false
    try {
      isDirectory = statSync(resolved).isDirectory()
    } catch {
      // Missing or unreadable: the same answer to the person.
    }
    if (!isDirectory) throw new Error(`A pasta não existe ou não é uma pasta: ${resolved}`)
    // The plugin's data holds every bot's persona and memory: a conversation born there would make
    // them part of its writable folder.
    if (isInside(resolved, root)) throw new Error('Esta pasta é dos dados do plugin. Para o bot trabalhar na pasta própria dele, escolha "Sem pasta".')
    return resolved
  }

  /** The model and reasoning level already recorded on an agent's own events, if any. */
  function sessionSelection(agent) {
    try {
      return chatSelection(agent?.session?.snapshotEvents?.() ?? [])
    } catch {
      return undefined
    }
  }

  /**
   * The model a new conversation of the bot should start with: what its previous conversation was
   * using (switched in the Harness picker or applied earlier), falling back to the bot's saved
   * model (or null, the user's default, when neither exists).
   */
  async function inheritedModel(bot) {
    if (!bot?.sessionId) return bot?.model ?? null
    try {
      return (await botSelection(ctx, shared, bot, { fresh: true })) ?? null
    } catch {
      return bot.model ?? null
    }
  }

  async function openConversation(bot, { introduce: greet, createdBy, opening, folder, replaces }) {
    // The bot's own folder (and its tmp/ scratch space) always exists, in a conversation born elsewhere too.
    const own = ensureOwnFolders(bot.id)
    // Read the previous conversation's model before creating the new session or archiving `replaces`.
    const inherited = await inheritedModel(bot)
    const cwd = folder ?? own
    const sessionId = randomUUID()
    creating.add(sessionId)
    let created
    try {
      created = await ctx.sessionController.create({ sessionId, cwd })
    } finally {
      creating.delete(sessionId)
    }
    const previousSessions = bot.sessionId ? [...bot.previousSessions, bot.sessionId] : bot.previousSessions
    // The earlier conversation stays the bot's (bots only): its scope is kept.
    const recentFolders = folder ? [folder, ...(bot.recentFolders ?? []).filter((one) => !samePath(one, folder))].slice(0, RECENT_FOLDERS) : (bot.recentFolders ?? [])
    let saved = await save({ ...bot, sessionId: created.sessionId, previousSessions, recentFolders, lastMessage: null, modelPinned: Boolean(bot.model) })
    // The conversation left without a word from the person gives its place to this one: archived, it
    // leaves the bot. If it cannot be archived, it stays among the bot's earlier conversations. Checked
    // again here: a line the person wrote while this one was being created keeps the old conversation,
    // with its history, instead of archiving what they said.
    if (replaces && untouched((await conversationOf(replaces)).events, bot)) {
      const missed = shared.archive ? await shared.archive.sessions([replaces]) : [replaces]
      if (missed.length) {
        warn(`a conversa que ${bot.name} abriu antes de escolher a pasta não foi arquivada e ficou entre as anteriores`)
      } else {
        shared.scopes.detach(replaces)
        saved = await save({ ...saved, previousSessions: saved.previousSessions.filter((id) => id !== replaces) })
      }
    }
    try {
      // The given name pins the title: new messages do not change it.
      await ctx.sessionController.rename({ sessionId: saved.sessionId, title: saved.name })
    } catch (error) {
      warn(`não foi possível dar o nome de ${saved.name} à conversa: ${error?.message ?? error}`)
    }
    const agent = ctx.agents.get(saved.sessionId)
    if (agent) shared.scopes.attach(agent)
    // The conversation is born with the user's default; keep the previous conversation's model
    // (or the bot's own model) and permission mode before speaking.
    if (inherited) await applyModel(saved, inherited)
    if (saved.permission) await applyPermission(saved)
    changed()
    if (greet) introduce(saved, createdBy, opening)
    return saved
  }

  /**
   * Refuses a model that cannot be used now, instead of saving a choice that does not apply, and
   * returns it as it is saved: without a reasoning level the model does not offer (such a level never
   * blocks; it is dropped and the model's own default applies).
   */
  async function checkModel(model) {
    if (!model) return model
    if (!shared.model) throw new Error(MODEL_OFF)
    // One catalog lookup answers both: is it there, and which level goes along.
    const usable = shared.model.usable ? await shared.model.usable(model) : (await shared.model.available(model)) ? model : undefined
    if (!usable) throw new Error(`O modelo ${model.provider}/${model.model} não está no catálogo do Harness.`)
    return usable
  }

  async function applyModel(bot, selection = bot.model) {
    if (!selection) return
    if (!shared.model) return warn(`o modelo de ${bot.name} vale quando o módulo de modelo estiver ativo`)
    const applySaved = async () => {
      try {
        await shared.model.applyToBot(bot)
      } catch (error) {
        warn(`não foi possível pôr o modelo de ${bot.name}: ${error?.message ?? error}`)
      }
    }
    if (sameSelection(selection, bot.model)) return applySaved()
    const sameRoute = Boolean(bot.model && bot.model.provider === selection.provider && bot.model.model === selection.model)
    try {
      if (await shared.model.available(selection)) {
        await shared.model.apply(bot.sessionId, selection)
        return
      }
      if (sameRoute) return applySaved()
      if (bot.model) {
        warn(`o modelo ${selection.provider}/${selection.model} da conversa anterior de ${bot.name} não está no catálogo; tentando o modelo salvo`, { user: true })
        return applySaved()
      }
      warn(`o modelo ${selection.provider}/${selection.model} da conversa anterior de ${bot.name} não está no catálogo; ${bot.name} usa o padrão por enquanto`, { user: true })
    } catch (error) {
      if (bot.model && !sameRoute) {
        warn(`não foi possível pôr o modelo ${selection.provider}/${selection.model} da conversa anterior de ${bot.name} (${error?.message ?? error}); tentando o modelo salvo`, { user: true })
        return applySaved()
      }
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
    /** The bot of a conversation, current or earlier: every conversation of a bot stays the bot's. */
    bySession: (sessionId) => ownerOf(sessionId),
    /** A work conversation runs as this bot from birth; it never enters the bot's record. */
    addWork: (sessionId, botId) => {
      if (sessionId && table().get(botId)) works.set(sessionId, botId)
    },
    dropWork: (sessionId) => works.delete(sessionId),
    isWork: (sessionId) => works.has(sessionId),
    /**
     * A copy of the bot's current conversation for the live voice mode. `fork(sessionId)` makes it (the
     * Harness's session fork) and returns the new id; the copy is the bot's from then on and is never adopted
     * as its chat, also when its agent is created while the copy is still being made.
     */
    async forkVoice(botId, fork) {
      const bot = table().get(botId)
      if (!bot?.sessionId) throw new Error('O bot ainda não tem uma conversa para copiar.')
      voiceForks++
      try {
        const sessionId = await fork(bot.sessionId)
        if (!sessionId || sessionId === bot.sessionId) throw new Error('a cópia da conversa não devolveu uma conversa nova')
        voices.set(sessionId, botId)
        // Born while it was being copied: it gets the bot's persona, memory and tools now.
        const agent = ctx.agents.get(sessionId)
        if (agent) shared.scopes.attach(agent)
        return sessionId
      } finally {
        voiceForks--
      }
    },
    dropVoice: (sessionId) => {
      if (voices.delete(sessionId)) shared.scopes.detach(sessionId)
    },
    isVoice: (sessionId) => voices.has(sessionId),
    /** The interface says which bot the person opened; new conversations go to it. */
    focus: (id) => {
      if (table().get(id)) currentBotId = id
    },
    leader: () => all().find((bot) => bot.leader),
    /** Creates a bot with its own conversation. With no leader, the new bot becomes the leader. */
    create: (fields, { introduce: greet = true, createdBy } = {}) =>
      serial(async () => {
        const name = cleanText(fields.name, LIMITS.name, 'O nome')
        if (!name) throw new Error('O nome do bot é obrigatório.')
        if (all().some((bot) => bot.name.toLowerCase() === name.toLowerCase())) throw new Error(`Já existe um bot chamado ${name}.`)
        const model = await checkModel(parseModel(fields.model ?? null))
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
        if (!shared.model) throw new Error(MODEL_OFF)
        const model = await checkModel(parseModel(selection ?? null))
        // The conversation first: if the switch fails, the roster stays as it was. After a
        // switch, the conversation stays pinned to the choice (modelPinned), even going back to the default.
        if (bot.sessionId) await shared.model.apply(bot.sessionId, model)
        const saved = await save({ ...bot, model, modelPinned: Boolean(bot.sessionId) || Boolean(bot.modelPinned) })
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
    /**
     * Where a conversation of a bot works, for the folder control: the folder it was born in (null
     * when that is the bot's own, or when it cannot be read), the bot's own folder,
     * whether the folder can still be chosen (the bot's current conversation, before the person's
     * first message) and the folders chosen before.
     */
    async conversationFolder(sessionId) {
      const bot = ownerOf(sessionId)
      if (!bot) throw new Error('Esta conversa não é de um bot.')
      const own = ownFolder(bot.id)
      const { events, folder: cwd } = await conversationOf(sessionId)
      return {
        botId: bot.id,
        folder: cwd && !samePath(cwd, own) ? cwd : null,
        known: Boolean(cwd),
        own,
        canChoose: bot.sessionId === sessionId && untouched(events, bot),
        recent: bot.recentFolders ?? [],
      }
    },
    /**
     * Starts the bot's conversation in a folder the person chose (null: the bot's own). The folder of
     * a conversation never moves in the Harness, so this is only for the bot's current conversation
     * while the person has not written in it: a conversation born in the folder takes its place, and
     * the untouched one is archived. Only the interface calls it: choosing the folder moves what the
     * bot may write without asking, so no tool of the bot does it.
     */
    startIn: (id, { sessionId, folder = null } = {}) =>
      serial(async () => {
        const bot = find(id)
        if (!sessionId || bot.sessionId !== sessionId) throw new Error('A pasta se escolhe na conversa atual do bot, antes da primeira mensagem.')
        const { events, folder: now } = await conversationOf(sessionId)
        if (!untouched(events, bot)) throw new Error('Esta conversa já começou, e a pasta de uma conversa não muda. Abra uma conversa nova para trabalhar em outra pasta.')
        const target = folder === null || folder === undefined || folder === '' ? null : checkFolder(folder)
        if (now && samePath(now, target ?? ownFolder(bot.id))) return bot
        return openConversation(bot, { introduce: true, opening: freshStart(bot), folder: target ?? undefined, replaces: sessionId })
      }),
    /** New conversation for the bot, which opens by greeting; the old one stays the bot's, with its history. */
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
        if (currentBotId === bot.id) currentBotId = ''
        const sessions = [bot.sessionId, ...(bot.previousSessions ?? [])].filter(Boolean)
        for (const sessionId of sessions) shared.scopes.detach(sessionId)
        // Its requests are interrupted, and its work conversations stop running as it. A failure there
        // never stops the deletion halfway.
        try {
          shared.messages?.forgetBot?.(bot.id)
          Promise.resolve(shared.outside?.forgetBot?.(bot.id)).catch((error) => warn(`os registros de outras conversas de ${bot.name} não foram apagados: ${error?.message ?? error}`))
        } catch (error) {
          warn(`os pedidos de ${bot.name} não foram interrompidos: ${error?.message ?? error}`)
        }
        // It leaves every group it was in (the groups keep their thread), and its conversations there are
        // archived before its folder goes.
        try {
          await shared.meeting?.forgetBot?.(bot.id)
        } catch (error) {
          warn(`${bot.name} não saiu dos grupos: ${error?.message ?? error}`)
        }
        for (const [sessionId, botId] of works) {
          if (botId !== bot.id) continue
          works.delete(sessionId)
          shared.scopes.detach(sessionId)
        }
        changed()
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
      // Every known bot keeps its own work/ and work/tmp/ folders ready; existing files stay untouched.
      // A bot without a conversation, such as the newly created leader or a bot whose creation stopped midway, gets one.
      for (const bot of all()) {
        try {
          ensureOwnFolders(bot.id)
        } catch (error) {
          warn(`não foi possível preparar a pasta de ${bot.name}: ${error?.message ?? error}`)
        }
        if (bot.sessionId) continue
        try {
          await openConversation(bot, { introduce: true })
        } catch (error) {
          warn(`não foi possível criar a conversa de ${bot.name}: ${error?.message ?? error}`)
        }
      }
    })
    for (const agent of ctx.agents.list()) {
      if (ownerOf(agent.id)) {
        shared.scopes.attach(agent)
        continue
      }
      // A draft the Harness opened before the roster's storage was ready missed its agent/created:
      // the person would write in it as an ordinary conversation.
      if (!isDraft(agent) || !adoptable(agent, undefined)) continue
      try {
        await adopt(agent)
      } catch (error) {
        warn(`a conversa nova não passou a um bot: ${error?.message ?? error}`)
      }
    }
    // If the model module opened before the roster, the models check happens here.
    await shared.model?.checkBots(api.list())
  }

  ctx.on('agent/created', onCreated)
  ctx.on('agent/disposed', ({ agent }) => {
    shared.scopes.detach(agent.id)
    // A draft closed without a message leaves its bot's earlier conversations: drafts the Harness
    // drops would otherwise pile up there, since a closed one can no longer be told apart.
    if (!domain || closed || !isDraft(agent)) return
    const bot = all().find((one) => one.sessionId !== agent.id && (one.previousSessions ?? []).includes(agent.id))
    if (!bot) return
    serial(async () => {
      const fresh = table().get(bot.id)
      if (closed || !fresh?.previousSessions.includes(agent.id)) return
      await save({ ...fresh, previousSessions: fresh.previousSessions.filter((id) => id !== agent.id) })
      changed()
    }).catch((error) => warn(`o rascunho fechado não saiu da lista de ${bot.name}: ${error?.message ?? error}`))
  })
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
