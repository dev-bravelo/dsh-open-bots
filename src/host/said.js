// What the person said in a conversation, from the log (session/event). The log also carries, as
// "user message", the Harness's own blocks (environment context, time, skills catalog, the plugins'
// contexts) and the messages between bots; only the one with source `user` is the person (real case,
// 2026-11-03: the environment context was taken for a line from the person, and the automatic memory
// search searched for it).

/** The text of a message: the text parts, without images or calls. */
export const textOf = (message) =>
  (message?.content ?? [])
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')

/**
 * What the person said in this log message, or '' when it is not their line. With `bots`, a
 * question from another bot (agent-message) also counts: the memory search needs it.
 */
export function personSaid(event, { bots = false } = {}) {
  if (event?.type !== 'user/message') return ''
  const data = event.data
  const source = data?.source ?? data?.message?.source
  if (source && source.kind !== 'user' && !(bots && source.kind === 'agent-message')) return ''
  return textOf(data?.message ?? data).trim()
}

/**
 * Who asked for the turn, given the bot roster (`roster`): the last line in the log that is from the
 * person or from another bot. It skips the Harness blocks (which are always the last "user
 * message"), a subagent's result and the agent message that does not come from a bot, such as a
 * team-mode colleague's: none of them changes who asked. Returns { by: 'person' } or
 * { by: 'bot', sessionId }, or undefined with no line.
 * Accumulation review, 2026-11-03: the bot-to-bot hop ceiling and the failure notice only looked at
 * the last "user message" and never took effect.
 */
export function lastAsker(events, roster) {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'user/message') continue
    const source = event.data?.source ?? event.data?.message?.source
    if (!source || source.kind === 'user') return { by: 'person' }
    if (source.kind === 'agent-message' && isBotSession(roster, source.senderSessionId)) {
      return { by: 'bot', sessionId: source.senderSessionId }
    }
    // A subject a bot took from a group to its own chat at the person's request (bot_private_send): the
    // person asked, whatever came before it in the chat (review, 2026-12-02). Known by the fixed header the
    // plugin writes, and only in an agent message with no sender, which no other bot can send.
    // The same for a job the bot handed over from its voice conversation to its chat (voicemode.handOver): the
    // person asked for it, by voice.
    if (source.kind === 'agent-message' && !source.senderSessionId) {
      const text = textOf(event.data?.message ?? event.data)
      // And for the result the plugin brings back to the voice conversation (voicemode.turnEnded): the turn
      // it opens there is still the person's, who asked for the job.
      if (PRIVATE_HEADER.test(text) || VOICE_HEADER.test(text) || VOICE_RESULT_HEADER.test(text)) return { by: 'person' }
    }
  }
}

/** The fixed start of a subject taken from a group to a bot's private chat (meeting.toPrivate). */
export const PRIVATE_HEADER = /^Do grupo ".*?": a pedido do usuário, /
/** The fixed start of a job handed over from the bot's voice conversation to its chat (voicemode.handOver). */
export const VOICE_HEADER = /^Da sua conversa por voz: a pedido do usuário, /
/** The fixed start of the result of such a job, brought from the chat to the voice conversation (voicemode.resultText). */
export const VOICE_RESULT_HEADER = /^Da sua conversa principal: /

/** Is the session a roster bot's, in its current conversation or an earlier one? */
export function isBotSession(roster, sessionId) {
  if (!sessionId || !roster) return false
  return Boolean(roster.bySession?.(sessionId) ?? roster.list?.().some((bot) => bot.previousSessions?.includes(sessionId)))
}
