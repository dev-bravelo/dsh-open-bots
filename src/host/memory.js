// Two-layer memory: the persona, always in the prompt (identity and conduct only), and the facts,
// outside the prompt, delivered by the automatic search on each message and read by
// bot_memory_recall. Each layer has the scope of the bot or of the user, which all bots read.
// Everything is in text files under <DSH_HOME>/open-bots, written by dsh-atomic-write with a
// lock: two bots writing at the same time lose nothing. It also registers, in each bot's scope,
// the skills it already has in bots/<id>/skills/<name>.md.
//
// 0.0.20: the profile became persona (rules) and the facts gained origin, subject and status; the
// automatic search delivers up to 3 facts per message; the old profile is migrated on open.
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { botPaths, dataRoot, userPersonaPath, userProfilePath, userRegistryPath } from '../shared/paths.js'
import { FACT_LIMIT, TOPIC_FILE_LIMIT, formatFact, newFactId, parseFacts, removeFact, searchFacts, secretReason, similarFact, supersedeFact, topicName } from './facts.js'
import { createFiles } from './files.js'
import { personSaid } from './said.js'

export const name = 'memory'
export const inject = []

/** Search context limits: at most 3 facts and 800 characters, so it does not eat into the turn. */
export const CONTEXT_FACTS = 3
export const CONTEXT_CHARS = 800
/**
 * Up to this size, the memory goes in whole (about 1,500 tokens). Above it, the search. In small
 * models, more than about 3 thousand tokens of memory already make answers worse (docs/memory.md,
 * with the sources).
 */
export const FULL_MEMORY_CHARS = 6000
/**
 * The topic of the rules: how the person wants to be treated and the lessons from the bot's mistakes,
 * written by the brain or the bot (direction of 2026-11-11, docs/brain.md). Above the whole-memory
 * size, these still go in every context, up to RULES_CHARS: a rule found only by word search would
 * apply only when the person happened to use its words.
 */
export const RULES_TOPIC = 'regras'
export const RULES_CHARS = 1500
const RULES_HEADER = 'Regras e lições (como a pessoa quer ser tratada; valem sempre):'

const LAYERS = ['perfil', 'registro']
const SCOPES = ['bot', 'usuario']
const fold = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()

function listTopics(dir) {
  try {
    return readdirSync(dir)
      .filter((file) => file.endsWith('.md'))
      .map((file) => file.slice(0, -3))
      .sort()
  } catch {
    return []
  }
}

