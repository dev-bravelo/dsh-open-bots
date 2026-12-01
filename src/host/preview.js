// Beginning of each bot's last message, for the panel list. It comes from the official notice of
// each new conversation record (session/event, "post-commit, fire-and-forget append feed" in the
// dsh-session contract), heard only in the scope of each bot's conversation: the Harness delivers
// to the scope only the records of that bot's conversations. A reply with only tool calls does not count.

export const name = 'preview'
export const inject = ['agents']

export const PREVIEW_LIMIT = 140

/** Strips simple Markdown formatting: heading and list marks, bold, code and links. */
function plain(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/^\s*(#{1,6}|[-*+]|\d+[.)]|>)\s+/, ''))
    .join(' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
}

/** The message text on a single line, without formatting, cut at the limit. */
export function previewOf(message) {
  const text = plain(
    (message?.content ?? [])
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n'),
  )
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= PREVIEW_LIMIT) return text
  return `${Array.from(text).slice(0, PREVIEW_LIMIT - 1).join('').trimEnd()}…`
}

export function apply(ctx, _config, shared) {
  const warn = shared.warn ?? (() => {})
  ctx.effect(
    () =>
      shared.scopes.use((agent) =>
        agent.ctx.on('session/event', (session, event) => {
          // The scope also receives the sessions it opens, such as subagents: only the bot's own conversation counts.
          if (event?.type !== 'assistant/message' || session?.id !== agent.id) return
          // A work conversation answers another bot, not the person: it is not the bot's last message.
          if (shared.roster?.isWork?.(agent.id)) return
          const text = previewOf(event.data?.message)
          const bot = text ? shared.roster?.bySession(agent.id) : undefined
          if (!bot) return
          const at = new Date(typeof event.time === 'number' ? event.time : Date.now()).toISOString()
          shared.roster.setLastMessage(bot.id, { text, at }).catch((error) => warn(`não foi possível guardar a última mensagem de ${bot.name}: ${error?.message ?? error}`))
        }),
      ),
    'dsh-open-bots: última mensagem de cada bot',
  )
}
