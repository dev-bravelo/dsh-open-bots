// Per-bot model. The conversation controller switches a conversation's model with selectModel,
// but also saves that model as the profile default, in the background. The plugin rewrites the
// user's default right afterwards: the default service saves in a queue, in call order
// ("Saves commit in submission order", 0.2.1-rc.3), so the rewrite lands last. The plugin's
// switches go through a queue of their own, one at a time, so one does not read as the "user's
// default" the model the other just set. This is a detail of the Harness code, not a
// contract, and has its own test.
//
// With no model chosen, the bot follows the user's default on each request: the conversation
// keeps no choice at all (seen on 2026-10-31). No model is fixed in the code.
//
// A conversation that once had a chosen model stays pinned to it: the Harness does not clear a
// conversation's choice (SessionSelectModelRequest only selects; seen on 2026-11-01). When a bot
// goes back to the default, its conversation gets the default of that moment and is marked
// (modelPinned in the roster). The default service does not notify when it changes, so the module
// checks it every few seconds (in-memory read) and moves those conversations to the new default.

export const name = 'model'
export const inject = ['sessionController', 'agentDefaultModel', 'llm']

/** How often the user's default is checked. */
export const FOLLOW_INTERVAL_MS = 5000

const same = (a, b) =>
  a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? null) === (b.reasoningEffort ?? null)

const label = (selection) => `${selection.provider}/${selection.model}`