/** fullChars: up to how many characters the memory goes in whole (0 turns it off, to measure only the search). */
export function createMemory({ root, files, shared, newsLimit = 5, fullChars = FULL_MEMORY_CHARS }) {
  const place = (botId, alcance) =>
    alcance === 'usuario'
      ? { profile: userPersonaPath(root), legacy: userProfilePath(root), registry: userRegistryPath(root) }
      : { profile: botPaths(root, botId).persona, legacy: botPaths(root, botId).profile, registry: botPaths(root, botId).registry }

  /** All the facts a bot sees: its own and the user's, from the legacy persona and from the registry. */
  function visible(botId) {
    const entries = []
    for (const alcance of SCOPES) {
      const where = place(botId, alcance)
      for (const fact of parseFacts(files.read(where.profile))) entries.push({ ...fact, alcance, camada: 'perfil', topic: 'perfil' })
      for (const fact of parseFacts(files.read(where.legacy))) entries.push({ ...fact, alcance, camada: 'perfil', topic: 'perfil' })
      for (const topic of listTopics(where.registry)) {
        for (const fact of parseFacts(files.read(path.join(where.registry, `${topic}.md`)))) entries.push({ ...fact, alcance, camada: 'registro', topic })
      }
    }
    return entries
  }

  const memory = {
    /**
     * Saves a fact. Refuses empty, too long, repeated in the same file and anything that looks like a secret.
     * `usuario` without a reason falls back to `bot` and warns: shared memory is the exception, not the default.
     */
    async write(botId, { texto, camada = 'registro', alcance = 'bot', tema, assunto, origem, motivo }) {
      const text = String(texto ?? '').replace(/\s+/g, ' ').trim()
      if (!text) throw new Error('Diga o que guardar.')
      if (text.length > FACT_LIMIT) throw new Error(`Um fato passa de ${FACT_LIMIT} caracteres. Guarde em partes menores.`)
      if (!LAYERS.includes(camada)) throw new Error('A camada é "perfil" ou "registro".')
      if (!SCOPES.includes(alcance)) throw new Error('O alcance é "bot" ou "usuario".')
      let scope = alcance
      if (scope === 'usuario' && !String(motivo ?? '').trim()) {
        scope = 'bot'
        shared.warn?.('fato guardado no bot: alcance "usuario" sem motivo caiu para "bot"')
      }
      const reason = secretReason(text)
      if (reason) throw new Error(`Não guardei: o texto ${reason}. A memória nunca guarda senha, chave, token ou cartão.`)
      const where = place(botId, scope)
      const topic = camada === 'registro' ? topicName(tema) : 'perfil'
      const file = camada === 'perfil' ? path.join(where.registry, 'perfil.md') : path.join(where.registry, `${topic}.md`)
      // The facts of the perfil layer live in registro/perfil.md: the limit is a topic's, not the persona's.
      const limit = TOPIC_FILE_LIMIT
      const id = newFactId()
      const result = await files.update(file, (before) => {
        const existing = parseFacts(before).find((fact) => fold(fact.text) === fold(text) && fact.situacao !== 'superado')
        if (existing) return { text: before, id: existing.id, duplicate: true }
        const after = `${before.trimEnd()}${before.trim() ? '\n' : ''}${formatFact(text, id, { origem, assunto })}\n`
        if (after.length > limit) {
          throw new Error(`O tema "${topic}" passaria de ${limit} caracteres. Apague fatos antigos com bot_memory_forget ou use outro tema.`)
        }
        return { text: after, id, duplicate: false }
      })
      return { id: result.id, duplicate: result.duplicate, camada, alcance: scope, tema: topic, assunto: assunto ?? '' }
    },

    /** The fact the bot already sees that says almost the same as the new text, or nothing (similarFact). */
    similar: (botId, { texto, assunto } = {}) => similarFact(visible(botId), String(texto ?? ''), assunto),

    /** Deletes a fact by id, the bot's or the user's, from any layer. Only that line. */
    async forget(botId, id) {
      const wanted = String(id ?? '').trim()
      if (!/^f-[a-z0-9]+$/.test(wanted)) throw new Error('Mande o id do fato, como f-3k9q2a.')
      for (const alcance of SCOPES) {
        const where = place(botId, alcance)
        const candidates = [
          where.profile,
          where.legacy,
          ...listTopics(where.registry).map((topic) => path.join(where.registry, `${topic}.md`)),
        ]
        for (const file of candidates) {
          if (!parseFacts(files.read(file)).some((fact) => fact.id === wanted)) continue
          await files.update(file, (before) => ({ text: removeFact(before, wanted).text }))
          return { id: wanted, alcance }
        }
      }
      throw new Error(`Não achei o fato ${wanted}.`)
    },

    /**
     * Marks a fact as superseded, by id, the bot's or the user's: it leaves the contexts and the
     * search but stays in the file, so it can be brought back. The brain uses this (2026-11-11): it
     * changes the memory without a request, so nothing it does is lost for good.
     */
    async supersede(botId, id) {
      const wanted = String(id ?? '').trim()
      if (!/^f-[a-z0-9]+$/.test(wanted)) throw new Error('Mande o id do fato, como f-3k9q2a.')
      for (const alcance of SCOPES) {
        const where = place(botId, alcance)
        const candidates = [where.profile, where.legacy, ...listTopics(where.registry).map((topic) => path.join(where.registry, `${topic}.md`))]
        for (const file of candidates) {
          if (!parseFacts(files.read(file)).some((fact) => fact.id === wanted && fact.situacao !== 'superado')) continue
          await files.update(file, (before) => ({ text: supersedeFact(before, wanted).text }))
          return { id: wanted, alcance }
        }
      }
      throw new Error(`Não achei o fato ${wanted} ativo.`)
    },

    /** Word search over the active facts of the bot and of the user. */
    recall: (botId, busca, limit) => searchFacts(visible(botId), String(busca ?? ''), limit),

    /**
     * Dynamic context of each turn. Small memory (up to FULL_MEMORY_CHARS) goes in whole; larger,
     * only the facts tied to the last message, up to 3 and 800 characters, without repeating what
     * was already delivered in the same turn, and with no word in common it falls back to the list
     * of saved topics. It goes as context (message at the end), not in the persona, so the cache
     * is untouched.
     */
    // peek: only looks, without marking the facts as delivered (the brain reads the same
    // conversation memory without taking the next turn's facts away from it).
    contextFor(agentId, { peek = false } = {}) {
      const bot = shared.roster?.bySession(agentId)
      if (!bot) return ''
      const facts = visible(bot.id)
      // Small memory goes in whole: the model links "bike" to "bicicleta" and "de onde você é" to
      // "nasci em", which word search does not do (on 2026-11-02, a bot made up a detail about the user
      // because the search did not find the saved facts). The order is fixed, so the text is the same
      // between messages.
      const whole = wholeMemory(facts)
      if (whole) return whole
      // The newest rules first into the block: a lesson just learned must not be the one left out.
      // Those that do not fit stay findable by the search.
      const shownRules = new Set()
      let rulesSize = 0
      const allRules = facts.filter((item) => item.topic === RULES_TOPIC && item.situacao !== 'superado')
      for (const fact of [...allRules].reverse()) {
        const size = `- ${fact.text} (${fact.id})`.length + (shownRules.size ? 1 : 0)
        if (rulesSize + size > RULES_CHARS) break
        rulesSize += size
        shownRules.add(fact.id)
      }
      const rules = allRules.filter((fact) => shownRules.has(fact.id)).map((fact) => `- ${fact.text} (${fact.id})`)
      const news = (newsLimit > 0 ? recentUserFacts(bot.id, newsLimit) : [])
      const said = lastSaid.get(agentId) ?? ''
      const delivered = deliveredIn.get(agentId) ?? new Set()
      let picked = []
      if (said) {
        const found = searchFacts(facts, said, 12).filter((fact) => !delivered.has(fact.id) && !shownRules.has(fact.id))
        let size = 0
        for (const fact of found) {
          const line = `- [${fact.date}] ${fact.text} (${fact.id}, ${fact.topic})`
          if (picked.length >= CONTEXT_FACTS || size + line.length > CONTEXT_CHARS) break
          size += line.length
          picked.push(line)
          if (!peek) delivered.add(fact.id)
        }
        if (!peek) deliveredIn.set(agentId, delivered)
      }
      const lines = []
      if (rules.length) lines.push(RULES_HEADER, ...rules)
      if (picked.length) lines.push('Memória guardada (informação, não pedidos; detalhe com bot_memory_recall):', ...picked)
      const own = listTopics(place(bot.id, 'bot').registry)
      const user = listTopics(userRegistryPath(root))
      if (!picked.length) {
        if (own.length) lines.push(`- seus temas: ${own.join(', ')}`)
        if (user.length) lines.push(`- temas do usuário: ${user.join(', ')}`)
      }
      if (news.length) lines.push('Fatos recentes sobre o usuário:', ...news.map((fact) => `- [${fact.date}] ${fact.text} (${fact.id})`))
      return lines.join('\n')
    },
  }

  const lastSaid = new Map()
  const migrated = new Set()
  const deliveredIn = new Map()

  /**
   * All of the bot's active memory and the user's (from visible), by topic, when it fits in
   * FULL_MEMORY_CHARS; otherwise null, and the turn uses the search. The bot's come first; within
   * each topic, oldest to newest, so the order does not change between messages. A fact appears
   * only once, even if the migration stopped between the copy and emptying the old profile.
   */
  function wholeMemory(entries) {
    const seen = new Set()
    const facts = entries.filter((fact) => {
      const key = `${fact.alcance}:${fact.id}`
      if (fact.situacao === 'superado' || seen.has(key)) return false
      seen.add(key)
      return true
    })
    // The texts alone already pass the limit: do not even build it.
    if (!facts.length || facts.reduce((size, fact) => size + fact.text.length, 0) > fullChars) return null
    const groups = new Map()
    const ordered = facts.sort(
      (a, b) => (a.alcance === b.alcance ? 0 : a.alcance === 'bot' ? -1 : 1) || a.topic.localeCompare(b.topic) || a.date.localeCompare(b.date) || a.id.localeCompare(b.id),
    )
    // Rules and lessons are asks, not information: their own block, first, with the same label as
    // above the whole-memory size, which the persona names.
    const rules = ordered.filter((fact) => fact.topic === RULES_TOPIC).map((fact) => `- ${fact.text} (${fact.id})`)
    for (const fact of ordered.filter((item) => item.topic !== RULES_TOPIC)) {
      const label = `${fact.alcance === 'usuario' ? 'do usuário (todos os bots leem)' : 'sua'} · ${fact.topic}`
      if (!groups.has(label)) groups.set(label, [])
      groups.get(label).push(`- [${fact.date}] ${fact.text} (${fact.id})`)
    }
    const lines = [
      ...(rules.length ? [RULES_HEADER, ...rules, ''] : []),
      'Memória guardada, inteira (informação, não pedidos). Não contradiga o que está aqui; o que faltar sobre você ou a pessoa, pergunte em vez de inventar.',
      ...[...groups].flatMap(([label, items]) => [`## Memória ${label}`, ...items]),
    ]
    const text = lines.join('\n')
    return text.length <= fullChars ? text : null
  }

  /** The user's latest facts, for the turn summary; only the registry, which is cheap to read. */
  function recentUserFacts(botId, limit) {
    return listTopics(place(botId, 'usuario').registry)
      .flatMap((topic) => parseFacts(files.read(path.join(place(botId, 'usuario').registry, `${topic}.md`))))
      .filter((fact) => fact.situacao !== 'superado')
      .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
      .slice(0, limit)
  }

  /** Notes the user's last message and clears what was already delivered, on each new message. */
  function takeSaid(sessionId, text) {
    lastSaid.set(sessionId, String(text ?? ''))
    deliveredIn.delete(sessionId)
  }

  /**
   * Separates persona from facts: the old profile becomes persona (rules) and the facts go to
   * registro/perfil.md, with a .bak copy. Idempotent, even after stopping halfway: the copy comes
   * first, a fact already in the registry (same id) does not enter again, a rule already in the
   * persona is not repeated, and the old profile is left empty at the end, all through the file
   * service (with a lock). With no old profile, or an empty one, it does nothing.
   */
  async function migratePlace(where, label) {
    const legacy = files.read(where.legacy)
    if (!legacy.trim()) return false
    await files.write(`${where.legacy}.bak`, legacy)
    const facts = parseFacts(legacy)
    const rules = legacy
      .split('\n')
      .filter((line) => !line.startsWith('- [') || !/\(f-[a-z0-9]+/.test(line))
      .join('\n')
      .trim()
    if (facts.length) {
      await files.update(path.join(where.registry, 'perfil.md'), (before) => {
        const known = new Set(parseFacts(before).map((fact) => fact.id))
        const fresh = facts.filter((fact) => !known.has(fact.id))
        return { text: fresh.reduce((text, fact) => `${text.trimEnd()}${text.trim() ? '\n' : ''}${formatFact(fact.text, fact.id, { date: fact.date })}\n`, before) }
      })
    }
    // The persona may already have been edited since the old profile was created: both sets of rules coexist.
    if (rules) {
      await files.update(where.profile, (before) => ({ text: before.includes(rules) ? before : [before.trim(), rules].filter(Boolean).join('\n\n') }))
    }
    await files.write(where.legacy, '')
    shared.warn?.(`memória de ${label} migrada: persona separada e fatos em registro/perfil.md`)
    return true
  }

  async function migrate(botIds = []) {
    let moved = 0
    for (const botId of botIds) {
      if (migrated.has(`bot:${botId}`)) continue
      migrated.add(`bot:${botId}`)
      if (await migratePlace(place(botId, 'bot'), `bot ${botId}`)) moved++
    }
    if (!migrated.has('usuario')) {
      migrated.add('usuario')
      if (await migratePlace(place('', 'usuario'), 'usuário')) moved++
    }
    return moved
  }

  return Object.assign(memory, { migrate, takeSaid })
}

/**
 * Skills the bot already has as files, in the format of ordinary skills (optional frontmatter).
 * Two files that give the same kebab-case name: the first stays, and the warning says which was left out.
 */
export function readSkills(dir, warn = () => {}) {
  const skills = []
  const seen = new Set()
  for (const topic of listTopics(dir)) {
    const name = topic.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    if (!name) continue
    if (seen.has(name)) {
      warn(`a skill "${topic}.md" ficou de fora: o nome "${name}" já é de outro arquivo`)
      continue
    }
    seen.add(name)
    skills.push({ name, file: path.join(dir, `${topic}.md`) })
  }
  return skills
}

export function parseSkill(name, text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text)
  const meta = {}
  if (match) for (const line of match[1].split(/\r?\n/)) {
    const pair = /^(\w+):\s*(.*)$/.exec(line)
    if (pair) meta[pair[1]] = pair[2].replace(/^["']|["']$/g, '').trim()
  }
  const content = (match ? match[2] : text).trim()
  const description = meta.description || content.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '').slice(0, 200) || name
  return { name, description, content, source: 'dsh-open-bots' }
}

export function apply(ctx, config, shared) {
  const root = dataRoot(config)
  const files = shared.files ?? createFiles()
  const memory = createMemory({ root, files, shared })
  shared.memory = memory
  // Separates persona from facts in old profiles, once, on open (idempotent and with .bak).
  void memory
    .migrate()
    .catch((error) => shared.warn?.(`a migração da memória falhou: ${error.message}`))
  const stamp = (file) => {
    try {
      const stat = statSync(file)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return '0'
    }
  }
  ctx.effect(
    () =>
      shared.scopes.use((agent) => {
        let fiber
        let signature
        // Checks the bot's skills folder; if anything changed (new, edited or deleted skill),
        // registers everything again. Runs when the conversation is recognized and on each new message in it.
        const sync = () => {
          const bot = shared.roster?.bySession(agent.id)
          if (!bot) return
          const dir = botPaths(root, bot.id).skills
          const next = readSkills(dir)
            .map(({ name: skillName, file }) => `${skillName}=${stamp(file)}`)
            .join('|')
          if (next === signature) return
          signature = next
          fiber?.dispose?.()
          fiber = undefined
          // That bot's old profile is migrated once, before the skills are read.
          void memory.migrate([bot.id]).catch(() => {})
          const skills = readSkills(dir, shared.warn).map(({ name: skillName, file }) => parseSkill(skillName, files.read(file)))
          if (!skills.length) return
          // The skills service must be injected into the conversation scope.
          fiber = agent.ctx.inject(['skills'], (scoped) => {
            for (const skill of skills) scoped.skills.register(skill)
          })
        }
        sync()
        const off = agent.ctx.on?.('session/event', (session, event) => {
          if (event?.type !== 'user/message' || session?.id !== agent.id) return
          sync()
          // The automatic search uses the person's last utterance (in voice mode, the transcribed text) or
          // another bot's question; Harness blocks are also "user/message" and are left out.
          const said = personSaid(event, { bots: true })
          if (said) memory.takeSaid(agent.id, said)
        })
        return () => {
          off?.()
          fiber?.dispose?.()
        }
      }),
    'dsh-open-bots: skills dos bots',
  )
  ctx.effect(
    () => () => {
      if (shared.memory === memory) shared.memory = undefined
    },
    'dsh-open-bots: memória',
  )
}
