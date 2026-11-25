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
import { TOPIC_FILE_LIMIT, activeLength, factLine, formatFact, newFactId, parseFacts, removeFact, reviveFact, searchFacts, secretReason, similarFact, splitSuperseded, supersedeFact, topicName } from './facts.js'
import { createFiles } from './files.js'
import { personSaid } from './said.js'

export const name = 'memory'
export const inject = []

/** Search context limits: at most 3 facts and 800 characters, so it does not eat into the turn. */
export const CONTEXT_FACTS = 3
export const CONTEXT_CHARS = 800
/** How old a fact about the user may be and still be news to a conversation that has not received it (newsFor). */
export const NEWS_DAYS = 7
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
/**
 * The room for the rules in the search path. While a bot's rules fit, all of them go in every message, in
 * the order they were written. It was 1,500 until 2026-11-25: in one installation a bot with 15 rules
 * (3,953 characters) received 4 per message, and broke rules it had been taught that were not in that
 * message. Past this size, the ones for the work at hand go first, then the newest (contextFor).
 */
export const RULES_CHARS = 6000
const RULES_HEADER = 'Regras e lições (como a pessoa quer ser tratada; valem sempre):'

const LAYERS = ['perfil', 'registro']
/** Where a consolidation moves the superseded facts of a topic, inside the registry (memory.archive). */
export const ARCHIVE_DIR = 'arquivo'
/**
 * Where the whole text of a fact longer than a line lives, inside the registry: corpo/<fact id>.md, plain
 * text the person reads and edits. The fact's line, in the topic file, holds the summary (facts.js).
 */
