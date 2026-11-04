// Bot talks to bot. All bots live in the same Harness process, so delivery is a direct call,
// with no network: the message enters the inbox of the target's conversation through the
// official path (followup with createUserMessage and agent-message source, as the Harness teams
// package does), and the screen shows it as an "agent message". What costs time and money is the
// model's turn, so the design saves turns:
// - ask and wait: the target's answer comes back as the tool result, in the same turn of whoever
//   asked (two model turns instead of three); after the time limit, it arrives later, as an
//   agent message;
// - a chain with a hop limit, so two bots do not talk forever;
// - a bot that is already waiting for an answer is not waited on in return (no deadlock).
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { liveAgent as wake } from './live.js'
import { lastAsker } from './said.js'

export const name = 'messages'
export const inject = ['agents', 'sessionController']

export const WAIT_MS = 90_000
export const MAX_HOPS = 6
/** After this long with no new message, the chain starts over from zero. */
export const CHAIN_WINDOW_MS = 10 * 60_000
export const MESSAGE_LIMIT = 8000

const textOf = (message) =>
  (message?.content ?? [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()

export function createMessages(ctx, shared, { waitMs = WAIT_MS, now = () => Date.now() } = {}) {
  const waiting = new Set()
  /** When each bot sent its last message to each other bot: "origin>target" → time. */
  const lastSent = new Map()
  const chains = new Map()
  const warn = shared.warn ?? (() => {})

  const liveAgent = (bot) => wake(ctx, bot)

  /**
   * Hops of the chain that led the conversation to this turn. If whoever asked for the turn was the
   * person, and not another bot, the chain starts over from zero.
   */
  function hopsFor(sessionId) {
    const events = ctx.agents.get(sessionId)?.session?.snapshotEvents?.() ?? []
    if (lastAsker(events, shared.roster)?.by !== 'bot') return 0
    const chain = chains.get(sessionId)
    return chain && now() - chain.at < CHAIN_WINDOW_MS ? chain.hops : 0
  }

  /** Delivers text to the target's conversation as an agent message, on its next turn. */
  async function deliver(target, blocks, { fromSessionId, hops }) {
    const agent = await liveAgent(target)
    const baseline = agent.session?.snapshotEvents?.().length ?? 0
    const input = createUserMessage({
      content: blocks.map((text) => ({ type: 'text', text })),
      source: { kind: 'agent-message', form: 'relay', senderSessionId: fromSessionId },
    })
    agent.followup(input)
    chains.set(target.sessionId, { hops, at: now() })
    return { agent, baseline, messageId: input.id }
  }

  /**
   * The target's last text after our message, or empty. The search starts at the delivered message
   * (the first one from the sender after the delivery), and not at the work the target was
   * already doing before.
   */
  function answerAfter(agent, baseline, fromSessionId) {
    const events = agent.session?.snapshotEvents?.() ?? []
    let start = Math.max(0, baseline)
    for (let i = start; i < events.length; i++) {
      const event = events[i]
      const source = event?.data?.source ?? event?.data?.message?.source
      if (event?.type === 'user/message' && source?.kind === 'agent-message' && source.senderSessionId === fromSessionId) {
        start = i + 1
        break
      }
    }
    for (let i = events.length - 1; i >= start; i--) {
      const event = events[i]
      if (event?.type !== 'assistant/message') continue
      const text = textOf(event.data?.message)
      if (text) return text
    }
    return ''
  }

  const messages = {
    /**
     * One bot sends text to another. With wait, it returns the answer in the same turn; after the
     * time limit, or with the target waiting on another answer, the answer arrives later.
     */
    async send(from, toName, text, { wait = true } = {}) {
      const roster = shared.roster
      if (!roster) throw new Error('O cadastro de bots está indisponível agora.')
      const body = String(text ?? '').trim()
      if (!body) throw new Error('Diga o que mandar.')
      if (body.length > MESSAGE_LIMIT) throw new Error(`A mensagem passa de ${MESSAGE_LIMIT} caracteres. Resuma.`)
      const wanted = String(toName ?? '').trim().toLowerCase()
      const target = roster.list().find((bot) => bot.name.toLowerCase() === wanted || bot.id === toName)
      if (!target) throw new Error(`Não há bot chamado ${toName}. Bots: ${roster.list().map((bot) => bot.name).join(', ')}.`)
      if (target.id === from.id) throw new Error('Esse bot é você mesmo.')
      if (!target.sessionId) throw new Error(`${target.name} ainda não tem conversa.`)
      const hops = hopsFor(from.sessionId) + 1
      if (hops > MAX_HOPS) {
        throw new Error(`A corrente de mensagens entre bots passou de ${MAX_HOPS}. Pare aqui e responda ao usuário com o que já tem.`)
      }

      // Whatever is past the window no longer matters: the lists do not grow forever.
      for (const [key, chain] of chains) if (now() - chain.at >= CHAIN_WINDOW_MS) chains.delete(key)
      for (const [key, at] of lastSent) if (now() - at >= CHAIN_WINDOW_MS) lastSent.delete(key)
      lastSent.set(`${from.sessionId}>${target.sessionId}`, now())
      const sentAt = now()
      const { agent, baseline } = await deliver(
        target,
        [`Mensagem de ${from.name} (bot):`, body, `(Sua resposta final neste turno volta para ${from.name}.)`],
        { fromSessionId: from.sessionId, hops },
      )
      await shared.identity?.record?.(from.id, { kind: 'message', to: target.name, text: body.slice(0, 500) })?.catch(() => {})

      // A bot that is waiting on another answer cannot be waited on in return: both would be stuck
      // until the time limit. In that case, and with no waiting, the answer arrives later.
      const shouldWait = wait && !waiting.has(target.sessionId)
      const relay = () =>
        agent
          .whenIdle()
          .then(async () => {
            const answer = answerAfter(agent, baseline, from.sessionId)
            const failure = answer ? undefined : shared.failures?.since(target.id, sentAt)
            if (failure) {
              const sender = shared.roster?.get(from.id)
              if (sender?.sessionId) {
                await deliver(sender, [`[Aviso do plugin] ${target.name} não conseguiu responder. Motivo técnico: ${failure.reason}`], { fromSessionId: target.sessionId, hops: hops + 1 })
              }
              return
            }
            if (!answer) return
            // The target already answered on its own with bot_send: do not send it again.
            if ((lastSent.get(`${target.sessionId}>${from.sessionId}`) ?? -1) >= sentAt) return
            const sender = shared.roster?.get(from.id)
            if (!sender?.sessionId) return
            await deliver(sender, [`Resposta de ${target.name} (bot):`, answer], { fromSessionId: target.sessionId, hops: hops + 1 })
          })
          .catch((error) => warn(`a resposta de ${target.name} para ${from.name} não chegou: ${error?.message ?? error}`))

      // A one-way notice (no waiting) brings no answer back: that would be a wasted turn.
      if (!wait) return { outcome: 'entregue', target: target.name, answer: '' }
      if (!shouldWait) {
        relay()
        return { outcome: 'entregue', target: target.name, answer: '' }
      }
      waiting.add(from.sessionId)
      let timer
      try {
        const finished = await Promise.race([
          agent.whenIdle().then(() => true),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(false), waitMs)
          }),
        ])
        if (!finished) {
          relay()
          return { outcome: 'prazo', target: target.name, answer: '' }
        }
        const answer = answerAfter(agent, baseline, from.sessionId)
        const failure = answer ? undefined : shared.failures?.since(target.id, sentAt)
        if (failure) return { outcome: 'falhou', target: target.name, answer: '', reason: failure.reason }
        return { outcome: 'respondida', target: target.name, answer }
      } finally {
        clearTimeout(timer)
        waiting.delete(from.sessionId)
      }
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
