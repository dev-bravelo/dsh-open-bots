// A bot's live conversation. When stopped, it is reopened through the controller: a rename to the
// same name reopens the conversation (an operation the controller's documentation lists among
// those that wake a conversation) without changing anything visible. It is the only place that
// relies on this.

/** The bot's conversation, live; a stopped one is reopened. */
export async function liveAgent(ctx, bot) {
  const live = ctx.agents.get(bot.sessionId)
  if (live) return live
  await ctx.sessionController.rename({ sessionId: bot.sessionId, title: bot.name })
  const resumed = ctx.agents.get(bot.sessionId)
  if (!resumed) throw new Error(`Não consegui abrir a conversa de ${bot.name}.`)
  return resumed
}