export const BODY_DIR = 'corpo'
/** Format of consolidacao.json, the marks of each topic's last consolidation. */
const MARKS_VERSION = 1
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

  const bodyPath = (registry, id) => path.join(registry, BODY_DIR, `${id}.md`)
  const bodyOf = (registry, id) => files.read(bodyPath(registry, id)).trim()
  /** The fact with its whole text in `body`, when its line is a summary. A body deleted by hand leaves the line. */
  function withBody(registry, fact) {
    const body = fact.corpo ? bodyOf(registry, fact.id) : ''
    return body ? { ...fact, body } : fact
  }

  /** All the facts a bot sees: its own and the user's, from the legacy persona and from the registry. */
  function visible(botId) {
    const entries = []
    for (const alcance of SCOPES) {
      const where = place(botId, alcance)
      for (const fact of parseFacts(files.read(where.profile))) entries.push({ ...fact, alcance, camada: 'perfil', topic: 'perfil' })
      for (const fact of parseFacts(files.read(where.legacy))) entries.push({ ...fact, alcance, camada: 'perfil', topic: 'perfil' })
      for (const topic of listTopics(where.registry)) {
        for (const fact of parseFacts(files.read(path.join(where.registry, `${topic}.md`)))) entries.push({ ...withBody(where.registry, fact), alcance, camada: 'registro', topic })
      }
    }
    return entries
  }

  const memory = {
    /**
     * Saves a fact. Refuses empty, repeated in the same file and anything that looks like a secret, and
     * never for size (decision of 2026-11-24): a text longer than a line is kept whole in the fact's body
     * file and the line holds its summary (`inteiro` and `resumo` in the result); a topic past its size
     * takes the fact and is left due for the brain's consolidation.
     * `usuario` without a reason falls back to `bot` and warns: shared memory is the exception, not the default.
     */
    async write(botId, { texto, camada = 'registro', alcance = 'bot', tema, assunto, origem, motivo }) {
      // The body keeps the text as it came, with its lines; the fact's line is one line.
      const whole = String(texto ?? '').replace(/\r\n?/g, '\n').trim()
      const text = whole.replace(/\s+/g, ' ')
      if (!text) throw new Error('Diga o que guardar.')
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
      const topic = camada === 'registro' ? sameTopic(where.registry, topicName(tema)) : 'perfil'
      const file = camada === 'perfil' ? path.join(where.registry, 'perfil.md') : path.join(where.registry, `${topic}.md`)
      const { line, long } = factLine(text)
      const id = newFactId()
      const body = bodyPath(where.registry, id)
      // The body comes first: a stop in the middle leaves a body without a line, never a line without its text.
      if (long) await files.write(body, `${whole}\n`)
      let result
      try {
        result = await files.update(file, (before) => {
          const existing = parseFacts(before).find(
            (fact) => fact.situacao !== 'superado' && fact.corpo === long && fold(fact.text) === fold(line) && (!long || fold(bodyOf(where.registry, fact.id).replace(/\s+/g, ' ')) === fold(text)),
          )
          if (existing) return { text: before, id: existing.id, duplicate: true }
          const after = `${before.trimEnd()}${before.trim() ? '\n' : ''}${formatFact(line, id, { origem, assunto, corpo: long })}\n`
          // The facts of the perfil layer live in registro/perfil.md: the size is a topic's, not the persona's.
          // Only the write that crosses the size counts: a topic the consolidation could not shrink is not
          // sent back to it at every write (one model call per rest); its growth makes it due again (dueTopic).
          return { text: after, id, duplicate: false, crossed: activeLength(before) <= TOPIC_FILE_LIMIT && activeLength(after) > TOPIC_FILE_LIMIT }
        })
      } catch (error) {
        if (long) files.remove(body)
        throw error
      }
      if (long && result.duplicate) files.remove(body)
      // Only the bot's own topics are consolidated (memory.topics): the user's layer has no one to tidy it yet.
      if (result.crossed && scope === 'bot') await due(botId, topic).catch((error) => shared.warn?.(`o tema "${topic}" cresceu e não foi marcado para arrumar: ${error?.message ?? error}`))
      else if (result.crossed) shared.warn?.(`o tema "${topic}" da memória do usuário passou de ${TOPIC_FILE_LIMIT} caracteres; nenhuma arrumação cuida dele`)
      return { id: result.id, duplicate: result.duplicate, camada, alcance: scope, tema: topic, assunto: assunto ?? '', inteiro: long && !result.duplicate, resumo: line }
    },

    /** The fact with this id that the bot sees, the bot's or the user's, with its whole text in `body` when it has one; or nothing. */
    read(botId, id) {
      const wanted = factId(id)
      return visible(botId).find((fact) => fact.id === wanted)
    },

    /** The fact the bot already sees that says almost the same as the new text, or nothing (similarFact). */
    similar: (botId, { texto, assunto } = {}) => {
      const text = String(texto ?? '')
      // A text longer than a line shares words with almost any short fact: only the same subject makes it similar.
      return similarFact(visible(botId), factLine(text.replace(/\s+/g, ' ').trim()).long ? '' : text, assunto)
    },

    /** Deletes a fact by id, the bot's or the user's, from any layer. Only that line, and its body when it has one. */
    async forget(botId, id) {
      const found = holding(botId, factId(id), () => true)
      if (!found) throw new Error(`Não achei o fato ${factId(id)}.`)
      await files.update(found.file, (before) => ({ text: removeFact(before, found.id).text }))
      const registry = place(botId, found.alcance).registry
      // A topic left with nothing in it goes away with its last fact: an empty file was still listed as a topic.
      if (path.dirname(found.file) === registry) await files.removeIfEmpty(found.file)
      const body = bodyPath(registry, found.id)
      if (!files.remove(body)) shared.warn?.(`o fato ${found.id} foi esquecido, mas o texto inteiro dele ficou em ${body}`)
      return { id: found.id, alcance: found.alcance }
    },

    /**
     * Marks a fact as superseded, by id, the bot's or the user's: it leaves the contexts and the
     * search but stays in the file, so it can be brought back. The brain uses this (2026-11-11): it
     * changes the memory without a request, so nothing it does is lost for good.
     */
    async supersede(botId, id) {
      const found = holding(botId, factId(id), (fact) => fact.situacao !== 'superado')
      if (!found) throw new Error(`Não achei o fato ${factId(id)} ativo.`)
      await files.update(found.file, (before) => ({ text: supersedeFact(before, found.id).text }))
      return { id: found.id, alcance: found.alcance }
    },

    /** Brings a superseded fact back, by id, the bot's or the user's: the undo of supersede. */
    async revive(botId, id) {
      const found = holding(botId, factId(id), (fact) => fact.situacao === 'superado')
      if (!found) throw new Error(`Não achei o fato ${factId(id)} superado.`)
      await files.update(found.file, (before) => ({ text: reviveFact(before, found.id).text }))
      return { id: found.id, alcance: found.alcance }
    },

    /**
     * The bot's own topics with their active facts, oldest first as in the file: what the brain
     * consolidates (docs/brain.md). The user's layer is not here: every bot reads it. A fact with a body
     * is left out: a consolidation rewrites lines from what it reads, and would drop the body's text.
     */
    topics(botId) {
      const registry = place(botId, 'bot').registry
      return listTopics(registry).map((topic) => ({
        topic,
        facts: parseFacts(files.read(path.join(registry, `${topic}.md`))).filter((fact) => fact.situacao !== 'superado' && !fact.corpo),
      }))
    },

    /**
     * Moves the superseded facts of one of the bot's topics to registro/arquivo/<topic>.md, outside every
     * context and search: a consolidation supersedes many at once, and the topic file, read on every turn,
     * must not grow with them. A line in the archive is brought back by copying it to the topic as "ativo".
     * The copy comes first: a stop in the middle leaves a line in both, never in neither.
     */
    async archive(botId, topic) {
      const registry = place(botId, 'bot').registry
      const file = path.join(registry, `${topic}.md`)
      const { superseded } = splitSuperseded(files.read(file))
      if (!superseded.length) return 0
      await files.update(path.join(registry, ARCHIVE_DIR, `${topic}.md`), (before) => ({ text: `${before.trimEnd()}${before.trim() ? '\n' : ''}${superseded.join('\n')}\n` }))
      const moved = new Set(superseded)
      await files.update(file, (before) => {
        const { kept, superseded: now } = splitSuperseded(before)
        // A line superseded after the copy stays for the next time.
        const left = now.filter((line) => !moved.has(line))
        return { text: left.length ? `${kept.trimEnd()}\n${left.join('\n')}\n` : kept }
      })
      return superseded.length
    },

    /** When each of the bot's topics was last consolidated: { topic: { em, fatos, mais } }, kept beside its persona. */
    marks(botId) {
      return readMarks(files.read(marksPath(botId))).temas
    },

    /**
     * Notes that a topic was consolidated, how many active facts it kept and whether the model left part of
     * it for the next pause (`mais`).
     */
    async mark(botId, topic, fatos, { mais = false } = {}) {
      await files.update(marksPath(botId), (before) => {
        const value = readMarks(before)
        value.temas[topic] = { em: new Date().toISOString(), fatos, ...(mais ? { mais: true } : {}) }
        return { text: `${JSON.stringify(value, null, 2)}\n` }
      })
    },

    /** Word search over the active facts of the bot and of the user. */
    recall: (botId, busca, limit) => searchFacts(visible(botId), String(busca ?? ''), limit),

    /**
     * Dynamic context of each turn. Small memory (up to FULL_MEMORY_CHARS) goes in whole; larger,
     * only the facts tied to the last message, up to 3 and 800 characters, the same on every step
     * of the turn, and with no word in common it falls back to the list of saved topics. News about
     * the user (newsFor) is added once per conversation. It goes as context (message at the end),
     * not in the persona, so the cache is untouched.
     */
    // peek: only looks, without counting the news as received (the brain reads the same
    // conversation memory without taking the conversation's news away from it).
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
      // Into the block, the rules for the work at hand first (those that share words with the person's last
      // message, 2026-11-12: a bot kept dozens of rules, and the latest 1,500 characters left out the ones for
      // the job being asked), then the newest: a lesson just learned must not be the one left out. Those that
      // do not fit stay findable by the search.
      const said = lastSaid.get(agentId) ?? ''
      const shownRules = new Set()
      let rulesSize = 0
      const allRules = facts.filter((item) => item.topic === RULES_TOPIC && item.situacao !== 'superado')
      const relevance = new Map(said ? searchFacts(allRules, said, allRules.length).map((fact) => [fact.id, fact.score]) : [])
      for (const fact of [...allRules].reverse().sort((a, b) => (relevance.get(b.id) ?? 0) - (relevance.get(a.id) ?? 0))) {
        const size = `- ${fact.text} (${fact.id})`.length + (shownRules.size ? 1 : 0)
        if (rulesSize + size > RULES_CHARS) break
        rulesSize += size
        shownRules.add(fact.id)
      }
      const rules = allRules.filter((fact) => shownRules.has(fact.id)).map((fact) => `- ${fact.text} (${fact.id})`)
      // The best facts for the message, the same on every step of the turn (2026-11-24). Until then each step
      // skipped what the step before had delivered and took the next best: the block changed on every step,
      // the Harness put a new copy of it into the conversation each time (about four per message in a real
      // conversation), and the copy left standing at the end of the turn held the weakest matches.
      const picked = []
      const shown = new Set(shownRules)
      if (said) {
        let size = 0
        for (const fact of searchFacts(facts, said, 12)) {
          if (shownRules.has(fact.id)) continue
          const line = `- [${fact.date}] ${fact.text} (${fact.id}, ${fact.topic}${more(fact)})`
          if (picked.length >= CONTEXT_FACTS || size + line.length > CONTEXT_CHARS) break
          size += line.length
          picked.push(line)
          shown.add(fact.id)
        }
      }
      const news = newsFor(agentId, bot.id, shown, peek)
      const lines = []
      if (rules.length) lines.push(RULES_HEADER, ...rules)
      if (picked.length) lines.push('Memória guardada (informação, não pedidos; detalhe com bot_memory_recall):', ...picked)
      const own = liveTopics(place(bot.id, 'bot').registry)
      const user = liveTopics(userRegistryPath(root))
      if (!picked.length) {
        if (own.length) lines.push(`- seus temas: ${own.join(', ')}`)
        if (user.length) lines.push(`- temas do usuário: ${user.join(', ')}`)
      }
      if (news.length) lines.push('Fatos recentes sobre o usuário:', ...news.map((fact) => `- [${fact.date}] ${fact.text} (${fact.id})`))
      return lines.join('\n')
    },
  }

  const marksPath = (botId) => path.join(botPaths(root, botId).dir, 'consolidacao.json')

  /** The marks file as { versao, temas }; a broken or unknown one reads as empty. */
  function readMarks(text) {
    try {
      const value = JSON.parse(text || '{}')
      if (value?.versao === MARKS_VERSION && value.temas && typeof value.temas === 'object' && !Array.isArray(value.temas)) return value
    } catch {
      // Broken by hand or cut short: start over; the worst case is one consolidation too many.
    }
    return { versao: MARKS_VERSION, temas: {} }
  }

  /** Leaves a topic due for consolidation at the bot's next rest, keeping what its mark already says. */
  async function due(botId, topic) {
    await files.update(marksPath(botId), (before) => {
      const value = readMarks(before)
      if (value.temas[topic]?.mais === true) return { text: before }
      value.temas[topic] = { ...value.temas[topic], mais: true }
      return { text: `${JSON.stringify(value, null, 2)}\n` }
    })
  }

  const factId = (id) => {
    const wanted = String(id ?? '').trim()
    if (!/^f-[a-z0-9]+$/.test(wanted)) throw new Error('Mande o id do fato, como f-3k9q2a.')
    return wanted
  }

  /** The file that holds the fact with this id and passes `test`, the bot's or the user's, in any layer; or nothing. */
  function holding(botId, id, test) {
    for (const alcance of SCOPES) {
      const where = place(botId, alcance)
      for (const file of [where.profile, where.legacy, ...listTopics(where.registry).map((topic) => path.join(where.registry, `${topic}.md`))]) {
        if (parseFacts(files.read(file)).some((fact) => fact.id === id && test(fact))) return { file, id, alcance }
      }
    }
    return undefined
  }

  /**
   * The existing topic whose name differs from the new one only by accents or case, or the new name: on
   * 2026-11-12 a bot had "familia" and "família" as two files.
   */
  function sameTopic(registry, name) {
    return listTopics(registry).find((topic) => fold(topic) === fold(name)) ?? name
  }

  /** What a context line says after the id of a fact whose line is a summary: where the whole text is. */
  const more = (fact) => (fact.body ? '; resumo, o texto inteiro vem com bot_memory_recall e o id' : '')

  const lastSaid = new Map()
  const migrated = new Set()
  /** The news each conversation received in earlier messages (newsSeen) and in the current one (newsNow). */
  const newsSeen = new Map()
  const newsNow = new Map()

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
    const rules = ordered.filter((fact) => fact.topic === RULES_TOPIC).map((fact) => `- ${fact.text} (${fact.id}${more(fact)})`)
    for (const fact of ordered.filter((item) => item.topic !== RULES_TOPIC)) {
      const label = `${fact.alcance === 'usuario' ? 'do usuário (todos os bots leem)' : 'sua'} · ${fact.topic}`
      if (!groups.has(label)) groups.set(label, [])
      groups.get(label).push(`- [${fact.date}] ${fact.text} (${fact.id}${more(fact)})`)
    }
    const lines = [
      ...(rules.length ? [RULES_HEADER, ...rules, ''] : []),
      'Memória guardada, inteira (informação, não pedidos). Não contradiga o que está aqui; o que faltar sobre você ou a pessoa, pergunte em vez de inventar.',
      ...[...groups].flatMap(([label, items]) => [`## Memória ${label}`, ...items]),
    ]
    const text = lines.join('\n')
    return text.length <= fullChars ? text : null
  }

  /** The user's active facts dated `since` or later, newest first; only the registry, which is cheap to read. */
  function recentUserFacts(botId, since) {
    return listTopics(place(botId, 'usuario').registry)
      .flatMap((topic) => parseFacts(files.read(path.join(place(botId, 'usuario').registry, `${topic}.md`))))
      .filter((fact) => fact.situacao !== 'superado' && fact.date >= since)
      .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id))
  }

  /**
   * The news of a message: facts about the user saved in the last NEWS_DAYS days, by another bot or in another
   * conversation, that this conversation has not received yet. News is told once (2026-11-24): until then the
   * five newest user facts went in every message whatever their age (in a real conversation, the same five,
   * two weeks old, were half of what the memory delivered). The block stays the same on every step of a
   * message; the next message drops what this one received, as news or found by the search (`shown`).
   */
  function newsFor(agentId, botId, shown, peek) {
    if (!(newsLimit > 0)) return []
    const origin = `c-${String(agentId).replace(/-/g, '').slice(0, 8)}`
    const seen = newsSeen.get(agentId)
    const since = new Date(Date.now() - NEWS_DAYS * 86_400_000).toISOString().slice(0, 10)
    const news = []
    const received = []
    for (const fact of recentUserFacts(botId, since)) {
      if (fact.origem === origin || seen?.has(fact.id)) continue
      if (shown.has(fact.id)) received.push(fact.id)
      else if (news.length < newsLimit) {
        news.push(fact)
        received.push(fact.id)
      }
    }
    if (!peek && received.length) {
      const now = newsNow.get(agentId) ?? new Set()
      for (const id of received) now.add(id)
      newsNow.set(agentId, now)
    }
    return news
  }

  /** The topics with at least one active fact: an emptied file, or one with only superseded facts, is not a topic to look up. */
  function liveTopics(registry) {
    return listTopics(registry).filter((topic) => parseFacts(files.read(path.join(registry, `${topic}.md`))).some((fact) => fact.situacao !== 'superado'))
  }

  /** Notes the user's last message; the news the message before received is not told again. */
  function takeSaid(sessionId, text) {
    lastSaid.set(sessionId, String(text ?? ''))
    const now = newsNow.get(sessionId)
    if (!now) return
    const seen = newsSeen.get(sessionId) ?? new Set()
    for (const id of now) seen.add(id)
    newsSeen.set(sessionId, seen)
    newsNow.delete(sessionId)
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
