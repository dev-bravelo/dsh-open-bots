// Bot talks to bot. All bots live in the same Harness process, so delivery is a direct call, with
// no network.
// - Asking (bot_send that waits) is a request with a number. It opens a work conversation of the
//   asked bot for that one request: a child of the asking conversation, opened through the Harness's
//   subagent path, that runs as the asked bot (roster.addWork) with its persona, memory, tools and
//   model. The asked bot's own conversation with the person receives nothing, and the end is the
//   child's result, not a guess from the log (01/12/2026: asking through the person's conversation
//   queued behind the person's messages and lost track of when the answer ended).
// - Every request ends with exactly one outcome for whoever asked: in the same turn, or, past the
//   wait, once, later, in the asking conversation. The wait applies only where the asking bot talks
//   to the person; inside a work conversation the request is waited on to the end, because that
//   conversation's final text is what goes back (otherwise a nested request would return a promise).
// - A work conversation has no deadline, but one with no activity for a long time is stopped.
// - A one-way notice (no waiting, the introduction of a new bot) enters the target's own
//   conversation as an agent message, through the official path (followup with createUserMessage
//   and agent-message source, as the Harness teams package does).
// - A chain has a hop limit, so two bots do not talk forever.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { dataRoot, requestsPath } from '../shared/paths.js'
import { createFiles } from './files.js'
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
export const MAX_HOPS = 6
/** After this long with no new message, the chain of one-way notices starts over from zero. */
export const CHAIN_WINDOW_MS = 10 * 60_000
export const MESSAGE_LIMIT = 8000
const SUMMARY_LIMIT = 120
/** Ended requests kept for the screen, and for how long. */
export const DONE_LIMIT = 150
const DONE_DAYS = 14
/** How much of a request and of its answer is kept, for the screen and for the bot's own conversation. */
export const ANSWER_PREVIEW = 1500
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
 */
