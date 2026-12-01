// Bot talks to bot. All bots live in the same Harness process, so delivery is a direct call, with
// no network.
// - Asking (bot_send that waits) opens a work conversation of the asked bot for that one request: a
//   child of the asking conversation, opened through the Harness's subagent path, that runs as the
//   asked bot (roster.addWork) with its persona, memory, tools and model. The asked bot's own
//   conversation with the person receives nothing, and the end is the child's result, not a guess
//   from the log (01/12/2026: asking through the person's conversation queued behind the person's
//   messages and lost track of when the answer ended). A quick answer comes back in the same turn;
//   past the wait, it arrives later in the asking conversation.
// - A one-way notice (no waiting, the introduction of a new bot) enters the target's own
//   conversation as an agent message, through the official path (followup with createUserMessage
//   and agent-message source, as the Harness teams package does).
// - A chain has a hop limit, so two bots do not talk forever.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { liveAgent as wake } from './live.js'
import { lastAsker } from './said.js'

export const name = 'messages'
export const inject = ['agents', 'sessionController', 'subagents']

export const WAIT_MS = 90_000
export const MAX_HOPS = 6
/** After this long with no new message, the chain of one-way notices starts over from zero. */
export const CHAIN_WINDOW_MS = 10 * 60_000
export const MESSAGE_LIMIT = 8000

