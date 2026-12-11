// The model and reasoning level a bot's own chat is using now (2026-12-01). The person often switches
// them with the Harness's own picker in the chat, which the plugin never sees: the bot's record keeps no
// model ("default"). A bot's group conversation and its work conversations must think as it does with
// the person, so they read the choice from the chat itself.
//
// Where it is recorded, the same from 0.2.1 to 0.2.3: each request to the model writes a
// `request/header` event whose `header.config` holds provider, model and reasoningEffort (an effort the
// adapter filled in by default is marked `adapterDefaults.reasoningEffort`); a choice made and not yet
// used is a `model/selection` event (0.2.2 on). The latest of the two is what the chat uses next.

/** The chat's current choice from its events, or undefined when it never recorded one. */
export function chatSelection(events) {
  for (let index = (events?.length ?? 0) - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'model/selection' && event.data?.provider && event.data?.model) {
      const { provider, model, reasoningEffort } = event.data
      return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
    }
    if (event?.type === 'request/header') {
      const config = event.data?.header?.config
      if (!config?.provider || !config?.model) continue
      const byDefault = event.data.header.adapterDefaults?.reasoningEffort === true
      return { provider: config.provider, model: config.model, ...(config.reasoningEffort && !byDefault ? { reasoningEffort: config.reasoningEffort } : {}) }
    }
  }
  return undefined
}

/** The same model and level. */
export const sameSelection = (a, b) => Boolean(a && b) && a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? '') === (b.reasoningEffort ?? '')

/** A stopped chat's choice, read from its stored log, is kept a minute: a group runs many turns in a row. */
const READ_AGAIN_MS = 60_000
const known = new Map()

/**
 * The model a bot thinks with: what its own chat uses now; else the model of its record; else null (the
 * person's default). A live chat is read from memory; a stopped one from its stored log (pass fresh: true
 * to bypass the one-minute cache when the latest choice matters, such as opening a new conversation).
 */
export async function botSelection(ctx, shared, bot, { now = Date.now, fresh = false } = {}) {
  if (!bot) return null
  if (bot.sessionId) {
    const live = ctx.agents?.get?.(bot.sessionId)
    let selection
    let readLive = false
    if (live?.session?.snapshotEvents) {
      try {
        selection = chatSelection(live.session.snapshotEvents())
        readLive = true
      } catch {
        // Closed or unreadable in memory: fall back to the stored log below.
      }
    }
    let cacheable = readLive
    if (!readLive) {
      const cached = !fresh ? known.get(bot.sessionId) : undefined
      if (cached && now() - cached.at < READ_AGAIN_MS) return cached.selection ?? bot.model ?? null
      const stored = await Promise.resolve()
        .then(() => shared.sessionLog?.read?.(bot.sessionId))
        .catch(() => undefined)
      selection = chatSelection(stored?.events ?? [])
      cacheable = stored !== undefined
    }
    if (cacheable) {
      known.set(bot.sessionId, { at: now(), selection })
      if (known.size > 200) known.delete(known.keys().next().value)
    }
    if (selection) return selection
  }
  return bot.model ?? null
}
