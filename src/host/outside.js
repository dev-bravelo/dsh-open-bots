// What happened outside a bot's own conversation, put into that conversation's history (2026-12-08).
//
// A bot works in other conversations too: a work conversation for another bot's request, a group one, later
// a voice one. The person talks to the bot in its own conversation, and there the bot knew of the rest only
// through a context read at each turn, cut short and gone after 24 hours; a request the bot made from inside
// another conversation never reached it at all. Real case: asked by the person about what it had settled with
// another bot, the bot could not tell.
//
// Here each interaction that ends outside becomes a record: one text, headed by the flow it came from, with
// the gist (what was asked, how it ended) and not the whole exchange. The record enters the history of the
// bot's own conversation as a message that is not the person's and opens no turn (agent.inject): the bot
// reads it with the next thing the person says, and it stays in the history from then on.
//
// A record is owed until the Harness says it entered a turn. inject() leaves a message waiting in the
// conversation's inbox while the conversation is stopped, and the Harness may discard what waits there (a
// stop, a conversation closed, a restart), so the plugin keeps every record in a file and offers it again:
// when the conversation comes back, and when a waiting one was discarded.
//
// A record belongs to one conversation: the bot's own at the time. A new conversation of the bot starts clean:
// it gets nothing born before its first turn, and nothing another conversation already received. (Until
// 0.9.1 a new conversation got the records of the last 24 hours once more, as the old reminder did; the user
// called it a bug on 2026-12-08: every new conversation opened with old records, also on the screen.)
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { dataRoot, outsidePath } from '../shared/paths.js'
import { createFiles } from './files.js'
import { memoryFiles } from './ledger.js'

export const name = 'outside'
export const inject = []

/** The source of a record in the log: not the person, not a bot's question (said.js skips it), not a context. */
export const OUTSIDE_SOURCE = 'open-bots-registro'
/**
 * The flows that make records. A record of any other flow left in the file is neither delivered nor shown:
 * 0.9.1 made records of voice calls ("voz"), taken out in 0.9.3, and the ones it left are still in the file.
 */
export const FLOWS = new Set(['pedido'])
/** Records kept per bot, and for how long: also what keeps the same interaction from becoming two records. */
export const KEEP_PER_BOT = 60
export const KEEP_DAYS = 14
/** How much of each side of an interaction a record carries: the gist, not the whole exchange. */
export const PART_LIMIT = 16_000
/**
 * How many records wait in a conversation's inbox at once, so a bot the person has not talked to for long does
 * not get everything in one turn; the rest comes, oldest first, at the following turns.
 */
export const OFFER_LIMIT = 8
/** A record the Harness discarded from an inbox is offered again after this long, this many times in a row at most. */
const DISCARD_RETRY_MS = 1000
export const DISCARD_RETRIES = 3

const VERSION = 1
// The ledger keeps a text cut at this same size with no mark: a text that reaches the limit is shown as cut.
const cut = (text, limit = PART_LIMIT) => {
  const clean = String(text ?? '').trim()
  return clean.length >= limit ? `${clean.slice(0, limit - 1).trimEnd()}…` : clean
}
const clock = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

/** What opens every record: what it is, and that it asks for nothing. */
export const RECORD_HEADER = '[Registro do plugin: o que aconteceu em outra conversa sua. Não é um pedido nem uma fala do usuário, e não pede resposta: é para você saber e poder contar ao usuário quando ele perguntar ou quando fizer diferença.]'

const OUTCOMES = { respondida: 'respondido', falhou: 'falhou', interrompida: 'interrompido', perdido: 'perdido num reinício' }

/**
 * The record of a request between bots that ended, for one of its two sides. item: the ledger's entry.
 * side 'para': the bot that did the work (in a work conversation). side 'de': the bot that asked from inside
 * a work or group conversation, where the answer was read.
 */
