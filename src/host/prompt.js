// Persona and prompt: in each bot conversation, the persona goes in the official
// deployment:persona-prefix slot (order 0) and is pinned for the life of that conversation so
// mid-conversation identity or profile edits never replace the initial system message (which breaks
// prompt caching and invalidates Anthropic thinking block signatures on routes without
// block_binding). Any change during the conversation is delivered through a dynamic context right
// before the memory context, and a new conversation starts fresh with the updated persona in slot 0.
// Both are registered in the scope of the bot's conversation, through the scope registry, and never
// globally. User text goes in without interpolation: a "{{" in the profile must not break the prompt.
import { readFileSync } from 'node:fs'
import { botPaths, dataRoot, promptPinsPath, samePath, userPersonaPath, userProfilePath } from '../shared/paths.js'
import { createFiles } from './files.js'
import { buildPersona, buildPersonaUpdate, recoverPersona } from './persona.js'

export const name = 'prompt'
export const inject = ['agents', 'systemPrompt']

export const PERSONA_SECTION = 'deployment:persona-prefix'
/** Mid-conversation identity or persona updates, right before the memory facts (300). */
export const PERSONA_UPDATE_CONTEXT = 'open-bots:persona-atualizada'
export const PERSONA_UPDATE_CONTEXT_ORDER = 290
export const MEMORY_CONTEXT = 'open-bots:memoria'
/** After the Harness's own contexts (100 to 210). */
export const MEMORY_CONTEXT_ORDER = 300
/** The work a bot did for other bots, in its own conversations (messages.js workContextFor). */
export const WORK_CONTEXT = 'open-bots:trabalho-com-bots'
export const WORK_CONTEXT_ORDER = 310
/** What went on in the bot's groups, in its own conversations (meeting.js groupContextFor). */
export const GROUP_CONTEXT = 'open-bots:grupos'
export const GROUP_CONTEXT_ORDER = 320
/** Bounded LRU of pinned session prompts persisted across app restarts. */
export const MAX_PINNED_SESSIONS = 100

/** Reads the persisted pin map; missing or corrupted files start empty and never break a turn. */
function loadPins(file) {
  const map = new Map()
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return map
  }
  const entries = parsed?.sessions
  if (!entries || typeof entries !== 'object') return map
  for (const [sessionId, item] of Object.entries(entries)) {
    if (typeof item?.text !== 'string' || !item.text) continue
    map.set(sessionId, {
      text: item.text,
      delta: typeof item.delta === 'string' ? item.delta : '',
      diverged: Boolean(item.diverged),
      updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
    })
  }
  return map
}

/**
 * Keeps at most MAX_PINNED_SESSIONS entries, never evicting a conversation `isProtected` names: a
 * bot's current chat, its voice conversation and its conversations in groups. It is asked only when
 * there is something to evict.
 */
function prunePins(pins, isProtected = () => false) {
  if (pins.size <= MAX_PINNED_SESSIONS) return
  const evictable = [...pins.entries()]
    .filter(([id]) => !isProtected(id))
    .sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0))
  for (const [id] of evictable.slice(0, Math.max(0, pins.size - MAX_PINNED_SESSIONS))) pins.delete(id)
}

/**
 * Text of the surviving initial system/message in a live session (from surface.nodes + eventAt, or
 * the last non-empty system/message in snapshotEvents when only the raw log is available).
 */
function initialSystemTextOf(session) {
  if (!session) return ''
  try {
    if (Array.isArray(session.surface?.nodes) && typeof session.eventAt === 'function') {
      for (const seq of session.surface.nodes) {
        const event = session.eventAt(seq)
        if (event?.type !== 'system/message') continue
        const blocks = event.data?.message?.content ?? []
        const text = blocks.map((block) => (block?.type === 'text' ? block.text : '')).join('')
        if (text) return text
      }
      return ''
    }
    if (typeof session.snapshotEvents === 'function') {
      let latest = ''
      for (const event of session.snapshotEvents()) {
        if (event?.type !== 'system/message') continue
        const blocks = event.data?.message?.content ?? []
        const text = blocks.map((block) => (block?.type === 'text' ? block.text : '')).join('')
        if (text) latest = text
      }
      return latest
    }
  } catch {
    return ''
  }
  return ''
}

/**
 * Matches a candidate persona section as a complete section inside a rendered system prompt:
 * the Harness joins sections with "\n\n", whereas a group/work persona appends "\n- WORK_RULE"
 * inside the same section, so checking the trailing boundary prevents a private-chat pin from
 * falsely matching an existing group/work conversation.
 */
