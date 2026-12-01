// Model errors for the models. Design rule (2026-11-01): the one that understands a failure is the
// bot, which tells the user in plain words; the screen only signals it discreetly.
// - A turn's failure arrives through the official agent/error notice, heard in each bot's scope.
// - The reason stays in the bot's own context until it speaks to the user again: if the model
//   comes back, it explains.
// - If the failure was on a user request, and the bot is not the leader, the leader receives the
//   reason as an agent message and tells the user. The leader is never notified about itself, and each
//   reason of each bot is notified once every 10 minutes: there is no loop.
// - Plugin notices that matter to the user also go to the leader's context, until its next
//   reply.

import { lastAsker } from './said.js'

export const name = 'failures'
export const inject = ['agents', 'systemPrompt']

export const FAILURE_CONTEXT = 'open-bots:avisos'
/** Right after the memory context (300). */
export const FAILURE_CONTEXT_ORDER = 310
export const ESCALATE_WINDOW_MS = 10 * 60_000
const REASON_LIMIT = 300
const NOTICE_LIMIT = 5

/** The technical reason on one line: the message, the code and the causes, without repeats. */
export function reasonOf(error) {
  const parts = []
  let current = error
  for (let depth = 0; current && depth < 3; depth++) {
    const text = typeof current === 'string' ? current : String(current.message ?? current)
    const code = typeof current === 'object' && current.code ? String(current.code) : ''
    parts.push(code && !text.includes(code) ? `${text} (${code})` : text)
    current = typeof current === 'object' ? current.cause : undefined
  }
  const joined = [...new Set(parts.map((part) => part.trim()).filter(Boolean))].join(': ').replace(/\s+/g, ' ')
  return joined.length > REASON_LIMIT ? `${joined.slice(0, REASON_LIMIT - 1)}…` : joined
}

/**
 * A cancellation requested by someone is not a model failure. Only the AbortError name or a code
 * that is exactly a cancellation: a code like UPSTREAM_ABORTED is a provider failure.
 */
export function isCancel(error) {
  return error?.name === 'AbortError' || /^(TURN_)?(ABORT(ED)?|CANCEL(L)?ED)$/i.test(String(error?.code ?? ''))
}

const hasText = (message) => (message?.content ?? []).some((part) => part?.type === 'text' && String(part.text ?? '').trim())

/** Did the request that led to the turn come from another bot (and not from the user)? */
function askedByBot(agent, roster) {
  const events = agent?.session?.snapshotEvents?.() ?? []
  return lastAsker(events, roster)?.by === 'bot'
}

const clock = (at) => new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })

export function createFailures(shared, { now = () => Date.now() } = {}) {
  /** Each bot's latest failure not yet explained: id → { at, reason }. */
  const byBot = new Map()
  const escalated = new Map()
  let leaderSeenAt = now()
  const bump = () => shared.pulse?.bump()

  return {
    get: (botId) => byBot.get(botId),
    record(bot, error, agent) {
      if (isCancel(error)) return
      const reason = reasonOf(error) || 'erro sem descrição'
      byBot.set(bot.id, { at: now(), reason })
      bump()
      const leader = shared.roster?.leader()
      if (!leader?.sessionId || leader.id === bot.id || askedByBot(agent, shared.roster)) return
      for (const [old, at] of escalated) if (now() - at >= ESCALATE_WINDOW_MS) escalated.delete(old)
      const key = `${bot.id}|${reason}`
      if (escalated.has(key)) return
      escalated.set(key, now())
      const text = [
        `[Aviso do plugin, não do usuário] ${bot.name} não conseguiu responder ao usuário agora.`,
        `Motivo técnico: ${reason}`,
        'Conte ao usuário em palavras simples, sem detalhes técnicos, o que aconteceu e o que ele pode fazer, como tentar de novo em instantes ou trocar o modelo do bot.',
      ].join('\n')
      Promise.resolve(shared.messages?.notify(leader, text, bot.sessionId)).catch((failure) =>
        shared.warn?.(`não foi possível avisar ${leader.name} da falha de ${bot.name}: ${failure?.message ?? failure}`),
      )
    },
    /** The bot spoke again: the notice was already in its context, so the failure is cleared. */
    spoke(bot) {
      if (byBot.delete(bot.id)) bump()
      if (bot.leader) leaderSeenAt = now()
    },
    contextFor(bot) {
      const lines = []
      const failure = byBot.get(bot.id)
      if (failure) {
        lines.push(
          `Aviso do plugin: a sua resposta anterior falhou (${clock(failure.at)}). Motivo técnico: ${failure.reason}. Se o usuário estiver esperando, explique em palavras simples o que houve e o que ele pode fazer; detalhes técnicos só se ele pedir.`,
        )
      }
      if (bot.leader) {
        // Only the notices marked as of interest to the user; the internal ones stay in the log.
        const news = (shared.notices ?? []).filter((notice) => notice.user && Date.parse(notice.at) > leaderSeenAt).slice(-NOTICE_LIMIT)
        if (news.length) {
          lines.push('Avisos do plugin desde a sua última resposta (conte ao usuário só o que importar para ele, em palavras simples):', ...news.map((notice) => `- ${notice.message}`))
        }
      }
      return lines.join('\n')
    },
  }
}

export function apply(ctx, _config, shared) {
  const failures = createFailures(shared)
  shared.failures = failures
  ctx.effect(
    () =>
      shared.scopes.use((agent) => {
        // A failure in a work conversation is that request's outcome (messages.js), not the bot's
        // failure: it neither warns the leader nor enters the bot's conversation with the person.
        if (shared.roster?.isWork?.(agent.id)) return undefined
        const offError = agent.ctx.on('agent/error', ({ error }) => {
          const bot = shared.roster?.bySession(agent.id)
          if (bot) failures.record(bot, error, agent)
        })
        const offEvent = agent.ctx.on('session/event', (session, event) => {
          if (event?.type !== 'assistant/message' || session?.id !== agent.id || !hasText(event.data?.message)) return
          const bot = shared.roster?.bySession(agent.id)
          if (bot) failures.spoke(bot)
        })
        const offContext = agent.ctx.systemPrompt.context({
          name: FAILURE_CONTEXT,
          order: FAILURE_CONTEXT_ORDER,
          interpolate: false,
          text: () => {
            const bot = shared.roster?.bySession(agent.id)
            return bot ? failures.contextFor(bot) : ''
          },
        })
        return () => {
          offError()
          offEvent()
          offContext()
        }
      }),
    'dsh-open-bots: erros de modelo para os bots',
  )
  ctx.effect(
    () => () => {
      if (shared.failures === failures) shared.failures = undefined
    },
    'dsh-open-bots: registro de falhas',
  )
}