export function requestRecord(item, side, nameOf = () => 'outro bot') {
  const asked = cut(item.mensagem || item.pedido)
  const answer = cut(item.resposta)
  const when = `Início ${clock(item.inicio)}, fim ${clock(item.fim)}.`
  const ended = OUTCOMES[item.estado] ?? item.estado
  const done = item.estado === 'respondida'
  if (side === 'para') {
    return [
      RECORD_HEADER,
      `Fluxo: pedido entre bots #${item.numero}, de ${nameOf(item.de)} para você, respondido por você numa conversa de trabalho separada desta. ${when} Desfecho: ${ended}.`,
      `O que ${nameOf(item.de)} pediu:\n${asked || '(sem texto)'}`,
      done ? `O que você respondeu:\n${answer || '(terminou sem texto)'}` : `Não terminou${answer ? `: ${answer}` : '.'}`,
      'O usuário vê esse pedido na tela e pode perguntar; foi você quem fez.',
    ].join('\n\n')
  }
  return [
    RECORD_HEADER,
    `Fluxo: pedido entre bots #${item.numero}, de você para ${nameOf(item.para)}, feito de dentro de outra conversa sua (de trabalho ou de grupo), onde a resposta foi lida. ${when} Desfecho: ${ended}.`,
    `O que você pediu:\n${asked || '(sem texto)'}`,
    done ? `O que ${nameOf(item.para)} respondeu:\n${answer || '(terminou sem texto)'}` : `Não terminou${answer ? `: ${answer}` : '.'}`,
    'O usuário vê esse pedido na tela e pode perguntar.',
  ].join('\n\n')
}

/** The records in the file; a file that cannot be read gives none (and is rewritten at the next record). */
function parse(text) {
  try {
    // A byte order mark (a hand edit saved by some editors) is not part of the JSON.
    const data = JSON.parse(String(text || '{}').replace(/^\uFEFF/, ''))
    return Array.isArray(data.registros) ? data.registros.filter((item) => item && typeof item.id === 'string' && typeof item.texto === 'string') : []
  } catch {
    return []
  }
}

/**
 * The records of every bot and their delivery.
 * - add(): a record is born, once per key, and is offered to the bot's own conversation if it is open.
 * - Each bot conversation that opens (scopes) is offered what it is owed; what the Harness claims into a turn
 *   is marked delivered to that conversation; what it discards is offered again.
 */