function matchesSection(systemText, candidateText) {
  if (!candidateText) return false
  let from = 0
  while (from <= systemText.length) {
    const idx = systemText.indexOf(candidateText, from)
    if (idx === -1) return false
    const beforeOk = idx === 0 || (idx >= 2 && systemText.startsWith('\n\n', idx - 2))
    const end = idx + candidateText.length
    const afterOk = end === systemText.length || systemText.startsWith('\n\n', end)
    if (beforeOk && afterOk) return true
    from = idx + 1
  }
  return false
}

export function apply(ctx, config, shared) {
  const root = dataRoot(config)
  const files = shared.files ?? createFiles()
  const pinsFile = promptPinsPath(root)
  const pins = loadPins(pinsFile)
  const order = ctx.systemPrompt.getSectionOrder?.('DEPLOYMENT_PERSONA_PREFIX') ?? 0
  let disposed = false
  let dirty = false
  let flushing = null

  const activeSessionIds = () => {
    const ids = new Set()
    for (const bot of shared.roster?.list?.() ?? []) {
      if (bot?.sessionId) ids.add(bot.sessionId)
      if (bot?.voiceMode?.conversa) ids.add(bot.voiceMode.conversa)
    }
    return ids
  }

  /**
   * A bot's conversation in a group lasts as long as the group and is not in the bot's record, so it
   * is asked of the groups (meeting.groupOf reads a file only for a conversation of a group).
   */
  const isProtected = () => {
    let active
    return (id) => {
      active ??= activeSessionIds()
      if (active.has(id)) return true
      try {
        return Boolean(shared.meeting?.groupOf?.(id))
      } catch {
        // A group file that cannot be read now: the pin stays, which costs one entry and breaks nothing.
        return true
      }
    }
  }

  /** Coalesces rapid pin updates into one atomic write at a time; pending writes finish on dispose. */
  const persistPins = () => {
    if (disposed) return
    dirty = true
    if (flushing) return
    flushing = (async () => {
      while (dirty) {
        dirty = false
        prunePins(pins, isProtected())
        const payload = JSON.stringify({ version: 1, sessions: Object.fromEntries(pins.entries()) }, null, 2)
        try {
          await files.write(pinsFile, payload)
        } catch {
          // Never break a conversation turn if the pin cache cannot be written.
        }
      }
      flushing = null
    })()
  }

  // While the 0.0.20 migration has not separated the persona (it runs when the conversation opens, in
  // the background), the whole old profile applies, as before: the first turn is not left without identity.
  const personaOf = (persona, legacy) => files.read(persona) || files.read(legacy)
  const currentState = (agent) => {
    const bot = shared.roster?.bySession(agent.id)
    if (!bot) return null
    const paths = botPaths(root, bot.id)
    // A conversation born outside the bot's own folder (the person chose a project, or it came from
    // the Harness's own screens): the bot is told which project is in focus and where its own folder is.
    const cwd = agent.session?.header?.cwd
    const project = typeof cwd === 'string' && cwd && !samePath(cwd, paths.work) ? { folder: cwd, own: paths.work } : undefined
    // A work or group conversation: the bot changes itself there only when a request asks (persona.js WORK_RULE).
    const work = Boolean(shared.roster?.isWork?.(agent.id))
    const botProfile = personaOf(paths.persona, paths.profile)
    const userProfile = personaOf(userPersonaPath(root), userProfilePath(root))
    return {
      bot,
      full: buildPersona({ bot, botProfile, userProfile, project, work }),
      delta: buildPersonaUpdate({ bot, botProfile, userProfile }),
    }
  }

  /**
   * The pin a conversation that already has a system/message and no pin of its own starts with: the
   * persona that message carries, so node 0 is not rewritten. Returns null when this conversation's
   * own current persona already matches the system/message (e.g. an existing group/work conversation
   * before its first pin). A forked session takes the known pin that is a full section of the
   * message, the longest matching candidate (newest first on ties) instead of preferring main chat.
   * A conversation older than the pins (begun before 0.9.4, or whose pin the LRU let go) whose bot
   * changed since has no such pin: its persona is taken from the message itself (persona.js
   * recoverPersona), checked as a full section like any other candidate.
   */
  const inheritedPinFor = (agent, state) => {
    const inheritedSystem = initialSystemTextOf(agent.session)
    if (!inheritedSystem || matchesSection(inheritedSystem, state.full)) return null
    const candidates = [...pins.entries()]
      .filter(([id]) => id !== agent.id)
      .sort((a, b) => b[1].text.length - a[1].text.length || (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0))
    for (const [, candidate] of candidates) {
      if (matchesSection(inheritedSystem, candidate.text)) return candidate
    }
    const recovered = recoverPersona(inheritedSystem)
    return recovered && matchesSection(inheritedSystem, recovered.text) ? recovered : null
  }

  /**
   * Returns the pinned initial section for this conversation, creating it on first render.
   * If the session already has a system/message that carries another persona text (a fork of a
   * pinned conversation, or a conversation older than the pins), it starts from that text instead
   * of rewriting node 0.
   */
  const pinOf = (agent) => {
    const existing = pins.get(agent.id)
    if (existing) {
      existing.updatedAt = Date.now()
      return existing
    }
    const state = currentState(agent)
    if (!state) return null
    const inherited = inheritedPinFor(agent, state)
    const entry = inherited
      ? { text: inherited.text, delta: inherited.delta, diverged: state.full !== inherited.text || inherited.diverged, updatedAt: Date.now() }
      : { text: state.full, delta: state.delta, diverged: false, updatedAt: Date.now() }
    pins.set(agent.id, entry)
    persistPins()
    return entry
  }

  /** Mid-conversation persona update delivered via dynamic context once the persona diverges from the pin. */
  const rulesTailOf = (full) => {
    const text = String(full ?? '')
    const at = text.lastIndexOf('\n\n## Regras\n- ')
    return at === -1 ? null : text.slice(at)
  }
  const personaUpdateFor = (agent) => {
    const entry = pins.get(agent.id)
    if (!entry) return ''
    const state = currentState(agent)
    if (!state) return ''
    if (state.full !== entry.text) {
      if (!entry.diverged) {
        entry.diverged = true
        entry.updatedAt = Date.now()
        persistPins()
      }
      const entryRules = rulesTailOf(entry.text)
      const sameRules = entryRules !== null && entryRules === rulesTailOf(state.full)
      const body = entry.delta && state.delta !== entry.delta && sameRules ? state.delta : state.full
      return `Sua identidade ou perfil mudou durante esta conversa. A partir daqui, siga esta versão no lugar da que estava no início:\n\n${body}`
    }
    if (!entry.diverged) return ''
    return `Sua identidade e perfil voltaram à versão do início desta conversa. A partir daqui, siga esta versão:\n\n${state.delta || state.full}`
  }

  ctx.effect(
    () => {
      const undoScopes = shared.scopes.use((agent) => {
        const undoSection = agent.ctx.systemPrompt.section({
          name: PERSONA_SECTION,
          order,
          interpolate: false,
          text: () => pinOf(agent)?.text ?? '',
        })
        const undoPersonaUpdate = agent.ctx.systemPrompt.context({
          name: PERSONA_UPDATE_CONTEXT,
          order: PERSONA_UPDATE_CONTEXT_ORDER,
          interpolate: false,
          text: () => personaUpdateFor(agent),
        })
        const undoContext = agent.ctx.systemPrompt.context({
          name: MEMORY_CONTEXT,
          order: MEMORY_CONTEXT_ORDER,
          interpolate: false,
          text: () => shared.memory?.contextFor?.(agent.id) ?? '',
        })
        // In the bot's own conversations (not in a work conversation): what it did for other bots.
        const undoWork = agent.ctx.systemPrompt.context({
          name: WORK_CONTEXT,
          order: WORK_CONTEXT_ORDER,
          interpolate: false,
          text: () => {
            if (shared.roster?.isWork?.(agent.id)) return ''
            const bot = shared.roster?.bySession(agent.id)
            return bot ? (shared.messages?.workContextFor?.(bot.id) ?? '') : ''
          },
        })
        // In the bot's own conversations: what went on in its groups (its group conversations are separate).
        const undoGroups = agent.ctx.systemPrompt.context({
          name: GROUP_CONTEXT,
          order: GROUP_CONTEXT_ORDER,
          interpolate: false,
          text: () => {
            if (shared.roster?.isWork?.(agent.id)) return ''
            const bot = shared.roster?.bySession(agent.id)
            try {
              return bot ? (shared.meeting?.groupContextFor?.(bot.id) ?? '') : ''
            } catch {
              // A group file that cannot be read now never blocks the bot's turn.
              return ''
            }
          },
        })
        return () => {
          undoSection()
          undoPersonaUpdate()
          undoContext()
          undoWork()
          undoGroups()
        }
      })
      return async () => {
        disposed = true
        undoScopes()
        await flushing
      }
    },
    'dsh-open-bots: persona',
  )
}
