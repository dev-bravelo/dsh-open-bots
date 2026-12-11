// Bot talks to bot. All bots live in the same Harness process, so delivery is a direct call, with
// no network.
// - Asking (bot_send, waiting or not) is a request with a number. It opens a work conversation of the
//   asked bot for that one request: a child of the asking conversation, opened through the Harness's
//   subagent path, that runs as the asked bot (roster.addWork) with its persona, memory, tools and
//   model. The asked bot's own conversation with the person receives nothing, and the end is the
//   child's result, not a guess from the log (01/12/2026: asking through the person's conversation
//   queued behind the person's messages and lost track of when the answer ended).
// - Every request ends with exactly one outcome for whoever asked: in the same turn, or, past the
//   wait, once, later, in the asking conversation. The wait applies only where the asking bot talks
//   to the person; inside a work conversation the request is waited on to the end, because that
//   conversation's final text is what goes back (otherwise a nested request would return a promise).
//   Not waiting (`wait: false`) is still a request: a receipt at once, the outcome later. Before
//   2026-12-02 it meant "a notice, no answer", and requests sent that way were answered nowhere.
// - A work conversation has no deadline, but one with no activity for a long time is stopped.
// - A notice (`kind: 'aviso'`) is information: recorded in the ledger, it opens no work and no turn,
//   and its target reads it in its context (failures.js) the next time it takes a step. It never
//   makes the target act in its conversation with the person.
// - The plugin's own messages to a bot (the introduction of a new bot, a failure told to the leader)
//   enter the bot's conversation as an agent message and open a turn, through the official path
//   (followup with createUserMessage and agent-message source, as the Harness teams package does).
// - Two limits, both counted, never guessed from the clock: how deep a request made from inside a
//   work conversation may go, and how many requests a bot makes in turns the person did not ask for.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { dataRoot, requestsPath, requestsV2Path } from '../shared/paths.js'
import { createFiles } from './files.js'
import { createLedger, memoryFiles } from './ledger.js'
import { liveAgent as wake } from './live.js'
import { lastAsker } from './said.js'
import { botSelection } from './selection.js'

export const name = 'messages'
export const inject = ['agents', 'sessionController', 'subagents']

/** How long a bot talking to the person waits in the same turn before it gets a receipt. */
export const WAIT_MS = 45_000
/** A work conversation with no new record for this long is stopped. */
export const IDLE_LIMIT_MS = 30 * 60_000
const IDLE_CHECK_MS = 60_000
/** How deep a chain of requests may go: a request made from inside a work conversation, and so on. */
export const MAX_HOPS = 20
/**
 * How many requests a bot may make, in its conversation with the person, in turns the person did not
 * ask for (opened by another bot's answer or by a plugin message). The person speaking starts over.
 * Before, each late answer counted as a hop and a quick one did not, so the limit depended on how
 * fast the other bot answered (2026-12-02: an ordinary review cycle reached 5 of 6).
 */
export const MAX_UNATTENDED = 20
export const MESSAGE_LIMIT = 64_000
/** Notices share the full message ceiling so technical handoffs are not rejected mid-flow. */
export const NOTICE_LIMIT = 64_000
const SUMMARY_LIMIT = 120
/** While requests run here, this instance says so in the ledger this often (ledger.js OWNER_STALE_MS). */
const BEAT_MS = 30_000
/** The ledger write that ends a request is tried this many times, this far apart. */
const END_TRIES = 3
const END_RETRY_MS = 400
/** How much of a request and of its answer is kept, for the screen and for the bot's own conversation. */
export const ANSWER_PREVIEW = 16_000
/** What a bot's own conversation remembers of the work it did for other bots: how many, how far back. */
export const RECENT_WORK_LIMIT = 6
const RECENT_WORK_HOURS = 24
const CONTEXT_ANSWER = 900
/** How much of a request and of its answer the screen gets (the bots route sends the board at every change). */
export const SCREEN_TEXT = 500
const preview = (text) => (typeof text === 'string' && text.length > SCREEN_TEXT ? `${text.slice(0, SCREEN_TEXT - 1).trimEnd()}…` : text)

/** The turn running in a conversation: the latest record that carries a turn number. */
function currentTurn(agent) {
  const events = agent?.session?.snapshotEvents?.() ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const turn = events[i]?.data?.turn
    if (Number.isInteger(turn)) return turn
  }
  return undefined
}