export function workPrompt(from, target, body, busy = []) {
  const already = busy.length
    ? `Você já está trabalhando, em outras conversas de trabalho, em: ${busy.map((item) => `#${item.number} para ${item.from} ("${item.summary}")`).join('; ')}. Se este pedido se sobrepõe a um desses, diga isso na resposta em vez de repetir o trabalho.`
    : ''
  return [
    `Pedido de ${from.name} (bot) para você, ${target.name}:`,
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

export function createMessages(ctx, shared, { waitMs = WAIT_MS, idleLimitMs = IDLE_LIMIT_MS, idleCheckMs = IDLE_CHECK_MS, now = () => Date.now(), root, files = createFiles() } = {}) {
  /** Hops of the chain of one-way notices that reached each conversation. */
  const chains = new Map()
  /** Requests still running, by number. */
  const requests = new Map()
  /** For each work conversation opened: the hops that opened it and who asked (small, kept while the plugin runs). */
  const openers = new Map()
  let saving = Promise.resolve()
  const warn = shared.warn ?? (() => {})
  const file = root ? requestsPath(root) : undefined
  let lastNumber = 0
  /**
   * Requests a previous run left running, read before anything is written over them, and kept in
   * the file until they get their outcome (recover). A previous instance of this module, replaced
   * while the plugin kept running, hands its running requests over through shared.
   */
  let previous = []
  /**
   * Requests that already ended, newest last, for the screen: who asked whom, in which conversation
   * and turn, the outcome and the start of the answer (a few hundred, a few days).
   */
  let done = []
  let disposed = false
  if (file) {
    try {
      const data = JSON.parse(files.read(file) || '{}')
      lastNumber = Number(data.ultimo) || 0
      previous = Array.isArray(data.pendentes) ? data.pendentes : []
      done = Array.isArray(data.feitos) ? data.feitos.filter((item) => item && typeof item === 'object') : []
    } catch {
      warn('o registro de pedidos entre bots estava ilegível e recomeçou')
    }
  }
  const handedOver = Array.isArray(shared.messagesHandover) ? shared.messagesHandover : []
  shared.messagesHandover = undefined
  for (const item of handedOver) {
    lastNumber = Math.max(lastNumber, Number(item.numero) || 0)
    if (!previous.some((known) => known.numero === item.numero)) previous.push(item)
  }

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

  /** An ended request joins the list the screen shows; the oldest leave past the limits. */
  function remember(record) {
    const horizon = now() - DONE_DAYS * 86_400_000
    done = [...done.filter((item) => item.numero !== record.numero), record].filter((item) => Date.parse(item.fim) >= horizon).slice(-DONE_LIMIT)
    shared.pulse?.bump()
  }

  /** The requests still running go to disk, so a restart can tell whoever asked (messages after a restart: later). */
  function persist() {
    if (!file || disposed) return
    const pending = [...previous, ...[...requests.values()].map(recordOf)]
    const text = `${JSON.stringify({ ultimo: lastNumber, pendentes: pending, feitos: done }, null, 1)}\n`
    // One write after the other: the last state is the one that stays.
    saving = saving.then(() => files.write(file, text)).catch((error) => warn(`o registro de pedidos entre bots não foi gravado: ${error?.message ?? error}`))
  }

  /**
   * Hops of the chain that led the conversation to this turn. In a work conversation, the hops that
   * opened it. Elsewhere: if whoever asked for the turn was the person, and not another bot, the
   * chain starts over from zero.
   */
  function hopsFor(sessionId) {
    const opener = openers.get(sessionId)
    if (opener) return opener.hops
    const events = ctx.agents.get(sessionId)?.session?.snapshotEvents?.() ?? []
    if (lastAsker(events, shared.roster)?.by !== 'bot') return 0
    const chain = chains.get(sessionId)
    return chain && now() - chain.at < CHAIN_WINDOW_MS ? chain.hops : 0
  }

  /**
   * Delivers text to a conversation as an agent message: in the turn running there, if the
   * conversation is busy (steer), else on its next turn; a stopped one is reopened.
   */
  async function deliver(bot, blocks, { fromSessionId, hops, sessionId = bot.sessionId }) {
    const agent = await wake(ctx, { ...bot, sessionId })
    // One text with line breaks: the Harness card shows separate text parts glued together (seen on 2026-12-01).
    const message = createUserMessage({
      content: [{ type: 'text', text: blocks.join('\n\n') }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: fromSessionId },
    })
    if (agent.status === 'running') agent.steer(message)
    else agent.followup(message)
    chains.set(sessionId, { hops, at: now() })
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
    const busy = [...requests.values()].filter((other) => other.target.id === target.id).map((other) => ({ number: other.number, from: other.from.name, summary: other.summary }))
    // The turn it was asked in: the screen shows the request at the end of that turn.
    const request = { number: ++lastNumber, childId, from, target, sessionId, turn: currentTurn(parent), body, summary: summaryOf(body), hops, startedAt: now() }
    shared.roster.addWork(childId, target.id)
    openers.set(childId, { hops, from: from.id })
    // Counted as running from now: the same request made again while this one opens is not opened twice.
    requests.set(request.number, request)
    // The work conversation thinks as the asked bot does with the person: the model and reasoning level
    // its own chat uses now (selection.js), not only the model of its record.
    const model = (await botSelection(ctx, shared, target).catch(() => target.model)) ?? shared.model?.defaultSelection?.()
    try {
      request.activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        // The number ties the line in the conversation's subagents list to the receipt.
        label: `#${request.number} · ${target.name}: ${request.summary.slice(0, 60)}`,
        childId,
        request: {
          prompt: [{ type: 'text', text: workPrompt(from, target, body, busy) }],
          parent,
          ...(model ? { agentOptions: toOptions(model) } : {}),
        },
        signal: new AbortController().signal,
        delivery: 'caller',
      })
    } catch (error) {
      shared.roster.dropWork(childId)
      openers.delete(childId)
      requests.delete(request.number)
      throw error
    }
    // Stopped while it was being born (its bot deleted): it stops now, and its result says why.
    if (request.stopped) request.activation.dispose().catch((error) => warn(`a conversa de trabalho de ${target.name} não parou: ${error?.message ?? error}`))
    persist()
    shared.pulse?.bump()
    watch(request)
    // Settles once, whatever happens: the result, an error, or the guard.
    request.outcome = request.activation.result
      .then(
        (result) => result,
        (error) => ({ stopReason: 'error', diagnostic: String(error?.message ?? error) }),
      )
      .then((result) => {
        clearInterval(request.watch)
        requests.delete(request.number)
        const outcome = outcomeOf(result, request.stopped)
        remember({ ...recordOf(request), mensagem: request.body.slice(0, ANSWER_PREVIEW), estado: outcome.outcome, resposta: (outcome.answer || outcome.reason || '').slice(0, ANSWER_PREVIEW), fim: new Date(now()).toISOString() })
        persist()
        request.activation.dispose().catch((error) => warn(`a conversa de trabalho de ${target.name} terminou, mas não foi liberada: ${error?.message ?? error}`))
        return outcome
      })
    return request
  }

  /** The late outcome, once, in the asking conversation; not if the asking bot was deleted meanwhile. */
  function deliverLater(request) {
    const { from, target, number, summary } = request
    request.outcome
      .then(async (outcome) => {
        // Handed over to the instance that replaced this one, which delivers it; or nobody to tell.
        if (request.handedOver || !shared.roster?.get(from.id)) return
        const blocks =
          outcome.outcome === 'respondida'
            ? [`Resposta de ${target.name} ao pedido #${number} (bot):`, `Pedido: ${summary}`, outcome.answer || '(terminou sem responder em texto)']
            : outcome.outcome === 'interrompida'
              ? [`[Aviso do plugin] O pedido #${number} a ${target.name} ("${summary}") foi interrompido: ${outcome.reason}.`]
              : [`[Aviso do plugin] ${target.name} não conseguiu responder ao pedido #${number} ("${summary}"). Motivo técnico: ${outcome.reason}`]
        await deliver(from, blocks, { fromSessionId: request.childId, hops: request.hops + 1, sessionId: request.sessionId })
      })
      .catch((error) => warn(`a resposta de ${target.name} ao pedido #${number} não chegou: ${error?.message ?? error}`))
  }

  const messages = {
    /**
     * One bot sends text to another. With wait, a request through a work conversation of the target:
     * the outcome comes back in the same turn, or, past the wait, a receipt now and the outcome later
     * in the asking conversation (sessionId). Without wait, a one-way notice in the target's own
     * conversation.
     */
    async send(from, toName, text, { wait = true, sessionId = from.sessionId, signal } = {}) {
      const roster = shared.roster
      if (!roster) throw new Error('O cadastro de bots está indisponível agora.')
      const body = String(text ?? '').trim()
      if (!body) throw new Error('Diga o que mandar.')
      if (body.length > MESSAGE_LIMIT) throw new Error(`A mensagem passa de ${MESSAGE_LIMIT} caracteres. Resuma.`)
      const wanted = String(toName ?? '').trim().toLowerCase()
      const target = roster.list().find((bot) => bot.name.toLowerCase() === wanted || bot.id === toName)
      if (!target) throw new Error(`Não há bot chamado ${toName}. Bots: ${roster.list().map((bot) => bot.name).join(', ')}.`)
      if (target.id === from.id) throw new Error('Esse bot é você mesmo.')
      // Inside a work conversation, the answer to whoever asked is the final text, not a message.
      const opener = openers.get(sessionId)
      if (opener && opener.from === target.id) {
        throw new Error(`A sua resposta final nesta conversa já volta para ${target.name}. Responda aqui, sem bot_send.`)
      }
      const hops = hopsFor(sessionId) + 1
      if (hops > MAX_HOPS) {
        throw new Error(`A corrente de mensagens entre bots passou de ${MAX_HOPS}. Pare aqui e responda ao usuário com o que já tem.`)
      }
      for (const [key, chain] of chains) if (now() - chain.at >= CHAIN_WINDOW_MS) chains.delete(key)

      // A one-way notice brings no answer back: that would be a wasted turn.
      if (!wait) {
        if (!target.sessionId) throw new Error(`${target.name} ainda não tem conversa.`)
        await deliver(target, [`Mensagem de ${from.name} (bot):`, body], { fromSessionId: sessionId, hops })
        await shared.identity?.record?.(from.id, { kind: 'message', to: target.name, text: body.slice(0, 500) })?.catch(() => {})
        return { outcome: 'entregue', target: target.name, answer: '' }
      }

      // Inside a work conversation there is no receipt and no later delivery: its final text is what goes back.
      const inWork = Boolean(roster.isWork?.(sessionId))
      // The same request, still running, is not opened again: its outcome is already on the way (inside
      // a work conversation, the same outcome is waited on).
      const same = [...requests.values()].find((request) => request.sessionId === sessionId && request.target.id === target.id && request.body === body)
      if (same && inWork && same.outcome) return { ...(await same.outcome), target: target.name, number: same.number }
      if (same) return { outcome: 'andamento', target: target.name, answer: '', number: same.number }

      const request = await open(from, target, sessionId, body, hops)
      await shared.identity?.record?.(from.id, { kind: 'message', to: target.name, text: body.slice(0, 500) })?.catch(() => {})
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
      }
      const finished = await Promise.race([request.outcome.then((outcome) => ({ outcome })), cutoff.then(() => undefined)])
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', cut)
      if (finished) return { ...finished.outcome, target: target.name, number: request.number }
      deliverLater(request)
      return { outcome: 'recibo', target: target.name, answer: '', number: request.number }
    },

    /** An agent message with no answer awaited, such as the introduction of a new bot. */
    async notify(target, text, fromSessionId = target.sessionId) {
      await deliver(target, [text], { fromSessionId, hops: hopsFor(target.sessionId) })
    },

    /** Requests still running (for the tests). */
    pending: () => [...requests.values()].map(({ number, from, target, summary, startedAt }) => ({ number, from: from.name, to: target.name, summary, startedAt })),

    /**
     * What the screen shows (docs/architecture.md, "Bot talks to bot"): the requests running and the
     * ones that ended lately, newest last. Who asked (de), from which conversation and turn, to whom
     * (para), the work conversation, the state and the start of the answer.
     */
    board: () => [
      // The screen gets the start of each text: the whole list goes again at every change of any bot.
      ...done.map(({ numero, trabalho, de, conversa, turno, para, pedido, mensagem, estado, resposta, inicio, fim }) => ({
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
      ...[...requests.values()].map((request) => {
        const { numero, trabalho, de, conversa, turno, para, pedido, inicio } = recordOf(request)
        return { numero, trabalho, de, conversa, turno, para, pedido, estado: 'andamento', inicio }
      }),
    ],

    /**
     * What a bot's own conversation knows of the work it did for other bots in work conversations
     * (2026-12-01: without it, asked by the person, the bot did not know it had talked to another bot).
     * Read each turn as a context, never as a message in the chat; it changes only when a request ends.
     */
    workContextFor(botId) {
      const horizon = now() - RECENT_WORK_HOURS * 3_600_000
      const items = done.filter((item) => item.para === botId && Date.parse(item.fim) >= horizon).slice(-RECENT_WORK_LIMIT)
      if (!items.length) return ''
      const nameOf = (id) => shared.roster?.get?.(id)?.name ?? 'um bot apagado'
      const clock = (iso) => new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
      const cut = (text) => (text.length > CONTEXT_ANSWER ? `${text.slice(0, CONTEXT_ANSWER - 1).trimEnd()}…` : text)
      const lines = items.map((item) => {
        const asked = String(item.mensagem || item.pedido || '').trim()
        const answer = String(item.resposta || '').trim()
        const result =
          item.estado === 'respondida' ? `Sua resposta: ${cut(answer) || '(sem texto)'}` : `Não terminou (${item.estado}${answer ? `: ${cut(answer)}` : ''}).`
        return `- Pedido #${item.numero} de ${nameOf(item.de)}, ${clock(item.fim)}:\n  ${cut(asked).replace(/\n/g, '\n  ')}\n  ${result.replace(/\n/g, '\n  ')}`
      })
      return [
        'Trabalho que você fez para outros bots, em conversas de trabalho separadas desta (o usuário vê esses pedidos na tela e pode perguntar; foi você quem fez):',
        ...lines,
      ].join('\n')
    },

    /** A deleted bot: the requests it made or was asked are interrupted. */
    forgetBot(botId) {
      for (const request of requests.values()) {
        if (request.target.id === botId) stop(request, `${request.target.name} foi apagado`)
        else if (request.from.id === botId) stop(request, `${request.from.name} foi apagado`)
      }
    },

    /**
     * After a restart (of the app or of the plugin): each request a previous run left running gets
     * its one outcome. A work conversation still in the Harness runs as its bot again, and its last
     * text goes back once it stops; one that is gone becomes a "lost" notice. Only to a conversation
     * that is still one of a bot's: a work conversation that asked is gone with the previous run.
     */
    async recover() {
      const left = previous
      previous = []
      if (!left.length) return
      persist()
      for (const item of left) {
        try {
          const asker = shared.roster.bySession(item.conversa)
          const target = shared.roster.get(item.para)
          // A request asked from inside a work conversation answers in that conversation's turn, not later.
          if (!asker || asker.id !== item.de || shared.roster.isWork?.(item.conversa)) continue
          const label = `#${item.numero} a ${target?.name ?? 'um bot apagado'} ("${item.pedido}")`
          const work = target ? ctx.agents.get(item.trabalho) : undefined
          const ended = (estado, resposta) => {
            remember({ ...item, estado, resposta: String(resposta ?? '').slice(0, ANSWER_PREVIEW), fim: new Date(now()).toISOString() })
            persist()
          }
          if (!work) {
            ended('perdido', 'o app ou o plugin reiniciou antes da resposta')
            await deliver(asker, [`[Aviso do plugin] O pedido ${label} se perdeu: o app ou o plugin reiniciou antes da resposta. Se ainda precisar, peça de novo.`], { fromSessionId: item.trabalho, hops: 1, sessionId: item.conversa })
            continue
          }
          shared.roster.addWork(item.trabalho, target.id)
          // Its chain and who asked count again: a request from it continues the hops, and asking back is refused.
          openers.set(item.trabalho, { hops: Number(item.saltos) || 1, from: item.de })
          shared.scopes?.attach?.(work)
          work
            .whenIdle()
            .then(() => {
              const events = work.session?.snapshotEvents?.() ?? []
              const last = [...events].reverse().find((event) => event?.type === 'assistant/message' && textOf(event.data?.message?.content))
              const answer = textOf(last?.data?.message?.content)
              ended('respondida', answer)
              return deliver(asker, [`Resposta de ${target.name} ao pedido #${item.numero} (bot):`, `Pedido: ${item.pedido}`, answer || '(terminou sem responder em texto)'], { fromSessionId: item.trabalho, hops: 1, sessionId: item.conversa })
            })
            .catch((error) => warn(`a resposta ao pedido #${item.numero} não chegou depois do reinício: ${error?.message ?? error}`))
        } catch (error) {
          warn(`o pedido #${item.numero} ficou sem aviso depois do reinício: ${error?.message ?? error}`)
        }
      }
    },

    /**
     * This instance is being replaced while the plugin keeps running (a service it uses reloaded):
     * it stops writing and guarding, and hands its running requests over to the next instance, which
     * gives each one its single outcome. A wait where the asking bot talks to the person is cut
     * (receipt); inside a work conversation the wait goes on, since that turn returns the answer.
     */
    dispose() {
      if (disposed) return
      const handover = []
      for (const request of requests.values()) {
        clearInterval(request.watch)
        request.handedOver = true
        request.cut?.()
        handover.push(recordOf(request))
      }
      shared.messagesHandover = [...previous, ...handover]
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