const textOf = (blocks) =>
  (blocks ?? [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()

/** What the asked bot reads first in its work conversation. */
export function workPrompt(from, target, body) {
  return [
    `Pedido de ${from.name} (bot) para você, ${target.name}:`,
    body,
    `Esta é uma conversa de trabalho só para este pedido; o usuário não a vê. Use as suas ferramentas e o tempo que precisar. A sua resposta final aqui volta inteira para ${from.name}, uma vez só: responda nela, e não com bot_send. Não existe depois: não prometa avisar mais tarde.`,
  ].join('\n\n')
}

const toOptions = (model) => ({ provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) })

export function createMessages(ctx, shared, { waitMs = WAIT_MS, now = () => Date.now() } = {}) {
  /** Hops of the chain of one-way notices that reached each conversation. */
  const chains = new Map()
  /** Hops of the chain that opened each work conversation: a request made from inside one continues it. */
  const workHops = new Map()
  const warn = shared.warn ?? (() => {})

  /**
   * Hops of the chain that led the conversation to this turn. In a work conversation, the hops that
   * opened it. Elsewhere: if whoever asked for the turn was the person, and not another bot, the
   * chain starts over from zero.
   */
  function hopsFor(sessionId) {
    if (workHops.has(sessionId)) return workHops.get(sessionId)
    const events = ctx.agents.get(sessionId)?.session?.snapshotEvents?.() ?? []
    if (lastAsker(events, shared.roster)?.by !== 'bot') return 0
    const chain = chains.get(sessionId)
    return chain && now() - chain.at < CHAIN_WINDOW_MS ? chain.hops : 0
  }

  /** Delivers text to a conversation as an agent message, on its next turn; a stopped one is reopened. */
  async function deliver(bot, blocks, { fromSessionId, hops, sessionId = bot.sessionId }) {
    const agent = await wake(ctx, { ...bot, sessionId })
    agent.followup(
      createUserMessage({
        content: blocks.map((text) => ({ type: 'text', text })),
        source: { kind: 'agent-message', form: 'relay', senderSessionId: fromSessionId },
      }),
    )
    chains.set(sessionId, { hops, at: now() })
  }

  /**
   * Opens the target's work conversation for one request, registered as the target's before it is
   * born. Its life is the request's own, not the asking turn's: the asking bot may end its turn and
   * the work goes on.
   */
  async function openWork(from, target, parent, body, hops) {
    const childId = randomUUID()
    shared.roster.addWork(childId, target.id)
    workHops.set(childId, hops)
    const model = target.model ?? shared.model?.defaultSelection?.()
    const controller = new AbortController()
    try {
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: `${target.name}: ${body.replace(/\s+/g, ' ').slice(0, 60)}`,
        childId,
        request: {
          prompt: [{ type: 'text', text: workPrompt(from, target, body) }],
          parent,
          ...(model ? { agentOptions: toOptions(model) } : {}),
        },
        signal: controller.signal,
        delivery: 'caller',
      })
      return { childId, activation, controller }
    } catch (error) {
      shared.roster.dropWork(childId)
      workHops.delete(childId)
      throw error
    }
  }

  /** The child's result as an outcome; a failure never throws. */
  const outcomeOf = (target, result) =>
    result?.stopReason === 'completed'
      ? { outcome: 'respondida', target: target.name, answer: textOf(result.output) }
      : { outcome: 'falhou', target: target.name, answer: '', reason: [result?.stopReason ?? 'error', result?.diagnostic].filter(Boolean).join(': ') }

  const messages = {
    /**
     * One bot sends text to another. With wait, the request goes to a work conversation of the target
     * and the answer comes back in the same turn; past the wait, it arrives later in the asking
     * conversation (sessionId). Without wait, a one-way notice in the target's own conversation.
     */
    async send(from, toName, text, { wait = true, sessionId = from.sessionId } = {}) {
      const roster = shared.roster
      if (!roster) throw new Error('O cadastro de bots está indisponível agora.')
      const body = String(text ?? '').trim()
      if (!body) throw new Error('Diga o que mandar.')
      if (body.length > MESSAGE_LIMIT) throw new Error(`A mensagem passa de ${MESSAGE_LIMIT} caracteres. Resuma.`)
      const wanted = String(toName ?? '').trim().toLowerCase()
      const target = roster.list().find((bot) => bot.name.toLowerCase() === wanted || bot.id === toName)
      if (!target) throw new Error(`Não há bot chamado ${toName}. Bots: ${roster.list().map((bot) => bot.name).join(', ')}.`)
      if (target.id === from.id) throw new Error('Esse bot é você mesmo.')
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

      const parent = ctx.agents.get(sessionId)
      if (!parent) throw new Error('Esta conversa não está ativa agora.')
      const work = await openWork(from, target, parent, body, hops)
      await shared.identity?.record?.(from.id, { kind: 'message', to: target.name, text: body.slice(0, 500) })?.catch(() => {})
      const settled = work.activation.result.then(
        (result) => result,
        (error) => ({ stopReason: 'error', diagnostic: String(error?.message ?? error) }),
      )
      // Releasing gives the slot back; the work conversation stays readable and the target's.
      const release = () => work.activation.dispose().catch((error) => warn(`a conversa de trabalho de ${target.name} terminou, mas não foi liberada: ${error?.message ?? error}`))
      let timer
      const finished = await Promise.race([
        settled.then((result) => ({ result })),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(undefined), waitMs)
        }),
      ])
      clearTimeout(timer)
      if (finished) {
        release()
        return outcomeOf(target, finished.result)
      }
      settled
        .then(async (result) => {
          release()
          const outcome = outcomeOf(target, result)
          const blocks =
            outcome.outcome === 'respondida'
              ? [`Resposta de ${target.name} (bot):`, outcome.answer || '(terminou sem responder em texto)']
              : [`[Aviso do plugin] ${target.name} não conseguiu responder. Motivo técnico: ${outcome.reason}`]
          await deliver(from, blocks, { fromSessionId: work.childId, hops: hops + 1, sessionId })
        })
        .catch((error) => warn(`a resposta de ${target.name} para ${from.name} não chegou: ${error?.message ?? error}`))
      return { outcome: 'prazo', target: target.name, answer: '' }
    },

    /** An agent message with no answer awaited, such as the introduction of a new bot. */
    async notify(target, text, fromSessionId = target.sessionId) {
      await deliver(target, [text], { fromSessionId, hops: hopsFor(target.sessionId) })
    },
  }
  return messages
}

export function apply(ctx, _config, shared) {
  const messages = createMessages(ctx, shared)
  shared.messages = messages
  ctx.effect(
    () => () => {
      if (shared.messages === messages) shared.messages = undefined
    },
    'dsh-open-bots: mensagens entre bots',
  )
}