export function createModelService(ctx, warn = () => {}, { onPinned = () => {} } = {}) {
  let queue = Promise.resolve()
  let lastDefault
  let checked = false
  const serial = (task) => {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }

  /**
   * The model as the Harness catalog announces it, or undefined if it is not there. An error while
   * listing (network, credential) is raised as an error: "could not check" is not "does not exist".
   */
  async function catalogEntry({ provider, model }) {
    if (!ctx.llm.listProviders().some((entry) => entry.id === provider)) return undefined
    try {
      return (await ctx.llm.listModels(provider)).find((entry) => entry.id === model)
    } catch (error) {
      throw new Error(`não foi possível conferir o catálogo de ${provider} agora: ${error?.message ?? error}`)
    }
  }

  /**
   * The model's own record (its exact route), which is where the reasoning levels are. The list of a
   * provider's models (listModels) does not carry them in any supported Harness (0.2.1 to 0.2.3: `reasoning`
   * is a field of LlmResolvedModelInfo only). Found on 2026-12-08: the voice conversation could not find the
   * lightest level, bot_models never showed one, and every level the plugin applied by itself was dropped as
   * "not offered". Kept a minute per model.
   */
  const RESOLVED_MS = 60_000
  const resolved = new Map()
  async function reasoningOf({ provider, model }) {
    if (typeof ctx.llm.resolveModelInfo !== 'function') return undefined
    const key = `${provider}/${model}`
    const known = resolved.get(key)
    if (known && Date.now() - known.at < RESOLVED_MS) return known.reasoning
    const reasoning = (await ctx.llm.resolveModelInfo(provider, model))?.reasoning
    resolved.set(key, { at: Date.now(), reasoning })
    if (resolved.size > 200) resolved.delete(resolved.keys().next().value)
    return reasoning
  }
  /** The levels of a listed model (ids, lightest first): from its own record, else from the list entry. */
  async function levelsOf(selection, entry) {
    const reasoning = await reasoningOf(selection).catch(() => undefined)
    return (reasoning?.efforts ?? entry?.reasoning?.efforts ?? []).map((effort) => effort.id)
  }

  /** The reasoning levels the catalog says the model offers (ids), empty when it offers none or is not listed. */
  async function effortsOf(selection) {
    const entry = await catalogEntry(selection).catch(() => undefined)
    return entry ? levelsOf(selection, entry) : []
  }

  /**
   * The selection with its reasoning level only when the model offers it. A level the model does not
   * offer never blocks anything (maintainer, 2026-11-11): the Harness refuses such a request
   * (UNSUPPORTED_REASONING_EFFORT), so the level is dropped and the model's own default applies. A
   * model that is not in the catalog keeps the level, since the catalog could not say.
   */
  async function withSupportedEffort(selection) {
    if (!selection?.reasoningEffort) return selection
    const entry = await catalogEntry(selection).catch(() => undefined)
    return entry ? keepOffered(selection, await levelsOf(selection, entry)) : selection
  }
  function keepOffered(selection, levels) {
    if (!selection.reasoningEffort || levels.includes(selection.reasoningEffort)) return selection
    const { reasoningEffort: _dropped, ...rest } = selection
    return rest
  }

  async function applyNow(sessionId, selection) {
    const userDefault = ctx.agentDefaultModel.currentSelection()
    const wanted = (await withSupportedEffort(selection)) ?? userDefault
    const result = await ctx.sessionController.selectModel({
      sessionId,
      provider: wanted.provider,
      model: wanted.model,
      ...(wanted.reasoningEffort ? { reasoningEffort: wanted.reasoningEffort } : {}),
    })
    const chosen = result?.selected ?? wanted
    if (!same(chosen, userDefault)) await ctx.agentDefaultModel.saveSelection(userDefault)
    return chosen
  }

  const service = {
    defaultSelection: () => ctx.agentDefaultModel.currentSelection(),
    available: async (selection) => (await catalogEntry(selection)) !== undefined,
    /** With one catalog lookup: undefined when the model is not in the catalog, else the selection keeping only a level the model offers. */
    usable: async (selection) => {
      const entry = await catalogEntry(selection)
      return entry ? keepOffered(selection, await levelsOf(selection, entry)) : undefined
    },
    /**
     * The catalog for the UI to choose from: each provider with its models and whether they accept
     * images (null when the catalog does not say). A provider that fails to list keeps the error,
     * without taking down the others.
     */
    async catalog() {
      const providers = await Promise.all(
        ctx.llm.listProviders().map(async ({ id }) => {
          try {
            const models = (await ctx.llm.listModels(id)).map((entry) => ({
              id: entry.id,
              name: entry.name ?? entry.id,
              images: entry.inputModalities ? entry.inputModalities.includes('image') : null,
              // The reasoning levels it offers and its default, for choosing an effort (empty: it offers none).
              efforts: (entry.reasoning?.efforts ?? []).map((effort) => effort.id),
              ...(entry.reasoning?.defaultEffort ? { defaultEffort: entry.reasoning.defaultEffort } : {}),
            }))
            return { id, models }
          } catch (error) {
            return { id, models: [], error: error?.message ?? String(error) }
          }
        }),
      )
      return { default: ctx.agentDefaultModel.currentSelection(), providers: providers.filter((entry) => entry.models.length || entry.error) }
    },
    /** "sim", "não" or "desconhecido", from what the catalog says about the model (the default, if none). */
    async acceptsImages(selection = ctx.agentDefaultModel.currentSelection()) {
      const modalities = (await catalogEntry(selection).catch(() => undefined))?.inputModalities
      if (!modalities) return 'desconhecido'
      return modalities.includes('image') ? 'sim' : 'não'
    },
    effortsOf,
    withSupportedEffort,
    /** Puts the model on the conversation (no model, the default) and gives the user's default back to the profile. */
    apply: (sessionId, selection) => serial(() => applyNow(sessionId, selection)),
    /**
     * Gives the conversation back the bot's model, with its effort: undoes the reasoning lowered by
     * voice mode in 0.0.8, which no longer lowers it (see voicemode.js). With no model of its own,
     * the conversation stays pinned to the current default, as when the bot goes back to the
     * default, and follows the default.
     */
    async restoreEffort(bot) {
      if (!bot.sessionId) return
      await service.apply(bot.sessionId, bot.model ?? null)
      if (!bot.model) onPinned(bot)
    },
    /**
     * Moves the pinned conversations of "default" bots to the current default, when it changes. On
     * the first check, it moves all of them, because the default may have changed while the plugin
     * was stopped.
     */
    followDefault: (bots) =>
      serial(async () => {
        const current = ctx.agentDefaultModel.currentSelection()
        if (lastDefault && same(current, lastDefault)) return 0
        lastDefault = current
        let moved = 0
        for (const bot of bots) {
          if (bot.model || !bot.modelPinned || !bot.sessionId) continue
          try {
            await applyNow(bot.sessionId, null)
            moved += 1
          } catch (error) {
            warn(`não foi possível passar ${bot.name} para o modelo padrão: ${error?.message ?? error}`)
          }
        }
        return moved
      }),
    /**
     * Puts the bot's model on its conversation. A model that left the catalog does not lock the bot:
     * it warns and the conversation goes back to the default, keeping the choice for when it returns.
     */
    async applyToBot(bot) {
      if (!bot.sessionId || !bot.model) return undefined
      if (await service.available(bot.model)) return service.apply(bot.sessionId, bot.model)
      warn(`o modelo ${label(bot.model)} de ${bot.name} não está no catálogo; ${bot.name} usa o padrão por enquanto`, { user: true })
      const chosen = await service.apply(bot.sessionId, null)
      // The conversation was left pinned to the current default: mark it, to follow when it changes.
      onPinned(bot)
      return chosen
    },
    /**
     * On open: only touches the conversations of bots whose model vanished from the catalog. If the
     * catalog cannot be checked, the bot stays as it is.
     */
    async checkBots(bots) {
      // Once per open: the roster and the model module may both ask for it.
      if (checked) return
      checked = true
      for (const bot of bots) {
        if (!bot.model || !bot.sessionId) continue
        let present
        try {
          present = await service.available(bot.model)
        } catch (error) {
          warn(`${error?.message ?? error}; o modelo de ${bot.name} fica como está`)
          continue
        }
        if (present) continue
        await service.applyToBot(bot).catch((error) => warn(`não foi possível voltar ${bot.name} ao padrão: ${error?.message ?? error}`))
      }
    },
  }
  return service
}

export function apply(ctx, _config, shared) {
  const warn = shared.warn ?? ((message) => ctx.logger?.warn?.(`dsh-open-bots: ${message}`))
  const service = createModelService(ctx, warn, { onPinned: (bot) => shared.roster?.notePinned?.(bot.id).catch(() => {}) })
  shared.model = service
  if (shared.roster) service.checkBots(shared.roster.list())
  ctx.effect(
    () => () => {
      if (shared.model === service) shared.model = undefined
    },
    'dsh-open-bots: modelo por bot',
  )
  // Follows the user's default for "default" bots that once had a chosen model.
  ctx.effect(() => {
    const follow = () => {
      if (shared.roster) service.followDefault(shared.roster.list()).catch((error) => warn(`o acompanhamento do modelo padrão falhou: ${error?.message ?? error}`))
    }
    const timer = setInterval(follow, FOLLOW_INTERVAL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'dsh-open-bots: acompanha o modelo padrão')
}