const textOf = (blocks) =>
  (blocks ?? [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()

const summaryOf = (body) => {
  const line = body.replace(/\s+/g, ' ').trim()
  return line.length <= SUMMARY_LIMIT ? line : `${line.slice(0, SUMMARY_LIMIT - 1).trimEnd()}…`
}

/**
 * What the asked bot reads first in its work conversation. When it is already working on other
 * requests (busy: their number, who asked and the summary), it is told, so it can say a request
 * overlaps instead of doing the same work twice: requests run in parallel, never wait for each other.
 * The number is the one the asking bot got, so both name the same request.
 */
export function workPrompt(from, target, body, busy = [], number) {
  const already = busy.length
    ? `Você já está trabalhando, em outras conversas de trabalho, em: ${busy.map((item) => `#${item.number} para ${item.from} ("${item.summary}")`).join('; ')}. Se este pedido se sobrepõe a um desses, diga isso na resposta em vez de repetir o trabalho.`
    : ''
  return [
    `Pedido${number ? ` #${number}` : ''} de ${from.name} (bot) para você, ${target.name}:`,
    body,
    `Esta é uma conversa de trabalho só para este pedido; o usuário não a vê nem responde aqui, então não pergunte nada a ele: se faltar algo, diga na resposta. Use as suas ferramentas e o tempo que precisar. A sua resposta final aqui volta inteira para ${from.name}, uma vez só: responda nela, e não com bot_send. Não existe depois: não prometa avisar mais tarde.`,
    already,
  ]
    .filter(Boolean)
    .join('\n\n')
}

const toOptions = (model) => ({ provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) })

/**
 * The child's result as an outcome; never throws. A child the plugin stopped carries why
 * (stopped). A text cut at the size limit is still an answer, marked as cut.
 */
export function outcomeOf(result, stopped) {
  const answer = textOf(result?.output)
  if (stopped) return { outcome: 'interrompida', answer: '', reason: stopped }
  if (result?.stopReason === 'completed') return { outcome: 'respondida', answer }
  if (result?.stopReason === 'max-tokens') return { outcome: 'respondida', answer: answer ? `${answer}\n[resposta cortada no limite de tamanho]` : '' }
  if (result?.stopReason === 'aborted') return { outcome: 'interrompida', answer: '', reason: 'a conversa de trabalho foi parada antes de terminar' }
  return { outcome: 'falhou', answer: '', reason: [result?.stopReason ?? 'error', result?.diagnostic].filter(Boolean).join(': ') }
}

/**
 * The outcome of a work conversation found still in the Harness after a restart, read from its log:
 * how its last turn ended (dsh-agent-loop turn/end reason, the same in 0.2.1 to 0.2.3, as meeting.js
 * reads it) and its last text. A partial text before an error is not an answer (review, 2026-12-02).
 * A turn cut by a crash is closed by the Harness as "interrupted" when the conversation reopens, or
 * is left open in the log: what was said before the cut is not the answer, and part of the work may
 * be done. With no turn in the log at all, the last text stands.
 */
export function settledOutcome(work) {
  const events = work?.session?.snapshotEvents?.() ?? []
  const lastEnd = events.findLastIndex((event) => event?.type === 'turn/end')
  const reason = events[lastEnd]?.data?.reason
  const kind = reason?.kind
  if (kind === 'interrupted' || events.findLastIndex((event) => event?.type === 'turn/start') > lastEnd) {
    return { outcome: 'interrompida', answer: '', reason: 'a vez foi cortada por um reinício; parte do trabalho pode ter sido feita: confira o que ficou pronto antes de pedir de novo' }
  }
  if (kind === 'error') return { outcome: 'falhou', answer: '', reason: String(reason.error?.message ?? 'erro do modelo').slice(0, 300) }
  if (kind === 'aborted') return { outcome: 'interrompida', answer: '', reason: 'a conversa de trabalho foi parada antes de terminar' }
  if (kind && kind !== 'completed' && kind !== 'max-tokens') return { outcome: 'falhou', answer: '', reason: `a vez terminou como ${kind}` }
  const last = events.findLast((event) => event?.type === 'assistant/message' && textOf(event.data?.message?.content))
  return { outcome: 'respondida', answer: textOf(last?.data?.message?.content) }
}

export function createMessages(ctx, shared, { waitMs = WAIT_MS, idleLimitMs = IDLE_LIMIT_MS, idleCheckMs = IDLE_CHECK_MS, beatMs = BEAT_MS, retryMs = END_RETRY_MS, now = () => Date.now(), root, files = createFiles() } = {}) {
  /**
   * For each conversation of a bot with the person: the requests made there in turns the person did
   * not ask for (`count`), since the person last spoke (`spoken`, how many lines of the person the log
   * had). Kept while the plugin runs: a restart starts the count over.
   */
  const unattended = new Map()
  /** Requests this instance is running, by work conversation. One has its number once the ledger recorded it. */
  const requests = new Map()
  /** For each work conversation opened: the hops that opened it and who asked (small, kept while the plugin runs). */
  const openers = new Map()
  const warn = shared.warn ?? (() => {})
  /**
   * Every request, running or ended, lives in the ledger (ledger.js): who asked whom, in which
   * conversation and turn, its state, the outcome and the start of the answer. With no data folder
   * (the tests) it is kept in memory.
   */
  const ledger = createLedger({
    file: root ? requestsV2Path(root) : 'pedidos.v2.json',
    legacyFile: root ? requestsPath(root) : undefined,
    files: root ? files : memoryFiles(),
    now,
    warn,
  })
  let disposed = false
  /** A ledger write that fails is warned and never takes a request down with it. */
  const noted = (promise, what) =>
    promise.catch((error) => {
      warn(`o registro de pedidos entre bots não foi gravado (${what}): ${error?.message ?? error}`)
      return undefined
    })
  /**
   * The ledger, for what is read at every model step and by the screen (a bot's contexts, the board):
   * a file that cannot be read now gives an empty one and a warning, never an error that would take
   * the step down (the Harness does not catch an error of a context's text).
   */
  function readLedger() {
    try {
      return ledger.read()
    } catch (error) {
      warn(`o registro de pedidos entre bots não pôde ser lido agora: ${error?.message ?? error}`)
      return { ultimo: 0, pendentes: [], feitos: [], avisos: [] }
    }
  }
  /** Requests taken over after a restart whose work conversation still runs, by number. */
  const resumed = new Set()
  // While requests run here, the ledger hears from this instance, so another one leaves them alone.
  const beat = setInterval(() => {
    if (requests.size || resumed.size) noted(ledger.beat(), 'presença')
  }, beatMs)
  beat.unref?.()

  const recordOf = (request) => ({
    numero: request.number,
    trabalho: request.childId,
    de: request.from.id,
    conversa: request.sessionId,
    turno: request.turn,
    para: request.target.id,
    pedido: request.summary,
    saltos: request.hops,
    inicio: new Date(request.startedAt).toISOString(),
  })

  /**
   * A request ends in the ledger, once. Returns the record, or undefined when it had already ended
   * (here or in another instance: whoever ended it tells whoever asked). A write that fails is tried
   * again; if it keeps failing, the request stays as running in the ledger and `{ unsaved: true }`
   * comes back, so whoever asked is told all the same: after a restart it may be told again, which
   * is better than an answer lost in silence (review, 2026-12-02). The screen follows.
   */
  async function end(numero, estado, resposta) {
    const fields = { estado, resposta: String(resposta ?? '').slice(0, ANSWER_PREVIEW), fim: new Date(now()).toISOString() }
    let record
    let failure
    for (let attempt = 0; attempt < END_TRIES; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, retryMs))
      try {
        record = await ledger.finish(numero, fields)
        failure = undefined
        break
      } catch (error) {
        failure = error
      }
    }
    if (failure) warn(`o fim do pedido #${numero} (${estado}) não foi gravado no registro: ${failure?.message ?? failure}. Depois de um reinício, ele pode ser avisado de novo.`)
    if (!failure && record) noteOutside(record)
    shared.pulse?.bump()
    return failure ? { numero, unsaved: true } : record
  }

  /**
   * An ended request becomes a record in the own conversation of each bot it concerns (outside.js): the bot
   * that did the work always; the bot that asked only when it asked from inside a work or group conversation,
   * where the answer was read (asked in its conversation with the person, the answer is already there).
   */
  function noteOutside(item) {
    const outside = shared.outside
    if (!outside) return
    const { pendentes, feitos } = readLedger()
    const works = new Set([...pendentes, ...feitos].map((one) => one.trabalho))
    const inside = works.has(item.conversa) || Boolean(shared.roster?.isWork?.(item.conversa))
    Promise.resolve(outside.requestEnded(item, { inside })).catch((error) => warn(`o pedido #${item.numero} não virou registro na conversa dos bots: ${error?.message ?? error}`))
  }

  /** What whoever asked reads when the outcome arrives after the asking turn. */
  const outcomeBlocks = (outcome, targetName, numero, summary) =>
    outcome.outcome === 'respondida'
      ? [`Resposta de ${targetName} ao pedido #${numero} (bot):`, `Pedido: ${summary}`, outcome.answer || '(terminou sem responder em texto)']
      : outcome.outcome === 'interrompida'
        ? [`[Aviso do plugin] O pedido #${numero} a ${targetName} ("${summary}") foi interrompido: ${outcome.reason}.`]
        : [`[Aviso do plugin] ${targetName} não conseguiu responder ao pedido #${numero} ("${summary}"). Motivo técnico: ${outcome.reason}`]

  /**
   * The requests made in this conversation in turns the person did not ask for, this one included: 0
   * when the person asked for the turn. Who asked is read from the log (said.js lastAsker: the last
   * line that is the person's or a roster bot's, skipping the Harness's own blocks).
   */
  function unattendedFor(sessionId) {
    const events = ctx.agents.get(sessionId)?.session?.snapshotEvents?.() ?? []
    // A work conversation of the ledger is a bot's too, also after a restart, when the roster no
    // longer knows it: its answer never counts as the person speaking.
    const { pendentes, feitos } = readLedger()
    const roster = {
      list: () => shared.roster.list?.() ?? [],
      bySession: (id) => shared.roster.bySession?.(id) ?? ([...pendentes, ...feitos].some((item) => item.trabalho === id) ? {} : undefined),
    }
    // Who asked is who opened the turn, not the last line of the log: another bot's late answer enters
    // a turn already running (steer), and must not turn the rest of the person's turn into "nobody
    // watching" (review, 2026-12-02). The message that opens a turn is read in its first step and a
    // steer in a later one (dsh-agent-loop, 0.2.1 to 0.2.3: turn/start, then step/start per step), so
    // the log is read up to the second step of the last turn. With no turn in the log, all of it.
    const turn = events.findLastIndex((event) => event?.type === 'turn/start')
    let opening = events
    if (turn >= 0) {
      let steps = 0
      const second = events.findIndex((event, index) => index > turn && event?.type === 'step/start' && ++steps === 2)
      if (second >= 0) opening = events.slice(0, second)
    }
    if (lastAsker(opening, roster)?.by !== 'bot') return { alone: 0 }
    // How many lines of the person the log has: one more means the person spoke, and the count starts
    // over, whether or not the bot asked anything in that turn.
    const spoken = events.reduce((lines, event) => lines + (lastAsker([event], roster)?.by === 'person' ? 1 : 0), 0)
    const known = unattended.get(sessionId)
    return { alone: (known?.spoken === spoken ? known.count : 0) + 1, spoken }
  }

  /**
   * Delivers text to a conversation as an agent message: in the turn running there, if the
   * conversation is busy (steer), else on its next turn; a stopped one is reopened.
   */
  async function deliver(bot, blocks, { fromSessionId, sessionId = bot.sessionId }) {
    const agent = await wake(ctx, { ...bot, sessionId })
    // One text with line breaks: the Harness card shows separate text parts glued together (seen on 2026-12-01).
    const message = createUserMessage({
      content: [{ type: 'text', text: blocks.join('\n\n') }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: fromSessionId },
    })
    if (agent.status === 'running') agent.steer(message)
    else agent.followup(message)
  }

  /** Stops a work conversation from outside (the guard); its result then says why. */
  function stop(request, reason) {
    if (request.stopped) return
    request.stopped = reason
    // Still being born: open() stops it as soon as it exists.
    request.activation?.dispose().catch((error) => warn(`a conversa de trabalho de ${request.target.name} não parou: ${error?.message ?? error}`))
  }

  /**
   * The guard: a work conversation with no new record for too long is stopped. One waiting on a
   * request of its own that is still running counts as active: the work goes on elsewhere.
   */
  function watch(request) {
    let seen = -1
    let since = now()
    request.watch = setInterval(() => {
      const count = ctx.agents.get(request.childId)?.session?.snapshotEvents?.().length ?? seen
      const waitingOnOwn = [...requests.values()].some((other) => other.sessionId === request.childId)
      if (count !== seen || waitingOnOwn) {
        seen = count
        since = now()
      } else if (now() - since >= idleLimitMs) {
        stop(request, `sem atividade por ${Math.round(idleLimitMs / 60_000)} minutos`)
      }
    }, idleCheckMs)
    // The guard does not keep the process open (the Harness shutting down, or a test finishing).
    request.watch.unref?.()
  }

  /**
   * Opens a request: the target's work conversation, registered as the target's before it is born.
   * Its life is the request's own, not the asking turn's: the asking bot may end its turn and the
   * work goes on.
   */
  async function open(from, target, sessionId, body, hops) {
    const parent = ctx.agents.get(sessionId)
    if (!parent) throw new Error('Esta conversa não está ativa agora.')
    const childId = randomUUID()
    // What the target is already doing for others: told in the prompt, so an overlap is said, not repeated.
    const busy = [...requests.values()].filter((other) => other.target.id === target.id && other.number).map((other) => ({ number: other.number, from: other.from.name, summary: other.summary }))
    // The turn it was asked in: the screen shows the request at the end of that turn.
    const request = { number: undefined, childId, from, target, sessionId, turn: currentTurn(parent), body, summary: summaryOf(body), hops, startedAt: now() }
    shared.roster.addWork(childId, target.id)
    openers.set(childId, { hops, from: from.id })
    // Counted as running from now: the same request made again while this one opens is not opened twice.
    requests.set(childId, request)
    const undo = () => {
      shared.roster.dropWork(childId)
      openers.delete(childId)
      requests.delete(childId)
    }
    // Recorded before the work conversation is born: the ledger gives the number, the same for every
    // process on this data folder. A request that cannot be recorded is not made: nothing could
    // promise its outcome after a restart.
    let numbered
    request.numbered = new Promise((resolve) => (numbered = resolve))
    try {
      const { numero: _none, ...fields } = recordOf(request)
      request.number = (await ledger.create({ ...fields, mensagem: body.slice(0, ANSWER_PREVIEW) })).numero
      numbered()
    } catch (error) {
      undo()
      numbered()
      throw new Error(`Não consegui registrar o pedido, então ele não foi feito: ${error?.message ?? error}. Tente de novo.`)
    }
    shared.pulse?.bump()
    /** Given up before its work conversation is asked for: ended in the ledger, and the asking bot is told why. */
    const giveUp = async (why, message) => {
      undo()
      await end(request.number, 'falhou', why)
      throw new Error(message)
    }
    // This instance was replaced while the request was being opened: the next one may already have
    // taken it from the ledger and given it as never started, or as lost. It is not started here, so
    // it never gets two outcomes. Checked after every wait, up to the work conversation being asked for.
    const replaced = async () => {
      if (disposed) await giveUp('o plugin recarregou enquanto o pedido era aberto', `O plugin recarregou agora, e o pedido #${request.number} a ${target.name} não foi feito. Tente de novo.`)
    }
    await replaced()
    // The work conversation thinks as the asked bot does with the person: the model and reasoning level
    // its own chat uses now (selection.js), not only the model of its record.
    const model = (await botSelection(ctx, shared, target).catch(() => target.model)) ?? shared.model?.defaultSelection?.()
    await replaced()
    // "Started" is written before the work conversation is asked for: after a restart, a request
    // still "criado" certainly did nothing, and one "iniciado" may have done part of the work. If it
    // cannot be written, the work does not start: it would be taken, later, as never started.
    const started = await noted(ledger.patch(request.number, { estado: 'iniciado' }), `início do pedido #${request.number}`)
    await replaced()
    if (!started) await giveUp('o início do pedido não pôde ser registrado', 'Não consegui registrar o início do pedido, então ele não foi feito. Tente de novo.')
    try {
      request.activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        // The number ties the line in the conversation's subagents list to the receipt.
        label: `#${request.number} · ${target.name}: ${request.summary.slice(0, 60)}`,
        childId,
        request: {
          prompt: [{ type: 'text', text: workPrompt(from, target, body, busy, request.number) }],
          parent,
          ...(model ? { agentOptions: toOptions(model) } : {}),
        },
        signal: new AbortController().signal,
        delivery: 'caller',
      })
    } catch (error) {
      undo()
      await end(request.number, 'falhou', `a conversa de trabalho não abriu: ${error?.message ?? error}`)
      // The Harness's cap of live child conversations per tree (dsh-subagent, 8 by default, the same
      // code in 0.2.1 to 0.2.3): it refuses, it does not queue. Whoever asked is told what to do.
      if (error?.code === 'ACTIVATION_LIMIT_REACHED') {
        throw new Error(`O pedido #${request.number} a ${target.name} não foi feito: o app chegou ao limite de conversas de trabalho abertas ao mesmo tempo. Espere uma resposta chegar e peça de novo.`)
      }
      throw error
    }
    // Replaced while the work conversation was being born: the next instance may already have given
    // the request as lost, so the work is stopped now. Left running, it would go on after whoever
    // asked was told it was interrupted, and its answer would arrive on top of that (review, 2026-12-02).
    if (disposed) {
      undo()
      await request.activation.dispose().catch((error) => warn(`a conversa de trabalho de ${target.name} não parou: ${error?.message ?? error}`))
      await end(request.number, 'interrompida', 'o plugin recarregou enquanto a conversa de trabalho abria')
      // The same words as the notice the next instance gives for a started request (recover), with the
      // number: the asking bot may get both, and must read them as one outcome.
      throw new Error(`O pedido #${request.number} a ${target.name} foi interrompido: o plugin recarregou enquanto a conversa de trabalho abria. Parte do trabalho pode ter sido feita: confira o que ficou pronto antes de pedir de novo.`)
    }
    // Stopped while it was being born (its bot deleted): it stops now, and its result says why.
    if (request.stopped) request.activation.dispose().catch((error) => warn(`a conversa de trabalho de ${target.name} não parou: ${error?.message ?? error}`))
    watch(request)
    // Settles once, whatever happens: the result, an error, or the guard.
    request.outcome = request.activation.result
      .then(
        (result) => result,
        (error) => ({ stopReason: 'error', diagnostic: String(error?.message ?? error) }),
      )
      .then(async (result) => {
        clearInterval(request.watch)
        requests.delete(childId)
        const outcome = outcomeOf(result, request.stopped)
        // Handed over to the instance that replaced this one: that one ends it in the ledger.
        const record = request.handedOver ? undefined : await end(request.number, outcome.outcome, outcome.answer || outcome.reason)
        request.activation.dispose().catch((error) => warn(`a conversa de trabalho de ${target.name} terminou, mas não foi liberada: ${error?.message ?? error}`))
        // Already ended by another instance, which took this one for gone (silent for too long) and told
        // whoever asked: this one does not tell again, and inside the asking turn the tool says the
        // same as that notice, never the answer on top of it (review, 2026-12-02).
        if (!request.handedOver && !record) {
          return { outcome: 'interrompida', answer: '', reason: 'o pedido já tinha sido encerrado por outra instância do app, que avisou esta conversa', elsewhere: true }
        }
        return outcome
      })
    return request
  }

  /**
   * Where a late outcome goes: the conversation that asked. Except when that one is an earlier
   * conversation of the bot and is stopped: then the bot's current conversation, since waking the
   * earlier one would open a whole turn where the person may not be looking (review, 2026-12-02; the
   * same rule as the notices in failures.js). While the earlier one runs, the outcome enters it:
   * moving it would break the work going on there. The outcome's text names the request, so it reads
   * by itself. A conversation that is not the bot's with the person (a group one, after a restart)
   * also gives way to the current one: a turn opened there would be outside the group's rounds.
   */
  function homeOf(bot, sessionId) {
    const now = shared.roster?.get?.(bot.id) ?? bot
    if (!now.sessionId || now.sessionId === sessionId) return sessionId
    const earlier = Boolean(now.previousSessions?.includes(sessionId))
    return earlier && ctx.agents.get(sessionId)?.status === 'running' ? sessionId : now.sessionId
  }

  /** The late outcome, once, in the asking conversation (homeOf); not if the asking bot was deleted meanwhile. */
  function deliverLater(request) {
    const { from, target, number, summary } = request
    request.outcome
      .then(async (outcome) => {
        // Handed over to the instance that replaced this one, which delivers it; or nobody to tell.
        if (request.handedOver || outcome.elsewhere || !shared.roster?.get(from.id)) return
        await deliver(from, outcomeBlocks(outcome, target.name, number, summary), { fromSessionId: request.childId, sessionId: homeOf(from, request.sessionId) })
      })
      .catch((error) => warn(`a resposta de ${target.name} ao pedido #${number} não chegou: ${error?.message ?? error}`))
  }

  const messages = {
    /**
     * One bot sends text to another. With wait, a request through a work conversation of the target:
     * the outcome comes back in the same turn, or, past the wait, a receipt now and the outcome later
     * in the asking conversation (sessionId). Without wait, the receipt at once. With kind "aviso", no
     * request at all: a notice recorded for the target to read, which starts nothing there.
     */
    async send(from, toName, text, { wait = true, kind = 'pedido', sessionId = from.sessionId, signal } = {}) {
      const roster = shared.roster
      if (!roster) throw new Error('O cadastro de bots está indisponível agora.')
      if (kind !== 'pedido' && kind !== 'aviso') throw new Error('Diga o tipo "pedido" ou "aviso".')
      const body = String(text ?? '').trim()
      if (!body) throw new Error('Diga o que mandar.')
      if (kind === 'pedido' && body.length > MESSAGE_LIMIT) throw new Error(`A mensagem passa de ${MESSAGE_LIMIT} caracteres. Resuma.`)
      const wanted = String(toName ?? '').trim().toLowerCase()
      const target = roster.list().find((bot) => bot.name.toLowerCase() === wanted || bot.id === toName)
      if (!target) throw new Error(`Não há bot chamado ${toName}. Bots: ${roster.list().map((bot) => bot.name).join(', ')}.`)
      if (target.id === from.id) throw new Error('Esse bot é você mesmo.')
      // Inside a work conversation, the answer to whoever asked is the final text, not a message.
      const opener = openers.get(sessionId)
      if (opener && opener.from === target.id) {
        throw new Error(`A sua resposta final nesta conversa já volta para ${target.name}. Responda aqui, sem bot_send.`)
      }

      // A notice: recorded, with a number, for the target to read in its context. No work conversation
      // and no turn there, so it starts nothing and counts for no limit.
      if (kind === 'aviso') {
        if (body.length > NOTICE_LIMIT) throw new Error(`Um aviso tem até ${NOTICE_LIMIT} caracteres. Resuma, ou mande como pedido se precisa que ${target.name} faça ou responda algo.`)
        let record
        try {
          record = await ledger.notice({ de: from.id, para: target.id, texto: body, em: new Date(now()).toISOString() })
        } catch (error) {
          throw new Error(`Não consegui registrar o aviso, então ele não foi dado: ${error?.message ?? error}. Tente de novo.`)
        }
        shared.pulse?.bump()
        await shared.identity?.record?.(from.id, { kind: 'message', to: target.name, text: body.slice(0, 500) })?.catch(() => {})
        return { outcome: 'aviso', target: target.name, answer: '', number: record.numero }
      }

      // How deep: a request made from inside a work conversation continues the chain that opened it.
      const hops = (opener?.hops ?? 0) + 1
      if (hops > MAX_HOPS) {
        throw new Error(`A corrente de pedidos entre bots passou de ${MAX_HOPS}. Pare aqui e responda com o que já tem: a sua resposta final volta para quem pediu.`)
      }
      // Inside a work conversation there is no receipt and no later delivery: its final text is what goes back.
      const inWork = Boolean(roster.isWork?.(sessionId))
      // The same request, still running, is not opened again: its outcome is already on the way (inside
      // a work conversation, the same outcome is waited on).
      const same = [...requests.values()].find((request) => request.sessionId === sessionId && request.target.id === target.id && request.body === body)
      // Its number comes once the ledger recorded it.
      if (same) await same.numbered
      if (same && !same.number) throw new Error('Este mesmo pedido não pôde ser registrado agora há pouco. Tente de novo.')
      if (same && inWork && same.outcome) return { ...(await same.outcome), target: target.name, number: same.number }
      if (same) return { outcome: 'andamento', target: target.name, answer: '', number: same.number }

      // With nobody watching: in the bot's conversation with the person, requests made in turns the
      // person did not ask for are counted, and past the cap the bot is told to stop and tell the person.
      const { alone, spoken } = inWork ? { alone: 0 } : unattendedFor(sessionId)
      if (alone > MAX_UNATTENDED) {
        throw new Error(`Você já fez ${MAX_UNATTENDED} pedidos a outros bots sem o usuário falar nesta conversa. Pare aqui e conte a ele o que já tem e o que falta; quando ele responder, você pode pedir de novo. Não mande como aviso: aviso não é atendido.`)
      }
      // Its place is taken now, before any wait, so requests asked at the same moment are each counted;
      // a request that is refused gives its place back.
      if (!inWork) alone ? unattended.set(sessionId, { spoken, count: alone }) : unattended.delete(sessionId)
      const giveBack = () => {
        const counted = unattended.get(sessionId)
        if (alone && counted?.spoken === spoken && counted.count > 0) counted.count -= 1
      }
      let request
      try {
        request = await open(from, target, sessionId, body, hops)
      } catch (error) {
        giveBack()
        throw error
      }

      await shared.identity?.record?.(from.id, { kind: 'message', to: target.name, text: body.slice(0, 500) })?.catch(() => {})
      // Not waiting (only where the asking bot talks to the person): a receipt now, the outcome later.
      if (!wait && !inWork) {
        deliverLater(request)
        return { outcome: 'recibo', target: target.name, answer: '', number: request.number }
      }
      // Where the asking bot talks to the person, the wait is cut by its end, by the asking turn being
      // stopped, or by this module being replaced: then the outcome goes later, once, and is never lost.
      let cut
      const cutoff = new Promise((resolve) => (cut = resolve))
      let timer
      if (!inWork) {
        timer = setTimeout(cut, waitMs)
        signal?.addEventListener?.('abort', cut, { once: true })
        if (signal?.aborted) cut()
        request.cut = cut
        // Replaced before this wait existed (dispose had nothing to cut): the next instance has the
        // request and gives its outcome, so this turn gets the receipt, not the answer too.
        if (request.handedOver) cut()
      }
      const finished = await Promise.race([request.outcome.then((outcome) => ({ outcome })), cutoff.then(() => undefined)])
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', cut)
      if (finished) return { ...finished.outcome, target: target.name, number: request.number }
      deliverLater(request)
      return { outcome: 'recibo', target: target.name, answer: '', number: request.number }
    },

    /**
     * A message of the plugin itself to a bot, which opens a turn there: the introduction of a new
     * bot, a failure told to the leader. Not for what one bot tells another: that is a notice.
     */
    async notify(target, text, fromSessionId = target.sessionId) {
      await deliver(target, [text], { fromSessionId })
    },

    /** The notices other bots left for this bot and it has not read yet, oldest first, with who sent each. */
    noticesFor: (botId) =>
      readLedger()
        .avisos.filter((item) => item.para === botId)
        .map(({ numero, de, texto, em }) => ({ numero, de: shared.roster?.get?.(de)?.name ?? 'um bot apagado', texto, em })),

    /** The bot read these notices (failures.js, once it spoke after having them in its context). */
    async noticesSeen(numeros) {
      if (numeros?.length) await noted(ledger.clearNotices({ numeros }), 'avisos lidos')
    },

    /** Requests still running (for the tests). */
    pending: () =>
      [...requests.values()].filter((request) => request.number).map(({ number, from, target, summary, startedAt }) => ({ number, from: from.name, to: target.name, summary, startedAt })),

    /**
     * What the screen shows (docs/architecture.md, "Bot talks to bot"): the requests running and the
     * ones that ended lately, newest last. Who asked (de), from which conversation and turn, to whom
     * (para), the work conversation, the state and the start of the answer.
     */
    board() {
      // From the ledger: also what another process on this data folder is running.
      const { feitos, pendentes } = readLedger()
      return [
        // The screen gets the start of each text: the whole list goes again at every change of any bot.
        ...feitos.map(({ numero, trabalho, de, conversa, turno, para, pedido, mensagem, estado, resposta, inicio, fim }) => ({
          numero,
          trabalho,
          de,
          conversa,
          turno,
          para,
          pedido,
          mensagem: preview(mensagem),
          estado,
          resposta: preview(resposta),
          inicio,
          fim,
        })),
        // Running, whatever its step in the ledger ("criado" or "iniciado"): one state for the screen.
        ...pendentes.map(({ numero, trabalho, de, conversa, turno, para, pedido, inicio }) => ({ numero, trabalho, de, conversa, turno, para, pedido, estado: 'andamento', inicio })),
      ]
    },

    /**
     * What a bot's own conversation knows of the work it did for other bots in work conversations
     * (2026-12-01: without it, asked by the person, the bot did not know it had talked to another bot).
     * Read each turn as a context, never as a message in the chat; it changes only when a request
     * starts or ends. Two parts, each left out when empty (2026-12-02):
     * - what is running now, one line each: what the bot is doing for others, and what it asked and
     *   still waits for (before, asked by the person, the bot could not see a request in progress).
     *   A request made from inside a work or group conversation is waited on there, so its line
     *   promises no answer in a conversation with the person;
     * - the work it did for other bots lately, with the request and its answer.
     */
    workContextFor(botId) {
      const horizon = now() - RECENT_WORK_HOURS * 3_600_000
      const { pendentes, feitos } = readLedger()
      const nameOf = (id) => shared.roster?.get?.(id)?.name ?? 'um bot apagado'
      const clock = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      const cut = (text) => (text.length > CONTEXT_ANSWER ? `${text.slice(0, CONTEXT_ANSWER - 1).trimEnd()}…` : text)
      const parts = []

      // Asked from inside a work conversation (one of the ledger) or a group one (the roster's).
      const works = new Set([...pendentes, ...feitos].map((item) => item.trabalho))
      const inside = (item) => works.has(item.conversa) || Boolean(shared.roster?.isWork?.(item.conversa))
      const running = pendentes
        .filter((item) => item.para === botId || item.de === botId)
        .map((item) =>
          item.para === botId
            ? `- Você está respondendo ao pedido #${item.numero} de ${nameOf(item.de)}, numa conversa de trabalho separada desta, desde ${clock(item.inicio)}: ${item.pedido}`
            : inside(item)
              ? `- Você pediu a ${nameOf(item.para)} (pedido #${item.numero}), desde ${clock(item.inicio)}, de dentro de uma conversa de trabalho ou de grupo, que espera a resposta lá: ${item.pedido}`
              : `- Você pediu a ${nameOf(item.para)} (pedido #${item.numero}), desde ${clock(item.inicio)}, e a resposta ainda não chegou; ela entra sozinha numa conversa sua com o usuário: ${item.pedido}`,
        )
      if (running.length) parts.push(['Pedidos entre bots em andamento agora (o usuário os vê na tela):', ...running].join('\n'))

      // Ended work is a record in the conversation's history now (outside.js, 2026-12-08); this reminder,
      // which was cut short and gone after a day, stays only as the fallback while that module is not up.
      if (shared.outside) return parts.join('\n\n')
      const items = feitos.filter((item) => item.para === botId && Date.parse(item.fim) >= horizon).slice(-RECENT_WORK_LIMIT)
      const lines = items.map((item) => {
        const asked = String(item.mensagem || item.pedido || '').trim()
        const answer = String(item.resposta || '').trim()
        const result =
          item.estado === 'respondida' ? `Sua resposta: ${cut(answer) || '(sem texto)'}` : `Não terminou (${item.estado}${answer ? `: ${cut(answer)}` : ''}).`
        return `- Pedido #${item.numero} de ${nameOf(item.de)}, ${clock(item.fim)}:\n  ${cut(asked).replace(/\n/g, '\n  ')}\n  ${result.replace(/\n/g, '\n  ')}`
      })
      if (lines.length) {
        parts.push(['Trabalho que você fez para outros bots, em conversas de trabalho separadas desta (o usuário vê esses pedidos na tela e pode perguntar; foi você quem fez):', ...lines].join('\n'))
      }
      return parts.join('\n\n')
    },

    /**
     * The work ended in the last day becomes records (outside.js) if it is not one yet: at start, so the
     * requests that ended before this version, or while the records could not be written, are not lost to
     * the bot's own conversation. The same request never becomes two records.
     */
    noteRecent() {
      const horizon = now() - RECENT_WORK_HOURS * 3_600_000
      for (const item of readLedger().feitos) if (Date.parse(item.fim) >= horizon) noteOutside(item)
    },

    /** A deleted bot: the requests it made or was asked are interrupted, and the notices to it or from it leave. */
    forgetBot(botId) {
      if (readLedger().avisos.some((item) => item.para === botId || item.de === botId)) noted(ledger.clearNotices({ bot: botId }), 'avisos de um bot apagado')
      for (const request of requests.values()) {
        if (request.target.id === botId) stop(request, `${request.target.name} foi apagado`)
        else if (request.from.id === botId) stop(request, `${request.from.name} foi apagado`)
      }
    },

    /**
     * After a restart (of the app or of the plugin): each request left running, by a previous run or
     * by the instance this one replaced, ends once in the ledger. Never run again by itself: a request
     * that had started may have done part of its work.
     * - Its work conversation is still in the Harness: it runs as its bot again, and its outcome is
     *   how its last turn ended, with its last text.
     * - It is gone: the request is lost. Whoever asked is told whether it had started.
     * Whoever asked (the bot the ledger names) is told while it exists, in the conversation homeOf
     * gives. A request asked from inside a work conversation of the ledger ends with no notice: while
     * that conversation lives, its own turn is waiting for the answer; after a restart it is gone,
     * and its own request tells whoever asked for it. A group conversation has no request behind it,
     * so a request made there is told, in the bot's own conversation (review, 2026-12-02: it ended
     * with no outcome at all).
     */
    async recover() {
      const left = (await noted(ledger.adopt(), 'retomada')) ?? []
      const known = readLedger()
      const works = new Set([...known.pendentes, ...known.feitos, ...left].map((item) => item.trabalho))
      for (const item of left) {
        try {
          const target = shared.roster.get(item.para)
          const quiet = works.has(item.conversa)
          /** Only the instance that ended it in the ledger tells: one outcome, never two. Not a bot deleted meanwhile. */
          const tell = async (record, blocks) => {
            const asker = shared.roster.get(item.de)
            if (record && !quiet && asker) await deliver(asker, blocks, { fromSessionId: item.trabalho, sessionId: homeOf(asker, item.conversa) })
          }
          const work = target ? ctx.agents.get(item.trabalho) : undefined
          if (!work) {
            const label = `#${item.numero} a ${target?.name ?? 'um bot apagado'} ("${item.pedido}")`
            const started = item.estado !== 'criado'
            const record = await end(item.numero, 'perdido', started ? 'o app ou o plugin reiniciou antes da resposta; parte do trabalho pode ter sido feita' : 'o app ou o plugin reiniciou antes de o trabalho começar')
            await tell(record, [
              started
                ? `[Aviso do plugin] O pedido ${label} foi interrompido: o app ou o plugin reiniciou antes da resposta. Parte do trabalho pode ter sido feita: confira o que ficou pronto antes de pedir de novo.`
                : `[Aviso do plugin] O pedido ${label} não chegou a começar: o app ou o plugin reiniciou antes. Se ainda precisar, peça de novo.`,
            ])
            continue
          }
          shared.roster.addWork(item.trabalho, target.id)
          // Its chain and who asked count again: a request from it continues the hops, and asking back is refused.
          openers.set(item.trabalho, { hops: Number(item.saltos) || 1, from: item.de })
          shared.scopes?.attach?.(work)
          resumed.add(item.numero)
          work
            .whenIdle()
            .then(async () => {
              // Replaced meanwhile: the next instance took the request from the ledger and ends it.
              if (disposed) return
              const outcome = settledOutcome(work)
              const record = await end(item.numero, outcome.outcome, outcome.answer || outcome.reason)
              await tell(record, outcomeBlocks(outcome, target.name, item.numero, item.pedido))
            })
            .catch((error) => warn(`a resposta ao pedido #${item.numero} não chegou depois do reinício: ${error?.message ?? error}`))
            .finally(() => resumed.delete(item.numero))
        } catch (error) {
          warn(`o pedido #${item.numero} ficou sem aviso depois do reinício: ${error?.message ?? error}`)
        }
      }
    },

    /**
     * This instance is being replaced while the plugin keeps running (a service it uses reloaded):
     * it stops guarding and leaves its running requests to the next instance, which takes them from
     * the ledger (recover), ends each one there and gives it its single outcome. Nothing is handed
     * over in memory: a reload of the whole plugin would lose it. A wait where the asking bot talks
     * to the person is cut (receipt); inside a work conversation the wait goes on, since that turn
     * returns the answer.
     */
    dispose() {
      if (disposed) return
      clearInterval(beat)
      for (const request of requests.values()) {
        // Not recorded yet: open() gives it up as soon as the ledger answers.
        if (!request.number) continue
        clearInterval(request.watch)
        request.handedOver = true
        request.cut?.()
      }
      disposed = true
    },
  }
  return messages
}

export function apply(ctx, config, shared) {
  const messages = createMessages(ctx, shared, { root: dataRoot(config), files: shared.files ?? createFiles() })
  shared.messages = messages
  // The requests a previous run left: once the roster is open (it opens in the background). They stay
  // in the file until then, however long it takes.
  let timer
  const recoverWhenReady = () => {
    if (shared.messages !== messages) return
    if (!shared.roster) {
      timer = setTimeout(recoverWhenReady, 500)
      timer.unref?.()
      return
    }
    messages.recover().catch((error) => shared.warn?.(`os pedidos entre bots de antes do reinício ficaram sem aviso: ${error?.message ?? error}`))
    messages.noteRecent()
  }
  recoverWhenReady()
  ctx.effect(
    () => () => {
      clearTimeout(timer)
      messages.dispose()
      if (shared.messages === messages) shared.messages = undefined
    },
    'dsh-open-bots: mensagens entre bots',
  )
}