export function createOutside(shared, { root, files = createFiles(), now = () => Date.now(), retryMs = DISCARD_RETRY_MS } = {}) {
  const file = root ? outsidePath(root) : 'registros.json'
  const store = root ? files : memoryFiles()
  const warn = shared.warn ?? (() => {})
  /** Open conversations of the bots, by id. */
  const live = new Map()
  /** Messages waiting in an inbox: message id -> { recordId, sessionId }. */
  const waiting = new Map()
  const isWaiting = (sessionId, recordId) => [...waiting.values()].some((item) => item.sessionId === sessionId && item.recordId === recordId)
  const waitingIn = (sessionId) => [...waiting.values()].filter((item) => item.sessionId === sessionId).length
  /**
   * Claimed into a turn, by "conversation:record": marked at once, before the file says so, so a record that
   * is born while that write is on its way does not bring the claimed one a second time.
   */
  const claimed = new Set()

  /** The file as last parsed: it is read at every offer and at every refresh of the screen, and rarely changes. */
  let parsed = { text: undefined, records: [] }
  function read() {
    try {
      const text = store.read(file)
      if (text !== parsed.text) parsed = { text, records: parse(text) }
      return parsed.records
    } catch (error) {
      warn(`os registros do que aconteceu fora da conversa não puderam ser lidos agora: ${error?.message ?? error}`)
      return []
    }
  }

  /** What stays in the file: per bot, the latest ones within the keeping time, delivered or not. */
  function pruned(records) {
    const horizon = now() - KEEP_DAYS * 86_400_000
    const count = new Map()
    const kept = []
    for (const item of [...records].reverse()) {
      const seen = count.get(item.bot) ?? 0
      if (seen >= KEEP_PER_BOT || !(Date.parse(item.em) >= horizon)) continue
      count.set(item.bot, seen + 1)
      kept.push(item)
    }
    return kept.reverse()
  }

  const save = (transform) =>
    store.update(file, (before) => {
      const result = transform(parse(before))
      return { text: `${JSON.stringify({ versao: VERSION, registros: pruned(result.records) }, null, 2)}\n`, value: result.value }
    })

  /** The bot whose own current conversation this is (not a work or group one, not an earlier chat). */
  function ownerOf(sessionId) {
    if (shared.roster?.isWork?.(sessionId)) return undefined
    const bot = shared.roster?.bySession?.(sessionId)
    return bot && bot.sessionId === sessionId ? bot : undefined
  }

  /**
   * When a conversation began: the time of its first turn (every log event carries `time`, in ms; the same
   * in 0.2.1 to 0.2.3). undefined while it has had no turn: a blank conversation is owed nothing yet. 0 when
   * it cannot be told: then nothing is held back. It cannot be told when the conversation is not open here,
   * when its log has no time, and when the log in memory is only a window of the conversation (dsh-session
   * builds a Session from "a contiguous complete log or a loaded event window"; the events are numbered from
   * 0, so a first event with another number is a window): a window may not hold the first turn, and judged by
   * it a conversation would look blank or younger and lose, for good, a record born in it (review, 2026-12-08).
   */
  function beganAt(sessionId) {
    const session = live.get(sessionId)?.session
    if (typeof session?.snapshotEvents !== 'function') return 0
    let events
    try {
      events = session.snapshotEvents()
    } catch {
      return 0
    }
    if (Number.isInteger(events[0]?.seq) && events[0].seq !== 0) return 0
    const first = events.find((event) => event?.type === 'turn/start')
    if (!first) return undefined
    return Number.isFinite(first.time) ? first.time : 0
  }

  /**
   * What a conversation of the bot is owed: what no conversation received yet and was born since this one
   * began. A new conversation starts clean.
   */
  function owedTo(botId, sessionId) {
    const began = beganAt(sessionId)
    if (began === undefined) return []
    return read().filter((item) => item.bot === botId && FLOWS.has(item.fluxo) && !item.sessoes?.length && !claimed.has(`${sessionId}:${item.id}`) && !(Date.parse(item.em) < began))
  }

  /** Offers the conversation what it is owed and is not already waiting in its inbox, oldest first, up to the limit. */
  function offer(agent) {
    const bot = ownerOf(agent.id)
    if (!bot) return 0
    let offered = 0
    let room = OFFER_LIMIT - waitingIn(agent.id)
    for (const record of owedTo(bot.id, agent.id)) {
      if (room <= 0) break
      if (isWaiting(agent.id, record.id)) continue
      room--
      const message = createUserMessage({ content: [{ type: 'text', text: record.texto }], source: { kind: OUTSIDE_SOURCE, fluxo: record.fluxo } })
      waiting.set(message.id, { recordId: record.id, sessionId: agent.id })
      try {
        agent.inject(message)
        offered++
      } catch (error) {
        waiting.delete(message.id)
        warn(`um registro de outra conversa não entrou na conversa de ${bot.name}: ${error?.message ?? error}`)
      }
    }
    return offered
  }

  /** The Harness took the record into a turn of the conversation: delivered there, in that turn (for the screen). */
  async function delivered(messageId, turn) {
    const item = waiting.get(messageId)
    if (!item) return
    waiting.delete(messageId)
    claimed.add(`${item.sessionId}:${item.recordId}`)
    await save((records) => {
      const record = records.find((one) => one.id === item.recordId)
      if (record && !record.sessoes?.includes(item.sessionId)) {
        record.sessoes = [...(record.sessoes ?? []), item.sessionId]
        if (Number.isInteger(turn)) record.turnos = { ...(record.turnos ?? {}), [item.sessionId]: turn }
      }
      return { records }
    }).catch((error) => warn(`a entrega de um registro de outra conversa não foi gravada: ${error?.message ?? error}`))
    shared.pulse?.bump()
  }

  const stopScopes = shared.scopes.use((agent) => {
    live.set(agent.id, agent)
    const offClaimed = agent.ctx.on?.('agent/inbox/claimed', ({ message, turn }) => {
      if (waiting.has(message?.id)) retries = 0
      void delivered(message?.id, turn)
    })
    // Offered again after a discard: once the Harness finished discarding (a stop clears the whole inbox), one
    // timer at a time, and a few times only. A conversation that discards whatever it gets (it is closing) would
    // otherwise be offered the same records forever; the next turn end, or its reopening, offers them anyway.
    let retry
    let retries = 0
    const offDiscarded = agent.ctx.on?.('agent/inbox/discarded', ({ message }) => {
      if (!waiting.delete(message?.id) || retry || retries >= DISCARD_RETRIES) return
      retries++
      retry = setTimeout(() => {
        retry = undefined
        if (live.get(agent.id) === agent) offer(agent)
      }, retryMs)
      retry.unref?.()
    })
    // A turn ended: what did not fit in the inbox before (OFFER_LIMIT) is offered now, for the next turn.
    const offEvents = agent.ctx.on?.('session/event', (session, event) => {
      if (event?.type === 'turn/end' && session?.id === agent.id && live.get(agent.id) === agent) offer(agent)
    })
    offer(agent)
    return () => {
      offClaimed?.()
      offDiscarded?.()
      offEvents?.()
      clearTimeout(retry)
      if (live.get(agent.id) === agent) live.delete(agent.id)
      for (const [messageId, item] of waiting) if (item.sessionId === agent.id) waiting.delete(messageId)
    }
  })

  return {
    /**
     * A record for a bot: { bot, fluxo, chave, texto, em? }. chave names the interaction and the side
     * ("pedido:43:para"): the same one never becomes two records. Returns true when it was born now.
     */
    async add({ bot, fluxo, chave, texto, em, dados }) {
      if (!bot || !chave || !String(texto ?? '').trim()) return false
      const born = await save((records) => {
        if (records.some((item) => item.bot === bot && item.chave === chave)) return { records, value: false }
        records.push({ id: randomUUID(), bot, fluxo, chave, em: em ?? new Date(now()).toISOString(), texto: String(texto), ...(dados ? { dados } : {}), sessoes: [] })
        return { records, value: true }
      })
      if (!born.value) return false
      const sessionId = shared.roster?.get?.(bot)?.sessionId
      const agent = sessionId && live.get(sessionId)
      if (agent) offer(agent)
      return true
    },
    /** A request between bots ended (the ledger's entry). inside: it was asked from a work or group conversation. */
    async requestEnded(item, { inside = false } = {}) {
      if (!item?.numero || !item.fim) return
      const nameOf = (id) => shared.roster?.get?.(id)?.name ?? 'um bot apagado'
      const dados = (lado) => ({ numero: item.numero, de: item.de, para: item.para, lado, estado: item.estado, trabalho: item.trabalho })
      if (shared.roster?.get?.(item.para)) await this.add({ bot: item.para, fluxo: 'pedido', chave: `pedido:${item.numero}:para`, em: item.fim, texto: requestRecord(item, 'para', nameOf), dados: dados('para') })
      if (inside && shared.roster?.get?.(item.de)) await this.add({ bot: item.de, fluxo: 'pedido', chave: `pedido:${item.numero}:de`, em: item.fim, texto: requestRecord(item, 'de', nameOf), dados: dados('de') })
    },
    /**
     * For the screen: each record that entered a conversation, with the turn it entered in, so the chat shows
     * one discreet line at the end of that turn (the text itself stays in the history, not on the screen).
     */
    board() {
      // Only the conversation that received it first: a file written up to 0.9.1 may hold a second delivery, to
      // a newer conversation, which is not shown.
      return read().flatMap((item) => {
        if (!FLOWS.has(item.fluxo)) return []
        const sessao = item.sessoes?.[0]
        const turno = sessao === undefined ? undefined : item.turnos?.[sessao]
        return Number.isInteger(turno) ? [{ id: item.id, bot: item.bot, fluxo: item.fluxo, em: item.em, ...(item.dados ?? {}), sessao, turno }] : []
      })
    },
    /** A deleted bot: its records leave. */
    async forgetBot(botId) {
      await save((records) => ({ records: records.filter((item) => item.bot !== botId) }))
    },
    /** What the conversation is still owed (for the tests and the proof). */
    owedTo,
    dispose() {
      stopScopes()
      live.clear()
      waiting.clear()
    },
  }
}

export function apply(ctx, config, shared) {
  const outside = createOutside(shared, { root: dataRoot(config), files: shared.files ?? createFiles() })
  shared.outside = outside
  ctx.effect(
    () => () => {
      outside.dispose()
      if (shared.outside === outside) shared.outside = undefined
    },
    'dsh-open-bots: registros de outras conversas',
  )
}
